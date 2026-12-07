import type { Gap, SourceRef } from '../../types/core.js';
import type { EndpointEntry, EndpointProtocol, HttpMethod, ShapeRef, StreamingMode } from '../../types/entries.js';
import { withAnonymousOverride } from './aspnet-auth.js';
import type { Model } from './aspnet-model.js';
import { aspNetParams } from './aspnet-routes.js';
import type { CsCall, CsExpr, CsType } from './aspnet-syntax.js';
import { evaluateString, named, positional } from './aspnet-values.js';
import { joinPath } from './paths.js';

/**
 * The values the minimal-API evaluator works with, and how the routes it
 * collected become endpoint entries.
 */

export interface Router {
  readonly parent?: Router;
  readonly prefix: string;
  readonly resolved: boolean;
  /** Conventions applied to the group; they cover every route in it, whenever added. */
  readonly middleware: string[];
  specExcluded: boolean;
  /** `HasApiVersion(...)` on the group: its routes are selected by API version. */
  versioned?: boolean;
}

export interface Route {
  readonly router: Router;
  readonly method: HttpMethod;
  readonly path: string;
  readonly event?: string;
  readonly absolute?: boolean;
  readonly protocol?: EndpointProtocol;
  readonly streaming?: StreamingMode;
  readonly file: string;
  readonly line: number;
  readonly middleware: string[];
  /** The if/else branches the registration runs under, including those around the registrar calls that reached it. */
  readonly branches: readonly string[];
  specExcluded: boolean;
  versioned?: boolean;
  readonly handler?: SourceRef;
  requestShape?: ShapeRef;
  responseShape?: ShapeRef;
}

export type Value =
  | { readonly kind: 'router'; readonly router: Router }
  | { readonly kind: 'routes'; readonly routes: Route[] }
  /** A `WebApplicationBuilder`, whose `Build()` is the application. */
  | { readonly kind: 'app-builder' }
  /** What `MapControllers()` returns: conventions on it cover the project's controllers. */
  | { readonly kind: 'controllers'; readonly project: string }
  /** A chain that started on a builder and went through something not known to return one. */
  | { readonly kind: 'lost'; readonly after: string };

/** A conventional controller route: `MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}")`. */
export interface ConventionalRoute {
  readonly project: string;
  readonly pattern: string;
  /** Set by `MapAreaControllerRoute`: the route serves only controllers of this area. */
  readonly area?: string;
  readonly defaults: { readonly controller?: string; readonly action?: string; readonly area?: string };
  readonly file: string;
  readonly line: number;
}

export interface MinimalApiResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  readonly conventional: readonly ConventionalRoute[];
  readonly controllerConventions: readonly { readonly project: string; readonly label: string }[];
  /** Projects that run the authorization middleware (explicitly, or as a WebApplication). */
  readonly authorizedProjects: ReadonlySet<string>;
  /** Hub and gRPC service classes some mapping reached. */
  readonly mappedTypes: ReadonlySet<CsType>;
}

const DEFAULT_PATTERN = '{controller=Home}/{action=Index}/{id?}';

/** Where each conventional-route method keeps its pattern, area and defaults arguments. */
const CONVENTIONAL: ReadonlyMap<string, { readonly pattern: readonly [string, number]; readonly area?: readonly [string, number]; readonly defaults: number }> = new Map([
  ['MapControllerRoute', { pattern: ['pattern', 1], defaults: 2 }],
  ['MapAreaControllerRoute', { pattern: ['pattern', 2], area: ['areaName', 1], defaults: 3 }],
  ['MapRoute', { pattern: ['template', 1], defaults: 2 }],
  ['MapAreaRoute', { pattern: ['template', 2], area: ['areaName', 1], defaults: 3 }],
]);

export type ConventionalOutcome =
  | { readonly kind: 'route'; readonly route: ConventionalRoute }
  | { readonly kind: 'unresolved'; readonly what: string };

