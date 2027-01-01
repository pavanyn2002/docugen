import fg from '../../util/glob.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointAccess, EndpointDependency, EndpointEntry, HttpMethod } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { FastApiDependencies } from './fastapi-dependencies.js';
import type { DeclaredDependency, HandlerDependencies } from './fastapi-dependencies.js';
import { joinPath } from './paths.js';
import {
  evaluatePythonString,
  firstArgument,
  keywordArgument,
  lineOf,
  moduleStringConstants,
  PYTHON_METHOD,
  pythonParams,
  readPythonImports,
  resolvePythonModule,
  stripPythonComments,
} from './python.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * FastAPI endpoints.
 *
 * The declaration itself is easy — a decorator with a literal path. The hard
 * part is the same one Express has: a router declares `/items` and something
 * else mounts it with `include_router(router, prefix="/api/v1")`, so a reader
 * of the router file alone sees the wrong URL. Both prefixes have to be
 * followed across modules or every endpoint is documented at the wrong path,
 * which is worse than not documenting it at all.
 */

const HTTP_METHODS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
]);

export interface FastApiResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: FastApiResult = { found: false, entries: [], gaps: [] };

/** One `dependencies=` argument as written, and where. */
interface DependencyList {
  readonly expression: string;
  readonly file: string;
  readonly line: number;
  /** Read from a router class, whose constructor may also pass on its caller's list. */
  readonly inherited?: boolean;
}

interface Registration {
  readonly variable: string;
  readonly method: HttpMethod;
  readonly routePath: string;
  readonly line: number;
  readonly handler?: string;
  /** `dependencies=[Depends(x)]` on the decorator. */
  readonly guards?: readonly DependencyList[];
  /** The handler as named by `add_api_route` or a call-style registration; a decorated one follows its decorator. */
  readonly handlerExpression?: string;
  /** `router.get("/x")(handler)`: only trusted on a router declared in the file. */
  readonly callStyle?: boolean;
  /** The handler also carries an API-version decorator such as Polar's `@version(starting_from=...)`. */
  readonly versionGated?: boolean;
  /** `include_in_schema=False`: served, but hidden from the generated OpenAPI document. */
  readonly hidden?: boolean;
}

