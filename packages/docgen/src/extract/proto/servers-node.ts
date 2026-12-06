import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import { getProperty, literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import type { GrpcImplementation } from './implementation.js';
import { interceptorLabel, methodKey } from './source-text.js';

/**
 * Node gRPC servers: `@grpc/grpc-js` (and the legacy `grpc` package) and
 * NestJS microservices.
 *
 * grpc-js: `server.addService(helloProto.Greeter.service, { sayHello })`. The
 * property chain names the service, and the package when it is loaded with
 * `grpc.loadPackageDefinition(def).helloworld`; statically generated code
 * passes `GreeterService` instead. The implementation object's keys are the
 * handlers, and `new grpc.Server({ interceptors: [...] })` the interceptors.
 *
 * NestJS: `@GrpcMethod('HeroesService', 'FindOne')` binds one method; the
 * service defaults to the class name and the method to the handler's name with
 * its first letter capitalised, as Nest does. `@UseGuards` / `@UseInterceptors`
 * on the class or method are guards. The microservice's
 * `transport: Transport.GRPC, options: { package, protoPath }` tells apart
 * services of the same name.
 */

export interface NodeSource {
  readonly file: string;
  readonly text: string;
}

const NEST_DECORATORS = new Set(['GrpcMethod', 'GrpcStreamMethod', 'GrpcStreamCall']);

export function scanNodeServers(sources: readonly NodeSource[]): { implementations: readonly GrpcImplementation[]; gaps: readonly Gap[] } {
  const implementations: GrpcImplementation[] = [];
  const gaps: Gap[] = [];
  const relevant = sources.filter((source) =>
    (source.text.includes('addService') && /grpc/i.test(source.text)) || source.text.includes('@Grpc') || source.text.includes('Transport.GRPC'));
  const parsed = relevant.map((source) => ({ file: source.file, source: parseSourceFile(source.file, source.text) }));

  // Packages and proto files the NestJS microservices load, repository-wide.
  const nestPackages = new Set<string>();
  const nestProtoFiles = new Set<string>();
  for (const { source } of parsed) {
    walk(source, (node) => {
      if (!ts.isObjectLiteralExpression(node)) return;
      const transport = getProperty(node, 'transport');
      if (transport === undefined || transport.getText(source).replace(/\s/g, '') !== 'Transport.GRPC') return;
      const options = getProperty(node, 'options');
      if (options === undefined || !ts.isObjectLiteralExpression(options)) return;
      for (const value of stringsIn(getProperty(options, 'package'))) nestPackages.add(value);
      for (const value of stringsIn(getProperty(options, 'protoPath'))) if (value.endsWith('.proto')) nestProtoFiles.add(path.posix.basename(value));
    });
  }

  for (const { file, source } of parsed) {
    const protoFiles = new Set<string>();
    walk(source, (node) => {
      const text = literalString(node);
      if (text !== undefined && text.endsWith('.proto')) protoFiles.add(path.posix.basename(text.replace(/\\/g, '/')));
    });
    walk(source, (node) => {
      if (ts.isCallExpression(node)) readAddService(node);
      if (ts.isClassDeclaration(node)) readNestClass(node);
    });

    function readAddService(call: ts.CallExpression): void {
      if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'addService') return;
      const [definition, impl] = call.arguments;
      if (definition === undefined || impl === undefined) return;
      const chain = propertyChain(definition, source);
      if (chain === undefined || chain.segments.length === 0) return;
      const segments = chain.segments[chain.segments.length - 1] === 'service' ? chain.segments.slice(0, -1) : chain.segments;
      const service = segments[segments.length - 1];
      if (service === undefined) return;
      const packages = segments.slice(chain.rootIsLoader ? 0 : 1, -1).join('.');
      implementations.push({
        language: 'node',
        service,
        hints: {
          ...(packages === '' ? {} : { packages: [packages] }),
          ...(protoFiles.size === 0 ? {} : { protoFiles: [...protoFiles].sort() }),
        },
        site: positionOf(source, call, file),
        handlers: objectHandlers(impl, source, file),
        guards: serverInterceptors(call.expression.expression, source),
      });
    }

    function readNestClass(node: ts.ClassDeclaration): void {
      const className = node.name?.text;
      const classGuards = [...decoratorNames(node, 'UseGuards', source), ...decoratorNames(node, 'UseInterceptors', source)];
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
        const decorator = decorators(member).find((call) => NEST_DECORATORS.has(calleeName(call) ?? ''));
        if (decorator === undefined) continue;
        const [serviceArg, methodArg] = decorator.arguments;
        const service = serviceArg === undefined ? className : literalString(serviceArg);
        const method = methodArg === undefined ? capitalise(member.name.text) : literalString(methodArg);
        const position = positionOf(source, member, file);
        if (service === undefined || method === undefined) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'grpc-method-name-computed',
            message:
              `@${calleeName(decorator) ?? 'GrpcMethod'}(${decorator.arguments.map((argument) => argument.getText(source)).join(', ')}) names its ` +
              'service or method with an expression that is not a literal, so the rpc it implements is not established.',
            source: position,
          });
          continue;
        }
        implementations.push({
          language: 'nest',
          service,
          hints: {
            ...(nestPackages.size === 0 ? {} : { packages: [...nestPackages].sort() }),
            ...(nestProtoFiles.size === 0 ? {} : { protoFiles: [...nestProtoFiles].sort() }),
          },
          site: position,
          handlers: new Map([[methodKey(method), position]]),
          only: new Set([methodKey(method)]),
          guards: [...new Set([...classGuards, ...decoratorNames(member, 'UseGuards', source), ...decoratorNames(member, 'UseInterceptors', source)])],
        });
      }
    }
  }
  return { implementations, gaps };
}

