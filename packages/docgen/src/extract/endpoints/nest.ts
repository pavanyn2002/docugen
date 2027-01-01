import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { getProperty, literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { readModuleBindings } from '../../util/modules.js';
import { loadPathAliases } from '../../util/tsconfig.js';
import type { PathAlias } from '../../util/tsconfig.js';
import { evaluateStaticString, type StaticModule } from './static-string.js';
import { joinPath, paramsOf } from './paths.js';
import { applyNestMiddleware, parseNestMiddleware } from './nest-middleware.js';
import type { MiddlewareBinding } from './nest-middleware.js';
import { readRepoText } from '../../util/repo-files.js';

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
  const evaluation = await staticEvaluation(args.root, files);
  const globalPrefixes: GlobalPrefix[] = [];
  /** Controller class by the file and line of each endpoint it declares. */
  const controllers = new Map<string, string>();
  let found = false;

  // Guards often decide per route from metadata that a decorator sets
  // (`@Public()`, immich's `@Authenticated({ public: true })`). Which decorators
  // set metadata, and which guards read it, can be defined in any file, so they
  // are collected before any controller is read.
  const metadata = await scanRouteMetadata(args.root, files);

  for (const relative of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, relative));
    } catch {
      continue;
    }
    if (contents.includes('.setGlobalPrefix(')) {
      globalPrefixes.push(...(await readGlobalPrefixes(relative, contents, evaluation)));
    }
    if (contents.includes('.forRoutes(')) {
      const scan = parseNestMiddleware(relative, contents);
      bindings.push(...scan.bindings);
      gaps.push(...scan.gaps);
    }
    if (!contents.includes('@Controller')) continue;

    found = true;
    const resolvedPrefixes = await resolveControllerPrefixes(relative, evaluation);
    const parsed = parseNestController(relative, contents, resolvedPrefixes, metadata.decorators);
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
  const prefixed = await applyGlobalPrefixes(args.root, bound, globalPrefixes, gaps);
  const scoped = await applyRootModules(args.root, files, prefixed, controllers, evaluation, metadata.readers);
  return { entries: scoped, gaps, found };
}

