import type { Gap, SourceRef } from '../../types/core.js';

/**
 * The normalised model every gateway reader produces.
 *
 * A gateway or reverse proxy is read into *routers*. A router is one unit that
 * picks a route for each request (an nginx `server`, the routes of one Kong
 * configuration, the HTTPRoutes attached to one Gateway listener). Routers of
 * different gateways are layered: a request can pass an AWS API Gateway and
 * then an Istio sidecar, and the guards of both apply.
 *
 * Nothing here is resolved against code yet; `index.ts` maps routes to
 * applications and paths to endpoints.
 */

/** The gateway that enforces a guard. It is the label's `(gateway: <kind>)`. */
export type GatewayKind =
  | 'config'
  | 'aws-apigateway'
  | 'azure-apim'
  | 'kong'
  | 'traefik'
  | 'ingress-nginx'
  | 'gateway-api'
  | 'envoy-gateway'
  | 'nginx'
  | 'envoy'
  | 'istio';

/**
 * Order in which layered gateways' guards are listed, outermost first. The
 * real topology is not in the files; a fixed order keeps output deterministic.
 */
export const GATEWAY_KIND_ORDER: readonly GatewayKind[] = [
  'config',
  'aws-apigateway',
  'azure-apim',
  'kong',
  'traefik',
  'ingress-nginx',
  'gateway-api',
  'envoy-gateway',
  'nginx',
  'envoy',
  'istio',
];

/** One guard a gateway applies, before the application sees the request. */
export interface GatewayGuard {
  /** e.g. `jwt`, `auth_request /auth`, `public`. */
  readonly name: string;
  /** The gateway that enforces it; may differ from the router's (a KongPlugin on an HTTPRoute). */
  readonly kind: GatewayKind;
  readonly source: SourceRef;
}

/** The name of the marker guard for a deliberate "no authentication". */
export const PUBLIC_GUARD = 'public';

/** How a route matches the request path. Regex sources are JavaScript, anchors included. */
export type PathMatch =
  | { readonly type: 'all' }
  /** Plain string prefix: `/api` also matches `/apiary` (nginx, Kong, Traefik, Envoy `prefix`). */
  | { readonly type: 'prefix'; readonly value: string }
  /** Element-wise prefix: `/api` matches `/api` and `/api/x`, not `/apiary` (Kubernetes `Prefix`, Gateway API). */
  | { readonly type: 'segment-prefix'; readonly value: string }
  | { readonly type: 'exact'; readonly value: string }
  | { readonly type: 'regex'; readonly value: string; readonly flags?: string };

/**
 * A path change between the gateway and the application, in the direction of
 * the request (public path → upstream path).
 */
export type Rewrite =
  /** The public prefix `from` becomes `to` (`proxy_pass http://app/`, Kong `strip_path`, `ReplacePrefixMatch`). */
  | { readonly type: 'prefix'; readonly from: string; readonly to: string }
  /** Whichever of these prefixes the path starts with is removed (Traefik `stripPrefix`). */
  | { readonly type: 'strip-any'; readonly prefixes: readonly string[] }
  /** A regex substitution (`rewrite-target: /$2`, nginx `rewrite`, Envoy `regex_rewrite`). */
  | { readonly type: 'regex'; readonly pattern: string; readonly flags?: string; readonly replacement: string }
  /** Every matching request is sent to this one path (`ReplaceFullPath`, Traefik `replacePath`). */
  | { readonly type: 'full'; readonly path: string };

/** A guard that applies to the part of a route's traffic its own match selects (Envoy `jwt_authn` rules). */
export interface GuardRule {
  readonly match: PathMatch;
  readonly methods?: readonly string[];
  readonly guards: readonly GatewayGuard[];
}

/** An Istio AuthorizationPolicy rule; evaluated with Istio's CUSTOM → DENY → ALLOW semantics. */
export interface IstioRule {
  readonly action: 'ALLOW' | 'DENY' | 'CUSTOM';
  /** The guard the rule amounts to; absent for an ALLOW rule with no source condition (public). */
  readonly guard?: GatewayGuard;
}

