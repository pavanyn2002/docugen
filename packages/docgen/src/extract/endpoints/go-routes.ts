import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import {
  goCallsIn,
  goLineIndex,
  goMiddlewareName,
  goStringLiteral,
  matchingClose,
  resolveGoImportDir,
} from '../go-source.js';
import { GoConstantTable } from './go-constants.js';
import { joinPath } from './paths.js';
import type { GoCall, GoFunction, GoSpan } from '../go-source.js';

/**
 * The evaluator behind Go endpoint extraction.
 *
 * Go routers are built imperatively: a group is a value, it is passed to
 * functions in other packages, sub-routers are mounted under a prefix, and
 * middleware attached with `Use` applies only to what is registered afterwards.
 * Reading a route file on its own therefore yields the wrong URL and the wrong
 * middleware. This walks each function body in source order, tracking which
 * variables hold a router and at what prefix, and follows a router into the
 * functions it is handed to.
 *
 * It is not an interpreter. Branches and loops are read as straight-line code.
 * A call is a route only when its receiver is proven to be a router; anything
 * that merely looks like one is reported as a gap, never published.
 */

export type GoFramework = 'gin' | 'echo' | 'fiber' | 'chi' | 'net/http';

/** Import path fragments that identify each supported router. */
export const GO_FRAMEWORK_IMPORTS: readonly (readonly [string, GoFramework])[] = Object.freeze([
  ['github.com/gin-gonic/gin', 'gin'],
  ['github.com/labstack/echo', 'echo'],
  ['github.com/gofiber/fiber', 'fiber'],
  ['github.com/go-chi/chi', 'chi'],
  ['net/http', 'net/http'],
] as const);

/** Functions that create a root router, per framework. */
const CONSTRUCTORS: Readonly<Record<GoFramework, readonly string[]>> = {
  gin: ['Default', 'New'],
  echo: ['New'],
  fiber: ['New'],
  chi: ['NewRouter', 'NewMux'],
  'net/http': ['NewServeMux'],
};

/** A parameter or result of one of these types carries a router. */
export const ROUTER_TYPE =
  /\b(?:gin\.(?:RouterGroup|Engine|IRouter|IRoutes)|echo\.(?:Echo|Group)|fiber\.(?:App|Router|Group)|chi\.(?:Router|Mux)|http\.ServeMux)\b/;

const VERBS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const TITLE_VERBS: ReadonlySet<string> = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options']);
const HANDLE_NAMES: ReadonlySet<string> = new Set(['Handle', 'HandleFunc', 'Method', 'MethodFunc', 'Add']);
const MAX_DEPTH = 12;
/** Upper bound on function evaluations, so a pathological call graph cannot run away. */
const MAX_EVALUATIONS = 20_000;

export interface GoFileAnalysis {
  readonly file: string;
  /** Directory of the file, '' for the repo root. A Go package is a directory. */
  readonly dir: string;
  readonly packageName: string | undefined;
  /** Comments removed, offsets preserved. */
  readonly stripped: string;
  /** Comments removed and string contents blanked, offsets preserved. */
  readonly masked: string;
  readonly imports: ReadonlyMap<string, string>;
  readonly functions: readonly GoFunction[];
  readonly frameworks: readonly GoFramework[];
}

/** One route registration, before prefixes are normalised into a final path. */
export interface RawGoRoute {
  readonly method: HttpMethod;
  /** Mount and group prefixes and the route's own path, concatenated as written. */
  readonly rawPath: string;
  readonly middleware: readonly string[];
  readonly source: SourceRef;
  readonly handler?: SourceRef;
  /** False when the router this was registered on could not be traced to where it is served. */
  readonly resolved: boolean;
  /** The route's own path went through a helper call docgen read as returning its argument. */
  readonly viaHelper?: boolean;
}

/** One middleware attached to a router, with the limits on where it applies. */
interface MiddlewareUse {
  readonly name: string;
  /** Normalised path the middleware is limited to: `app.Use("/admin", mw)`. */
  readonly scope?: string;
  /** The entry function under which a router shared between functions gained it. */
  readonly entry?: string;
  readonly site?: SourceRef;
}

/**
 * The router a group belongs to. Routes are recorded against it and given
 * their final prefix only at the end, because a sub-router is usually filled
 * in before — or in a different function from — the `Mount` that places it.
 */
interface RouterRoot {
  alias?: RouterRoot;
  mounts: { parent: RouterRoot; prefix: string; middleware: readonly MiddlewareUse[]; resolved: boolean }[];
  /** Said once when routes are published from a router that could not be traced. */
  untraced?: { kind: string; message: string; source: SourceRef };
}

interface RouterState {
  root: RouterRoot;
  prefix: string;
  /** Mutable on purpose: `Use` changes what later registrations on this router see. */
  middleware: MiddlewareUse[];
  resolved: boolean;
  framework?: GoFramework;
  /** Held in a package variable or struct field, so several functions see it. */
  shared?: boolean;
}

type Env = Map<string, RouterState>;

interface Located {
  readonly analysis: GoFileAnalysis;
  readonly fn: GoFunction;
}

interface PendingRoute {
  readonly root: RouterRoot;
  readonly method: HttpMethod;
  readonly relativePath: string;
  readonly uses: readonly MiddlewareUse[];
  readonly resolved: boolean;
  readonly source: SourceRef;
  readonly handler?: SourceRef;
  /** The entry function whose evaluation registered it. */
  readonly entry: string;
  readonly viaHelper: boolean;
}

interface Context {
  readonly owner: Located;
  /** The function evaluation started from; calls reached from it happen in a known order. */
  readonly entry: string;
  readonly depth: number;
  readonly stack: ReadonlySet<string>;
}