export function parseNestController(
  file: string,
  contents: string,
  /**
   * Prefixes already evaluated for controllers whose argument is not a literal,
   * keyed by the `@Controller(...)` or verb decorator call's start offset (see resolveControllerPrefixes).
   */
  resolvedPrefixes: ReadonlyMap<number, readonly string[]> = new Map(),
  /** Names of decorator factories that call `SetMetadata` (see scanRouteMetadata). */
  metadataDecorators: ReadonlySet<string> = new Set(),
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

    const literal = controllerPrefixes(controller.arguments[0]);
    const resolved = literal.computed ? resolvedPrefixes.get(controller.getStart(source)) : undefined;
    // An unevaluated prefix is kept as its expression (`${RouteKey.ASSET}`), never
    // dropped: an empty prefix would put the routes at wrong, plausible URLs.
    const prefixExpression = literal.computed && resolved === undefined ? pathExpressionText(controller.arguments[0], source) : undefined;
    const prefixes = prefixExpression !== undefined ? [unresolvedSegment(prefixExpression)] : resolved ?? literal.prefixes;
    if (prefixExpression !== undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'controller-prefix-not-literal',
        message:
          `The @Controller prefix \`${prefixExpression}\` could not be evaluated statically, so the URLs of its ` +
          `routes are not known. They are listed under \`${unresolvedSegment(prefixExpression)}\` and marked unresolved.`,
        source: positionOf(source, controller, file),
        framework: 'nestjs',
        expression: prefixExpression,
        certainty: 'low',
        ...(node.name === undefined ? {} : { affects: [node.name.text] }),
      });
    }

    const classGuards = decoratorArgumentNames(findDecorator(node, 'UseGuards'));
    const classMetadata = routeMetadata(node, source, metadataDecorators);
    // `@Controller({ version })` or `@Version()` selects the handler by API version,
    // so controllers sharing a path for different versions do not compete.
    const controllerVersioned = controllerDeclaresVersion(controller.arguments[0]);
    // `@ApiExcludeController()` / `@ApiExcludeEndpoint()` hide routes from the
    // generated OpenAPI document. They are still served, so they are documented,
    // marked as deliberately absent from the spec.
    const controllerHidden = hidesFromSpec(findDecorator(node, 'ApiExcludeController'));

    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;

      for (const decoratorName of Object.keys(METHOD_DECORATORS)) {
        const decorator = findDecorator(member, decoratorName);
        if (decorator === undefined) continue;

        const method = METHOD_DECORATORS[decoratorName] as HttpMethod;
        const literalPaths = routePaths(decorator.arguments[0]);
        const resolvedPaths = literalPaths.computed ? resolvedPrefixes.get(decorator.getStart(source)) : undefined;
        const pathExpression = literalPaths.computed && resolvedPaths === undefined ? pathExpressionText(decorator.arguments[0], source) : undefined;
        if (pathExpression !== undefined) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'route-path-not-literal',
            message:
              `The path \`${pathExpression}\` of @${decoratorName}() on ${node.name?.text ?? 'a controller'}.${member.name.text} could not be ` +
              `evaluated statically. The route is listed under \`${unresolvedSegment(pathExpression)}\` and marked unresolved.`,
            source: positionOf(source, decorator, file),
            framework: 'nestjs',
            expression: pathExpression,
            certainty: 'low',
            affects: [`${node.name?.text ?? ''}.${member.name.text}`],
          });
        }
        const methodPaths = pathExpression !== undefined ? [unresolvedSegment(pathExpression)] : resolvedPaths ?? literalPaths.prefixes;
        const unresolved = prefixExpression !== undefined || pathExpression !== undefined;
        for (const [prefix, routePath] of prefixes.flatMap((prefix) => methodPaths.map((routePath) => [prefix, routePath] as const))) {
          const fullPath = joinPath(prefix, routePath);
          const position = positionOf(source, member, file);
          if (node.name !== undefined) controllers.set(endpointKey(file, position.line), node.name.text);

          const middleware = [
            ...classGuards,
            ...decoratorArgumentNames(findDecorator(member, 'UseGuards')),
            ...decoratorArgumentNames(findDecorator(member, 'UseInterceptors')),
            ...classMetadata,
            ...routeMetadata(member, source, metadataDecorators),
          ];

          entries.push({
            id: `endpoint:${method}:${fullPath}`,
            source: position,
            extractionMethod: 'ast',
            certainty: unresolved ? 'low' : 'high',
            method,
            path: fullPath,
            params: paramsOf(fullPath),
            ...(unresolved ? { finalPathResolved: false } : {}),
            handler: position,
            middleware: [...new Set(middleware)].sort(),
            ...(controllerVersioned || findDecorator(member, 'Version') !== undefined
              ? { requestConstrained: true }
              : {}),
            ...(controllerHidden || hidesFromSpec(findDecorator(member, 'ApiExcludeEndpoint'))
              ? { specExcluded: true }
              : {}),
            ...(bodyShape(member, source) === undefined
              ? {}
              : { requestShape: bodyShape(member, source) as ShapeRef }),
            ...(returnShape(member, source) === undefined
              ? {}
              : { responseShape: returnShape(member, source) as ShapeRef }),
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

/** The paths a verb decorator declares: `@Get()`, `@Get(':id')`, `@Get([':a', ':b'])`. */
function routePaths(argument: ts.Expression | undefined): { prefixes: readonly string[]; computed: boolean } {
  if (argument === undefined || ts.isObjectLiteralExpression(argument)) return { prefixes: [''], computed: false };
  return controllerPrefixes(argument);
}

/** Source text of the expression that names a path (the `path` of an options object). */
function pathExpressionText(argument: ts.Expression | undefined, source: ts.SourceFile): string {
  if (argument === undefined) return '';
  const node = ts.isObjectLiteralExpression(argument) ? getProperty(argument, 'path') ?? argument : argument;
  return node.getText(source).replace(/\s+/g, ' ').trim();
}

/**
 * A path segment standing for an expression that could not be evaluated. It
 * cannot be read as a path parameter (`{id}`, `:id`), so nothing matches or
 * counts it as a known URL.
 */
function unresolvedSegment(expression: string): string {
  return `\${${expression}}`;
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
    const type = parameter.type?.getText(source).replace(/\s+/g, ' ');
    if (type === undefined) continue;
    return { name: type, kind: 'typescript' };
  }
  return undefined;
}

/** Types a handler can return that are not a response body shape. */
const NOT_A_SHAPE = new Set(['void', 'any', 'unknown', 'never', 'undefined', 'null', 'string', 'number', 'boolean', 'object', 'Object',
  'Buffer', 'StreamableFile', 'Readable', 'Response', 'Record', 'Map', 'Set', 'Date']);

/**
 * The declared return type of a handler, unwrapped from `Promise<T>` or
 * `Observable<T>`, when it names a type (`AlbumResponseDto`,
 * `AlbumResponseDto[]`). Nest serialises the returned value as the body.
 * Absent when the handler writes the response itself (`@Res()` without
 * `passthrough`), returns a primitive, or declares no return type.
 */
function returnShape(method: ts.MethodDeclaration, source: ts.SourceFile): ShapeRef | undefined {
  let type = method.type;
  if (type === undefined) return undefined;
  for (const parameter of method.parameters) {
    const response = findDecorator(parameter, 'Res') ?? findDecorator(parameter, 'Response');
    if (response === undefined) continue;
    const options = response.arguments[0];
    const passthrough = options !== undefined && ts.isObjectLiteralExpression(options) &&
      getProperty(options, 'passthrough')?.kind === ts.SyntaxKind.TrueKeyword;
    if (!passthrough) return undefined;
  }
  while (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) &&
    (type.typeName.text === 'Promise' || type.typeName.text === 'Observable') && type.typeArguments?.length === 1) {
    type = type.typeArguments[0] as ts.TypeNode;
  }
  const named = ts.isArrayTypeNode(type) ? type.elementType : type;
  if (!ts.isTypeReferenceNode(named) || named.typeArguments !== undefined) return undefined;
  if (ts.isIdentifier(named.typeName) && NOT_A_SHAPE.has(named.typeName.text)) return undefined;
  return { name: type.getText(source).replace(/\s+/g, ' '), kind: 'typescript' };
}

/**
 * True for `@ApiExcludeEndpoint()` / `@ApiExcludeController()`, whose optional
 * argument defaults to `true`; `@ApiExcludeEndpoint(false)` hides nothing.
 */
function hidesFromSpec(decorator: ts.CallExpression | undefined): boolean {
  if (decorator === undefined) return false;
  const [argument] = decorator.arguments;
  return argument === undefined || argument.kind !== ts.SyntaxKind.FalseKeyword;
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

export interface Evaluation {
  readonly files: ReadonlySet<string>;
  readonly aliases: readonly PathAlias[];
  readonly loadModule: (file: string) => Promise<StaticModule | undefined>;
}

export async function staticEvaluation(root: string, files: readonly string[]): Promise<Evaluation> {
  const cache = new Map<string, StaticModule | undefined>();
  return {
    files: new Set(files),
    aliases: await loadPathAliases(root),
    loadModule: async (file) => {
      if (cache.has(file)) return cache.get(file);
      let module: StaticModule | undefined;
      try {
        const source = parseSourceFile(file, await readRepoText(path.join(root, file)));
        module = { file, source, bindings: readModuleBindings(source) };
      } catch {
        module = undefined;
      }
      cache.set(file, module);
      return module;
    },
  };
}

/** A string expression's value when it is completely known, else undefined. */
export async function staticString(module: StaticModule, expression: ts.Expression, evaluation: Evaluation): Promise<string | undefined> {
  const value = await evaluateStaticString({ module, expression, ...evaluation });
  return value.complete ? value.value : undefined;
}

/**
 * Evaluate `@Controller(RouteKey.Asset)`, `@Controller(PREFIX)` or
 * `@Controller({ path: ROUTES.users })`: names that lead, through constants,
 * enums and imports, to a string. immich names its asset and user controllers
 * with an enum; read as computed, their endpoints lost the prefix and 13 read
 * as duplicates of each other.
 */
async function resolveControllerPrefixes(
  file: string,
  evaluation: Evaluation,
): Promise<ReadonlyMap<number, readonly string[]>> {
  const resolved = new Map<number, readonly string[]>();
  const module = await evaluation.loadModule(file);
  if (module === undefined) return resolved;
  const calls: ts.CallExpression[] = [];
  walk(module.source, (node) => {
    if (!ts.isClassDeclaration(node)) return;
    const call = findDecorator(node, 'Controller');
    if (call !== undefined && controllerPrefixes(call.arguments[0]).computed) calls.push(call);
    // `@Get(ROUTES.byId)`: a verb decorator's path can be a constant too.
    for (const member of node.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      for (const name of Object.keys(METHOD_DECORATORS)) {
        const verb = findDecorator(member, name);
        if (verb !== undefined && routePaths(verb.arguments[0]).computed) calls.push(verb);
      }
    }
  });
  for (const call of calls) {
    let argument = call.arguments[0];
    if (argument === undefined) continue;
    if (ts.isObjectLiteralExpression(argument)) argument = getProperty(argument, 'path');
    if (argument === undefined) continue;
    const items = ts.isArrayLiteralExpression(argument) ? [...argument.elements] : [argument];
    const values: string[] = [];
    for (const item of items) {
      const value = await staticString(module, item, evaluation);
      if (value === undefined) break;
      values.push(value);
    }
    if (values.length === items.length && values.length > 0) resolved.set(call.getStart(module.source), [...new Set(values)]);
  }
  return resolved;
}

interface GlobalPrefix {
  readonly file: string;
  readonly line: number;
  /** Undefined when the prefix could not be evaluated. */
  readonly prefix?: string;
  readonly expression: string;
  /** `exclude:` entries: a path, optionally limited to one method. */
  readonly exclude: readonly { readonly path: string; readonly method?: string }[];
  /** True when `exclude:` was given but could not be read in full. */
  readonly excludeUnresolved: boolean;
}

/** `app.setGlobalPrefix('api', { exclude: [...] })`. */
async function readGlobalPrefixes(file: string, contents: string, evaluation: Evaluation): Promise<readonly GlobalPrefix[]> {
  const module = await evaluation.loadModule(file);
  if (module === undefined || !contents.includes('setGlobalPrefix')) return [];
  const calls: ts.CallExpression[] = [];
  walk(module.source, (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'setGlobalPrefix') {
      calls.push(node);
    }
  });
  const found: GlobalPrefix[] = [];
  for (const call of calls) {
    const first = call.arguments[0];
    if (first === undefined) continue;
    const prefix = await staticString(module, first, evaluation);
    const exclude: { path: string; method?: string }[] = [];
    let excludeUnresolved = false;
    const options = call.arguments[1];
    if (options !== undefined) {
      const optionsObject = ts.isObjectLiteralExpression(options) ? options : undefined;
      const excludeExpression = optionsObject === undefined ? undefined : getProperty(optionsObject, 'exclude');
      if (optionsObject === undefined) excludeUnresolved = true;
      if (excludeExpression !== undefined) {
        const list = await arrayInitializer(module, excludeExpression, evaluation);
        if (list === undefined) excludeUnresolved = true;
        for (const element of list?.elements ?? []) {
          if (ts.isObjectLiteralExpression(element)) {
            const pathNode = getProperty(element, 'path');
            const methodNode = getProperty(element, 'method');
            const value = pathNode === undefined ? undefined : await staticString(list!.module, pathNode, evaluation);
            if (value === undefined) {
              excludeUnresolved = true;
              continue;
            }
            const method = methodNode !== undefined && ts.isPropertyAccessExpression(methodNode) ? methodNode.name.text : undefined;
            exclude.push({ path: value, ...(method === undefined || method === 'ALL' ? {} : { method }) });
            continue;
          }
          const value = await staticString(list!.module, element, evaluation);
          if (value === undefined) excludeUnresolved = true;
          else exclude.push({ path: value });
        }
      }
    }
    found.push({
      file,
      line: positionOf(module.source, call, file).line ?? 1,
      ...(prefix === undefined ? {} : { prefix }),
      expression: first.getText(module.source),
      exclude,
      excludeUnresolved,
    });
  }
  return found;
}

/** An array literal, directly or through a constant (immich: `exclude: excludePaths`). */
async function arrayInitializer(
  module: StaticModule,
  expression: ts.Expression,
  evaluation: Evaluation,
  depth = 0,
): Promise<{ module: StaticModule; elements: readonly ts.Expression[] } | undefined> {
  if (depth > 6) return undefined;
  if (ts.isArrayLiteralExpression(expression)) return { module, elements: [...expression.elements] };
  if (!ts.isIdentifier(expression)) return undefined;
  let local: ts.Expression | undefined;
  walk(module.source, (node) => {
    if (local === undefined && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === expression.text && node.initializer !== undefined) {
      local = node.initializer;
    }
  });
  if (local !== undefined) return arrayInitializer(module, local, evaluation, depth + 1);
  const specifier = module.bindings.imports.get(expression.text);
  if (specifier === undefined) return undefined;
  const { resolveSymbolToFile } = await import('../../util/modules.js');
  const target = await resolveSymbolToFile({
    fromFile: module.file,
    symbol: expression.text,
    loadBindings: async (file) => (await evaluation.loadModule(file))?.bindings,
    files: evaluation.files,
    aliases: evaluation.aliases,
  });
  const targetModule = target === undefined ? undefined : await evaluation.loadModule(target.file);
  if (target === undefined || targetModule === undefined) return undefined;
  return arrayInitializer(targetModule, ts.factory.createIdentifier(target.exportedName), evaluation, depth + 1);
}

/** The nearest directory at or above `file` that holds a package.json: the application's root. */
async function packageRoot(root: string, file: string): Promise<string> {
  let dir = path.posix.dirname(file);
  for (;;) {
    try {
      await fs.access(path.join(root, dir, 'package.json'));
      return dir === '.' ? '' : dir;
    } catch {
      if (dir === '.' || dir === '') return '';
      dir = path.posix.dirname(dir);
    }
  }
}

function excluded(entry: EndpointEntry, exclude: GlobalPrefix['exclude']): boolean {
  return exclude.some((item) => {
    if (item.method !== undefined && item.method !== entry.method) return false;
    const pattern = joinPath('', item.path);
    if (!/[*(]/.test(pattern)) return pattern === entry.path;
    const regex = new RegExp(
      `^${pattern.replace(/[.+?^${}|[\]\\]/g, '\\$&').replace(/\(\.\*\)|\*/g, '.*')}$`,
    );
    return regex.test(entry.path);
  });
}

/**
 * `app.setGlobalPrefix('api')` puts every controller route of that application
 * under `/api` (minus `exclude:`). It was never read, so every endpoint of such
 * a Nest app, immich's included, was documented without its first segment.
 * Applied to the endpoints in the package that makes the call.
 */
async function applyGlobalPrefixes(
  root: string,
  entries: readonly EndpointEntry[],
  prefixes: readonly GlobalPrefix[],
  gaps: Gap[],
): Promise<readonly EndpointEntry[]> {
  if (prefixes.length === 0) return entries;
  const scoped: { dir: string; prefix: GlobalPrefix }[] = [];
  for (const prefix of prefixes) {
    scoped.push({ dir: await packageRoot(root, prefix.file), prefix });
    if (prefix.prefix === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'nest-global-prefix-unresolved',
        message:
          `setGlobalPrefix(${prefix.expression}) sets a prefix that could not be evaluated statically, so this ` +
          "application's endpoints are listed without it.",
        source: { file: prefix.file, line: prefix.line },
      });
    } else if (prefix.excludeUnresolved) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'nest-global-prefix-exclude-unresolved',
        message:
          `setGlobalPrefix('${prefix.prefix}') excludes paths that could not all be read, so some endpoints listed ` +
          'under the prefix may be served without it.',
        source: { file: prefix.file, line: prefix.line },
      });
    }
  }
  const output: EndpointEntry[] = [];
  for (const entry of entries) {
    const matches = scoped.filter(({ dir }) => dir === '' || entry.source.file.startsWith(`${dir}/`));
    // Two calls for one application cannot both apply; prefer none over a guess.
    if (matches.length !== 1) {
      output.push(matches.length > 1 ? { ...entry, finalPathResolved: false } : entry);
      continue;
    }
    const { prefix } = matches[0]!;
    if (prefix.prefix === undefined) {
      output.push({ ...entry, finalPathResolved: false });
      continue;
    }
    if (excluded(entry, prefix.exclude)) {
      output.push(entry);
      continue;
    }
    const fullPath = joinPath(prefix.prefix, entry.path);
    output.push({
      ...entry,
      id: `endpoint:${entry.method}:${fullPath}`,
      path: fullPath,
      params: paramsOf(fullPath),
      ...(prefix.excludeUnresolved ? { finalPathResolved: false } : {}),
    });
  }
  return output;
}

