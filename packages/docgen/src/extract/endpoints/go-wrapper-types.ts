import type { PatternSyntax } from './go-dispatch-pattern.js';
import type { GoFramework } from './go-frameworks.js';
import type { GoStructModel } from './go-syntax.js';
import type { JoinSeparator, MethodSource } from './go-wrapper-forms.js';
import type { GoFileAnalysis, Located } from './go-routes.js';

/** What the wrapper proof (go-wrappers.ts) establishes about a repository's router wrapper types. */

/** How a route method's path argument reaches the router. */
export interface WrapperPath {
  readonly param: number;
  /** Set when the group prefix is put in front of it: '' exactly (`prefix + p`), '/' with a slash. */
  readonly join?: JoinSeparator;
}

/** Where a route method's handler comes from at the call site. */
export interface WrapperHandlers {
  /** A variadic parameter: its last argument is the handler, the ones before it middleware. */
  readonly rest?: number;
  /** A single handler parameter. With `rest`, the variadic arguments are all middleware (Echo's order). */
  readonly handler?: number;
}

export interface WrapperRoute {
  readonly kind: 'route';
  readonly path: WrapperPath;
  readonly method: MethodSource;
  readonly handlers: WrapperHandlers;
  /** The wrapper's middleware (group lists, `Use`) reaches this registration. */
  readonly middleware: boolean;
  /** It hands a callback a group that dispatches further, in a way docgen could not follow. */
  readonly undispatched?: string;
}

export interface WrapperMount {
  readonly kind: 'mount';
  readonly path: WrapperPath;
  /** The parameter holding the mounted wrapper. */
  readonly sub: number;
  readonly middleware: boolean;
}

export interface WrapperGroup {
  readonly kind: 'group';
  readonly path: number;
  /** The `func()` parameter called while the prefix is pushed. */
  readonly fn: number;
  /** The variadic parameter pushed onto the middleware list for the duration of the call. */
  readonly middleware?: number;
  /** A variadic parameter exists but is not proven to reach the routes. */
  readonly middlewareUnproven?: boolean;
}

export interface WrapperChild {
  readonly kind: 'child';
  readonly path: number;
  /** The child's router is the inner router's `Group(p)`. */
  readonly inner: boolean;
  /** The child's prefix field is the receiver's joined with `p`. */
  readonly join?: JoinSeparator;
  readonly middleware?: number;
}

export interface WrapperUse {
  readonly kind: 'use';
  readonly middleware: number;
}

export interface WrapperCombo {
  readonly kind: 'combo';
  readonly path: number;
  /** The variadic parameter whose arguments the combo keeps for every route. */
  readonly handlers?: number;
  readonly combo: ComboSpec;
}

/**
 * A catch-all served by trying matchers a callback registers on a group
 * object (go-wrapper-dispatch.ts): the matchers are the routes.
 */
export interface WrapperDispatch {
  readonly kind: 'dispatch';
  /** The catch-all it registers. */
  readonly route: WrapperRoute;
  /** The parameter called with the group. */
  readonly fn: number;
  /** The router parameter whose text the matchers are tried on: `*`, or a name. */
  readonly capture: string;
  readonly spec: DispatchSpec;
  /** The variadic parameter that is middleware of every matcher. */
  readonly middleware?: number;
  /** A variadic parameter exists but is not proven to reach the matchers. */
  readonly middlewareUnproven?: number;
}

/** A method of the group that adds a matcher. */
export interface DispatchMatcher {
  readonly pattern: number;
  /** Set when the pattern parameter is a string, read in this syntax. */
  readonly syntax?: PatternSyntax;
  /** Set when the pattern parameter is an already compiled pattern: its type. */
  readonly compiled?: string;
  /** Set when the group's prefix is put in front of the pattern. */
  readonly join?: JoinSeparator;
  readonly method: { readonly param: number; readonly separator?: string } | { readonly fixed: readonly string[] };
  readonly handlers: WrapperHandlers;
  /** The group field holding middleware the matcher takes over. */
  readonly groupField?: string;
  /** The field of a compiled pattern holding middleware the matcher takes over. */
  readonly patternField?: readonly string[];
}

