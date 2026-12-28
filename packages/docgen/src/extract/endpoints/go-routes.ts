import type { Gap, SourceRef } from '../../types/core.js';
import type { HttpMethod, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { GoConstantTable } from './go-constants.js';
import type { GoConstantScope } from './go-constants.js';
import { frameworkOfImport, frameworkSpec } from './go-frameworks.js';
import type { GoFramework } from './go-frameworks.js';
import type { PatternSyntax } from './go-dispatch-pattern.js';
import { GoDirResolver, importAliases } from './go-packages.js';
import { baseTypeName } from './go-syntax.js';
import type { GoExpr, GoFileModel, GoFunctionModel, GoStructModel } from './go-syntax.js';
import { evaluateFunction, prescanSharedRouters } from './go-eval.js';
import { finalizeBuilders } from './go-register.js';
import { EMPTY_PROOF, proveGoWrappers } from './go-wrappers.js';
import { typeKey } from './go-wrapper-types.js';
import type { ComboSpec, DispatchCompiler, DispatchSpec, WrapperProof, WrapperSpec } from './go-wrapper-types.js';
import { joinPath } from './paths.js';

/**
 * The evaluator behind Go endpoint extraction: shared state and the final
 * step that turns registrations into routes.
 *
 * Go routers are built imperatively: a group is a value, it is passed to
 * functions in other packages, sub-routers are mounted under a prefix, and
 * middleware attached with `Use` applies only to what is registered afterwards.
 * Reading a route file on its own therefore yields the wrong URL and the wrong
 * middleware. go-eval.ts walks each function's syntax tree in source order,
 * tracking which variables hold a router and at what prefix, and follows a
 * router into the functions it is handed to; go-register.ts gives each router
 * method its meaning. This file holds what they share and composes the result.
 *
 * It is not an interpreter. Branches and loops are read as straight-line code.
 * A call is a route only when its receiver is proven to be a router; anything
 * that merely looks like one is reported as a gap, never published.
 */

export type { GoFramework } from './go-frameworks.js';

export interface GoFileAnalysis {
  readonly file: string;
  /** Directory of the file, '' for the repo root. A Go package is a directory. */
  readonly dir: string;
  readonly packageName: string | undefined;
  readonly model: GoFileModel;
  readonly frameworks: readonly GoFramework[];
  /**
   * A file that imports `net/http` but no router: its functions are handlers
   * and helpers that routes refer to (Portainer keeps each handler method in
   * its own file). It is read for lookups, is evaluated only when it touches
   * a shared router, and is not audited.
   */
  readonly support?: boolean;
  /** Set when the file did not parse completely. */
  readonly syntaxGap?: Gap;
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
  /** The handler upgrades the connection to a WebSocket. */
  readonly websocket?: boolean;
  /** A host, header or query matcher gates the route (gorilla/mux). */
  readonly constrained?: boolean;
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
}

/** One middleware attached to a router, with the limits on where it applies. */
export interface MiddlewareUse {
  readonly name: string;
  /** Normalised path the middleware is limited to: `app.Use("/admin", mw)`. */
  readonly scope?: string;
  /** The entry function under which a router shared between functions gained it. */
  readonly entry?: string;
  readonly site?: SourceRef;
}

export interface Mount {
  readonly parent: RouterRoot;
  readonly prefix: string;
  readonly middleware: readonly MiddlewareUse[];
  readonly resolved: boolean;
}

/**
 * The router a group belongs to. Routes are recorded against it and given
 * their final prefix only at the end, because a sub-router is usually filled
 * in before — or in a different function from — the `Mount` that places it.
 */
export interface RouterRoot {
  alias?: RouterRoot;
  mounts: Mount[];
  /** Middleware that applies to every route of this router, whenever attached (Echo `e.Use`, gorilla/mux `Use`). */
  orderFree: MiddlewareUse[];
  /** Said once when routes are published from a router that could not be traced. */
  untraced?: { kind: string; message: string; source: SourceRef };
}

export interface RouterState {
  readonly kind: 'router';
  root: RouterRoot;
  prefix: string;
  /** Mutable on purpose: `Use` changes what later registrations on this router see. */
  middleware: MiddlewareUse[];
  resolved: boolean;
  framework?: GoFramework;
  /** Held in a package variable or struct field, so several functions see it. */
  shared?: boolean;
  /** The framework's root object (`echo.New()`, `*echo.Echo`), not a group of it. */
  isRoot?: boolean;
  /** gorilla/mux: methods a `Methods(...).Subrouter()` restricts every route of this router to. */
  methods?: readonly string[];
  /** A value of a proven router wrapper type of the repository (go-wrappers.ts); calls go through its methods. */
  wrapper?: WrapperSpec;
  /**
   * The wrapper's group prefix, concatenated exactly as the wrapper does
   * (`r.prefix + p`). Mutable on purpose: a prefix-stack group pushes onto it
   * while its function runs and restores it afterwards.
   */
  stackPrefix?: string;
}

/** What a wrapper's combo method returns (`m.Combo("/x")`): routes at one path, one call per method. */
export interface ComboValue {
  readonly kind: 'combo';
  readonly router: RouterState;
  readonly spec: ComboSpec;
  readonly pathArg?: GoExpr;
  /** Handler and middleware arguments the combo keeps for every route. */
  readonly handlers: readonly GoExpr[];
}

/** The group object a dispatch method hands to its callback (go-wrapper-dispatch.ts): its matchers are routes below one catch-all. */
export interface DispatchValue {
  readonly kind: 'dispatch';
  readonly spec: DispatchSpec;
  /** The router the catch-all is registered on. */
  readonly router: RouterState;
  /** The catch-all's path without the catch-all; undefined when the matchers are not tried on the end of it. */
  readonly base: string | undefined;
  readonly viaHelper: boolean;
  /** The group's own prefix stack, undefined below a computed prefix. Mutable, as on a wrapper. */
  prefix: string | undefined;
  middleware: GoExpr[];
  /** Routes read, and matchers (or places that may add some) that could not be. */
  readonly tally: { routes: number; unresolved: number };
}

/** A matcher's pattern compiled ahead of the matcher: `p := g.PatternRegexp("/<name>", mw...)`. */
export interface PatternValue {
  readonly kind: 'pattern';
  readonly type: string;
  readonly text: string;
  readonly syntax: PatternSyntax;
  readonly middleware: readonly GoExpr[];
}

/** A gorilla/mux `*Route` being built by a chain such as `r.Path(p).Methods("GET").HandlerFunc(h)`. */
export interface RouteBuilder {
  readonly kind: 'route';
  readonly router: RouterState;
  /** The path, '' until set; `unresolved` when computed. */
  path: { value: string; viaHelper: boolean } | 'unresolved' | undefined;
  isPrefix: boolean;
  methods: readonly string[] | 'unresolved' | undefined;
  handler?: GoExpr;
  constrained: boolean;
  readonly site: SourceRef;
  /** Where the chain was written, for resolving its handler. */
  readonly frame: Frame;
  readonly label: string;
}

/** A non-router value whose type docgen knows: a typed parameter, `var req T`, `h := &Handler{}`. */
export interface TypedValue {
  readonly kind: 'typed';
  readonly type: GoTypeRef;
}

export interface StringValue {
  readonly kind: 'string';
  readonly value: string;
}

export interface SliceValue {
  readonly kind: 'slice';
  readonly elements: readonly GoExpr[];
}

/** A function value: a literal (with the environment it closes over) or a named function of the repository. */
export interface FuncValue {
  readonly kind: 'func';
  readonly id: number;
  readonly literal?: Extract<GoExpr, { kind: 'func' }>;
  readonly closure?: Frame;
  readonly target?: Located;
  /** Takes no router: a literal's body was already walked where it was written. */
  readonly walked: boolean;
  invoked: boolean;
  /**
   * A literal taking nothing, assigned to a local that is later passed as an
   * argument (`f := func() {...}; m.Group("/x", f)`): walked where it is
   * called, or at the end of the function if nothing visible calls it.
   */
  readonly deferred?: boolean;
}

/** net/http `http.StripPrefix(prefix, router)`: a router handed over under a prefix. */
export interface StripValue {
  readonly kind: 'strip';
  readonly prefix: GoExpr;
  readonly router: RouterState;
}

export type Value = RouterState | RouteBuilder | TypedValue | StringValue | SliceValue | FuncValue | StripValue | ComboValue | DispatchValue | PatternValue;

/** A type as written, and where it is declared when that is in the repository. */
export interface GoTypeRef {
  readonly text: string;
  /** Directory of the declaring package, when it is in the repository. */
  readonly dir?: string;
  /** Base name without pointer or package: `Handler` for `*users.Handler`. */
  readonly name: string;
}

export type Env = Map<string, Value>;

export interface Located {
  readonly analysis: GoFileAnalysis;
  readonly fn: GoFunctionModel;
}

export interface PendingRoute {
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
  readonly websocket?: boolean;
  readonly constrained?: boolean;
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
}

export interface Frame {
  readonly analysis: GoFileAnalysis;
  readonly owner: Located;
  /** The function evaluation started from; calls reached from it happen in a known order. */
  readonly entry: string;
  readonly depth: number;
  readonly stack: ReadonlySet<string>;
  readonly env: Env;
  /** Names declared in this function so far (parameters and locals), so a local is never read as a package. */
  readonly locals: Set<string>;
  /** Locals assigned exactly once in the function: a string one is a constant. */
  readonly singleAssigned: ReadonlySet<string>;
  returned?: Value | undefined;
  /** Deferred literals of the function being evaluated (shared with its literals' frames). */
  readonly deferred?: FuncValue[];
}

export const MAX_DEPTH = 12;
/** Upper bound on function evaluations, so a pathological call graph cannot run away. */
export const MAX_EVALUATIONS = 20_000;

/** Everything the evaluation of one repository shares. */
export class RouteGraph {
  readonly pending: PendingRoute[] = [];
  readonly gaps: Gap[] = [];
  readonly builders: RouteBuilder[] = [];
  /** Gaps about a receiver nobody proved to be a router, dropped if the function is later followed with it. */
  readonly unproven: { gap: Gap; fn: string; receiver: string }[] = [];
  readonly evaluated = new Set<string>();
  readonly followed = new Set<string>();
  /** Routers held somewhere other than a local: `(dir, name)` for a package variable, `(dir, .field)` for a struct field. */
  readonly shared = new Map<string, RouterState>();
  /**
   * `(dir, .Router)` keys of routers embedded in a struct (`type Handler struct{ *mux.Router }`),
   * with the struct's declaration. Such a struct is itself the handler, served wherever it is
   * passed, so routes on it are documented without a mount prefix unless a mount is seen.
   */
  readonly embeddedRouters = new Map<string, { struct: string; source: SourceRef }>();
  readonly sharedTouchers = new Set<string>();
  readonly resultRoots = new Map<string, RouterRoot>();
  evaluations = 0;
  limitReported = false;
  /** gorilla/mux routes given a handler so far. */
  handledBuilders = 0;
  private defaultMuxState: RouterState | undefined;
  private readonly rootIds = new Map<RouterRoot, number>();
  private readonly byName = new Map<string, Located[]>();
  private readonly byType = new Map<string, Located[]>();
  private readonly structs = new Map<string, { struct: GoStructModel; file: string }>();
  private readonly aliasCache = new Map<GoFileAnalysis, ReadonlyMap<string, string>>();
  private readonly packageNames = new Map<string, string>();
  readonly resolver: GoDirResolver;
  readonly all: readonly Located[];
  /** Router wrapper types of the repository, proven from their source. */
  readonly wrappers: WrapperProof;

  constructor(
    readonly analyses: readonly GoFileAnalysis[],
    readonly constants: GoConstantTable,
    packageNames: ReadonlyMap<string, string>,
  ) {
    const dirs = new Set<string>(packageNames.keys());
    for (const [dir, name] of packageNames) this.packageNames.set(dir, name);
    for (const analysis of analyses) {
      dirs.add(analysis.dir);
      if (analysis.packageName !== undefined && !this.packageNames.has(analysis.dir)) this.packageNames.set(analysis.dir, analysis.packageName);
      for (const fn of analysis.model.functions) {
        const key = `${analysis.dir}\u0000${fn.name}`;
        this.byName.set(key, [...(this.byName.get(key) ?? []), { analysis, fn }]);
        if (fn.receiverType !== undefined) {
          const typed = typeKey(analysis.dir, fn.receiverType);
          this.byType.set(typed, [...(this.byType.get(typed) ?? []), { analysis, fn }]);
        }
      }
      for (const struct of analysis.model.structs) this.structs.set(`${analysis.dir}\u0000${struct.name}`, { struct, file: analysis.file });
    }
    this.resolver = new GoDirResolver(dirs);
    this.all = analyses.flatMap((analysis) => analysis.model.functions.map((fn) => ({ analysis, fn })));
    this.wrappers = EMPTY_PROOF;
    this.wrappers = proveGoWrappers(this);
  }

  // ── names and packages ─────────────────────────────────────────────────────

  /** Alias → import path for a file, naming repository packages by their own package clause. */
  aliases(analysis: GoFileAnalysis): ReadonlyMap<string, string> {
    let found = this.aliasCache.get(analysis);
    if (found === undefined) {
      found = importAliases(analysis.model.imports, (importPath) => {
        const dir = this.resolver.resolve(importPath);
        return dir === undefined ? undefined : this.packageNames.get(dir);
      });
      this.aliasCache.set(analysis, found);
    }
    return found;
  }

  scope(analysis: GoFileAnalysis): GoConstantScope {
    return { dir: analysis.dir, imports: this.aliases(analysis) };
  }

  /** The framework a package alias refers to in this file. */
  frameworkOfAlias(analysis: GoFileAnalysis, alias: string): GoFramework | undefined {
    const importPath = this.aliases(analysis).get(alias);
    return importPath === undefined ? undefined : frameworkOfImport(importPath);
  }

  dirOfAlias(analysis: GoFileAnalysis, alias: string): string | undefined {
    const importPath = this.aliases(analysis).get(alias);
    return importPath === undefined ? undefined : this.resolver.resolve(importPath);
  }

  /**
   * The framework a router type belongs to: a framework's own router type
   * (`*gin.RouterGroup` → gin) or a proven wrapper of one (`*web.Router` → chi).
   */
  routerTypeFramework(analysis: GoFileAnalysis, type: string): GoFramework | undefined {
    return this.frameworkRouterType(analysis, type) ?? this.wrapperOfType(analysis, type)?.framework;
  }

  /** The proven wrapper type a type names (`*web.Router`, or `*Router` inside its own package). */
  wrapperOfType(analysis: GoFileAnalysis, type: string): WrapperSpec | undefined {
    if (this.wrappers.wrappers.size === 0) return undefined;
    const base = baseTypeName(type);
    const qualified = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(base);
    if (qualified !== null) {
      const dir = this.dirOfAlias(analysis, qualified[1] as string);
      return dir === undefined ? undefined : this.wrappers.wrappers.get(typeKey(dir, qualified[2] as string));
    }
    return /^[A-Za-z_]\w*$/.test(base) ? this.wrappers.wrappers.get(typeKey(analysis.dir, base)) : undefined;
  }

  /** The group type of a proven dispatch method, by package directory and name. */
  dispatchNamed(dir: string, name: string): DispatchSpec | undefined {
    return this.wrappers.dispatches.get(typeKey(dir, name));
  }

  /** The function `name` of package `dir`, when it compiles a matcher's pattern. */
  patternCompiler(dir: string, name: string): DispatchCompiler | undefined {
    for (const spec of this.wrappers.dispatches.values()) {
      const compiler = spec.dir === dir ? spec.functions.get(name) : undefined;
      if (compiler !== undefined) return compiler;
    }
    return undefined;
  }

  /** True when a parameter of this type is handed the group object of a dispatch method. */
  isDispatchType(analysis: GoFileAnalysis, type: string): boolean {
    if (this.wrappers.dispatches.size === 0) return false;
    const base = baseTypeName(type);
    const qualified = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(base);
    const dir = qualified === null ? analysis.dir : this.dirOfAlias(analysis, qualified[1] as string);
    return dir !== undefined && this.dispatchNamed(dir, qualified === null ? base : (qualified[2] as string)) !== undefined;
  }

  /** The framework whose own router type this is (`*gin.RouterGroup` → gin), wrappers aside. */
  frameworkRouterType(analysis: GoFileAnalysis, type: string): GoFramework | undefined {
    const match = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(baseTypeName(type));
    if (match === null) return undefined;
    const framework = this.frameworkOfAlias(analysis, match[1] as string);
    return framework !== undefined && frameworkSpec(framework).routerTypes.includes(match[2] as string) ? framework : undefined;
  }

  /**
   * True when a parameter of this type carries a router: a router type, or a
   * function type receiving one (`func(r chi.Router)`), which the function
   * is expected to call with a router.
   */
  carriesRouter(analysis: GoFileAnalysis, type: string): boolean {
    if (this.routerTypeFramework(analysis, type) !== undefined) return true;
    if (!/^func\(/.test(type)) return false;
    return [...type.matchAll(/\*?[A-Za-z_]\w*\.[A-Za-z_]\w*/g)].some((match) => this.routerTypeFramework(analysis, match[0]) !== undefined);
  }

  /** A type as written in `analysis`, resolved to its declaring repository package when possible. */
  typeRef(analysis: GoFileAnalysis, text: string): GoTypeRef {
    const base = baseTypeName(text);
    const qualified = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)$/.exec(base);
    if (qualified !== null) {
      const dir = this.dirOfAlias(analysis, qualified[1] as string);
      return { text, name: qualified[2] as string, ...(dir === undefined ? {} : { dir }) };
    }
    return { text, name: base, ...(/^[A-Z_a-z]\w*$/.test(base) && this.structs.has(`${analysis.dir}\u0000${base}`) ? { dir: analysis.dir } : {}) };
  }

  struct(dir: string, name: string): { struct: GoStructModel; file: string } | undefined {
    return this.structs.get(`${dir}\u0000${name}`);
  }

  /** Methods declared on the type `name` of package `dir`. */
  methodsOfType(dir: string, name: string): readonly Located[] {
    return this.byType.get(typeKey(dir, name)) ?? [];
  }

  /** Plain functions named `name` in `dir`. */
  functionsNamed(dir: string, name: string): readonly Located[] {
    return (this.byName.get(`${dir}\u0000${name}`) ?? []).filter((item) => item.fn.receiverType === undefined);
  }

  /**
   * Methods named `name` a call on a receiver could refer to: on the
   * receiver's type when known, otherwise any method of that name in `dir`.
   */
  methodsNamed(dir: string, name: string, receiverType?: GoTypeRef): readonly Located[] {
    if (receiverType?.dir !== undefined) {
      return (this.byName.get(`${receiverType.dir}\u0000${name}`) ?? []).filter((item) => item.fn.receiverType === receiverType.name);
    }
    return (this.byName.get(`${dir}\u0000${name}`) ?? []).filter((item) => item.fn.receiverType !== undefined);
  }

  // ── roots ──────────────────────────────────────────────────────────────────

  newRoot(): RouterRoot {
    return { mounts: [], orderFree: [] };
  }

  find(root: RouterRoot): RouterRoot {
    let current = root;
    while (current.alias !== undefined) current = current.alias;
    return current;
  }

  rootId(root: RouterRoot): number {
    let id = this.rootIds.get(root);
    if (id === undefined) {
      id = this.rootIds.size + 1;
      this.rootIds.set(root, id);
    }
    return id;
  }

  resultRootOf(item: Located): RouterRoot {
    const key = fnKey(item);
    let root = this.resultRoots.get(key);
    if (root === undefined) {
      root = this.newRoot();
      this.resultRoots.set(key, root);
    }
    return root;
  }

  defaultMux(): RouterState {
    this.defaultMuxState ??= { kind: 'router', root: this.newRoot(), prefix: '', middleware: [], resolved: true, framework: 'net/http', isRoot: true };
    return this.defaultMuxState;
  }

  freshRouter(framework: GoFramework | undefined, resolved: boolean, isRoot: boolean, wrapper?: WrapperSpec): RouterState {
    return {
      kind: 'router',
      root: this.newRoot(),
      prefix: '',
      middleware: [],
      resolved,
      ...(framework === undefined ? {} : { framework }),
      isRoot,
      ...(wrapper === undefined ? {} : { wrapper, stackPrefix: '' }),
    };
  }

  /** A fresh router for a value declared with a router type, a wrapper type included. */
  routerOfType(analysis: GoFileAnalysis, type: string, resolved: boolean): RouterState | undefined {
    const framework = this.routerTypeFramework(analysis, type);
    if (framework === undefined) return undefined;
    const wrapper = this.wrapperOfType(analysis, type);
    return this.freshRouter(framework, resolved, wrapper !== undefined || baseTypeName(type) === 'echo.Echo', wrapper);
  }

  /** A method of a wrapper, combo or dispatch group type: library code of the wrapper, not an entry point. */
  isWrapperMethod(item: Located): boolean {
    const type = item.fn.receiverType;
    if (type === undefined) return false;
    const key = typeKey(item.analysis.dir, type);
    return this.wrappers.wrappers.has(key) || this.wrappers.combos.has(key) || this.wrappers.dispatches.has(key);
  }

  // ── reporting ──────────────────────────────────────────────────────────────

  gap(kind: string, message: string, file: string, line: number, column?: number): void {
    this.gaps.push({ extractor: 'endpoints', kind, message, source: { file, line, ...(column === undefined ? {} : { column }) } });
  }
}

export function fnKey(item: Located): string {
  return `${item.analysis.file}#${item.fn.line}:${item.fn.column}`;
}

export function sharedKey(dir: string, name: string): string {
  return `${dir}\u0000${name}`;
}

/** Does this function read or change a router that other functions also see? */
function touchesShared(graph: RouteGraph, item: Located): boolean {
  for (const key of graph.shared.keys()) {
    const [dir, name] = key.split('\u0000') as [string, string];
    if (dir !== item.analysis.dir) continue;
    if (name.startsWith('.') ? item.fn.fields.has(name.slice(1)) : item.fn.identifiers.has(name)) return true;
  }
  return false;
}

/**
 * Evaluate a repository's router files into raw routes. Pure: no file system.
 * `packageNames` maps each scanned directory to its package name, so an
 * import of a repository package is bound to the name its code uses.
 */
export function evaluateGoRouteGraph(
  analyses: readonly GoFileAnalysis[],
  constants: GoConstantTable = new GoConstantTable([]),
  packageNames: ReadonlyMap<string, string> = new Map(),
): {
  routes: readonly RawGoRoute[];
  gaps: readonly Gap[];
} {
  const graph = new RouteGraph(analyses, constants, packageNames);
  for (const analysis of analyses) if (analysis.syntaxGap !== undefined) graph.gaps.push(analysis.syntaxGap);

  prescanSharedRouters(graph);
  if (graph.shared.size > 0) for (const item of graph.all) if (touchesShared(graph, item)) graph.sharedTouchers.add(fnKey(item));

  const takesRouter = (item: Located): boolean => item.fn.params.some((param) => graph.carriesRouter(item.analysis, param.type));

  // Functions that work on a shared router and are called from another
  // function are evaluated at that call, in order, not on their own.
  const calledInOrder = calledInOrderSet(graph);

  const asEntry = (item: Located, env: Env): void => {
    const key = fnKey(item);
    evaluateFunction(graph, item, env, { entry: key, depth: 0, stack: new Set([`${key}|entry`]) });
  };

  // A support file's function is an entry only when it works on a shared router.
  // Methods of a proven wrapper are the wrapper's own code: their calls are replayed where they are made.
  const entries = graph.all.filter((item) => !graph.isWrapperMethod(item) && (item.analysis.support !== true || graph.sharedTouchers.has(fnKey(item))));

  // Entry points first: any function with no router parameter may create an engine.
  for (const item of entries) if (!takesRouter(item) && !calledInOrder.has(fnKey(item))) asEntry(item, new Map());
  // A cycle of shared-router methods has no first caller; evaluate what is left.
  for (const item of entries) if (!takesRouter(item) && !graph.evaluated.has(fnKey(item))) asEntry(item, new Map());

  // Whatever takes a router but was never handed one that could be traced
  // still declares routes. They exist; only where they are mounted is unknown.
  for (const item of entries) {
    if (graph.evaluated.has(fnKey(item))) continue;
    const env: Env = new Map();
    const signature: string[] = [];
    item.fn.params.forEach((param, index) => {
      const state = param.name === '' ? undefined : graph.routerOfType(item.analysis, param.type, false);
      if (state === undefined) return;
      env.set(param.name, state);
      signature.push(`${index}:${graph.rootId(state.root)}:`);
    });
    const before = graph.pending.length + graph.handledBuilders;
    const key = fnKey(item);
    evaluateFunction(graph, item, env, { entry: key, depth: 0, stack: new Set([`${key}|${signature.join(',')}`]) });
    const added = graph.pending.length + graph.handledBuilders - before;
    if (added > 0) {
      graph.gap(
        'go-route-group-unresolved',
        `${item.fn.name}(...) registers ${added} route(s) on a router it receives, but no call that passes it ` +
          'a traceable group was found, so they are documented without their mount prefix.',
        item.analysis.file,
        item.fn.line,
      );
    }
  }

  // A function reached with a real router explained its receiver after all.
  const paramsOf = new Map<string, ReadonlySet<string>>();
  for (const item of graph.all) paramsOf.set(fnKey(item), new Set(item.fn.params.map((param) => param.name)));
  for (const item of graph.unproven) {
    if (graph.followed.has(item.fn) && paramsOf.get(item.fn)?.has(item.receiver) === true) continue;
    graph.gaps.push(item.gap);
  }

  finalizeBuilders(graph);
  return { routes: composeRoutes(graph), gaps: graph.gaps };
}

/** Directories of the router wrapper types the analysed files prove. */
export function provenWrapperDirs(
  analyses: readonly GoFileAnalysis[],
  constants: readonly import('./go-constants.js').GoConstantFile[],
  packageNames: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const graph = new RouteGraph(analyses, new GoConstantTable(constants), packageNames);
  return new Set([...graph.wrappers.wrappers.values()].map((spec) => spec.dir));
}

function calledInOrderSet(graph: RouteGraph): ReadonlySet<string> {
  const calledInOrder = new Set<string>();
  if (graph.sharedTouchers.size === 0) return calledInOrder;
  for (const item of graph.all) {
    const aliases = graph.aliases(item.analysis);
    forEachCall(item.fn.body, (call) => {
      const target = calleeTouchingShared(graph, item.analysis, aliases, call.callee, undefined);
      if (target !== undefined && fnKey(target) !== fnKey(item)) calledInOrder.add(fnKey(target));
    });
  }
  return calledInOrder;
}

/** The single in-repo function a call names, when that function works on a shared router. */
export function calleeTouchingShared(
  graph: RouteGraph,
  analysis: GoFileAnalysis,
  aliases: ReadonlyMap<string, string>,
  callee: GoExpr,
  receiverType: GoTypeRef | undefined,
): Located | undefined {
  let targets: readonly Located[] = [];
  if (callee.kind === 'ident') targets = graph.functionsNamed(analysis.dir, callee.name);
  else if (callee.kind === 'selector' && callee.operand.kind === 'ident') {
    const alias = callee.operand.name;
    if (aliases.has(alias) && receiverType === undefined) {
      const dir = graph.dirOfAlias(analysis, alias);
      targets = dir === undefined ? [] : graph.functionsNamed(dir, callee.field);
    } else targets = graph.methodsNamed(analysis.dir, callee.field, receiverType);
  } else if (callee.kind === 'selector') targets = graph.methodsNamed(analysis.dir, callee.field, receiverType);
  const touching = targets.filter((item) => graph.sharedTouchers.has(fnKey(item)));
  return touching.length === 1 ? touching[0] : undefined;
}

/** Visit every call expression in statements, including inside function literals. */
export function forEachCall(stmts: readonly import('./go-syntax.js').GoStmt[], visit: (call: Extract<GoExpr, { kind: 'call' }>) => void): void {
  const expr = (item: GoExpr): void => {
    switch (item.kind) {
      case 'call':
        visit(item);
        expr(item.callee);
        item.args.forEach(expr);
        return;
      case 'selector':
        expr(item.operand);
        return;
      case 'func':
        forEachCall(item.body, visit);
        return;
      case 'binary':
        expr(item.left);
        expr(item.right);
        return;
      case 'unary':
        expr(item.operand);
        return;
      case 'composite':
        for (const element of item.elements) expr(element.value);
        return;
      case 'other':
        item.parts.forEach(expr);
        return;
      default:
        return;
    }
  };
  for (const stmt of stmts) {
    if (stmt.kind === 'expr') expr(stmt.expr);
    else if (stmt.kind === 'assign') {
      stmt.targets.forEach(expr);
      stmt.values.forEach(expr);
    } else stmt.values.forEach(expr);
  }
}

// ── composing routes ─────────────────────────────────────────────────────────

/** Every place a router ends up: its mount prefixes, composed through its parents. */
function placements(
  graph: RouteGraph,
  root: RouterRoot,
  seen: ReadonlySet<RouterRoot>,
): readonly { prefix: string; middleware: readonly MiddlewareUse[]; resolved: boolean }[] {
  const actual = graph.find(root);
  if (actual.mounts.length === 0 || seen.has(actual)) {
    return [{ prefix: '', middleware: seen.has(actual) ? [] : actual.orderFree, resolved: !seen.has(actual) }];
  }
  return actual.mounts.flatMap((item) =>
    placements(graph, item.parent, new Set([...seen, actual])).map((parent) => ({
      prefix: `${parent.prefix}${item.prefix}`,
      middleware: [...parent.middleware, ...item.middleware, ...actual.orderFree],
      resolved: parent.resolved && item.resolved,
    })),
  );
}

function composeRoutes(graph: RouteGraph): RawGoRoute[] {
  const routes: RawGoRoute[] = [];
  const reported = new Set<string>();
  const once = (key: string, report: () => void): void => {
    if (reported.has(key)) return;
    reported.add(key);
    report();
  };
  for (const route of graph.pending) {
    const actual = graph.find(route.root);
    if (actual.untraced !== undefined) {
      const { kind, message, source } = actual.untraced;
      once(`untraced:${graph.rootId(actual)}`, () => graph.gaps.push({ extractor: 'endpoints', kind, message, source }));
    }
    const local = joinPath('', route.relativePath);
    const applies = (item: MiddlewareUse): boolean => {
      if (item.scope !== undefined && item.scope !== '/' && local !== item.scope && !local.startsWith(`${item.scope}/`)) return false;
      if (item.entry === undefined || item.entry === route.entry) return true;
      // Attached in one function, registered in another, and nothing in the
      // repository shows which runs first: saying "protected" would be a guess.
      const site = item.site ?? route.source;
      once(`order:${site.file}:${site.line ?? 0}:${item.name}`, () =>
        graph.gaps.push({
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
    for (const placement of placements(graph, route.root, new Set())) {
      routes.push({
        method: route.method,
        rawPath: `${placement.prefix}${route.relativePath}`,
        middleware: [...placement.middleware.filter((item) => item.scope === undefined || appliesTo(item.scope, local)).map((item) => item.name), ...own],
        source: route.source,
        ...(route.handler === undefined ? {} : { handler: route.handler }),
        resolved: route.resolved && placement.resolved,
        ...(route.viaHelper ? { viaHelper: true } : {}),
        ...(route.websocket === true ? { websocket: true } : {}),
        ...(route.constrained === true ? { constrained: true } : {}),
        ...(route.requestShape === undefined ? {} : { requestShape: route.requestShape }),
        ...(route.responseShape === undefined ? {} : { responseShape: route.responseShape }),
      });
    }
  }
  return routes;
}

function appliesTo(scope: string, local: string): boolean {
  return scope === '/' || local === scope || local.startsWith(`${scope}/`);
}

/** Sort gaps for output: by file, line, kind, message. */
export function compareGaps(a: Gap, b: Gap): number {
  return (
    compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
    (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
    compareStrings(a.kind, b.kind) ||
    compareStrings(a.message, b.message)
  );
}
