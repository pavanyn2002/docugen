import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { getProperty, literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { joinPath, paramsOf } from './paths.js';
import { applyNestMiddleware, parseNestMiddleware } from './nest-middleware.js';
import type { MiddlewareBinding } from './nest-middleware.js';

/**
 * NestJS controllers.
 *
 * `@Controller('orders')` sets a prefix and each `@Get(':id')` method decorator
 * gives the rest, so the full path is declared rather than inferred. Guards are
 * explicit too: `@UseGuards(JwtAuthGuard)` names the protection directly, which
 * makes Nest one of the few frameworks where auth coverage is genuinely
 * knowable from static analysis.
 */

const METHOD_DECORATORS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  Get: 'GET',
  Post: 'POST',
  Put: 'PUT',
  Patch: 'PATCH',
  Delete: 'DELETE',
  Head: 'HEAD',
  Options: 'OPTIONS',
  All: 'ALL',
});

export interface NestResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  readonly found: boolean;
}

export async function extractNestEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<NestResult> {
  const files = (
    await fg(['**/*.ts'], { cwd: args.root, ignore: [...args.exclude], onlyFiles: true })
  )
    .map(toPosix)
    .sort();

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const bindings: MiddlewareBinding[] = [];
  /** Controller class by the file and line of each endpoint it declares. */
  const controllers = new Map<string, string>();
  let found = false;

  for (const relative of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    if (contents.includes('.forRoutes(')) {
      const scan = parseNestMiddleware(relative, contents);
      bindings.push(...scan.bindings);
      gaps.push(...scan.gaps);
    }
    if (!contents.includes('@Controller')) continue;

    found = true;
    const parsed = parseNestController(relative, contents);
    entries.push(...parsed.entries);
    gaps.push(...parsed.gaps);
    for (const [key, controller] of parsed.controllers) controllers.set(key, controller);
  }

  if (!found) return { entries, gaps: [], found };
  // `forRoutes(ADMIN_PATH)` names a constant, not a controller. Nothing matches
  // it, so without this the middleware would vanish from the page unremarked.
  const controllerNames = new Set(controllers.values());
  for (const binding of bindings) {
    if (binding.controller === undefined || controllerNames.has(binding.controller)) continue;
    gaps.push({
      extractor: 'endpoints',
      kind: 'nest-middleware-target-unresolved',
      message:
        `${binding.middleware.join(', ')} is applied with forRoutes(${binding.controller}), which is not a ` +
        'controller class in this repository, so the endpoints it protects are not marked.',
      source: binding.source,
    });
  }

  const bound = applyNestMiddleware(entries, bindings, (entry) =>
    controllers.get(endpointKey(entry.source.file, entry.source.line)),
  );
  return { entries: bound, gaps, found };
}

export function parseNestController(
  file: string,
  contents: string,
): {
  entries: readonly EndpointEntry[];
  gaps: readonly Gap[];
  controllers: ReadonlyMap<string, string>;
} {
  const source = parseSourceFile(file, contents);
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const controllers = new Map<string, string>();

  walk(source, (node) => {
    if (!ts.isClassDeclaration(node)) return;

    const controller = findDecorator(node, 'Controller');
    if (controller === undefined) return;

    const { prefixes, computed } = controllerPrefixes(controller.arguments[0]);
    if (computed) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'controller-prefix-not-literal',
        message:
          'A @Controller prefix is a computed expression, so the URLs of its routes are not ' +
          'statically determined. Paths are shown without the prefix.',
        source: positionOf(source, controller, file),
      });
    }

    const classGuards = decoratorArgumentNames(findDecorator(node, 'UseGuards'));
    // `@Controller({ version })` or `@Version()` selects the handler by API version,
    // so controllers sharing a path for different versions do not compete.
    const controllerVersioned = controllerDeclaresVersion(controller.arguments[0]);

    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;

      for (const decoratorName of Object.keys(METHOD_DECORATORS)) {
        const decorator = findDecorator(member, decoratorName);
        if (decorator === undefined) continue;

        const method = METHOD_DECORATORS[decoratorName] as HttpMethod;
        const routePath = literalString(decorator.arguments[0]) ?? '';
        for (const prefix of prefixes) {
          const fullPath = joinPath(prefix, routePath);
          const position = positionOf(source, member, file);
          if (node.name !== undefined) controllers.set(endpointKey(file, position.line), node.name.text);

          const middleware = [
            ...classGuards,
            ...decoratorArgumentNames(findDecorator(member, 'UseGuards')),
            ...decoratorArgumentNames(findDecorator(member, 'UseInterceptors')),
          ];

          entries.push({
            id: `endpoint:${method}:${fullPath}`,
            source: position,
            extractionMethod: 'ast',
            certainty: 'high',
            method,
            path: fullPath,
            params: paramsOf(fullPath),
            handler: position,
            middleware: [...new Set(middleware)].sort(),
            ...(controllerVersioned || findDecorator(member, 'Version') !== undefined
              ? { requestConstrained: true }
              : {}),
            ...(bodyShape(member, source) === undefined
              ? {}
              : { requestShape: bodyShape(member, source) as ShapeRef }),
          });
        }
      }
    }
  });

  return { entries, gaps, controllers };
}