/**
 * Which Nest application serves each controller. A package can boot several:
 * immich runs `NestFactory.create(ApiModule)` normally and
 * `NestFactory.create(MaintenanceModule)` in maintenance mode, each with its
 * own controllers on overlapping paths. Read as one application, 11 of its
 * routes looked like competing duplicates. When a package has more than one
 * root, a controller reachable from exactly one of them is labelled with it;
 * one reachable from several, or none, keeps the package-wide scope.
 */
async function applyRootModules(
  root: string,
  files: readonly string[],
  entries: readonly EndpointEntry[],
  controllers: ReadonlyMap<string, string>,
  evaluation: Evaluation,
  /** Guard classes that read route metadata through a Reflector. */
  metadataReaders: ReadonlySet<string> = new Set(),
): Promise<readonly EndpointEntry[]> {
  const modules = new Map<string, { controllers: string[]; imports: string[]; guards: string[] }>();
  const roots: { module: string; file: string; guards: string[] }[] = [];
  for (const file of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(root, file));
    } catch {
      continue;
    }
    const hasModule = contents.includes('@Module');
    const hasFactory = contents.includes('NestFactory.create');
    if (!hasModule && !hasFactory) continue;
    const module = await evaluation.loadModule(file);
    if (module === undefined) continue;
    const pending: Promise<void>[] = [];
    walk(module.source, (node) => {
      if (hasFactory && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'create' && node.expression.expression.getText(module.source) === 'NestFactory') {
        const first = node.arguments[0];
        if (first !== undefined && ts.isIdentifier(first)) {
          // `app.useGlobalGuards(new JwtAuthGuard(reflector))` in the same bootstrap file.
          const guards: string[] = [];
          walk(module.source, (inner) => {
            if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === 'useGlobalGuards') {
              for (const argument of inner.arguments) {
                const target = ts.isNewExpression(argument) ? argument.expression : argument;
                if (ts.isIdentifier(target)) guards.push(target.text);
              }
            }
          });
          roots.push({ module: first.text, file, guards });
        }
      }
      if (!hasModule || !ts.isClassDeclaration(node) || node.name === undefined) return;
      const decorator = findDecorator(node, 'Module');
      const options = decorator?.arguments[0];
      if (options === undefined || !ts.isObjectLiteralExpression(options)) return;
      const name = node.name.text;
      pending.push(
        (async () => {
          modules.set(name, {
            controllers: await classNames(module, getProperty(options, 'controllers'), evaluation),
            imports: await classNames(module, getProperty(options, 'imports'), evaluation),
            guards: await appGuards(module, getProperty(options, 'providers'), evaluation),
          });
        })(),
      );
    });
    await Promise.all(pending);
  }

  const rootsByPackage = new Map<string, string[]>();
  const bootstrapGuards = new Map<string, Set<string>>();
  for (const entry of roots) {
    const dir = await packageRoot(root, entry.file);
    rootsByPackage.set(dir, [...new Set([...(rootsByPackage.get(dir) ?? []), entry.module])]);
    const set = bootstrapGuards.get(entry.module) ?? new Set<string>();
    for (const guard of entry.guards) set.add(guard);
    bootstrapGuards.set(entry.module, set);
  }

  const reachable = (start: string): Set<string> => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const next = stack.pop() as string;
      if (seen.has(next)) continue;
      seen.add(next);
      for (const imported of modules.get(next)?.imports ?? []) stack.push(imported);
    }
    return seen;
  };
  const rootsOfController = new Map<string, Set<string>>();
  /** Global guards of each root application: `APP_GUARD` providers anywhere in it, and useGlobalGuards. */
  const guardsOfRoot = new Map<string, string[]>();
  for (const list of rootsByPackage.values()) {
    for (const rootModule of list) {
      const guards = new Set(bootstrapGuards.get(rootModule) ?? []);
      for (const moduleName of reachable(rootModule)) {
        for (const guard of modules.get(moduleName)?.guards ?? []) guards.add(guard);
        for (const controller of modules.get(moduleName)?.controllers ?? []) {
          const set = rootsOfController.get(controller) ?? new Set<string>();
          set.add(rootModule);
          rootsOfController.set(controller, set);
        }
      }
      guardsOfRoot.set(rootModule, [...guards].sort(compareStrings));
    }
  }
  const multiRoot = new Set([...rootsByPackage.values()].filter((list) => list.length > 1).flat());

  return entries.map((entry) => {
    const controller = controllers.get(endpointKey(entry.source.file, entry.source.line));
    const owners = controller === undefined ? undefined : rootsOfController.get(controller);
    if (owners === undefined || owners.size === 0) return entry;
    // Guards every owning application runs, so a guard is never claimed for an
    // application that does not register it.
    const shared = [...owners]
      .map((owner) => guardsOfRoot.get(owner) ?? [])
      .reduce((common, list) => common.filter((guard) => list.includes(guard)));
    const owner = [...owners][0] as string;
    return {
      ...entry,
      ...(owners.size === 1 && multiRoot.has(owner) ? { application: owner } : {}),
      // Global guards run before the controller's own, so they come first.
      // Labelled, because a global guard often lets a route through on its own
      // metadata (`@Public()`, immich's `@Authenticated({ public: true })`);
      // that it runs does not mean the route requires a login. A guard shown to
      // read route metadata says so, and the route's metadata decorators are
      // listed beside it, so the page never implies more protection than the
      // code proves.
      ...(shared.length === 0 ? {} : {
        middleware: [...new Set([
          ...shared.map((guard) => metadataReaders.has(guard) ? `${guard} (global, reads route metadata)` : `${guard} (global)`),
          ...entry.middleware,
        ])],
      }),
    };
  });
}

