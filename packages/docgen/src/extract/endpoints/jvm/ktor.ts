import type { Gap } from '../../../types/core.js';
import type { EndpointEntry, EndpointProtocol, HttpMethod } from '../../../types/entries.js';
import { joinPath } from '../paths.js';
import { endpoint } from './common.js';
import type { ReaderOutput } from './common.js';
import type { Expr, JvmFile, JvmMethod, JvmType, LambdaExpr } from './model.js';
import type { JvmProgram, Scope } from './program.js';
import { annotationArg, exprText, lastName } from './program.js';
import type { CallExpr } from './walk.js';
import { codeSites, lambdaOf, statementExprs, visitExprs } from './walk.js';

/**
 * Ktor routing: `routing { route("/api") { get("/x") { } } }`.
 *
 * Routes are often split into `fun Route.orders()` extension functions called
 * from the routing block; those calls are followed so each route carries its
 * full prefix and the `authenticate(...)` blocks around it. An extension
 * function never reached from a routing block is still read, with its paths
 * marked unresolved and a gap. Type-safe routes (`get<Articles> { }`) take
 * their path from the `@Resource` class, including enclosing resources.
 */

const VERBS: ReadonlyMap<string, HttpMethod> = new Map([
  ['get', 'GET'],
  ['post', 'POST'],
  ['put', 'PUT'],
  ['delete', 'DELETE'],
  ['patch', 'PATCH'],
  ['head', 'HEAD'],
  ['options', 'OPTIONS'],
  ['sse', 'GET'],
]);

const SOCKETS: ReadonlySet<string> = new Set(['webSocket', 'webSocketRaw']);

/** Route-builder calls that serve no endpoint and wrap nothing worth labelling. */
const NEUTRAL: ReadonlySet<string> = new Set([
  'install', 'staticResources', 'staticFiles', 'staticZip', 'static', 'resources', 'files', 'default', 'defaultResource',
  'singlePageApplication', 'intercept', 'apply', 'also', 'let', 'run', 'with', 'handle', 'trace', 'swaggerUI', 'openAPI',
]);

const SCOPE_FUNCTIONS: ReadonlySet<string> = new Set(['apply', 'also', 'let', 'run', 'with']);

const HTTP_METHOD_NAMES: ReadonlyMap<string, HttpMethod> = new Map([
  ['Get', 'GET'], ['Post', 'POST'], ['Put', 'PUT'], ['Delete', 'DELETE'], ['Patch', 'PATCH'], ['Head', 'HEAD'], ['Options', 'OPTIONS'],
]);

interface RouteFunction {
  readonly file: JvmFile;
  readonly method: JvmMethod;
  readonly key: string;
}

interface Context {
  readonly program: JvmProgram;
  readonly file: JvmFile;
  readonly scope: Scope;
  readonly prefix: string;
  readonly middleware: readonly string[];
  readonly expanding: ReadonlySet<string>;
  readonly mounted: boolean;
}

interface State {
  readonly entries: EndpointEntry[];
  readonly gaps: Gap[];
  readonly reached: Set<string>;
  readonly functions: readonly RouteFunction[];
}

export function readKtor(program: JvmProgram): ReaderOutput {
  const functions: RouteFunction[] = [];
  for (const file of program.files) {
    if (file.language !== 'kotlin') continue;
    for (const method of file.functions) {
      if ((method.receiver === 'Route' || method.receiver === 'Routing') && method.body !== undefined) {
        functions.push({ file, method, key: `${file.file}#${method.name}#${method.line}` });
      }
    }
  }
  const state: State = { entries: [], gaps: [], reached: new Set(), functions };

  for (const site of codeSites(program.files.filter((file) => file.language === 'kotlin'))) {
    if (site.method?.receiver === 'Route' || site.method?.receiver === 'Routing') continue;
    visitExprs(statementExprs(site.body), (expr) => {
      if (expr.kind !== 'call' || expr.name !== 'routing' && !(expr.name === 'install' && isRoutingPlugin(expr))) return false;
      const lambda = lambdaOf(expr);
      if (lambda === undefined) return false;
      readBlock(
        { program, file: site.file, scope: { file: site.file, ...(site.type === undefined ? {} : { type: site.type }) }, prefix: '', middleware: [], expanding: new Set(), mounted: true },
        state,
        lambda,
      );
      return true;
    });
  }

  for (const fn of functions) {
    if (state.reached.has(fn.key)) continue;
    const before = state.entries.length;
    readBlockStatements(
      { program, file: fn.file, scope: { file: fn.file }, prefix: '', middleware: [], expanding: new Set([fn.key]), mounted: false },
      state,
      fn.method.body ?? [],
    );
    if (state.entries.length > before) {
      state.gaps.push({
        extractor: 'endpoints',
        kind: 'ktor-route-function-not-mounted',
        message:
          `'Route.${fn.method.name}()' declares routes but is not called from any routing block docgen read, so the prefix ` +
          'and authentication it is mounted under are unknown. Its routes are listed with their own paths, marked unresolved.',
        source: { file: fn.file.file, line: fn.method.line },
      });
    }
  }
  return { entries: state.entries, gaps: state.gaps };
}