function capitalise(name: string): string {
  return name.length === 0 ? name : `${(name[0] as string).toUpperCase()}${name.slice(1)}`;
}

function stringsIn(node: ts.Expression | undefined): readonly string[] {
  if (node === undefined) return [];
  const out: string[] = [];
  walk(node, (child) => {
    const value = literalString(child);
    if (value !== undefined) out.push(value);
  });
  return out;
}

function decorators(node: ts.Node): readonly ts.CallExpression[] {
  const list = ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
  return list.map((decorator) => decorator.expression).filter(ts.isCallExpression);
}

function calleeName(call: ts.CallExpression): string | undefined {
  return ts.isIdentifier(call.expression) ? call.expression.text : undefined;
}

function decoratorNames(node: ts.Node, name: string, source: ts.SourceFile): readonly string[] {
  return decorators(node)
    .filter((call) => calleeName(call) === name)
    .flatMap((call) => call.arguments.map((argument) => interceptorLabel(argument.getText(source))))
    .filter((label): label is string => label !== undefined);
}

/**
 * `a.b.Greeter.service` as segments. A root bound in the same file to
 * `grpc.loadPackageDefinition(def).helloworld` is replaced by the chain after
 * the loader call, so the package is known.
 */
function propertyChain(node: ts.Expression, source: ts.SourceFile, depth = 0): { segments: readonly string[]; rootIsLoader: boolean } | undefined {
  const names: string[] = [];
  let current: ts.Expression = node;
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    if (ts.isPropertyAccessExpression(current)) names.unshift(current.name.text);
    else {
      const key = literalString(current.argumentExpression);
      if (key === undefined) return undefined;
      names.unshift(key);
    }
    current = current.expression;
  }
  if (ts.isCallExpression(current)) {
    // `grpc.loadPackageDefinition(def).helloworld.Greeter.service`
    return isLoader(current, source) ? { segments: names, rootIsLoader: true } : undefined;
  }
  if (!ts.isIdentifier(current)) return undefined;
  const init = depth === 0 ? variableInitializer(current.text, source) : undefined;
  if (init !== undefined) {
    const resolved = propertyChain(init, source, depth + 1);
    if (resolved?.rootIsLoader === true) return { segments: [...resolved.segments, ...names], rootIsLoader: true };
  }
  return { segments: [current.text, ...names], rootIsLoader: false };
}

function isLoader(call: ts.CallExpression, source: ts.SourceFile): boolean {
  return /(?:^|\.)loadPackageDefinition$|(?:^|\.)load$/.test(call.expression.getText(source));
}

function variableInitializer(name: string, source: ts.SourceFile): ts.Expression | undefined {
  let found: ts.Expression | undefined;
  walk(source, (node) => {
    if (found !== undefined) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer !== undefined) {
      found = node.initializer;
    }
  });
  return found;
}

/** Handler per method of an implementation object: its keys, or a same-file object or class it names. */
function objectHandlers(node: ts.Expression, source: ts.SourceFile, file: string): ReadonlyMap<string, SourceRef> {
  const handlers = new Map<string, SourceRef>();
  let target: ts.Expression | undefined = node;
  if (ts.isIdentifier(node)) target = variableInitializer(node.text, source);
  if (target !== undefined && ts.isNewExpression(target) && ts.isIdentifier(target.expression)) {
    const className = target.expression.text;
    walk(source, (child) => {
      if (!ts.isClassDeclaration(child) || child.name?.text !== className) return;
      for (const member of child.members) {
        if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member)) && ts.isIdentifier(member.name)) {
          handlers.set(methodKey(member.name.text), positionOf(source, member, file));
        }
      }
    });
    return handlers;
  }
  if (target === undefined || !ts.isObjectLiteralExpression(target)) return handlers;
  for (const property of target.properties) {
    const name = property.name !== undefined && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined;
    if (name === undefined) continue;
    let located: ts.Node = property;
    const value = ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
    if (value !== undefined && ts.isIdentifier(value)) {
      walk(source, (child) => {
        if (ts.isFunctionDeclaration(child) && child.name?.text === value.text) located = child;
      });
    }
    handlers.set(methodKey(name), positionOf(source, located, file));
  }
  return handlers;
}

/** `new grpc.Server({ interceptors: [a, b] })` that created the receiver. */
function serverInterceptors(receiver: ts.Expression, source: ts.SourceFile): readonly string[] {
  if (!ts.isIdentifier(receiver)) return [];
  const init = variableInitializer(receiver.text, source);
  if (init === undefined || !ts.isNewExpression(init)) return [];
  const [options] = init.arguments ?? [];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return [];
  const list = getProperty(options, 'interceptors');
  if (list === undefined || !ts.isArrayLiteralExpression(list)) return [];
  return list.elements.map((element) => interceptorLabel(element.getText(source))).filter((label): label is string => label !== undefined);
}