/** `include_in_schema=False` among a call's keyword arguments. */
function hiddenFromSchema(argumentText: string): boolean {
  return /(?:^|[,(\s])include_in_schema\s*=\s*False\b/.test(argumentText);
}

interface RouterDecl {
  /** '' for a FastAPI app, or the router's own `prefix=` argument. */
  readonly ownPrefix: string;
  /** The `prefix=` expression when it could not be evaluated; `ownPrefix` is then ''. */
  readonly ownPrefixUnresolved?: string;
  readonly line?: number;
  /** `dependencies=[Depends(x)]` given to the router, or by its class's constructor. */
  readonly guards?: readonly DependencyList[];
  readonly isApp: boolean;
  /**
   * The class instantiated, when it is neither `FastAPI` nor `APIRouter` and so
   * has to be shown to be an APIRouter before the router is believed:
   * `BackofficeRouter` in `router = BackofficeRouter()`.
   */
  readonly customClass?: string;
  /** `get_api_router_class(Route)()`: `customClass` is a factory, not a class. */
  readonly fromFactory?: boolean;
}

interface Include {
  /** The router the call was made on: `app` in `app.include_router(...)`. */
  readonly receiver: string;
  /** Expression passed to include_router, e.g. `router` or `items.router`. */
  readonly target: string;
  readonly prefix: string;
  /** The `prefix=` expression when it could not be evaluated; `prefix` is then ''. */
  readonly prefixUnresolved?: string;
  /** `include_router(r, dependencies=[Depends(x)])`: applies to everything `r` serves. */
  readonly guards?: readonly DependencyList[];
  /** `app.mount("/api", api_app)`: a whole application, which runs none of the dependencies of the one it is mounted on. */
  readonly mounted?: true;
  readonly line: number;
}

interface FileAnalysis {
  readonly file: string;
  readonly routers: ReadonlyMap<string, RouterDecl>;
  readonly registrations: readonly Registration[];
  readonly includes: readonly Include[];
  readonly imports: ReadonlyMap<string, string>;
  /** Route paths that could not be evaluated, reported rather than dropped. */
  readonly unresolvedPaths: readonly { readonly variable: string; readonly expression: string; readonly line: number }[];
  /** `api_route` / `add_api_route` whose `methods=` could not be evaluated. */
  readonly unresolvedMethods: readonly { readonly variable: string; readonly expression: string; readonly line: number }[];
}

/**
 * The HTTP methods a route declaration serves. A verb decorator names one;
 * `api_route(...)` and `add_api_route(...)` take `methods=[...]` and default to
 * GET, as FastAPI does. `undefined` means `methods=` is given but is not a
 * literal list of strings, which the caller reports.
 */
function routeMethods(verb: string, argumentText: string): readonly HttpMethod[] | undefined {
  if (HTTP_METHODS.has(verb)) return [verb.toUpperCase() as HttpMethod];
  if (WEBSOCKET_DECORATORS.has(verb)) return ['WS'];
  const expression = keywordArgument(`(${argumentText}`, 'methods');
  if (expression === undefined) return ['GET'];
  const list = /^[[(]([^\])]*)[\])]$/s.exec(expression.trim());
  if (list === null) return undefined;
  const methods: HttpMethod[] = [];
  for (const element of topLevelElements(list[1] as string)) {
    const literal = /^(["'])([A-Za-z]+)\1$/.exec(element.trim());
    if (literal === null || !HTTP_METHODS.has((literal[2] as string).toLowerCase())) return undefined;
    methods.push((literal[2] as string).toUpperCase() as HttpMethod);
  }
  return methods.length === 0 ? undefined : [...new Set(methods)];
}

/** Route declarations that are not a single HTTP verb. */
const MULTI_METHOD_DECORATORS = new Set(['api_route']);

/**
 * `@router.websocket("/ws")` (and Starlette's `websocket_route`) declares a
 * WebSocket endpoint. It is mounted, prefixed and guarded exactly like an
 * HTTP route, so it goes through the same include machinery, as method `WS`.
 */
const WEBSOCKET_DECORATORS = new Set(['websocket', 'websocket_route']);

/**
 * `X = APIRouter(prefix="/items")` / `X = FastAPI()` / `X = BackofficeRouter()`,
 * or `X = factory(...)()`. Only the opening bracket is matched; the arguments
 * are read to their balancing bracket, since they hold calls of their own.
 */
const ROUTER_DECL = /^[ \t]*(\w+)[ \t]*(?::[^=\n]+)?=[ \t]*((?:\w+\.)*(\w+))[ \t]*\(/gm;

/** A class name that reads as a router: `APIRouter`, `BackofficeRouter`. */
const ROUTER_CLASS_NAME = /^\w+Router$/;

/** `@router.get("/x", ...)` — the decorator that declares a route. */
const DECORATOR = /^[ \t]*@(\w+)\.(\w+)[ \t]*\(/gm;

/** `router.add_api_route("/x", handler, methods=[...])`. */
const ADD_API_ROUTE = /^[ \t]*(\w+)\.add_api_(websocket_)?route[ \t]*\(/gm;

/** `router.get("/x")(handler)` — the decorator applied by hand. */
const CALL_ROUTE = /^[ \t]*(\w+)\.(\w+)[ \t]*\(/gm;

/**
 * A decorator that picks the handler by the requested API version: Polar's
 * `@version(starting_from=V2027_01)` (server/polar/kit/versioning.py), which a
 * `VersionedAPIRoute` matches against the `Polar-Version` header. Read by its
 * last name segment: `version`, `api_version`, `versioned`, or anything ending
 * in `version`.
 */
const VERSION_DECORATOR = /^(?:\w*version|versioned)$/i;

/**
 * Names of the decorators stacked on the handler around the route decorator at
 * `start`: the ones above it, and the ones between its closing bracket `end`
 * and the `def` at `defStart`.
 */
function stackedDecorators(contents: string, start: number, end: number, defStart: number): readonly string[] {
  const names: string[] = [];
  for (const below of contents.slice(end, defStart).matchAll(/^[ \t]*@([\w.]+)/gm)) names.push(below[1] as string);
  // Above: walk back over decorator lines and their bracketed continuations,
  // stopping at a blank line or the end of whatever statement precedes them.
  const lines = contents.slice(0, start).split('\n');
  lines.pop();
  const indent = /^[ \t]*/.exec(contents.slice(contents.lastIndexOf('\n', start - 1) + 1))?.[0].length ?? 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] as string;
    if (line.trim() === '') break;
    const own = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    const above = /^[ \t]*@([\w.]+)/.exec(line);
    if (above !== null && own === indent) names.push(above[1] as string);
    else if (own <= indent && !/^[ \t]*[)\]]/.test(line)) break;
  }
  return names;
}

const FASTAPI_IMPORT = /\bfrom\s+fastapi\b|\bimport\s+fastapi\b/;

/** Index just past the bracket that closes the one opening at `open - 1`. */
function closeOf(text: string, open: number): number | undefined {
  let depth = 1;
  let quote: string | undefined;
  for (let cursor = open; cursor < text.length; cursor += 1) {
    const char = text[cursor] as string;
    if (quote !== undefined) {
      if (char === '\\') cursor += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return cursor + 1;
    }
  }
  return undefined;
}

/** `app.include_router(items.router, prefix="/api")`. */
const INCLUDE = /(\w+)\.include_router\s*\(\s*([\w.]+)/gm;

/** `app.mount("/api", api_app)`, `app.mount("/api", app=api_app)`. */
const MOUNT = /^[ \t]*(\w+)\.mount[ \t]*\(/gm;

/**
 * What an include's target stands for. `include_router(router)` inside
 * `for router in API_ROUTERS:` includes every element of a list written in the
 * same file; anything else is the target itself.
 */
function includeTargets(contents: string, at: number, target: string): readonly string[] {
  if (target.includes('.')) return [target];
  const lines = contents.slice(0, at).split('\n');
  let indent = /^[ \t]*/.exec(contents.slice(contents.lastIndexOf('\n', at - 1) + 1))?.[0].length ?? 0;
  for (let index = lines.length - 2; index >= 0 && indent > 0; index -= 1) {
    const line = lines[index] as string;
    const own = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    if (line.trim() === '' || own >= indent) continue;
    indent = own;
    const loop = /^[ \t]*(?:async[ \t]+)?for[ \t]+(\w+)[ \t]+in[ \t]+(.+?)[ \t]*:[ \t]*$/.exec(line);
    if (loop?.[1] !== target) continue;
    return listElements(contents, loop[2] as string) ?? [target];
  }
  return [target];
}

/** The elements of `(a.router, b.router)`, or of the module-level list or tuple a name is assigned once. */
function listElements(contents: string, expression: string): readonly string[] | undefined {
  let text = expression.trim();
  if (/^\w+$/.test(text)) {
    const assigned = [...contents.matchAll(new RegExp(`^${text}[ \\t]*(?::[^=\\n]+)?=[ \\t]*[[(]`, 'gm'))];
    const only = assigned[0];
    if (only === undefined || assigned.length > 1 || new RegExp(`\\b${text}(?:\\.\\w+\\(|[ \\t]*\\+=)`).test(contents)) return undefined;
    const open = only.index + only[0].length;
    const close = closeOf(contents, open);
    if (close === undefined) return undefined;
    text = contents.slice(open - 1, close);
  }
  if (!/^[[(][\s\S]*[\])]$/.test(text)) return undefined;
  const elements = topLevelElements(text.slice(1, -1)).map((element) => element.trim()).filter((element) => element !== '');
  return elements.length === 0 ? undefined : elements;
}

/** The application a name holds: `api_app` itself, or the one the factory it was assigned from returns. */
function applicationNamed(contents: string, name: string, routers: ReadonlyMap<string, RouterDecl>): string {
  if (name.includes('.') || routers.has(name)) return name;
  const factory = new RegExp(`^[ \\t]*${name}[ \\t]*(?::[^=\\n]+)?=[ \\t]*(\\w+)[ \\t]*\\(`, 'm').exec(contents)?.[1];
  const header = factory === undefined ? null : new RegExp(`^def[ \\t]+${factory}\\b`, 'm').exec(contents);
  if (header === null) return name;
  const body = contents.slice(header.index + header[0].length);
  const returned = /^[ \t]+return[ \t]+(\w+)[ \t]*$/m.exec(body.slice(0, /\n(?=(?:def|class|async def|@)\b)/.exec(body)?.index ?? body.length))?.[1];
  return returned !== undefined && routers.get(returned)?.isApp === true ? returned : name;
}

/**
 * `prefix=...` inside a call's argument text, evaluated: a literal, a module
 * constant (`prefix=user_prefix`), an f-string over constants
 * (`prefix=f"{base_prefix}/categories"`) or a concatenation. Mealie builds its
 * prefixes these ways; reading only literals dropped them without a word, and
 * 37 of its 292 endpoints were documented at the wrong path.
 */
function prefixArg(
  argumentText: string,
  constants: ReadonlyMap<string, string>,
): { value: string; unresolved?: string } {
  const expression = keywordArgument(argumentText, 'prefix');
  if (expression === undefined || expression === '') return { value: '' };
  const value = evaluatePythonString(expression, constants);
  return value === undefined ? { value: '', unresolved: expression } : { value };
}

/**
 * The `dependencies=` arguments in a call's argument text or a class body.
 * These are the dependencies FastAPI runs for their effect, which is how a
 * router or route usually declares its authentication: Mealie's
 * `UserAPIRouter` passes `dependencies=[Depends(get_current_user)]`. What each
 * one is for is read from its code (fastapi-dependencies.ts).
 */
function dependencyLists(argumentText: string, file: string, line: number | ((offset: number) => number), inherited = false): readonly DependencyList[] {
  const lists: DependencyList[] = [];
  for (const match of argumentText.matchAll(/(?:^|[,(\s])dependencies\s*=(?!=)\s*/g)) {
    const start = (match.index ?? 0) + match[0].length;
    const expression = firstArgument(argumentText.slice(start)).trim();
    if (expression === '' || expression === 'None' || expression === '[]') continue;
    lists.push({ expression, file, line: typeof line === 'number' ? line : line(start), ...(inherited ? { inherited } : {}) });
  }
  return lists;
}

/** The comma-separated elements of a list's inside, brackets and strings respected. */
function topLevelElements(inside: string): readonly string[] {
  const elements: string[] = [];
  let rest = inside;
  while (rest.trim() !== '') {
    const element = firstArgument(rest);
    if (element !== '') elements.push(element);
    const next = rest.indexOf(element) + element.length;
    const comma = rest.indexOf(',', next);
    if (comma === -1) break;
    rest = rest.slice(comma + 1);
  }
  return elements;
}

export function analyseFastApiFile(file: string, rawContents: string, settings: ReadonlyMap<string, string> = new Map()): FileAnalysis {
  const contents = stripPythonComments(rawContents);
  const constants = new Map([...settings, ...moduleStringConstants(contents)]);
  const unresolvedPaths: { variable: string; expression: string; line: number }[] = [];
  const unresolvedMethods: { variable: string; expression: string; line: number }[] = [];

  const routers = new Map<string, RouterDecl>();
  ROUTER_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ROUTER_DECL.exec(contents)) !== null) {
    const variable = match[1] as string;
    const callee = match[2] as string;
    const kind = match[3] as string;
    const argsStart = match.index + match[0].length;
    const argsEnd = closeOf(contents, argsStart);
    if (argsEnd === undefined) continue;
    let argumentText = contents.slice(argsStart, argsEnd - 1);

    // `get_api_router_class(Route)()`: a factory returning a router class,
    // instantiated on the spot (Polar's checkout-link app).
    const second = /^[ \t]*\(/.exec(contents.slice(argsEnd));
    if (second !== null) {
      const secondStart = argsEnd + second[0].length;
      const secondEnd = closeOf(contents, secondStart);
      if (secondEnd === undefined) continue;
      argumentText = contents.slice(secondStart, secondEnd - 1);
      const prefix = prefixArg(argumentText, constants);
      const guards = dependencyLists(argumentText, file, lineOf(contents, match.index));
      routers.set(variable, {
        ownPrefix: prefix.value,
        ...(prefix.unresolved === undefined ? {} : { ownPrefixUnresolved: prefix.unresolved }),
        ...(guards.length === 0 ? {} : { guards }),
        line: lineOf(contents, match.index),
        isApp: false,
        customClass: callee,
        fromFactory: true,
      });
      continue;
    }

    if (kind === 'FastAPI') {
      const guards = dependencyLists(argumentText, file, lineOf(contents, match.index));
      routers.set(variable, { ownPrefix: '', isApp: true, ...(guards.length === 0 ? {} : { guards }) });
    } else if (ROUTER_CLASS_NAME.test(kind)) {
      // Every router kind serves its own `prefix=`; a custom subclass is
      // still an APIRouter and takes the same arguments.
      const prefix = prefixArg(argumentText, constants);
      const guards = dependencyLists(argumentText, file, lineOf(contents, match.index));
      routers.set(variable, {
        ownPrefix: prefix.value,
        ...(prefix.unresolved === undefined ? {} : { ownPrefixUnresolved: prefix.unresolved }),
        ...(guards.length === 0 ? {} : { guards }),
        line: lineOf(contents, match.index),
        isApp: false,
        ...(kind === 'APIRouter' ? {} : { customClass: callee }),
      });
    }
  }

  const registrations: Registration[] = [];
  DECORATOR.lastIndex = 0;
  while ((match = DECORATOR.exec(contents)) !== null) {
    const variable = match[1] as string;
    const verb = (match[2] as string).toLowerCase();
    if (!HTTP_METHODS.has(verb) && !MULTI_METHOD_DECORATORS.has(verb) && !WEBSOCKET_DECORATORS.has(verb)) continue;

    const line = lineOf(contents, match.index);
    const argsStart = match.index + match[0].length;
    const argsEnd = closeOf(contents, argsStart);
    if (argsEnd === undefined) continue;
    const argumentText = contents.slice(argsStart, argsEnd - 1);
    const methods = routeMethods(verb, argumentText);
    if (methods === undefined) {
      unresolvedMethods.push({ variable, expression: keywordArgument(`(${argumentText}`, 'methods') ?? '', line });
      continue;
    }
    const positional = firstArgument(argumentText);
    const pathExpression = /^\w+\s*=/.test(positional) ? (keywordArgument(`(${argumentText}`, 'path') ?? '') : positional;
    const routePath = evaluatePythonString(pathExpression, constants);
    if (routePath === undefined) {
      // `@router.get(SOME_PATH)` that cannot be evaluated is reported, not
      // dropped. `@cache.get(key)` on something that is not a router is not
      // a route at all, which the router check below sorts out.
      if (pathExpression !== '') unresolvedPaths.push({ variable, expression: pathExpression, line });
      continue;
    }
    // The decorated function is the handler; it is the next def after this.
    const after = contents.slice(match.index);
    const handler = /^\s*(?:async[ \t]+)?def[ \t]+(\w+)/m.exec(after.replace(/^[^\n]*\n/, ''));
    const guards = dependencyLists(`(${argumentText}`, file, line);
    const definition = /(?:async[ \t]+)?def[ \t]+\w+[ \t]*\(/.exec(contents.slice(argsEnd));
    const versionGated =
      definition !== null &&
      stackedDecorators(contents, match.index, argsEnd, argsEnd + definition.index).some((name) =>
        VERSION_DECORATOR.test(name.split('.').pop() ?? ''),
      );

    for (const method of methods) registrations.push({
      variable,
      method,
      routePath,
      ...(guards.length === 0 ? {} : { guards }),
      line,
      ...(handler?.[1] === undefined ? {} : { handler: handler[1] }),
      ...(versionGated ? { versionGated: true } : {}),
      ...(hiddenFromSchema(argumentText) ? { hidden: true } : {}),
    });
  }

  // `app.get("/robots.txt", include_in_schema=False)(robots_txt)` registers the
  // route exactly as the decorator would (Polar's checkout-link app). Only read
  // on a router declared in this file: `cache.get("key")(arg)` is not a route.
  CALL_ROUTE.lastIndex = 0;
  while ((match = CALL_ROUTE.exec(contents)) !== null) {
    const variable = match[1] as string;
    const verb = (match[2] as string).toLowerCase();
    if (!HTTP_METHODS.has(verb) || !routers.has(variable)) continue;
    const argsStart = match.index + match[0].length;
    const routePath = /^\s*(["'])([^"']*)\1/.exec(contents.slice(argsStart));
    const argsEnd = closeOf(contents, argsStart);
    if (routePath === null || argsEnd === undefined) continue;
    const applied = /^[ \t]*\(\s*([\w.]+)\s*\)/.exec(contents.slice(argsEnd));
    if (applied === null) continue;
    const guards = dependencyLists(`(${contents.slice(argsStart, argsEnd - 1)}`, file, lineOf(contents, match.index));
    registrations.push({
      variable,
      method: verb.toUpperCase() as HttpMethod,
      routePath: routePath[2] as string,
      line: lineOf(contents, match.index),
      handler: applied[1] as string,
      handlerExpression: applied[1] as string,
      callStyle: true,
      ...(guards.length === 0 ? {} : { guards }),
      ...(hiddenFromSchema(contents.slice(argsStart, argsEnd - 1)) ? { hidden: true } : {}),
    });
  }

  // `router.add_api_route("/path", handler, methods=["PUT"])` registers a route
  // without a decorator. It was skipped without a trace.
  ADD_API_ROUTE.lastIndex = 0;
  while ((match = ADD_API_ROUTE.exec(contents)) !== null) {
    const variable = match[1] as string;
    const line = lineOf(contents, match.index);
    const argsStart = match.index + match[0].length;
    const argsEnd = closeOf(contents, argsStart);
    if (argsEnd === undefined) continue;
    const argumentText = contents.slice(argsStart, argsEnd - 1);
    const positional = firstArgument(argumentText);
    const pathExpression = /^\w+\s*=/.test(positional) ? (keywordArgument(`(${argumentText}`, 'path') ?? '') : positional;
    const routePath = evaluatePythonString(pathExpression, constants);
    if (routePath === undefined) {
      if (pathExpression !== '') unresolvedPaths.push({ variable, expression: pathExpression, line });
      continue;
    }
    const methods = routeMethods(match[2] === undefined ? 'api_route' : 'websocket', argumentText);
    if (methods === undefined) {
      unresolvedMethods.push({ variable, expression: keywordArgument(`(${argumentText}`, 'methods') ?? '', line });
      continue;
    }
    const rest = topLevelElements(argumentText).slice(1);
    const endpoint = keywordArgument(`(${argumentText}`, 'endpoint') ?? rest.find((element) => !/^\w+\s*=/.test(element.trim()));
    const guards = dependencyLists(`(${argumentText}`, file, line);
    for (const method of methods) registrations.push({
      variable,
      method,
      routePath,
      ...(guards.length === 0 ? {} : { guards }),
      line,
      ...(endpoint === undefined ? {} : { handlerExpression: endpoint.trim() }),
      ...(endpoint !== undefined && /^[\w.]+$/.test(endpoint.trim()) ? { handler: endpoint.trim().split('.').pop() as string } : {}),
      ...(hiddenFromSchema(argumentText) ? { hidden: true } : {}),
    });
  }

  const includes: Include[] = [];
  INCLUDE.lastIndex = 0;
  while ((match = INCLUDE.exec(contents)) !== null) {
    // The arguments are read to their balancing bracket: `dependencies=[Depends(x)]`
    // holds brackets of its own, and stopping at the first `)` cut off what followed.
    const open = contents.indexOf('(', match.index);
    const close = closeOf(contents, open + 1);
    const restText = close === undefined ? '' : contents.slice(match.index + match[0].length, close - 1);
    const prefix = prefixArg(restText, constants);
    const guards = dependencyLists(restText, file, lineOf(contents, match.index));
    for (const target of includeTargets(contents, match.index, match[2] as string)) includes.push({
      receiver: match[1] as string,
      target,
      prefix: prefix.value,
      ...(prefix.unresolved === undefined ? {} : { prefixUnresolved: prefix.unresolved }),
      ...(guards.length === 0 ? {} : { guards }),
      line: lineOf(contents, match.index),
    });
  }

  MOUNT.lastIndex = 0;
  while ((match = MOUNT.exec(contents)) !== null) {
    const argsStart = match.index + match[0].length;
    const argsEnd = closeOf(contents, argsStart);
    if (argsEnd === undefined) continue;
    const argumentText = contents.slice(argsStart, argsEnd - 1);
    const positional = topLevelElements(argumentText).filter((element) => !/^\s*\w+\s*=(?!=)/.test(element));
    const mounted = (keywordArgument(`(${argumentText}`, 'app') ?? positional[1] ?? '').trim();
    const at = (keywordArgument(`(${argumentText}`, 'path') ?? positional[0] ?? '').trim();
    if (!/^[\w.]+$/.test(mounted) || at === '') continue;
    const prefix = evaluatePythonString(at, constants);
    includes.push({
      receiver: match[1] as string,
      target: applicationNamed(contents, mounted, routers),
      prefix: prefix === undefined ? '' : prefix.replace(/\/+$/, ''),
      ...(prefix === undefined ? { prefixUnresolved: at } : {}),
      mounted: true,
      line: lineOf(contents, match.index),
    });
  }

  return { file, routers, registrations, includes, imports: readPythonImports(contents), unresolvedPaths, unresolvedMethods };
}

/**
 * String defaults of settings objects a file imports, by the name it uses:
 * `settings.API_V1_STR` -> `/api/v1`. The official FastAPI template mounts its
 * whole API at a prefix kept on a pydantic `Settings` class, in another module.
 */
async function settingsDefaults(root: string, file: string, contents: string, files: ReadonlySet<string>): Promise<ReadonlyMap<string, string>> {
  const values = new Map<string, string>();
  for (const [name, specifier] of readPythonImports(contents)) {
    if (!new RegExp(`\\b${name}\\.\\w`).test(contents)) continue;
    const exported = specifier.split('.').pop() as string;
    const module = resolvePythonModule(file, stripLastSegment(specifier), files);
    if (module === undefined) continue;
    let text: string;
    try {
      text = stripPythonComments(await readRepoText(path.join(root, module)));
    } catch {
      continue;
    }
    const created = new RegExp(`^${exported}[ \\t]*(?::[^=\\n]+)?=[ \\t]*(\\w+)\\(([^\\n]*)`, 'm').exec(text);
    if (created === null) continue;
    const header = new RegExp(`^class[ \\t]+${created[1] as string}\\b[^\\n]*:[ \\t]*$`, 'm').exec(text);
    if (header === null) continue;
    const rest = text.slice(header.index + header[0].length).replace(/^\r?\n/, '');
    const body = rest.slice(0, /^\S/m.exec(rest)?.index ?? rest.length);
    const indent = /^[ \t]+(?=\S)/m.exec(body)?.[0];
    if (indent === undefined) continue;
    const fields = moduleStringConstants(body.split(/\r?\n/).map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line)).join('\n'));
    for (const [field, value] of fields) {
      // Given to the constructor or assigned in a method: the default is not what is used.
      if (new RegExp(`\\b${field}[ \\t]*=`).test(created[2] as string) || new RegExp(`\\bself\\.${field}[ \\t]*=(?!=)`).test(body)) continue;
      values.set(`${name}.${field}`, value);
    }
  }
  return values;
}

/** A settings default can be replaced by the environment, so each prefix read from one says so. */
function settingsPrefixGaps(file: string, contents: string, settings: ReadonlyMap<string, string>): readonly Gap[] {
  const gaps: Gap[] = [];
  for (const [name, value] of settings) {
    const use = new RegExp(`\\bprefix[ \\t]*=[^,)\\n]*\\b${name.replace('.', '\\.')}\\b`).exec(contents);
    if (use === null) continue;
    gaps.push({
      extractor: 'endpoints',
      kind: 'fastapi-prefix-from-settings',
      message: `A prefix is taken from ${name}. Its default in the code, '${value}', is used in the paths listed; the environment can change it.`,
      source: { file, line: lineOf(contents, use.index) },
    });
  }
  return gaps;
}

export async function extractFastApiEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<FastApiResult> {
  const files = (
    await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);

  if (files.length === 0) return EMPTY;

  const fileSet = new Set(files);
  const gaps: Gap[] = [];
  const analyses = new Map<string, FileAnalysis>();
  const routerClasses = new RouterClassResolver(args.root, fileSet);

  for (const relative of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, relative));
    } catch {
      continue;
    }
    // A route file need not import fastapi itself: Polar's endpoint modules
    // import `APIRouter` from `polar.routing` and the backoffice ones build
    // `BackofficeRouter()`, and its root `polar/api.py` only includes them.
    // Such files are admitted on a router declaration or an include, and then
    // kept only if the router is shown to be an APIRouter (below), so Django's
    // `router = DefaultRouter()` does not make a FastAPI app of a DRF project.
    const importsFastApi = FASTAPI_IMPORT.test(contents);
    if (!importsFastApi && !/\w+Router\s*\(|\.include_router\s*\(/.test(contents)) continue;

    const settings = await settingsDefaults(args.root, relative, contents, fileSet);
    const raw = analyseFastApiFile(relative, contents, settings);
    const analysis = await confirmRouters(raw, importsFastApi, routerClasses);
    if (analysis.routers.size === 0 && analysis.registrations.length === 0) continue;
    analyses.set(relative, analysis);
    gaps.push(...settingsPrefixGaps(relative, contents, settings));
  }

  if (analyses.size === 0) return EMPTY;

  /**
   * Where each (file, router variable) is mounted — the prefix contributed by
   * whatever included it, *not* counting its own `prefix=`.
   *
   * Kept separate from the router's own prefix because the two compose: a
   * router declaring `prefix="/items"` and included at `prefix="/api/v1"`
   * serves `/api/v1/items`, and only that. Seeding this map with the own
   * prefix instead made the router look mounted at both paths and documented
   * every one of its endpoints twice.
   *
   * A router included from two places genuinely does serve both, so a set.
   */
  const mounts = new Map<string, Set<string>>();
  const key = (file: string, variable: string): string => `${file}#${variable}`;

  // Routers whose full URL depends on a prefix that could not be evaluated:
  // their endpoints are listed, marked as not fully resolved, and the site is
  // reported. Carried down to everything included beneath them.
  const tainted = new Set<string>();
  // Guards a router inherits from where it is included: the including router's
  // own and inherited guards, plus the include's `dependencies=`.
  const inheritedGuards = new Map<string, Set<DependencyList>>();
  for (const analysis of analyses.values()) {
    for (const [variable, decl] of analysis.routers) {
      if (decl.ownPrefixUnresolved === undefined) continue;
      tainted.add(key(analysis.file, variable));
      gaps.push({
        extractor: 'endpoints',
        kind: 'fastapi-prefix-unresolved',
        message:
          `The prefix of router '${variable}' is \`${decl.ownPrefixUnresolved}\`, which could not be evaluated ` +
          'statically, so its endpoints are listed without it.',
        source: { file: analysis.file, ...(decl.line === undefined ? {} : { line: decl.line }) },
      });
    }
    for (const include of analysis.includes) {
      if (include.prefixUnresolved === undefined || include.mounted === true) continue;
      gaps.push({
        extractor: 'endpoints',
        kind: 'fastapi-prefix-unresolved',
        message:
          `include_router(${include.target}, prefix=${include.prefixUnresolved}) uses a prefix that could not be ` +
          'evaluated statically, so the endpoints it mounts are listed without it.',
        source: { file: analysis.file, line: include.line },
      });
    }
    for (const unresolved of analysis.unresolvedMethods) {
      if (!analysis.routers.has(unresolved.variable)) continue;
      gaps.push({
        extractor: 'endpoints',
        kind: 'route-methods-unresolved',
        message:
          `${unresolved.variable}.api_route(..., methods=${unresolved.expression}) gives its HTTP methods as an ` +
          'expression that could not be evaluated statically, so that endpoint is not documented.',
        source: { file: analysis.file, line: unresolved.line },
      });
    }
    for (const unresolved of analysis.unresolvedPaths) {
      if (!analysis.routers.has(unresolved.variable)) continue;
      gaps.push({
        extractor: 'endpoints',
        kind: 'route-path-unresolved',
        message:
          `@${unresolved.variable}.<method>(${unresolved.expression}) gives its path as an expression that could not ` +
          'be evaluated statically, so that endpoint is not documented.',
        source: { file: analysis.file, line: unresolved.line },
      });
    }
  }


  /** Resolve `items.router` / `router` to the file and variable it names. */
  const resolveTarget = (
    analysis: FileAnalysis,
    target: string,
  ): { file: string; variable: string } | undefined => {
    const segments = target.split('.');
    const [head, tail] = segments;
    if (head === undefined) return undefined;

    // `api.flows.router`: a module of the package `api`, or a module by its whole path.
    if (segments.length > 2) {
      const variable = segments.at(-1) as string;
      const modules = segments.slice(0, -1);
      const bound = analysis.imports.get(head);
      for (const moduleSpec of [...(bound === undefined ? [] : [[bound, ...modules.slice(1)].join('.')]), modules.join('.')]) {
        const resolved = resolvePythonModule(analysis.file, moduleSpec, fileSet);
        if (resolved !== undefined && analyses.get(resolved)?.routers.has(variable) === true) return { file: resolved, variable };
      }
      return undefined;
    }

    // Declared in this file: `include_router(router)`.
    if (tail === undefined && analysis.routers.has(head)) {
      return { file: analysis.file, variable: head };
    }

    const specifier = analysis.imports.get(head);
    if (specifier === undefined) return undefined;

    // `from .routers import items` + `items.router`, or
    // `from .routers.items import router` + `router`.
    const moduleSpec = tail === undefined ? stripLastSegment(specifier) : specifier;
    const variable = tail ?? (specifier.split('.').pop() as string);

    const resolved = resolvePythonModule(analysis.file, moduleSpec, fileSet);
    if (resolved === undefined) return undefined;

    const targetAnalysis = analyses.get(resolved);
    if (targetAnalysis === undefined || !targetAnalysis.routers.has(variable)) return undefined;
    return { file: resolved, variable };
  };

  // The roots of the tree are mounted at the origin: every app, and every
  // router nothing includes (it still serves its own prefix). A router that is
  // included takes its mounts only from its parents. Seeding an included
  // router's parent as '' before the parent's own mount was known left a
  // phantom root copy of every endpoint of a router included in the same file.
  const includedKeys = new Set<string>();
  /** Applications mounted at a path that could be read: a second, computed mount adds nothing to list. */
  const mountedKnown = new Set<string>();
  for (const analysis of analyses.values()) {
    for (const include of analysis.includes) {
      const resolved = resolveTarget(analysis, include.target);
      if (resolved === undefined) continue;
      const target = key(resolved.file, resolved.variable);
      if (include.mounted === true && analyses.get(resolved.file)?.routers.get(resolved.variable)?.isApp !== true) continue;
      includedKeys.add(target);
      if (include.mounted === true && include.prefixUnresolved === undefined) mountedKnown.add(target);
    }
  }
  for (const analysis of analyses.values()) {
    for (const variable of analysis.routers.keys()) {
      const routerKey = key(analysis.file, variable);
      if (!includedKeys.has(routerKey)) mounts.set(routerKey, new Set(['']));
    }
  }

  // Iterated to a fixed point so a router included through two hops still gets
  // the full prefix. Bounded because a cycle would otherwise never settle.
  for (let pass = 0; pass < analyses.size + 1; pass += 1) {
    let changed = false;

    for (const analysis of analyses.values()) {
      for (const include of analysis.includes) {
        const resolved = resolveTarget(analysis, include.target);
        if (include.mounted === true) {
          // `app.mount("/static", StaticFiles(...))` and other things that are not applications of ours.
          if (resolved === undefined || analyses.get(resolved.file)?.routers.get(resolved.variable)?.isApp !== true) continue;
          if (include.prefixUnresolved !== undefined) {
            const elsewhere = mountedKnown.has(key(resolved.file, resolved.variable));
            if (pass === 0) gaps.push({
              extractor: 'endpoints',
              kind: 'fastapi-prefix-unresolved',
              message:
                `${include.receiver}.mount(${include.prefixUnresolved}, ${include.target}) mounts an application at a path that could not be ` +
                `evaluated statically, so its endpoints are listed ${elsewhere ? 'only where it is also mounted at a known path' : 'without that path'}.`,
              source: { file: analysis.file, line: include.line },
            });
            if (elsewhere) continue;
          }
        }
        if (resolved === undefined) {
          if (pass === 0) {
            gaps.push({
              extractor: 'endpoints',
              kind: 'include-router-unresolved',
              message:
                `include_router(${include.target}, ...) could not be followed to a router in ` +
                'this repository, so the endpoints it mounts are documented without this prefix.',
              source: { file: analysis.file, line: include.line },
            });
          }
          continue;
        }

        // The including router's *full* path is its own mount plus its own
        // prefix; that is what the included router hangs off.
        const parentVariable = include.receiver;
        // A parent not mounted yet is filled in on a later pass; a parent that
        // is not a router declared here (an imported one) hangs off the origin.
        const parentMounts =
          mounts.get(key(analysis.file, parentVariable)) ??
          (analysis.routers.has(parentVariable) ? undefined : new Set(['']));
        if (parentMounts === undefined) continue;
        const parentOwn = analysis.routers.get(parentVariable)?.ownPrefix ?? '';

        const childKey = key(resolved.file, resolved.variable);
        const passed = include.mounted === true ? [] : [
          ...(inheritedGuards.get(key(analysis.file, parentVariable)) ?? []),
          ...(analysis.routers.get(parentVariable)?.guards ?? []),
          ...(include.guards ?? []),
        ];
        const childGuards = inheritedGuards.get(childKey) ?? new Set<DependencyList>();
        for (const guard of passed) {
          if (!childGuards.has(guard)) {
            childGuards.add(guard);
            changed = true;
          }
        }
        if (childGuards.size > 0) inheritedGuards.set(childKey, childGuards);
        if (
          !tainted.has(childKey) &&
          (include.prefixUnresolved !== undefined || tainted.has(key(analysis.file, parentVariable)))
        ) {
          tainted.add(childKey);
          changed = true;
        }

        const bucket = mounts.get(key(resolved.file, resolved.variable)) ?? new Set<string>();
        for (const parentMount of parentMounts) {
          const combined = `${parentMount}${parentOwn}${include.prefix}`;
          if (!bucket.has(combined)) {
            bucket.add(combined);
            changed = true;
          }
        }
        mounts.set(key(resolved.file, resolved.variable), bucket);
      }
    }

    if (!changed) break;
  }

  const access = await readAccess(new FastApiDependencies(args.root, fileSet), [...analyses.values()], (analysis, registration) => [
    ...(inheritedGuards.get(key(analysis.file, registration.variable)) ?? []),
    ...(analysis.routers.get(registration.variable)?.guards ?? []),
    ...(registration.guards ?? []),
  ]);

  const entries: EndpointEntry[] = [];
  // Per file, method and path: is any handler there version-gated, and which ones are not.
  const versionGroups = new Map<string, { gated: boolean; fallbacks: number[] }>();

  for (const analysis of analyses.values()) {
    for (const registration of analysis.registrations) {
      // A router never included anywhere still serves its own prefix; saying
      // nothing about it would hide endpoints that exist in the file.
      const own = analysis.routers.get(registration.variable)?.ownPrefix ?? '';
      const who = access.get(registration);
      const bucket = mounts.get(key(analysis.file, registration.variable));
      const effective =
        bucket === undefined || bucket.size === 0
          ? [own]
          : [...bucket].map((mount) => `${mount}${own}`).sort(compareStrings);

      for (const prefix of [...new Set(effective)]) {
        const fullPath = joinPath(prefix, registration.routePath);
        const groupKey = `${analysis.file}\u0000${registration.method}\u0000${fullPath}`;
        const group = versionGroups.get(groupKey) ?? { gated: false, fallbacks: [] };
        if (registration.versionGated === true) group.gated = true;
        else group.fallbacks.push(entries.length);
        versionGroups.set(groupKey, group);
        entries.push({
          id: `endpoint:${registration.method}:${fullPath}`,
          source: { file: analysis.file, line: registration.line },
          extractionMethod: PYTHON_METHOD,
          certainty: 'low',
          method: registration.method,
          ...(registration.method === 'WS' ? { protocol: 'websocket' as const } : {}),
          path: fullPath,
          params: pythonParams(fullPath),
          middleware: who?.guards ?? [],
          ...(who === undefined ? {} : { access: who.access }),
          ...(tainted.has(key(analysis.file, registration.variable)) ? { finalPathResolved: false } : {}),
          ...(registration.handler === undefined
            ? {}
            : { handler: { file: analysis.file, line: registration.line } }),
          // A versioned handler only matches the API versions it declares.
          ...(registration.versionGated === true ? { requestConstrained: true } : {}),
          ...(registration.hidden === true ? { specExcluded: true } : {}),
        });
      }
    }
  }

  // The unversioned original of a versioned twin is gated too: Polar's
  // finalize_versioned_routes gives the one fallback `overridden_versions`, so
  // it stops matching the versions its twin serves, and refuses to start with
  // two fallbacks. The pair never competes, whichever comes first in the file;
  // two unversioned handlers on one path still do, and stay reported.
  for (const group of versionGroups.values()) {
    if (!group.gated || group.fallbacks.length !== 1) continue;
    const index = group.fallbacks[0] as number;
    entries[index] = { ...(entries[index] as EndpointEntry), requestConstrained: true };
  }

  gaps.push(...accessGaps(entries));
  return { found: true, entries, gaps };
}

interface RouteAccess {
  /** Labels for the endpoint's `middleware`. */
  readonly guards: readonly string[];
  readonly access: EndpointAccess;
}

/** `deps.get_current_user` -> `get_current_user`; a call written as text is kept whole. */
function lastSegment(name: string): string {
  return /^[\w.]+$/.test(name) ? (name.split('.').pop() as string) : name;
}

/**
 * Who may call each route, from the dependencies that run before its handler.
 *
 * A guard is listed when its code shows that it turns callers away. A
 * dependency that could not be read is never taken for one: it makes the
 * route's status unresolved. It is still listed among the guards where it is
 * declared to run for its effect (`dependencies=[...]`, `Security(...)`), since
 * leaving it out would read as "nothing runs here", but it is marked.
 */
async function readAccess(
  dependencies: FastApiDependencies,
  analyses: readonly FileAnalysis[],
  listsOf: (analysis: FileAnalysis, registration: Registration) => readonly DependencyList[],
): Promise<ReadonlyMap<Registration, RouteAccess>> {
  const read = new Map<DependencyList, readonly DeclaredDependency[]>();
  const routes: (HandlerDependencies & { readonly registration: Registration; readonly listed: readonly DeclaredDependency[] })[] = [];
  /** Unread callables declared somewhere to run for their effect: the same one in a parameter is listed too. */
  const effectful = new Set<string>();
  for (const analysis of analyses) {
    for (const registration of analysis.registrations) {
      const listed: DeclaredDependency[] = [];
      for (const list of listsOf(analysis, registration)) {
        const known = read.get(list) ?? (await dependencies.list(list.expression, { file: list.file, line: list.line }, list.inherited));
        read.set(list, known);
        listed.push(...known);
      }
      const handler = await dependencies.handler(analysis.file, registration.line, registration.handlerExpression);
      for (const item of [...listed, ...handler.parameters.filter((parameter) => parameter.security)]) {
        if (item.kind === 'unresolved') effectful.add(lastSegment(item.name));
      }
      routes.push({ registration, listed, ...handler });
    }
  }

  const out = new Map<Registration, RouteAccess>();
  for (const { registration, listed, parameters, attributes, found } of routes) {
    const declared = [...listed, ...parameters];
    const guards = declared.filter((item) =>
      rejects(item) || (item.kind === 'unresolved' && (item.via === 'dependencies' || effectful.has(lastSegment(item.name)))));
    const established = declared.some(rejects);
    // Attributes of a class-based view reach the handler only if a decorator on
    // the class injects them, which is code of its own. They are named, not assumed.
    const onClass = established ? [] : attributes.filter((item) => item.kind !== 'ordinary');
    const open = declared.some((item) => item.kind === 'unresolved');
    const status = established ? 'guarded'
      : open || onClass.length > 0 || !found ? 'unresolved'
      : declared.some((item) => item.kind === 'authentication') ? 'optional'
      : 'none-found';
    const reason = status !== 'unresolved' || open ? undefined
      : onClass.length > 0 ? 'its handler is a method of a class whose attributes declare dependencies, and whether those are injected was not established'
      : 'the definition of its handler was not found, so the dependencies in its parameters are not known';
    const shown = [...declared.filter((item) => item.kind !== 'ordinary' || item.via === 'dependencies'), ...onClass];
    out.set(registration, {
      guards: [...new Set(guards.map((item) => item.name))].sort(compareStrings),
      access: { status, ...(reason === undefined ? {} : { reason }), dependencies: distinctDependencies(shown) },
    });
  }
  return out;
}

/** Whether the dependency is shown to turn a caller away. */
function rejects(item: EndpointDependency): boolean {
  return item.kind === 'authorization' || (item.kind === 'authentication' && item.optional !== true);
}

function distinctDependencies(items: readonly DeclaredDependency[]): readonly EndpointDependency[] {
  const byKey = new Map<string, EndpointDependency>();
  for (const { security: _security, ...item } of items) {
    const identity = JSON.stringify([item.name, item.via, item.kind, item.scopes ?? [], item.definition?.file ?? '']);
    if (!byKey.has(identity)) byKey.set(identity, item);
  }
  return [...byKey].sort(([a], [b]) => compareStrings(a, b)).map(([, item]) => item);
}

/** One gap per dependency that could not be established, naming the endpoints it runs before. */
function accessGaps(entries: readonly EndpointEntry[]): readonly Gap[] {
  const open = new Map<string, { dependency: EndpointDependency; affects: Set<string> }>();
  for (const entry of entries) {
    for (const dependency of entry.access?.dependencies ?? []) {
      if (dependency.kind !== 'unresolved' && dependency.via !== 'class') continue;
      const identity = JSON.stringify([dependency.via === 'class', dependency.name, dependency.reason ?? '', dependency.definition ?? dependency.source.file]);
      const known = open.get(identity) ?? { dependency, affects: new Set<string>() };
      known.affects.add(`${entry.method} ${entry.path}`);
      open.set(identity, known);
    }
  }
  return [...open].sort(([a], [b]) => compareStrings(a, b)).map(([, { dependency, affects }]): Gap => {
    const count = `${affects.size} endpoint${affects.size === 1 ? '' : 's'}`;
    const onClass = dependency.via === 'class';
    const shown = dependency.kind === 'unresolved' ? `; what it does could not be established either (${dependency.reason ?? 'its code could not be read'})`
      : `, and its code shows ${dependency.kind}${dependency.optional === true ? ' that lets anonymous callers through' : ''}`;
    return {
      extractor: 'endpoints',
      kind: onClass ? 'fastapi-class-dependency-unresolved' : 'fastapi-dependency-unresolved',
      message: onClass
        ? `\`${dependency.name}\` is declared as an attribute of the class that holds the handlers of ${count}${shown}. ` +
          'Whether the class decorator injects it was not established, so it is not listed as a guard and their authentication status is unresolved.'
        : `What the dependency \`${dependency.name}\` does could not be established: ${dependency.reason ?? 'its code could not be read'}. ` +
          `It runs before ${count}; where no other guard is shown, whether they need authentication is not known.`,
      source: dependency.source,
      framework: 'fastapi',
      expression: dependency.name,
      certainty: 'low',
      affects: [...affects].sort(compareStrings),
    };
  });
}

/**
 * Keep the routers of a file that are shown to be FastAPI routers, and the
 * routes and includes that hang off them.
 *
 * `FastAPI` and `APIRouter` are taken at their word. Any other `*Router` class
 * is followed to its definition: Polar's `BackofficeRouter` is
 * `get_api_router_class(TransactionalAPIRoute)`, a factory defined in a module
 * that imports `APIRouter` from fastapi, whereas DRF's `DefaultRouter` and
 * Sentry's `SiloRouter` lead elsewhere and are not FastAPI routers at all.
 */
async function confirmRouters(
  analysis: FileAnalysis,
  importsFastApi: boolean,
  resolver: RouterClassResolver,
): Promise<FileAnalysis> {
  const routers = new Map<string, RouterDecl>();
  for (const [variable, decl] of analysis.routers) {
    if (decl.customClass === undefined) {
      routers.set(variable, decl);
      continue;
    }
    const verdict = await resolver.verdict(analysis.file, decl.customClass);
    const classGuards = decl.fromFactory === true ? [] : await resolver.guards(analysis.file, decl.customClass);
    const withGuards =
      classGuards.length === 0
        ? decl
        : { ...decl, guards: [...(decl.guards ?? []), ...classGuards] };
    // A class from a package outside the repository cannot be followed; in a
    // file that imports fastapi a `*Router` is still most likely an APIRouter
    // subclass (fastapi-utils' `InferringRouter`), as before this check. A
    // factory call proves nothing by its name, so it needs a positive answer.
    const accepted =
      verdict === true || (verdict === undefined && importsFastApi && decl.fromFactory !== true);
    if (accepted) routers.set(variable, withGuards);
  }

  // A file that imports fastapi keeps every decorated route, as it always has:
  // a router this check cannot confirm is still more likely real than not.
  // Elsewhere only routes on a confirmed router are believed.
  const registrations = analysis.registrations.filter(
    (registration) =>
      routers.has(registration.variable) || (importsFastApi && registration.callStyle !== true),
  );
  const includes = analysis.includes.filter(
    (include) => routers.has(include.receiver) || importsFastApi,
  );
  return { ...analysis, routers, registrations, includes };
}

/**
 * Whether a name in a file denotes an APIRouter class (or a factory of one):
 * true when shown, false when it is shown to be something else, undefined when
 * the trail leaves the repository or cannot be read.
 */
class RouterClassResolver {
  private readonly sources = new Map<string, string | undefined>();

  constructor(
    private readonly root: string,
    private readonly files: ReadonlySet<string>,
  ) {}

  async verdict(file: string, name: string, depth = 0): Promise<boolean | undefined> {
    const last = name.split('.').pop() as string;
    if (last === 'APIRouter') return true;
    if (depth > 8) return undefined;
    const source = await this.source(file);
    if (source === undefined) return undefined;
    const imports = readPythonImports(source);

    // `routing.BackofficeRouter`: follow the module named by the head.
    if (name.includes('.')) {
      const [head, ...rest] = name.split('.');
      const specifier = imports.get(head as string);
      if (specifier === undefined) return undefined;
      const moduleSpec = [specifier, ...rest.slice(0, -1)].join('.');
      return this.followModule(file, moduleSpec, last, depth);
    }

    const imported = imports.get(name);
    if (imported !== undefined) {
      // `from ..routing import X` is `..routing.X`: the module is everything
      // before the last segment, leading dots included.
      const [, dots = '', dotted = ''] = /^(\.*)(.*)$/.exec(imported) ?? [];
      const segments = dotted.split('.');
      const importedName = segments.pop() as string;
      return this.followModule(file, `${dots}${segments.join('.')}`, importedName, depth);
    }

    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const classHeader = new RegExp(`^class[ \\t]+${escaped}[ \\t]*\\(([^)]*)\\)[ \\t]*:`, 'm').exec(source);
    if (classHeader !== null) {
      const bases = (classHeader[1] as string)
        .split(',')
        .map((base) => base.trim().replace(/\[[\s\S]*$/, ''))
        .filter((base) => /^[\w.]+$/.test(base));
      let verdict: boolean | undefined = false;
      for (const base of bases) {
        const answer = await this.verdict(file, base, depth + 1);
        if (answer === true) return true;
        if (answer === undefined) verdict = undefined;
      }
      return verdict;
    }

    // `BackofficeRouter = get_api_router_class(TransactionalAPIRoute)` or a
    // plain alias: the answer is whatever the right-hand side names.
    const assigned = new RegExp(`^${escaped}[ \\t]*(?::[^=\\n]+)?=[ \\t]*([\\w.]+)`, 'm').exec(source);
    if (assigned?.[1] !== undefined && assigned[1] !== name) {
      return this.verdict(file, assigned[1], depth + 1);
    }

    // A factory function: believed when its module imports APIRouter from
    // fastapi, which is what it builds the class from.
    if (new RegExp(`^(?:async[ \\t]+)?def[ \\t]+${escaped}\\b`, 'm').test(source)) {
      return [...imports.values()].some((specifier) => /^fastapi(?:\.\w+)*\.APIRouter$/.test(specifier));
    }
    return undefined;
  }

  /**
   * `dependencies=[Depends(x)]` a router class passes up in its constructor,
   * through its bases: Mealie's `AdminAPIRouter.__init__` calls
   * `super().__init__(..., dependencies=[Depends(get_admin_user)])`.
   */
  async guards(file: string, name: string, depth = 0): Promise<readonly DependencyList[]> {
    const last = name.split('.').pop() as string;
    if (last === 'APIRouter' || depth > 8) return [];
    const source = await this.source(file);
    if (source === undefined) return [];
    const imports = readPythonImports(source);
    const follow = async (moduleSpec: string, target: string): Promise<readonly DependencyList[]> => {
      const resolved = resolvePythonModule(file, moduleSpec, this.files);
      return resolved === undefined ? [] : this.guards(resolved, target, depth + 1);
    };
    if (name.includes('.')) {
      const [head, ...rest] = name.split('.');
      const specifier = imports.get(head as string);
      return specifier === undefined ? [] : follow([specifier, ...rest.slice(0, -1)].join('.'), last);
    }
    const imported = imports.get(name);
    if (imported !== undefined) {
      const [, dots = '', dotted = ''] = /^(\.*)(.*)$/.exec(imported) ?? [];
      const segments = dotted.split('.');
      const importedName = segments.pop() as string;
      return follow(`${dots}${segments.join('.')}`, importedName);
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const header = new RegExp(`^class[ \\t]+${escaped}[ \\t]*\\(([^)]*)\\)[ \\t]*:`, 'm').exec(source);
    if (header === null) return [];
    const bodyStart = header.index + header[0].length;
    const next = /\n(?=\S)/.exec(source.slice(bodyStart));
    const body = source.slice(bodyStart, next === null ? source.length : bodyStart + next.index);
    const lists = [...dependencyLists(body, file, (offset) => lineOf(source, bodyStart + offset), true)];
    for (const base of (header[1] as string).split(',').map((item) => item.trim()).filter((item) => /^[\w.]+$/.test(item))) {
      lists.push(...await this.guards(file, base, depth + 1));
    }
    return lists;
  }

  private async followModule(
    file: string,
    moduleSpec: string,
    name: string,
    depth: number,
  ): Promise<boolean | undefined> {
    const resolved = resolvePythonModule(file, moduleSpec, this.files);
    if (resolved === undefined) {
      // Out of the repository: only fastapi itself (or a package built on it,
      // like `fastapi_utils`) is known to export routers.
      return /^fastapi\w*(?:\.|$)/.test(moduleSpec) ? true : undefined;
    }
    return this.verdict(resolved, name, depth + 1);
  }

  private async source(file: string): Promise<string | undefined> {
    if (!this.sources.has(file)) {
      let contents: string | undefined;
      try {
        contents = stripPythonComments(await readRepoText(path.join(this.root, file)));
      } catch {
        contents = undefined;
      }
      this.sources.set(file, contents);
    }
    return this.sources.get(file);
  }
}

/** `.routers.items` -> `.routers`, so a module import can be resolved. */
function stripLastSegment(specifier: string): string {
  const index = specifier.lastIndexOf('.');
  return index <= 0 ? specifier : specifier.slice(0, index);
}