function isRoutingPlugin(call: CallExpr): boolean {
  const first = call.args[0]?.value;
  return first !== undefined && first.kind === 'name' && first.path[0] === 'Routing';
}

function readBlock(context: Context, state: State, lambda: LambdaExpr): void {
  readBlockStatements(context, state, lambda.body);
}

function readBlockStatements(context: Context, state: State, body: LambdaExpr['body']): void {
  for (const expr of statementExprs(body)) {
    if (expr.kind === 'call') readCall(context, state, expr);
  }
}

function readCall(context: Context, state: State, call: CallExpr): void {
  if (call.target !== undefined && lastName(call.target) !== 'this') return;
  const verb = VERBS.get(call.name);
  // `delete(dao, hash)` with no block calls a repository's own
  // `fun Route.delete(dao: Dao, hash: ...)`, not Ktor's verb.
  const ownFunction = call.lambda === undefined && lambdaOf(call) === undefined && state.functions.some((fn) => fn.method.name === call.name && fn.method.params.length === call.args.length);
  if (verb !== undefined && !ownFunction) {
    readRoute(context, state, call, verb);
    return;
  }
  if (SOCKETS.has(call.name)) {
    readRoute(context, state, call, 'WS', 'websocket');
    return;
  }
  if (call.name === 'route') {
    readNestedRoute(context, state, call);
    return;
  }
  if (call.name === 'resource' && call.typeArgs !== undefined && call.typeArgs.length > 0) {
    readResourceScope(context, state, call, call.typeArgs[0] as string);
    return;
  }
  if (call.name === 'authenticate') {
    const lambda = lambdaOf(call);
    if (lambda === undefined) return;
    const names = call.args.filter((arg) => arg.name === undefined).map((arg) => context.program.evalString(arg.value, context.scope) ?? exprText(arg.value));
    const optional = call.args.some((arg) => arg.name === 'optional' && arg.value.kind === 'name' && arg.value.path[0] === 'true');
    const parts = [...names, ...(optional ? ['optional'] : [])];
    const label = parts.length === 0 ? 'authenticate' : `authenticate(${parts.join(', ')})`;
    readBlock({ ...context, middleware: [...context.middleware, label] }, state, lambda);
    return;
  }
  const lambda = lambdaOf(call);
  if (lambda === undefined) {
    readExtensionCall(context, state, call);
    return;
  }
  if (NEUTRAL.has(call.name) && !SCOPE_FUNCTIONS.has(call.name)) return;
  // A route-scoped plugin or a custom wrapper (`rateLimit(...) { }`,
  // `withRole("admin") { }`): its routes run behind it, so it is listed.
  const label = SCOPE_FUNCTIONS.has(call.name) ? undefined : call.args.length === 0 ? call.name : `${call.name}(${call.args.map((arg) => exprText(arg.value)).join(', ')})`;
  readBlock(label === undefined ? context : { ...context, middleware: [...context.middleware, label] }, state, lambda);
}

function readNestedRoute(context: Context, state: State, call: CallExpr): void {
  const lambda = lambdaOf(call);
  const pathArg = call.args.find((arg) => arg.name === undefined || arg.name === 'path');
  const routePath = pathArg === undefined ? undefined : context.program.evalString(pathArg.value, context.scope);
  if (routePath === undefined) {
    unresolved(context, state, call, pathArg === undefined ? 'route(...)' : `the path '${exprText(pathArg.value)}'`);
    return;
  }
  const methodArg = call.args.find((arg, index) => index > 0 && arg.value.kind === 'name' && arg.value.path[0] === 'HttpMethod');
  if (methodArg !== undefined) {
    const method = HTTP_METHOD_NAMES.get(lastName(methodArg.value) ?? '');
    if (method === undefined) {
      unresolved(context, state, call, `the method '${exprText(methodArg.value)}'`);
      return;
    }
    add(context, state, method, joinPath(context.prefix, routePath), call.line);
    return;
  }
  if (lambda !== undefined) readBlock({ ...context, prefix: joinPath(context.prefix, routePath) }, state, lambda);
}

/** `resource<Login> { post { } }`: the block's routes are served at the resource class's path. */
function readResourceScope(context: Context, state: State, call: CallExpr, written: string): void {
  const lambda = lambdaOf(call);
  if (lambda === undefined) return;
  const resourcePath = typedResourcePath(context.program, written, context.scope);
  if (resourcePath === undefined) {
    unresolved(context, state, call, `the type-safe resource '${written}'`);
    return;
  }
  readBlock({ ...context, prefix: joinPath(context.prefix, resourcePath) }, state, lambda);
}