/**
 * `{ provide: APP_GUARD, useClass: AuthGuard }` among a module's providers,
 * following spreads of arrays defined elsewhere (immich: `...apiMiddleware`).
 * Nest runs such a guard for every route of the application, which is how
 * immich, and most Nest apps with a `@Public()` opt-out, declare authentication.
 */
async function appGuards(module: StaticModule, expression: ts.Expression | undefined, evaluation: Evaluation): Promise<string[]> {
  if (expression === undefined) return [];
  const list = await arrayInitializer(module, expression, evaluation);
  if (list === undefined) return [];
  const guards: string[] = [];
  for (const element of list.elements) {
    if (ts.isSpreadElement(element)) {
      guards.push(...(await appGuards(list.module, element.expression, evaluation)));
      continue;
    }
    if (!ts.isObjectLiteralExpression(element)) continue;
    const provide = getProperty(element, 'provide');
    const useClass = getProperty(element, 'useClass');
    if (provide !== undefined && ts.isIdentifier(provide) && provide.text === 'APP_GUARD' &&
      useClass !== undefined && ts.isIdentifier(useClass)) {
      guards.push(useClass.text);
    }
  }
  return guards;
}

/** Class names in an array property, following spreads of arrays defined elsewhere. */
async function classNames(module: StaticModule, expression: ts.Expression | undefined, evaluation: Evaluation): Promise<string[]> {
  if (expression === undefined) return [];
  const list = await arrayInitializer(module, expression, evaluation);
  if (list === undefined) return [];
  const names: string[] = [];
  for (const element of list.elements) {
    if (ts.isIdentifier(element)) names.push(element.text);
    else if (ts.isSpreadElement(element)) names.push(...(await classNames(list.module, element.expression, evaluation)));
  }
  return names;
}