/** The conventional route a call declares, or undefined when the call is not one. */
export function conventionalRoute(call: CsCall, model: Model, file: string, router: Router): ConventionalOutcome | undefined {
  const prefix = ancestry(router).map((item) => item.prefix).join('/');
  const make = (pattern: string, defaults: ConventionalRoute['defaults'], area?: string): ConventionalOutcome => ({
    kind: 'route',
    route: {
      project: model.projectOf(file),
      pattern: joinPath(prefix, pattern),
      ...(area === undefined ? {} : { area }),
      defaults,
      file,
      line: call.line,
    },
  });
  if (call.name === 'MapDefaultControllerRoute' || call.name === 'UseMvcWithDefaultRoute') return make(DEFAULT_PATTERN, {});
  const shape = CONVENTIONAL.get(call.name);
  if (shape === undefined) return undefined;
  const pattern = evaluateString(named(call.args, shape.pattern[0]) ?? positional(call.args, shape.pattern[1]), model.constants);
  const area = shape.area === undefined ? undefined : evaluateString(named(call.args, shape.area[0]) ?? positional(call.args, shape.area[1]), model.constants);
  if (pattern === undefined || (shape.area !== undefined && area === undefined)) {
    return { kind: 'unresolved', what: `The pattern of ${call.name}(${call.argsText.length > 80 ? `${call.argsText.slice(0, 77)}...` : call.argsText})` };
  }
  return make(pattern, readDefaults(named(call.args, 'defaults') ?? positional(call.args, shape.defaults), model), area);
}

function readDefaults(expression: CsExpr | undefined, model: Model): ConventionalRoute['defaults'] {
  if (expression?.k !== 'anon') return {};
  const value = (name: string): string | undefined => {
    const prop = expression.props.find((item) => item.name.toLowerCase() === name);
    return prop === undefined ? undefined : evaluateString(prop.value, model.constants);
  };
  const controller = value('controller');
  const action = value('action');
  const area = value('area');
  return {
    ...(controller === undefined ? {} : { controller }),
    ...(action === undefined ? {} : { action }),
    ...(area === undefined ? {} : { area }),
  };
}

export function ancestry(router: Router): readonly Router[] {
  const chain: Router[] = [];
  for (let current: Router | undefined = router; current !== undefined; current = current.parent) chain.unshift(current);
  return chain;
}

export function routesToEntries(routes: readonly Route[]): readonly EndpointEntry[] {
  const entries = routes.map((route): EndpointEntry => {
    const chain = ancestry(route.router);
    const connection = route.absolute === true ? route.path : joinPath(chain.map((router) => router.prefix).join('/'), route.path);
    const fullPath = route.event === undefined ? connection : `${connection}#${route.event}`;
    const middleware = withAnonymousOverride([...chain.flatMap((router) => router.middleware), ...route.middleware]);
    const resolved = route.absolute === true || chain.every((router) => router.resolved);
    const excluded = route.specExcluded || chain.some((router) => router.specExcluded);
    const versioned = route.versioned === true || chain.some((router) => router.versioned === true);
    return {
      id: `endpoint:${route.method}:${fullPath}`,
      source: { file: route.file, line: route.line },
      extractionMethod: 'ast',
      certainty: 'high',
      method: route.method,
      path: fullPath,
      params: aspNetParams(connection),
      ...(route.handler === undefined ? {} : { handler: route.handler }),
      middleware,
      ...(route.requestShape === undefined ? {} : { requestShape: route.requestShape }),
      ...(route.responseShape === undefined ? {} : { responseShape: route.responseShape }),
      ...(resolved ? {} : { finalPathResolved: false }),
      ...(versioned ? { requestConstrained: true } : {}),
      ...(route.branches.length === 0 ? {} : { exclusiveBranches: route.branches }),
      ...(route.protocol === undefined ? {} : { protocol: route.protocol }),
      ...(route.streaming === undefined ? {} : { streaming: route.streaming }),
      ...(excluded ? { specExcluded: true } : {}),
    };
  });
  // A registrar followed from two call sites with the same builder yields each route once.
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = [entry.method, entry.path, entry.source.file, entry.source.line, entry.finalPathResolved].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