/**
 * The route prefixes a `@Controller(...)` argument declares.
 *
 * Nest accepts a string, an array of strings, or an options object whose
 * `path` is either of those: `@Controller({ path: '/v2/bookings', version })`.
 * Anything else is computed at runtime, which the caller reports as a gap and
 * documents without a prefix rather than guessing one.
 */
export function controllerPrefixes(argument: ts.Expression | undefined): {
  prefixes: readonly string[];
  computed: boolean;
} {
  if (argument === undefined) return { prefixes: [''], computed: false };
  let pathNode: ts.Expression | undefined = argument;
  if (ts.isObjectLiteralExpression(argument)) {
    pathNode = getProperty(argument, 'path');
    if (pathNode === undefined) {
      // `{ version: '1' }` with no path; a spread or shorthand could still carry one.
      const opaque = argument.properties.some(
        (property) => ts.isSpreadAssignment(property) || ts.isShorthandPropertyAssignment(property),
      );
      return { prefixes: [''], computed: opaque };
    }
  }
  const single = literalString(pathNode);
  if (single !== undefined) return { prefixes: [single], computed: false };
  if (ts.isArrayLiteralExpression(pathNode)) {
    const items = pathNode.elements.map((element) => literalString(element));
    if (items.length > 0 && items.every((item): item is string => item !== undefined)) {
      return { prefixes: [...new Set(items)], computed: false };
    }
  }
  return { prefixes: [''], computed: true };
}

function controllerDeclaresVersion(argument: ts.Expression | undefined): boolean {
  return (
    argument !== undefined &&
    ts.isObjectLiteralExpression(argument) &&
    getProperty(argument, 'version') !== undefined
  );
}

function endpointKey(file: string, line: number | undefined): string {
  return `${file}:${line ?? 0}`;
}

/** The DTO type of a `@Body()` parameter, when it is annotated. */
function bodyShape(method: ts.MethodDeclaration, source: ts.SourceFile): ShapeRef | undefined {
  for (const parameter of method.parameters) {
    if (findDecorator(parameter, 'Body') === undefined) continue;
    const type = parameter.type?.getText(source);
    if (type === undefined) continue;
    return { name: type, kind: 'typescript' };
  }
  return undefined;
}

function findDecorator(node: ts.Node, name: string): ts.CallExpression | undefined {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
  if (decorators === undefined) return undefined;

  for (const decorator of decorators) {
    const expression = decorator.expression;
    if (!ts.isCallExpression(expression)) continue;
    if (ts.isIdentifier(expression.expression) && expression.expression.text === name) {
      return expression;
    }
  }
  return undefined;
}

function decoratorArgumentNames(decorator: ts.CallExpression | undefined): readonly string[] {
  if (decorator === undefined) return [];
  return decorator.arguments
    .map((argument) => (ts.isIdentifier(argument) ? argument.text : undefined))
    .filter((name): name is string => name !== undefined);
}