/** A function returning a compiled pattern. */
export interface DispatchCompiler {
  readonly type: string;
  readonly pattern: number;
  readonly syntax: PatternSyntax;
  readonly middleware?: number;
}

export interface DispatchSpec {
  readonly name: string;
  readonly dir: string;
  readonly matchers: ReadonlyMap<string, DispatchMatcher>;
  /** Prefix-stack groups inside the group. */
  readonly groups: ReadonlyMap<string, WrapperGroup>;
  /** `Use`-style methods, with their variadic parameter. */
  readonly uses: ReadonlyMap<string, number>;
  /** Methods of the group, and functions of its package, returning a compiled pattern. */
  readonly compilers: ReadonlyMap<string, DispatchCompiler>;
  readonly functions: ReadonlyMap<string, DispatchCompiler>;
  /** Methods that change what the group matches but could not be followed, with the reason. */
  readonly unproven: ReadonlyMap<string, string>;
}

export type WrapperMethod = WrapperRoute | WrapperMount | WrapperGroup | WrapperChild | WrapperUse | WrapperCombo | WrapperDispatch;

/** A combo method: a route at the combo's path, with the combo's handlers first when `keepsHandlers`. */
export interface ComboMethod {
  readonly route: WrapperRoute;
  /** The variadic parameter of the combo method holding its handlers. */
  readonly rest?: number;
  readonly keepsHandlers: boolean;
  /** Returns the combo itself, so calls chain. */
  readonly chain: boolean;
}

export interface ComboSpec {
  readonly name: string;
  readonly dir: string;
  readonly methods: ReadonlyMap<string, ComboMethod>;
}

export interface WrapperSpec {
  readonly name: string;
  readonly dir: string;
  readonly framework: GoFramework;
  readonly routerField: string;
  readonly methods: ReadonlyMap<string, WrapperMethod>;
  /** Methods that touch the router but could not be proven, with the reason. */
  readonly unproven: ReadonlyMap<string, string>;
}

export interface WrapperProof {
  /** By `dir\0TypeName`. */
  readonly wrappers: ReadonlyMap<string, WrapperSpec>;
  /** `dir\0TypeName` of every combo type. */
  readonly combos: ReadonlySet<string>;
  /** `dir\0FunctionName` of functions returning a new wrapper around a new router → the wrapper's key. */
  readonly constructors: ReadonlyMap<string, string>;
  /** `dir\0TypeName` of every group type a proven dispatch method hands to its callback. */
  readonly dispatches: ReadonlyMap<string, DispatchSpec>;
}

/** A struct holding exactly one router in a named field: the type the proof examines. */
export interface Candidate {
  readonly analysis: GoFileAnalysis;
  readonly struct: GoStructModel;
  readonly routerField: string;
  readonly framework: GoFramework;
  readonly stringFields: ReadonlySet<string>;
  readonly methods: readonly Located[];
}

/** A proven route or mount method, with what it reads before the type as a whole is checked. */
export interface RegistrationProof {
  readonly method: WrapperRoute | WrapperMount;
  /** The string field its path is joined to, if any. */
  readonly joinField?: string;
  /** Receiver fields its registration arguments are built from. */
  readonly reads: ReadonlySet<string>;
  /** Methods of the type it forwards to. */
  readonly forwardsTo: readonly string[];
}

/** A proven group, child, use or combo method, with the fields it maintains. */
export interface StructureProof {
  readonly method: WrapperMethod;
  readonly prefixField?: string;
  readonly middlewareField?: string;
}

export function typeKey(dir: string, name: string): string {
  return `${dir}\u0000${name}`;
}
