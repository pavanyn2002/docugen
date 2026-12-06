import type { EndpointEntry } from '../../types/entries.js';
import type { GatewayGuard, GatewayRoute, GatewayRouter } from './types.js';
import { PUBLIC_GUARD } from './types.js';
import { ANY_PATH, SAMPLE_COUNT, invertRewrites, matchesPath, samplePath } from './paths.js';
import type { Mapping } from './map.js';

/**
 * Which guards of one router apply to one endpoint.
 *
 * The endpoint's path is instantiated with sample parameter values, and for
 * each sample and method (a *probe*) every route that forwards to the
 * endpoint's application is asked which public paths it would turn into that
 * application path. Each such public path is then run through the router's
 * own selection; the route is reached only if the router would pick it for
 * that path. So a guarded `location /api/` shadowed by an open
 * `location /api/public/`, or an Ingress whose rewrite cannot produce the
 * path, is handled as the gateway handles it.
 */

export interface PreparedRoute {
  readonly route: GatewayRoute;
  readonly mapping: Mapping;
}

export interface PreparedRouter {
  readonly router: GatewayRouter;
  /** Every route, nested nginx locations included, in declaration order. */
  readonly routes: readonly PreparedRoute[];
  /** Applications the router's global guards apply to. */
  readonly applications: ReadonlySet<string>;
  /** Router-level mapping (Istio selector, explicit config), when there is one. */
  readonly routerMapping?: Mapping;
}

export type Outcome =
  /** No route reaches the endpoint. */
  | { readonly type: 'unreached' }
  | { readonly type: 'guards'; readonly guards: readonly GatewayGuard[]; readonly via: readonly GatewayRoute[] }
  /** Some probes reach the endpoint and some do not. */
  | { readonly type: 'partial'; readonly via: readonly GatewayRoute[] }
  /** Every probe reaches it, through routes whose guards differ; `guards` is what they share. */
  | { readonly type: 'differ'; readonly guards: readonly GatewayGuard[]; readonly via: readonly GatewayRoute[]; readonly variants: readonly string[] };

const ALL_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function probeMethods(method: EndpointEntry['method']): readonly string[] {
  if (method === 'ALL') return ALL_METHODS;
  if (method === 'RPC') return ['POST'];
  if (method === 'WS') return ['GET'];
  return [method];
}

function methodAllowed(methods: readonly string[] | undefined, method: string): boolean {
  return methods === undefined || methods.length === 0 || methods.includes(method) || methods.includes('*');
}

function mappedTo(prepared: PreparedRoute, application: string): boolean {
  return prepared.mapping.type === 'mapped' && prepared.mapping.applications.has(application);
}

export function evaluate(endpoint: EndpointEntry, prepared: PreparedRouter): Outcome {
  const application = endpoint.application;
  if (application === undefined) return { type: 'unreached' };
  if (prepared.router.selection === 'istio') return evaluateIstio(endpoint, prepared);

  const probes: { readonly reached: readonly { route: GatewayRoute; guards: readonly GatewayGuard[] }[] }[] = [];
  for (let sample = 0; sample < SAMPLE_COUNT; sample += 1) {
    const upstream = samplePath(endpoint.path, sample);
    for (const method of probeMethods(endpoint.method)) {
      const reached: { route: GatewayRoute; guards: readonly GatewayGuard[] }[] = [];
      for (const candidate of prepared.routes) {
        if (!candidate.route.forwards || !mappedTo(candidate, application) || !methodAllowed(candidate.route.methods, method)) continue;
        const extra = candidate.mapping.type === 'mapped' ? candidate.mapping.rewrites : [];
        for (const publicPath of invertRewrites([...candidate.route.rewrites, ...extra], upstream)) {
          if (publicPath === ANY_PATH) {
            reached.push({ route: candidate.route, guards: candidate.route.guards });
            break;
          }
          if (!matchesPath(candidate.route.match, publicPath)) continue;
          const hosts = candidate.route.hosts !== undefined && candidate.route.hosts.length > 0 ? candidate.route.hosts : [''];
          if (hosts.some((host) => select(prepared, publicPath, method, host) === candidate.route)) {
            reached.push({ route: candidate.route, guards: [...candidate.route.guards, ...ruleGuards(candidate.route, publicPath, method)] });
            break;
          }
        }
      }
      probes.push({ reached });
    }
  }

  const via = unique(probes.flatMap((probe) => probe.reached.map((item) => item.route)));
  if (probes.every((probe) => probe.reached.length === 0)) return { type: 'unreached' };
  if (probes.some((probe) => probe.reached.length === 0)) return { type: 'partial', via };
  const variants = probes.flatMap((probe) => probe.reached.map((item) => item.guards));
  const keys = unique(variants.map((guards) => guards.map((guard) => guard.name).join(' + ') || '(no guard)'));
  if (keys.length === 1) return { type: 'guards', guards: variants[0] ?? [], via };
  const shared = (variants[0] ?? []).filter((guard) => variants.every((guards) => guards.some((other) => other.name === guard.name)));
  return { type: 'differ', guards: shared.filter((guard) => guard.name !== PUBLIC_GUARD), via, variants: keys };
}