function readRoute(context: Context, state: State, call: CallExpr, method: HttpMethod, protocol?: EndpointProtocol): void {
  if (call.typeArgs !== undefined && call.typeArgs.length > 0) {
    const resourcePath = typedResourcePath(context.program, call.typeArgs[0] as string, context.scope);
    if (resourcePath === undefined) {
      unresolved(context, state, call, `the type-safe resource '${call.typeArgs[0] as string}'`);
      return;
    }
    add(context, state, method, joinPath(context.prefix, resourcePath), call.line, protocol);
    return;
  }
  const pathArg = call.args.find((arg) => (arg.name === undefined || arg.name === 'path') && arg.value.kind !== 'lambda');
  if (pathArg === undefined) {
    add(context, state, method, context.prefix === '' ? '/' : context.prefix, call.line, protocol);
    return;
  }
  const routePath = context.program.evalString(pathArg.value, context.scope);
  if (routePath === undefined) {
    unresolved(context, state, call, `the path '${exprText(pathArg.value)}'`);
    return;
  }
  add(context, state, method, joinPath(context.prefix, routePath), call.line, protocol);
}

/** `orders()` inside a routing block: a `fun Route.orders()` declared in the repository. */
function readExtensionCall(context: Context, state: State, call: CallExpr): void {
  const candidates = state.functions.filter((fn) => fn.method.name === call.name);
  if (candidates.length === 0) return;
  const chosen =
    candidates.find((fn) => fn.file === context.file) ??
    candidates.find((fn) => fn.file.packageName === context.file.packageName) ??
    candidates.find((fn) => context.file.imports.some((entry) => entry.path === `${fn.file.packageName ?? ''}.${fn.method.name}` || (entry.wildcard && entry.path === fn.file.packageName))) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (chosen === undefined) {
    unresolved(context, state, call, `the route function '${call.name}()', declared more than once`);
    return;
  }
  if (context.expanding.has(chosen.key)) return;
  if (context.mounted) state.reached.add(chosen.key);
  readBlockStatements(
    { ...context, file: chosen.file, scope: { file: chosen.file }, expanding: new Set([...context.expanding, chosen.key]) },
    state,
    chosen.method.body ?? [],
  );
}

/** The path of a `@Resource` class, joined with the `@Resource` classes that enclose it. */
function typedResourcePath(program: JvmProgram, written: string, scope: Scope): string | undefined {
  const name = written.replace(/<.*$/s, '').trim();
  const simple = name.split('.').pop() as string;
  const ref = name === simple
    ? program.resolveType(simple, scope)
    : (() => {
        const candidates = program.typesNamed(simple).filter((candidate) => candidate.type.nestedName === name || candidate.type.nestedName.endsWith(`.${name}`));
        return candidates.length === 1 ? candidates[0] : candidates.find((candidate) => candidate.file === scope.file);
      })();
  if (ref === undefined) return undefined;
  const segments = ref.type.nestedName.split('.');
  let result = '';
  for (let length = 1; length <= segments.length; length += 1) {
    const type: JvmType | undefined = ref.file.types.find((candidate) => candidate.nestedName === segments.slice(0, length).join('.'));
    const annotation = type?.annotations.find((candidate) => candidate.name === 'Resource');
    if (annotation === undefined) {
      if (length === segments.length) return undefined;
      continue;
    }
    const value = program.evalString(annotationArg(annotation, 'value', 'path'), { file: ref.file, ...(type === undefined ? {} : { type }) });
    if (value === undefined) return undefined;
    result = joinPath(result, value);
  }
  return result;
}

/** `{id}`, `{id?}`, `{param...}`; the anonymous tailcard `{...}` has no name. */
export function ktorParams(routePath: string): readonly string[] {
  return [...routePath.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)(?:\?|\.\.\.)?\}/g)].map((match) => match[1] as string);
}

function add(context: Context, state: State, method: HttpMethod, routePath: string, line: number, protocol?: EndpointProtocol): void {
  state.entries.push(
    endpoint({
      method,
      path: routePath,
      file: context.file.file,
      line,
      middleware: context.middleware,
      params: ktorParams(routePath),
      ...(protocol === undefined ? {} : { protocol }),
      ...(context.mounted ? {} : { finalPathResolved: false }),
    }),
  );
}

function unresolved(context: Context, state: State, call: CallExpr, what: string): void {
  state.gaps.push({
    extractor: 'endpoints',
    kind: 'ktor-route-unresolved',
    message: `A Ktor route uses ${what}, which docgen could not evaluate, so the route(s) it declares are not documented.`,
    source: { file: context.file.file, line: call.line },
  });
}

export type { Expr };