export function evaluateGoRouteGraph(
  analyses: readonly GoFileAnalysis[],
  constants: GoConstantTable = new GoConstantTable([]),
): {
  routes: readonly RawGoRoute[];
  gaps: readonly Gap[];
} {
  const pending: PendingRoute[] = [];
  const gaps: Gap[] = [];
  /** Gaps about a receiver nobody proved to be a router, dropped if the function is later followed. */
  const unproven: { gap: Gap; fn: string; receiver: string }[] = [];
  const evaluated = new Set<string>();
  const followed = new Set<string>();
  let evaluations = 0;
  let limitReported = false;

  const byDir = new Map<string, GoFileAnalysis[]>();
  const byName = new Map<string, Located[]>();
  const lineIndexes = new Map<GoFileAnalysis, (index: number) => number>();
  for (const analysis of analyses) {
    byDir.set(analysis.dir, [...(byDir.get(analysis.dir) ?? []), analysis]);
    for (const fn of analysis.functions) {
      const key = `${analysis.dir}\u0000${fn.name}`;
      byName.set(key, [...(byName.get(key) ?? []), { analysis, fn }]);
    }
  }

  const lineOf = (analysis: GoFileAnalysis, index: number): number => {
    let lookup = lineIndexes.get(analysis);
    if (lookup === undefined) {
      lookup = goLineIndex(analysis.masked);
      lineIndexes.set(analysis, lookup);
    }
    return lookup(index);
  };
  const sourceAt = (analysis: GoFileAnalysis, index: number): SourceRef => ({ file: analysis.file, line: lineOf(analysis, index) });
  const fnKey = (item: Located): string => `${item.analysis.file}#${item.fn.start}`;
  const gap = (kind: string, message: string, analysis: GoFileAnalysis, index: number): void => {
    gaps.push({ extractor: 'endpoints', kind, message, source: sourceAt(analysis, index) });
  };
  const newRoot = (): RouterRoot => ({ mounts: [] });
  const find = (root: RouterRoot): RouterRoot => {
    let current = root;
    while (current.alias !== undefined) current = current.alias;
    return current;
  };

  function frameworkOf(analysis: GoFileAnalysis, alias: string): GoFramework | undefined {
    const importPath = analysis.imports.get(alias);
    if (importPath === undefined) return undefined;
    return GO_FRAMEWORK_IMPORTS.find(([fragment]) => importPath === fragment || importPath.startsWith(`${fragment}/`))?.[1];
  }

  /** The framework a router type such as `*gin.RouterGroup` belongs to. */
  function frameworkOfType(analysis: GoFileAnalysis, type: string): GoFramework | undefined {
    const alias = /([A-Za-z_]\w*)\.[A-Za-z_]\w*/.exec(type)?.[1];
    return alias === undefined ? undefined : frameworkOf(analysis, alias);
  }

  // Routers held somewhere other than a local variable: a package-level
  // `var router = gin.Default()` or a struct field. One shared state per
  // directory and name, so a method reading `s.router` resolves.
  const shared = new Map<string, RouterState>();
  const sharedKey = (dir: string, name: string): string => `${dir}\u0000${name}`;
  const constructorAlternation = Object.values(CONSTRUCTORS).flat().join('|');
  for (const analysis of analyses) {
    // A struct field typed as a router is a router, wherever it is filled in.
    for (const struct of analysis.masked.matchAll(/\bstruct\s*\{/g)) {
      const open = struct.index + struct[0].length - 1;
      const close = matchingClose(analysis.masked, open);
      if (close === -1) continue;
      const field = /^[ \t]*([A-Za-z_]\w*)[ \t]+(\*?[A-Za-z_]\w*\.[A-Za-z_]\w*)[ \t]*(?:`[^`\n]*`)?[ \t]*$/gm;
      const body = analysis.masked.slice(open + 1, close);
      for (const match of body.matchAll(field)) {
        const type = match[2] as string;
        if (!ROUTER_TYPE.test(type)) continue;
        const framework = frameworkOfType(analysis, type);
        if (framework === undefined) continue;
        const name = match[1] as string;
        const root = newRoot();
        root.untraced = {
          kind: 'go-route-group-unresolved',
          message:
            `Routes are registered on the router held in the field '${name}', which docgen could not trace back to ` +
            'an engine, so their prefix and middleware are unknown.',
          source: sourceAt(analysis, open + 1 + match.index),
        };
        shared.set(sharedKey(analysis.dir, `.${name}`), { root, prefix: '', middleware: [], resolved: false, framework, shared: true });
      }
    }
    // `var APIv1 *gin.RouterGroup`: a package variable declared with only a
    // type, filled in by an assignment in another function and read by a
    // third. PhotoPrism builds its whole REST API this way —
    // `APIv1 = router.Group(...)` in start.go, `api.GetAlbums(APIv1)` in
    // routes.go — so without this every API route lost its prefix. Untraced
    // until an evaluated `APIv1 = ...` replaces it.
    const typedVars: { name: string; type: string; index: number }[] = [];
    for (const match of analysis.masked.matchAll(/^var[ \t]+([A-Za-z_]\w*)[ \t]+(\*?[A-Za-z_]\w*\.[A-Za-z_]\w*)[ \t]*$/gm)) {
      typedVars.push({ name: match[1] as string, type: match[2] as string, index: match.index });
    }
    for (const block of analysis.masked.matchAll(/^var[ \t]*\(/gm)) {
      const open = block.index + block[0].length - 1;
      const close = matchingClose(analysis.masked, open);
      if (close === -1) continue;
      const body = analysis.masked.slice(open + 1, close);
      for (const match of body.matchAll(/^[ \t]*([A-Za-z_]\w*)[ \t]+(\*?[A-Za-z_]\w*\.[A-Za-z_]\w*)[ \t]*$/gm)) {
        typedVars.push({ name: match[1] as string, type: match[2] as string, index: open + 1 + match.index });
      }
    }
    for (const { name, type, index } of typedVars) {
      if (!ROUTER_TYPE.test(type)) continue;
      const framework = frameworkOfType(analysis, type);
      if (framework === undefined) continue;
      const root = newRoot();
      root.untraced = {
        kind: 'go-route-group-unresolved',
        message:
          `Routes are registered on the router held in the package variable '${name}', which docgen could not trace ` +
          'back to an engine, so their prefix and middleware are unknown.',
        source: sourceAt(analysis, index),
      };
      shared.set(sharedKey(analysis.dir, name), { root, prefix: '', middleware: [], resolved: false, framework, shared: true });
    }
    const constructed = new RegExp(
      `(?:^var\\s+([A-Za-z_]\\w*)[^=\\n]*=|\\.([A-Za-z_]\\w*)\\s*=|\\b([A-Za-z_]\\w*)\\s*:)\\s*([A-Za-z_]\\w*)\\.(?:${constructorAlternation})\\s*\\(`,
      'gm',
    );
    for (const match of analysis.masked.matchAll(constructed)) {
      const framework = frameworkOf(analysis, match[4] as string);
      if (framework === undefined) continue;
      const name = match[1] ?? `.${match[2] ?? match[3] ?? ''}`;
      shared.set(sharedKey(analysis.dir, name), { root: newRoot(), prefix: '', middleware: [], resolved: true, framework, shared: true });
    }
  }

  /** Does this function read or change a router that other functions also see? */
  const touchesShared = (item: Located): boolean => {
    const body = item.analysis.masked.slice(item.fn.body.start, item.fn.body.end);
    for (const key of shared.keys()) {
      const [dir, name] = key.split('\u0000') as [string, string];
      if (dir !== item.analysis.dir) continue;
      const pattern = name.startsWith('.') ? new RegExp(`\\.${name.slice(1)}\\b`) : new RegExp(`\\b${name}\\b`);
      if (pattern.test(body)) return true;
    }
    return false;
  };
  const sharedTouchers = new Set<string>();
  if (shared.size > 0) {
    for (const analysis of analyses) for (const fn of analysis.functions) if (touchesShared({ analysis, fn })) sharedTouchers.add(fnKey({ analysis, fn }));
  }

  /** Directory a package qualifier refers to: the longest scanned directory the import path ends with. */
  function dirOfImport(analysis: GoFileAnalysis, alias: string): string | undefined {
    const importPath = analysis.imports.get(alias);
    return importPath === undefined ? undefined : resolveGoImportDir(importPath, byDir.keys());
  }

  /** Functions a call could refer to. More than one means the call is ambiguous. */
  function candidates(analysis: GoFileAnalysis, receiver: string | undefined, name: string): readonly Located[] {
    const isQualified = receiver !== undefined && analysis.imports.has(receiver);
    const dir = isQualified ? dirOfImport(analysis, receiver) : analysis.dir;
    if (dir === undefined) return [];
    // `pkg.Func` and a bare `Func` name plain functions; `x.method` names a method.
    const wantsMethod = receiver !== undefined && !isQualified;
    return (byName.get(`${dir}\u0000${name}`) ?? []).filter((item) => wantsMethod === (item.fn.receiverType !== undefined));
  }

  /** The placeholder root for "whatever router this function returns". */
  const resultRoots = new Map<string, RouterRoot>();
  const resultRootOf = (item: Located): RouterRoot => {
    const key = fnKey(item);
    let root = resultRoots.get(key);
    if (root === undefined) {
      root = newRoot();
      resultRoots.set(key, root);
    }
    return root;
  };

  function evaluateFunction(item: Located, env: Env, context: Omit<Context, 'owner'>): void {
    evaluations += 1;
    if (evaluations > MAX_EVALUATIONS) {
      if (!limitReported) {
        limitReported = true;
        gap(
          'go-route-evaluation-limit',
          `Route registration in this repository fans out through more than ${MAX_EVALUATIONS} function calls, so ` +
            'evaluation stopped here and some routes may be missing.',
          item.analysis,
          item.fn.start,
        );
      }
      return;
    }
    evaluated.add(fnKey(item));
    evaluateSpan(item.analysis, item.fn.body, env, { ...context, owner: item });

    // `return r`: whoever calls this function gets the router built here.
    const { masked } = item.analysis;
    for (const match of masked.slice(item.fn.body.start, item.fn.body.end).matchAll(/\breturn\s+([A-Za-z_][\w.]*)/g)) {
      const returned = env.get(match[1] as string);
      if (returned === undefined) continue;
      const placeholder = find(resultRootOf(item));
      const actual = find(returned.root);
      if (placeholder !== actual && resultRootOf(item).alias === undefined) {
        actual.mounts.push(...placeholder.mounts);
        placeholder.mounts = [];
        placeholder.alias = actual;
      }
      break;
    }
  }

  function evaluateSpan(analysis: GoFileAnalysis, span: GoSpan, env: Env, context: Context): void {
    const { masked, stripped } = analysis;
    const text = (item: GoSpan): string => stripped.slice(item.start, item.end);
    const ownerKey = fnKey(context.owner);
    let skipUntil = span.start;

    // `Server{router: r}` and `s.router = r`: a router field filled from a local.
    const bindings = [...masked.slice(span.start, span.end).matchAll(/(?:\.([A-Za-z_]\w*)\s*=(?!=)|\b([A-Za-z_]\w*)\s*:)\s*([A-Za-z_]\w*)\s*(?=[,}\n;])/g)];
    let nextBinding = 0;
    const bindFieldsBefore = (offset: number): void => {
      while (nextBinding < bindings.length) {
        const binding = bindings[nextBinding] as RegExpExecArray;
        if (span.start + binding.index >= offset) return;
        nextBinding += 1;
        const key = sharedKey(analysis.dir, `.${binding[1] ?? binding[2] ?? ''}`);
        const local = env.get(binding[3] as string);
        if (local === undefined || !shared.has(key)) continue;
        local.shared = true;
        shared.set(key, local);
      }
    };

    for (const call of goCallsIn(masked, span)) {
      // Calls inside a nested router closure were evaluated with that closure's
      // environment; reading them again here would bind them to the outer one.
      if (call.nameStart < skipUntil) continue;
      bindFieldsBefore(call.start);

      const state = stateOfCall(call);
      if (state !== undefined) assignIfBound(call, state);

      const receiverState = call.receiverSpan === undefined ? undefined : resolveExpression(call.receiverSpan);
      const nested = closureOf(call, receiverState);
      if (nested !== undefined) {
        const child: Env = new Map(env);
        child.set(nested.param, nested.state);
        evaluateSpan(analysis, nested.body, child, context);
        skipUntil = nested.body.end;
        continue;
      }

      if (call.name === 'Use' && receiverState !== undefined) {
        attachUse(call, receiverState);
        continue;
      }
      if (call.name === 'Mount' && receiverState !== undefined) {
        mount(call, receiverState, call.args[0], call.args[1]);
        continue;
      }
      // chi's `Match(rctx, method, path)` is a lookup, not a registration.
      if (call.name === 'Match' && receiverState !== undefined && (receiverState.framework === 'gin' || receiverState.framework === 'echo')) {
        registerMatch(call, receiverState);
        continue;
      }
      // `api.Options(APIv1)` in PhotoPrism: a function of another package of
      // the repository that happens to share a verb's name. A package is never
      // a router, so it is followed like any function handed one.
      const packageCall =
        receiverState === undefined &&
        call.receiver !== undefined &&
        analysis.imports.has(call.receiver) &&
        frameworkOf(analysis, call.receiver) === undefined;
      if (!packageCall && call.receiver !== undefined && (VERBS.has(call.name) || TITLE_VERBS.has(call.name))) {
        registerVerb(call, receiverState);
        continue;
      }
      if (!packageCall && HANDLE_NAMES.has(call.name)) {
        registerHandle(call, receiverState);
        continue;
      }
      if ((call.name === 'Any' || call.name === 'All') && receiverState !== undefined) {
        const literal = call.args[0] === undefined ? undefined : constants.evaluate(text(call.args[0]), analysis, { helpers: true })?.value;
        gap(
          'go-route-any-method',
          `${call.receiver ?? ''}.${call.name}(${literal === undefined ? '...' : `"${joinPath(receiverState.prefix, literal)}"`}) ` +
            'answers every HTTP method, so it is not listed as individual endpoints.',
          analysis,
          call.nameStart,
        );
        continue;
      }
      if (state === undefined && !followRegistration(call)) evaluateInCallOrder(call);
    }
    bindFieldsBefore(span.end);

    /**
     * The value of a path argument: a literal, a string constant, a `+` of
     * those, or a one-argument call around one — PhotoPrism wraps every
     * top-level path in `conf.BaseUri(...)`, which prepends a base path only
     * when one is configured. What such a helper does is not visible here, so
     * the path is documented as its argument and a gap says so.
     */
    function pathOf(call: GoCall, arg: GoSpan): string | undefined {
      return pathValue(call, arg)?.value;
    }

    function pathValue(call: GoCall, arg: GoSpan): { value: string; viaHelper: boolean } | undefined {
      const resolved = constants.evaluate(text(arg), analysis, { helpers: true });
      if (resolved === undefined) return undefined;
      if (resolved.helpers.length > 0) {
        const helpers = [...new Set(resolved.helpers)].map((name) => `${name}(...)`).join(', ');
        gap(
          'go-route-path-helper',
          `${call.receiver === undefined ? '' : `${call.receiver}.`}${call.name}(${text(arg).trim()}, ...) builds its path with ${helpers}, ` +
            `which docgen read as returning "${resolved.value}" unchanged; anything it adds at run time (a configured ` +
            'base path, say) is missing from the documented path.',
          analysis,
          call.nameStart,
        );
      }
      return { value: resolved.value, viaHelper: resolved.helpers.length > 0 };
    }

    /** Gin and Echo `Match([]string{"GET", "HEAD"}, "/p", h)`: one route per listed method. */
    function registerMatch(call: GoCall, receiverState: RouterState): void {
      const [methodsArg, pathArg] = call.args;
      if (methodsArg === undefined || pathArg === undefined) return;
      const label = `${call.receiver ?? ''}.${call.name}(${text(methodsArg).trim()}, ...)`;
      const methods = constants.evaluateStringSlice(localSlice(methodsArg) ?? text(methodsArg), analysis);
      if (methods === undefined) {
        gap(
          'go-route-method-unresolved',
          `${label} registers a route for a list of HTTP methods docgen could not read, so it is not documented.`,
          analysis,
          call.nameStart,
        );
        return;
      }
      const upper = [...new Set(methods.map((method) => method.toUpperCase()))];
      const unlisted = upper.filter((method) => !VERBS.has(method));
      if (unlisted.length > 0) {
        gap(
          'go-route-method-unlisted',
          `${label} also answers ${unlisted.join(', ')}, which docgen does not list as endpoints.`,
          analysis,
          call.nameStart,
        );
      }
      for (const method of upper) {
        if (VERBS.has(method)) emit(call, receiverState, method as HttpMethod, pathArg, call.args.slice(2));
      }
    }

    /**
     * `methods := []string{...}` earlier in the same function, for a `Match`
     * handed a local: PhotoPrism's `/api/v1/echo`. Read as straight-line code,
     * so the last such assignment before the call wins.
     */
    function localSlice(arg: GoSpan): string | undefined {
      const name = text(arg).trim();
      if (!/^[A-Za-z_]\w*$/.test(name)) return undefined;
      const body = context.owner.fn.body;
      const before = masked.slice(body.start, arg.start);
      const assignments = [...before.matchAll(new RegExp(`(?:^|[^\\w.])${name}\\s*:?=\\s*\\[\\]\\s*string\\s*\\{`, 'g'))];
      const last = assignments[assignments.length - 1];
      if (last === undefined) return undefined;
      const open = body.start + last.index + last[0].length - 1;
      const close = matchingClose(masked, open);
      return close === -1 || close > arg.start ? undefined : stripped.slice(masked.lastIndexOf('[', open), close + 1);
    }

    /** A router produced by this call: a constructor, a sub-group, or a function returning one. */
    function stateOfCall(call: GoCall): RouterState | undefined {
      if (call.receiver !== undefined && /^[A-Za-z_]\w*$/.test(call.receiver)) {
        const framework = frameworkOf(analysis, call.receiver);
        if (framework !== undefined) {
          return CONSTRUCTORS[framework].includes(call.name)
            ? { root: newRoot(), prefix: '', middleware: [], resolved: true, framework }
            : undefined;
        }
      }
      if (call.receiver !== undefined && (call.name === 'Group' || call.name === 'With' || call.name === 'Route')) {
        const base = call.receiverSpan === undefined ? undefined : resolveExpression(call.receiverSpan);
        if (base === undefined) return undefined;
        const derived = { root: base.root, resolved: base.resolved, ...(base.framework === undefined ? {} : { framework: base.framework }) };
        const first = call.args[0];
        if (call.name === 'With') {
          return { ...derived, prefix: base.prefix, middleware: [...base.middleware, ...call.args.map((arg) => use(text(arg)))] };
        }
        if (first === undefined || /^\s*func\b/.test(masked.slice(first.start, first.end))) {
          return { ...derived, prefix: base.prefix, middleware: [...base.middleware] };
        }
        const literal = pathOf(call, first);
        if (literal === undefined) {
          gap(
            'go-route-path-unresolved',
            `The prefix of ${call.receiver}.${call.name}(${text(first).trim()}) is computed, so the routes below it are documented without it.`,
            analysis,
            call.nameStart,
          );
        }
        const rest = call.args.slice(1).filter((arg) => !isRouterClosure(arg));
        return {
          ...derived,
          prefix: `${base.prefix}/${literal ?? ''}`,
          middleware: [...base.middleware, ...rest.map((arg) => use(text(arg)))],
          resolved: base.resolved && literal !== undefined,
        };
      }
      // `r := NewRouter()` where NewRouter builds and returns a router.
      const targets = candidates(analysis, call.receiver, call.name);
      const only = targets.length === 1 ? targets[0] : undefined;
      if (only !== undefined && ROUTER_TYPE.test(only.fn.result) && !only.fn.params.some((param) => ROUTER_TYPE.test(param.type))) {
        const framework = frameworkOfType(only.analysis, only.fn.result);
        return { root: resultRootOf(only), prefix: '', middleware: [], resolved: true, ...(framework === undefined ? {} : { framework }) };
      }
      return undefined;
    }

    function use(expression: string, scope?: string): MiddlewareUse {
      return { name: goMiddlewareName(expression), ...(scope === undefined ? {} : { scope }) };
    }

    function attachUse(call: GoCall, receiverState: RouterState): void {
      // `app.Use("/admin", mw)`: the string is where the middleware applies,
      // not a middleware.
      const first = call.args[0];
      const scopeLiteral = first === undefined ? undefined : goStringLiteral(text(first));
      const scope = scopeLiteral === undefined ? undefined : joinPath('', `${receiverState.prefix}/${scopeLiteral}`);
      const site = sourceAt(analysis, call.nameStart);
      for (const arg of scopeLiteral === undefined ? call.args : call.args.slice(1)) {
        receiverState.middleware.push({
          ...use(text(arg), scope),
          site,
          ...(receiverState.shared === true ? { entry: context.entry } : {}),
        });
      }
    }

    function assignIfBound(call: GoCall, bound: RouterState): void {
      // Only when the call is the whole right-hand side: `x := r.Group("/a").Use(m)` binds something else.
      if (/^\s*\./.test(masked.slice(call.close + 1, call.close + 40))) return;
      const assignment = /(?:^|[\s;{(])([A-Za-z_][\w.]*)\s*(:?)=\s*$/.exec(masked.slice(Math.max(span.start, call.start - 120), call.start));
      const target = assignment?.[1];
      if (target === undefined) return;
      const before = env.get(target);
      env.set(target, bound);
      // `s.api = s.router.Group("/api")`: other methods read the field too.
      if (target.includes('.')) {
        bound.shared = true;
        shared.set(sharedKey(analysis.dir, `.${target.split('.').pop() ?? ''}`), bound);
        return;
      }
      // `APIv1 = router.Group("/api/v1")`: a plain `=` to a package variable,
      // not shadowed by a local or a parameter, fills it for every reader.
      const key = sharedKey(analysis.dir, target);
      if (assignment?.[2] === '' && shared.has(key) && (before === undefined || before.shared === true)) {
        bound.shared = true;
        shared.set(key, bound);
      }
    }

    /** A router value named by an expression: a variable, a field, or a chain of group calls. */
    function resolveExpression(expression: GoSpan): RouterState | undefined {
      const raw = stripped.slice(expression.start, expression.end);
      const trimmed = raw.trim();
      if (/^[A-Za-z_][\w.]*$/.test(trimmed)) {
        const local = env.get(trimmed);
        if (local !== undefined) return local;
        const segments = trimmed.split('.');
        const name = segments.length === 1 ? trimmed : `.${segments[segments.length - 1] ?? ''}`;
        return shared.get(sharedKey(analysis.dir, name));
      }
      if (!trimmed.endsWith(')')) return undefined;
      // The expression is itself a call: find it among the calls of this span by its closing paren.
      const offset = expression.start + raw.indexOf(trimmed);
      const inner = goCallsIn(masked, { start: offset, end: offset + trimmed.length }).find(
        (candidate) => candidate.close === offset + trimmed.length - 1 && candidate.start === offset,
      );
      return inner === undefined ? undefined : stateOfCall(inner);
    }

    function isRouterClosure(arg: GoSpan): boolean {
      const header = /^\s*func\s*\(\s*[A-Za-z_]\w*\s+([^)]*)\)/.exec(masked.slice(arg.start, arg.end));
      return header?.[1] !== undefined && ROUTER_TYPE.test(header[1]);
    }

    /** `r.Route("/p", func(r chi.Router) { ... })`: a body whose parameter is the sub-router. */
    function closureOf(
      call: GoCall,
      receiverState: RouterState | undefined,
    ): { param: string; state: RouterState; body: GoSpan } | undefined {
      if (receiverState === undefined || (call.name !== 'Route' && call.name !== 'Group')) return undefined;
      const arg = call.args.find(isRouterClosure);
      if (arg === undefined) return undefined;
      const param = /^\s*func\s*\(\s*([A-Za-z_]\w*)/.exec(masked.slice(arg.start, arg.end))?.[1];
      const open = masked.indexOf('{', masked.indexOf(')', arg.start));
      const close = open === -1 ? -1 : matchingClose(masked, open);
      const closureState = stateOfCall(call);
      if (param === undefined || close === -1 || closureState === undefined) return undefined;
      return { param, state: closureState, body: { start: open + 1, end: close } };
    }

    /** Place a sub-router under a prefix of this one: chi/Fiber `Mount`, net/http `StripPrefix`. */
    function mount(call: GoCall, parent: RouterState, prefixArg: GoSpan | undefined, subArg: GoSpan | undefined, prefixOverride?: string): void {
      if (subArg === undefined) return;
      const sub = resolveExpression(subArg);
      if (sub === undefined) {
        // A bare name is a router docgen lost track of; a call into another
        // package is usually a third-party handler with no routes of ours.
        if (/^\s*[A-Za-z_][\w.]*\s*$/.test(text(subArg))) {
          gap(
            'go-route-group-unresolved',
            `${call.receiver ?? ''}.${call.name}(...) mounts '${text(subArg).trim()}', which docgen could not trace to a router, ` +
              'so any routes on it are documented without this prefix or not at all.',
            analysis,
            call.nameStart,
          );
        }
        return;
      }
      const literal = prefixOverride ?? (prefixArg === undefined ? undefined : pathOf(call, prefixArg));
      if (literal === undefined) {
        gap(
          'go-route-path-unresolved',
          `The prefix of ${call.receiver ?? ''}.${call.name}(${prefixArg === undefined ? '' : text(prefixArg).trim()}, ...) is computed, ` +
            'so the routes of the router it mounts are documented without it.',
          analysis,
          call.nameStart,
        );
      }
      const target = find(sub.root);
      if (target === find(parent.root)) return;
      target.mounts.push({
        parent: parent.root,
        prefix: `${parent.prefix}/${literal ?? ''}`,
        middleware: [...parent.middleware],
        resolved: parent.resolved && literal !== undefined,
      });
    }

    function registerVerb(call: GoCall, receiverState: RouterState | undefined): void {
      const first = call.args[0];
      if (first === undefined) return;
      if (receiverState !== undefined) {
        emit(call, receiverState, call.name.toUpperCase() as HttpMethod, first, call.args.slice(1));
        return;
      }
      // Not proven to be a router. HTTP clients, caches and session stores have
      // the same method names, so nothing is published. Only a call with the
      // unmistakable shape of a registration is even mentioned.
      const literal = goStringLiteral(text(first));
      const handler = call.args[call.args.length - 1];
      const handlerText = handler === undefined || call.args.length < 2 ? '' : text(handler).trim();
      const titleCaseIsARoute = analysis.frameworks.includes('fiber') || analysis.frameworks.includes('chi');
      const looksLikeRoute =
        (VERBS.has(call.name) || titleCaseIsARoute) &&
        /^[A-Za-z_][\w.]*$/.test(call.receiver ?? '') &&
        !analysis.imports.has((call.receiver ?? '').split('.')[0] ?? '') &&
        literal !== undefined &&
        literal.startsWith('/') &&
        (/^func\b/.test(handlerText) || /^[A-Za-z_][\w.]*(?:\([^()]*\))?$/.test(handlerText)) &&
        !/^(?:nil|true|false)$/.test(handlerText) &&
        // A one-letter value is a context or a buffer, not a handler.
        handlerText.length > 1;
      if (!looksLikeRoute) return;
      unproven.push({
        fn: ownerKey,
        receiver: (call.receiver ?? '').split('.')[0] ?? '',
        gap: {
          extractor: 'endpoints',
          kind: 'go-route-group-unresolved',
          message:
            `${call.receiver ?? ''}.${call.name}("${literal ?? ''}", ...) looks like a route registration, but docgen could not ` +
            `prove '${call.receiver ?? ''}' is a router, so it is not documented.`,
          source: sourceAt(analysis, call.nameStart),
        },
      });
    }

    function registerHandle(call: GoCall, receiverState: RouterState | undefined): void {
      // `http.HandleFunc` registers on the default mux, which is a root router.
      const registersOnDefaultMux =
        receiverState === undefined && call.receiver !== undefined && call.name !== 'Add' && frameworkOf(analysis, call.receiver) === 'net/http';
      const routerState = receiverState ?? (registersOnDefaultMux ? defaultMux() : undefined);
      const first = call.args[0];
      if (routerState === undefined || first === undefined) return;
      const literal = pathOf(call, first);

      // Gin `Handle("GET", "/p", h)`, chi `Method("GET", "/p", h)`, Echo `Add("GET", "/p", h)`.
      const second = call.args[1];
      if (literal !== undefined && VERBS.has(literal.toUpperCase()) && call.args.length >= 3 && second !== undefined) {
        emit(call, routerState, literal.toUpperCase() as HttpMethod, second, call.args.slice(2));
        return;
      }
      // Gin `Handle(header.MethodPropfind, path, h)`: a WebDAV or other
      // extension method, now that `header.MethodPropfind` resolves. Not a path.
      if (literal !== undefined && /^[A-Z]+$/.test(literal) && call.args.length >= 3 && call.name !== 'HandleFunc') {
        gap(
          'go-route-method-unlisted',
          `${call.receiver ?? ''}.${call.name}("${literal}", ${second === undefined ? '' : text(second).trim()}, ...) registers the ` +
            `${literal} method, which docgen does not list as an endpoint.`,
          analysis,
          call.nameStart,
        );
        return;
      }
      if (call.name === 'Add') return;
      // net/http since Go 1.22: `mux.HandleFunc("GET /items/{id}", h)`.
      const pattern = literal === undefined ? null : /^([A-Z]+)\s+(\S+)$/.exec(literal);
      if (pattern !== null && VERBS.has(pattern[1] as string)) {
        const routePath = (pattern[2] as string).replace(/^[^/]+/, '');
        pushRoute(call, routerState, pattern[1] as HttpMethod, routePath, call.args.slice(1));
        return;
      }
      if (literal === undefined) {
        gap('go-route-path-unresolved', `The pattern of ${call.receiver ?? ''}.${call.name}(...) is computed, so the route is not documented.`, analysis, call.nameStart);
        return;
      }
      // `mux.Handle("/api/", http.StripPrefix("/api", api))` mounts another mux.
      if (second !== undefined && mountsHandler(call, routerState, second)) return;
      gap(
        'go-route-any-method',
        `${call.receiver ?? ''}.${call.name}("${joinPath(routerState.prefix, literal)}") declares no HTTP method and answers all of them, ` +
          'so it is not listed as individual endpoints.',
        analysis,
        call.nameStart,
      );
    }

    /** True when the handler argument is itself a router, mounted with or without `StripPrefix`. */
    function mountsHandler(call: GoCall, parent: RouterState, handlerArg: GoSpan): boolean {
      const strip = goCallsIn(masked, handlerArg).find((inner) => inner.name === 'StripPrefix' && inner.args.length === 2);
      if (strip !== undefined) {
        const stripped0 = strip.args[0] as GoSpan;
        const inner = strip.args[1] as GoSpan;
        if (resolveExpression(inner) === undefined) return false;
        mount(call, parent, stripped0, inner);
        return true;
      }
      // A mux handed over whole keeps its own full patterns.
      if (resolveExpression(handlerArg) === undefined) return false;
      mount(call, parent, undefined, handlerArg, '');
      return true;
    }

    function emit(call: GoCall, routerState: RouterState, method: HttpMethod, pathArg: GoSpan, handlers: readonly GoSpan[]): void {
      const resolved = pathValue(call, pathArg);
      if (resolved === undefined) {
        gap(
          'go-route-path-unresolved',
          `The path of ${call.receiver ?? ''}.${call.name}(${text(pathArg).trim()}, ...) is computed, so the route is not documented.`,
          analysis,
          call.nameStart,
        );
        return;
      }
      pushRoute(call, routerState, method, resolved.value, handlers, resolved.viaHelper);
    }

    function pushRoute(
      call: GoCall,
      routerState: RouterState,
      method: HttpMethod,
      routePath: string,
      handlers: readonly GoSpan[],
      viaHelper = false,
    ): void {
      // Gin and Fiber take (middleware..., handler); Echo takes (handler, middleware...).
      const framework = routerState.framework ?? (analysis.frameworks.length === 1 ? analysis.frameworks[0] : undefined);
      const handlerFirst = framework === 'echo';
      const handlerArg = handlerFirst ? handlers[0] : handlers[handlers.length - 1];
      const inline = (handlerFirst ? handlers.slice(1) : handlers.slice(0, -1)).map((arg) => use(text(arg)));
      const handler = handlerArg === undefined ? undefined : handlerRef(text(handlerArg).trim());
      pending.push({
        root: routerState.root,
        method,
        relativePath: routePath === '' ? routerState.prefix : `${routerState.prefix}/${routePath}`,
        uses: [...routerState.middleware, ...inline],
        resolved: routerState.resolved,
        source: sourceAt(analysis, call.nameStart),
        ...(handler === undefined ? {} : { handler }),
        entry: context.entry,
        viaHelper,
      });
    }

    function handlerRef(expression: string): SourceRef | undefined {
      const named = /^(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)$/.exec(expression);
      if (named === null) return undefined;
      const targets = candidates(analysis, named[1], named[2] as string);
      const only = targets.length === 1 ? targets[0] : undefined;
      return only === undefined ? undefined : sourceAt(only.analysis, only.fn.start);
    }

    /**
     * A call that hands a router to another function: follow it and register
     * what it registers. Returns true when the call did pass a router.
     */
    function followRegistration(call: GoCall): boolean {
      const passed = call.args.map((arg) => resolveExpression(arg));
      if (!passed.some((item) => item !== undefined)) return false;
      const label = `${call.receiver === undefined ? '' : `${call.receiver}.`}${call.name}`;
      const targets = candidates(analysis, call.receiver, call.name);

      if (targets.length === 0) {
        // A router handed to code outside the repository (a third-party
        // `pprof.Register(r)`) can gain routes docgen will never see. The
        // standard library registers none, so it is not worth a warning.
        const importPath = call.receiver === undefined ? undefined : analysis.imports.get(call.receiver);
        if (importPath === undefined || !(importPath.split('/')[0] ?? '').includes('.')) return true;
        gap(
          'go-route-group-unresolved',
          `${label}(...) is passed a router but is not defined in this repository, so any routes it registers are not documented.`,
          analysis,
          call.nameStart,
        );
        return true;
      }
      if (targets.length > 1) {
        gap(
          'go-route-group-unresolved',
          `${label}(...) matches ${targets.length} functions (${targets.map((item) => item.analysis.file).sort().join(', ')}), ` +
            'so docgen cannot tell which one receives this router; their routes are documented without its prefix.',
          analysis,
          call.nameStart,
        );
        return true;
      }
      const target = targets[0] as Located;
      const child: Env = new Map();
      const signature: string[] = [];
      passed.forEach((routerState, index) => {
        const param = target.fn.params[index];
        if (routerState === undefined || param === undefined || param.name === '') return;
        child.set(param.name, routerState);
        signature.push(`${index}:${rootId(find(routerState.root))}:${routerState.prefix}`);
      });
      // Re-entering a function already being evaluated with the same router
      // registers nothing new, and without this a self-recursive registrar
      // multiplies its work at every level.
      const frame = `${fnKey(target)}|${signature.join(',')}`;
      if (child.size === 0 || context.depth >= MAX_DEPTH || context.stack.has(frame)) return true;
      followed.add(fnKey(target));
      evaluateFunction(target, child, { entry: context.entry, depth: context.depth + 1, stack: new Set([...context.stack, frame]) });
      return true;
    }

    /**
     * `s.routes()` then `s.protect()`: methods that work on a router held in a
     * struct or package variable are evaluated where they are called, so `Use`
     * lands before or after the routes exactly as it does at run time.
     */
    function evaluateInCallOrder(call: GoCall): void {
      if (sharedTouchers.size === 0) return;
      const target = calleeTouchingShared(analysis, call);
      if (target === undefined || evaluated.has(fnKey(target)) || context.depth >= MAX_DEPTH) return;
      evaluateFunction(target, new Map(), { entry: context.entry, depth: context.depth + 1, stack: context.stack });
    }
  }

  /** The single in-repo function a call names, when that function works on a shared router. */
  function calleeTouchingShared(analysis: GoFileAnalysis, call: GoCall): Located | undefined {
    if (call.receiver !== undefined && !/^[A-Za-z_]\w*$/.test(call.receiver)) return undefined;
    const targets = candidates(analysis, call.receiver, call.name).filter((item) => sharedTouchers.has(fnKey(item)));
    return targets.length === 1 ? targets[0] : undefined;
  }

  const rootIds = new Map<RouterRoot, number>();
  function rootId(root: RouterRoot): number {
    let id = rootIds.get(root);
    if (id === undefined) {
      id = rootIds.size + 1;
      rootIds.set(root, id);
    }
    return id;
  }

  let defaultMuxState: RouterState | undefined;
  function defaultMux(): RouterState {
    defaultMuxState ??= { root: newRoot(), prefix: '', middleware: [], resolved: true, framework: 'net/http' };
    return defaultMuxState;
  }

  const all: Located[] = analyses.flatMap((analysis) => analysis.functions.map((fn) => ({ analysis, fn })));
  const takesRouter = (item: Located): boolean => item.fn.params.some((param) => ROUTER_TYPE.test(param.type));

  // Functions that work on a shared router and are called from another
  // function are evaluated at that call, in order, not on their own.
  const calledInOrder = new Set<string>();
  if (sharedTouchers.size > 0) {
    for (const item of all) {
      for (const call of goCallsIn(item.analysis.masked, item.fn.body)) {
        const target = calleeTouchingShared(item.analysis, call);
        if (target !== undefined && fnKey(target) !== fnKey(item)) calledInOrder.add(fnKey(target));
      }
    }
  }

  const asEntry = (item: Located, env: Env): void => {
    const key = fnKey(item);
    evaluateFunction(item, env, { entry: key, depth: 0, stack: new Set([`${key}|entry`]) });
  };

  // Entry points first: any function with no router parameter may create an engine.
  for (const item of all) {
    if (!takesRouter(item) && !calledInOrder.has(fnKey(item))) asEntry(item, new Map());
  }
  // A cycle of shared-router methods has no first caller; evaluate what is left.
  for (const item of all) {
    if (!takesRouter(item) && !evaluated.has(fnKey(item))) asEntry(item, new Map());
  }

  // Whatever takes a router but was never handed one that could be traced
  // still declares routes. They exist; only where they are mounted is unknown.
  for (const item of all) {
    if (evaluated.has(fnKey(item))) continue;
    const env: Env = new Map();
    const signature: string[] = [];
    item.fn.params.forEach((param, index) => {
      if (!ROUTER_TYPE.test(param.type) || param.name === '') return;
      const framework = frameworkOfType(item.analysis, param.type);
      const root = newRoot();
      env.set(param.name, { root, prefix: '', middleware: [], resolved: false, ...(framework === undefined ? {} : { framework }) });
      signature.push(`${index}:${rootId(root)}:`);
    });
    const before = pending.length;
    const key = fnKey(item);
    evaluateFunction(item, env, { entry: key, depth: 0, stack: new Set([`${key}|${signature.join(',')}`]) });
    if (pending.length > before) {
      gap(
        'go-route-group-unresolved',
        `${item.fn.name}(...) registers ${pending.length - before} route(s) on a router it receives, but no call that passes it ` +
          'a traceable group was found, so they are documented without their mount prefix.',
        item.analysis,
        item.fn.start,
      );
    }
  }

  // A function reached with a real router explained its receiver after all.
  const paramsOf = new Map<string, ReadonlySet<string>>();
  for (const item of all) paramsOf.set(fnKey(item), new Set(item.fn.params.map((param) => param.name)));
  for (const item of unproven) {
    if (followed.has(item.fn) && paramsOf.get(item.fn)?.has(item.receiver) === true) continue;
    gaps.push(item.gap);
  }

  /** Every place a router ends up: its mount prefixes, composed through its parents. */
  function placements(
    root: RouterRoot,
    seen: ReadonlySet<RouterRoot>,
  ): readonly { prefix: string; middleware: readonly MiddlewareUse[]; resolved: boolean }[] {
    const actual = find(root);
    if (actual.mounts.length === 0 || seen.has(actual)) return [{ prefix: '', middleware: [], resolved: !seen.has(actual) }];
    return actual.mounts.flatMap((item) =>
      placements(item.parent, new Set([...seen, actual])).map((parent) => ({
        prefix: `${parent.prefix}${item.prefix}`,
        middleware: [...parent.middleware, ...item.middleware],
        resolved: parent.resolved && item.resolved,
      })),
    );
  }

  const routes: RawGoRoute[] = [];
  const reported = new Set<string>();
  const once = (key: string, report: () => void): void => {
    if (reported.has(key)) return;
    reported.add(key);
    report();
  };
  for (const route of pending) {
    const actual = find(route.root);
    if (actual.untraced !== undefined) {
      const { kind, message, source } = actual.untraced;
      once(`untraced:${rootId(actual)}`, () => gaps.push({ extractor: 'endpoints', kind, message, source }));
    }
    const local = joinPath('', route.relativePath);
    const applies = (item: MiddlewareUse): boolean => {
      if (item.scope !== undefined && item.scope !== '/' && local !== item.scope && !local.startsWith(`${item.scope}/`)) return false;
      if (item.entry === undefined || item.entry === route.entry) return true;
      // Attached in one function, registered in another, and nothing in the
      // repository shows which runs first: saying "protected" would be a guess.
      const site = item.site ?? route.source;
      once(`order:${site.file}:${site.line ?? 0}:${item.name}`, () =>
        gaps.push({
          extractor: 'endpoints',
          kind: 'go-middleware-order-unresolved',
          message:
            `${item.name} is attached with Use() in a different function from the one that registers routes on the same ` +
            'router, and the order they run in is not visible, so it is not shown on those routes.',
          source: site,
        }),
      );
      return false;
    };
    const own = route.uses.filter(applies).map((item) => item.name);
    for (const placement of placements(route.root, new Set())) {
      routes.push({
        method: route.method,
        rawPath: `${placement.prefix}${route.relativePath}`,
        middleware: [...placement.middleware.map((item) => item.name), ...own],
        source: route.source,
        ...(route.handler === undefined ? {} : { handler: route.handler }),
        resolved: route.resolved && placement.resolved,
        ...(route.viaHelper ? { viaHelper: true } : {}),
      });
    }
  }

  return { routes, gaps };
}

/** Directory of a repo-relative POSIX file, '' for the root. */
export function goDirOf(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
}