/** The first matching guard rule's guards (Envoy `jwt_authn` rules, nginx `limit_except`). */
function ruleGuards(route: GatewayRoute, path: string, method: string): readonly GatewayGuard[] {
  const rule = (route.guardRules ?? []).find((item) => matchesPath(item.match, path) && methodAllowed(item.methods, method));
  return rule?.guards ?? [];
}

/** The route a router picks for a request. */
function select(prepared: PreparedRouter, path: string, method: string, host: string): GatewayRoute | undefined {
  if (prepared.router.selection === 'nginx') return selectNginx(prepared.router.routes, path);
  const matching = prepared.routes
    .map((item, index) => ({ route: item.route, index }))
    .filter(({ route }) => methodAllowed(route.methods, method) && matchesPath(route.match, path));
  const forHost = host === '' ? [] : matching.filter(({ route }) => route.hosts?.includes(host) === true);
  const pool = forHost.length > 0 ? forHost : matching.filter(({ route }) => route.hosts === undefined || route.hosts.length === 0);
  let best: { route: GatewayRoute; index: number } | undefined;
  for (const item of pool) {
    if (best === undefined || item.route.priority > best.route.priority) best = item;
  }
  return best?.route;
}

/**
 * nginx's location search: an exact `=` match wins; otherwise the longest
 * prefix is remembered, searched for nested locations, and used at once if it
 * is `^~`; otherwise regex locations are tried in order and the first match
 * wins; otherwise the longest prefix is used.
 */
export function selectNginx(routes: readonly GatewayRoute[], path: string): GatewayRoute | undefined {
  const exact = routes.find((route) => route.nginx?.modifier === '=' && matchesPath(route.match, path));
  if (exact !== undefined) return exact;
  let longest: GatewayRoute | undefined;
  for (const route of routes) {
    const modifier = route.nginx?.modifier;
    if ((modifier === '' || modifier === '^~') && route.match.type === 'prefix' && path.startsWith(route.match.value)) {
      if (longest === undefined || route.match.value.length > (longest.match.type === 'prefix' ? longest.match.value.length : 0)) longest = route;
    }
  }
  if (longest !== undefined) {
    const inner = selectNginx(longest.nginx?.children ?? [], path);
    if (inner !== undefined && inner.nginx?.modifier !== '') return inner;
    if (longest.nginx?.modifier === '^~') return inner ?? longest;
    if (inner !== undefined) longest = inner;
  }
  const regex = routes.find((route) => (route.nginx?.modifier === '~' || route.nginx?.modifier === '~*') && matchesPath(route.match, path));
  return regex ?? longest;
}

/** Istio: CUSTOM and DENY rules that match add their guards; ALLOW rules decide whether anything is open. */
function evaluateIstio(endpoint: EndpointEntry, prepared: PreparedRouter): Outcome {
  if (prepared.routerMapping?.type !== 'mapped' || !prepared.routerMapping.applications.has(endpoint.application ?? '')) return { type: 'unreached' };
  const routes = prepared.router.routes;
  const hasAllow = routes.some((route) => route.istio?.action === 'ALLOW');
  const variants: (readonly GatewayGuard[])[] = [];
  for (let sample = 0; sample < SAMPLE_COUNT; sample += 1) {
    const path = samplePath(endpoint.path, sample);
    for (const method of probeMethods(endpoint.method)) {
      const matching = routes.filter((route) => methodAllowed(route.methods, method) && matchesPath(route.match, path));
      const guards: GatewayGuard[] = [];
      for (const action of ['CUSTOM', 'DENY'] as const) {
        for (const route of matching.filter((item) => item.istio?.action === action)) if (route.istio?.guard !== undefined) guards.push(route.istio.guard);
      }
      if (hasAllow) {
        const allows = matching.filter((route) => route.istio?.action === 'ALLOW');
        const first = routes.find((route) => route.istio?.action === 'ALLOW') as GatewayRoute;
        if (allows.length === 0) guards.push({ name: 'deny (no AuthorizationPolicy ALLOW rule matches)', kind: 'istio', source: first.source });
        else if (allows.some((route) => route.istio?.guard === undefined)) {
          if (guards.length === 0) guards.push({ name: PUBLIC_GUARD, kind: 'istio', source: (allows.find((route) => route.istio?.guard === undefined) as GatewayRoute).source });
        } else {
          const names = unique(allows.map((route) => route.istio?.guard?.name ?? ''));
          guards.push(names.length === 1
            ? (allows[0]?.istio?.guard as GatewayGuard)
            : { name: `one of: ${names.join(' | ')}`, kind: 'istio', source: allows[0]?.source ?? first.source });
        }
      }
      variants.push(guards);
    }
  }
  const keys = unique(variants.map((guards) => guards.map((guard) => guard.name).join(' + ') || '(no guard)'));
  const via = [...routes];
  if (keys.length === 1) return { type: 'guards', guards: variants[0] ?? [], via };
  const shared = (variants[0] ?? []).filter((guard) => variants.every((guards) => guards.some((other) => other.name === guard.name)));
  return { type: 'differ', guards: shared.filter((guard) => guard.name !== PUBLIC_GUARD), via, variants: keys };
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}