export interface GatewayRoute {
  /** Human description used in gap messages, e.g. `Kong route users-route`. */
  readonly label: string;
  readonly source: SourceRef;
  /**
   * Names the request is forwarded to: a Kubernetes Service, a Kong service, an
   * nginx upstream, a host. `dir:<path>` is a build or code directory, a
   * stronger proof than a name (a Compose `build:` context, a SAM `CodeUri`).
   */
  readonly upstreams: readonly string[];
  /** False when the route does not forward to an application (static files, `return`, `internal`). */
  readonly forwards: boolean;
  readonly match: PathMatch;
  /** Allowed methods, upper case; absent means every method. */
  readonly methods?: readonly string[];
  /** Hosts the route is limited to; absent or empty means any. */
  readonly hosts?: readonly string[];
  readonly rewrites: readonly Rewrite[];
  /** Guards in the order they run. */
  readonly guards: readonly GatewayGuard[];
  /** First-match guard rules evaluated against the public path, after `guards`. */
  readonly guardRules?: readonly GuardRule[];
  /** Istio only: the policy rule this route stands for. */
  readonly istio?: IstioRule;
  /** Higher wins under `priority` selection; ties go to declaration order. */
  readonly priority: number;
  /** nginx only: the location modifier and nested locations. */
  readonly nginx?: { readonly modifier: '' | '=' | '^~' | '~' | '~*'; readonly children: readonly GatewayRoute[] };
}

/** How one request picks among a router's routes. */
export type RouteSelection =
  /** The matching route with the highest priority (Kong, Traefik, Ingress, Gateway API, Envoy, AWS). */
  | 'priority'
  /** nginx's own location algorithm: exact, longest prefix, `^~`, then regexes in order. */
  | 'nginx'
  /** Every matching rule applies (Istio AuthorizationPolicy). */
  | 'istio';

export interface GatewayRouter {
  readonly kind: GatewayKind;
  /** Stable identity: file plus a discriminator. */
  readonly id: string;
  readonly file: string;
  readonly selection: RouteSelection;
  readonly routes: readonly GatewayRoute[];
  /**
   * Guards that apply to everything behind the router (a Kong global plugin,
   * a server-level `auth_request`): attached to the endpoints of the
   * router's applications that no route reaches.
   */
  readonly globalGuards: readonly GatewayGuard[];
  /** Upstream names that apply to the whole router (an Istio selector), for mapping its global guards. */
  readonly upstreams?: readonly string[];
  /**
   * Applications the router fronts, stated by configuration rather than
   * proved from upstream names: workspace directories / application ids, or
   * `all`. Only the explicit `gateways.guards` config sets this.
   */
  readonly applications?: readonly string[] | 'all';
  /** Public path prefix removed before requests reach the applications (explicit config). */
  readonly stripPrefix?: string;
}

/** What one reader returns for the files of its kind. */
export interface GatewayReadResult {
  readonly routers: readonly GatewayRouter[];
  readonly gaps: readonly Gap[];
  /** Files that were read, with the gateway kind they configure. */
  readonly files: readonly GatewayFileRead[];
}

export interface GatewayFileRead {
  readonly file: string;
  readonly kind: GatewayKind;
}

export const EMPTY_READ: GatewayReadResult = Object.freeze({ routers: [], gaps: [], files: [] });

/** The label written into `middleware`: `<guard> (gateway: <kind>)`. */
export function guardLabel(guard: GatewayGuard): string {
  return `${guard.name} (gateway: ${guard.kind})`;
}

/** A gap from the gateway pass. All gateway gaps belong to the endpoints extractor. */
export function gatewayGap(kind: string, message: string, source?: SourceRef): Gap {
  return { extractor: 'endpoints', kind, message, ...(source === undefined ? {} : { source }) };
}