/** Longest decorator text shown in the guard column; longer ones are cut with an ellipsis. */
const MAX_METADATA_TEXT = 100;

/**
 * Decorator factories that set route metadata, and guard classes that read it.
 *
 *   export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
 *   export const Authenticated = (options) => applyDecorators(SetMetadata(KEY, options), ...);
 *   class AuthGuard { constructor(private reflector: Reflector) {} ... getAllAndOverride(...) }
 *
 * Only the repository's own definitions are recognised; nothing is executed.
 */
async function scanRouteMetadata(root: string, files: readonly string[]): Promise<{ decorators: Set<string>; readers: Set<string> }> {
  const decorators = new Set<string>();
  const readers = new Set<string>();
  for (const file of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(root, file));
    } catch {
      continue;
    }
    const sets = contents.includes('SetMetadata(');
    const reads = contents.includes('Reflector');
    if (!sets && !reads) continue;
    const source = parseSourceFile(file, contents);
    walk(source, (node) => {
      if (sets && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) && callsSetMetadata(node.initializer)) {
        decorators.add(node.name.text);
      }
      if (sets && ts.isFunctionDeclaration(node) && node.name !== undefined && callsSetMetadata(node)) decorators.add(node.name.text);
      if (reads && ts.isClassDeclaration(node) && node.name !== undefined && readsReflector(node)) readers.add(node.name.text);
    });
  }
  return { decorators, readers };
}

function callsSetMetadata(node: ts.Node): boolean {
  let found = false;
  walk(node, (inner) => {
    if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === 'SetMetadata') found = true;
  });
  return found;
}

/**
 * A class that takes a `Reflector`. Nest injects one for exactly one purpose,
 * reading route metadata, and the read itself is often in a helper outside
 * the class (immich's AuthGuard calls `getAuthenticatedOptions(this.reflector, ...)`).
 */
function readsReflector(node: ts.ClassDeclaration): boolean {
  let typed = false;
  walk(node, (inner) => {
    if (ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && inner.typeName.text === 'Reflector') typed = true;
  });
  return typed;
}

/** `@SetMetadata(...)` and calls of the repository's metadata decorators on a class or method, as written. */
function routeMetadata(node: ts.Node, source: ts.SourceFile, metadataDecorators: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const decorator of ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : []) {
    const call = decorator.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    const name = call.expression.text;
    if (name !== 'SetMetadata' && !metadataDecorators.has(name)) continue;
    const text = `@${call.getText(source).replace(/\s+/g, ' ')}`;
    out.push(text.length > MAX_METADATA_TEXT ? `${text.slice(0, MAX_METADATA_TEXT - 1)}…` : text);
  }
  return out;
}
