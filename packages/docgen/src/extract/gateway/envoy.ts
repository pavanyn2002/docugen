import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter, GuardRule, PathMatch, Rewrite } from './types.js';
import { PUBLIC_GUARD, gatewayGap } from './types.js';
import { list, record, refAt, str, strings } from './yaml.js';
import type { Json, YamlDoc, YamlPath } from './yaml.js';

/**
 * Envoy static configuration: each HTTP connection manager's virtual hosts are
 * routers, their routes in order (Envoy takes the first that matches).
 *
 * Authentication is an HTTP filter: `ext_authz` and `basic_auth` apply to
 * every route unless a route disables them in `typed_per_filter_config`;
 * `jwt_authn` applies its own first-match `rules`, or the requirement a
 * route names. A route config served over xDS (`rds`) is not in the file and
 * is reported.
 */

const JWT = 'envoy.filters.http.jwt_authn';
const EXT_AUTHZ = 'envoy.filters.http.ext_authz';
const BASIC_AUTH = 'envoy.filters.http.basic_auth';
const RBAC = 'envoy.filters.http.rbac';
const OAUTH2 = 'envoy.filters.http.oauth2';

interface HcmAt {
  readonly value: Record<string, Json>;
  readonly path: YamlPath;
}

/** Every HttpConnectionManager config in a document, wherever it is nested. */
function findManagers(value: Json, path: YamlPath, out: HcmAt[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findManagers(item, [...path, index], out));
    return;
  }
  const object = record(value);
  if (Object.keys(object).length === 0) return;
  if (object['http_filters'] !== undefined && (object['route_config'] !== undefined || object['rds'] !== undefined)) {
    out.push({ value: object, path });
    return;
  }
  for (const [key, item] of Object.entries(object)) findManagers(item, [...path, key], out);
}

/** Cluster name → endpoint hosts, from `static_resources.clusters`. */
function clusterHosts(root: Record<string, Json>): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const cluster of list(record(root['static_resources'])['clusters'])) {
    const body = record(cluster);
    const name = str(body['name']);
    if (name === undefined) continue;
    const hosts: string[] = [];
    for (const group of list(record(body['load_assignment'])['endpoints'])) {
      for (const lb of list(record(group)['lb_endpoints'])) {
        const address = str(record(record(record(record(lb)['endpoint'])['address'])['socket_address'])['address']);
        if (address !== undefined) hosts.push(address);
      }
    }
    for (const host of list(body['hosts'])) {
      const address = str(record(record(host)['socket_address'])['address']);
      if (address !== undefined) hosts.push(address);
    }
    out.set(name, hosts);
  }
  return out;
}

export function readEnvoy(sources: readonly GatewaySource[]): GatewayReadResult {
  const routers: GatewayRouter[] = [];
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  for (const source of sources) {
    for (const [docIndex, doc] of (source.yaml?.docs ?? []).entries()) {
      const managers: HcmAt[] = [];
      findManagers(doc.value, [], managers);
      if (managers.length === 0) continue;
      if (!files.some((item) => item.file === source.file)) files.push({ file: source.file, kind: 'envoy' });
      const clusters = clusterHosts(record(doc.value));
      for (const [managerIndex, manager] of managers.entries()) {
        const read = readManager(source.file, doc, manager, clusters, `${docIndex}.${managerIndex}`);
        routers.push(...read.routers);
        gaps.push(...read.gaps);
      }
    }
  }
  return { routers, gaps, files };
}

function filterName(filter: Record<string, Json>): string {
  const name = str(filter['name']) ?? '';
  const type = str(record(filter['typed_config'])['@type']) ?? '';
  if (name.startsWith('envoy.filters.http.')) return name;
  if (/jwt_authn/.test(type)) return JWT;
  if (/ext_authz/.test(type)) return EXT_AUTHZ;
  if (/basic_auth/.test(type)) return BASIC_AUTH;
  if (/\.rbac\./.test(type)) return RBAC;
  if (/oauth2/.test(type)) return OAUTH2;
  return name;
}

function readManager(
  file: string,
  doc: YamlDoc,
  manager: HcmAt,
  clusters: ReadonlyMap<string, readonly string[]>,
  discriminator: string,
): { routers: readonly GatewayRouter[]; gaps: readonly Gap[] } {
  const gaps: Gap[] = [];
  const at = (path: YamlPath): SourceRef => refAt(file, doc, [...manager.path, ...path]);
  if (manager.value['route_config'] === undefined) {
    gaps.push(gatewayGap('gateway-recognised-not-read', 'Envoy HTTP connection manager takes its routes over xDS (`rds`); they are not in the repository, so its filters are not matched to endpoints.', at(['rds'])));
    return { routers: [], gaps };
  }

  // Filters that apply to every route, and jwt_authn's own rules.
  const always: { readonly filter: string; readonly guard: GatewayGuard }[] = [];
  let jwtRules: readonly GuardRule[] = [];
  let jwtRequirements = new Map<string, GatewayGuard>();
  for (const [index, value] of list(manager.value['http_filters']).entries()) {
    const filter = record(value);
    const name = filterName(filter);
    const config = record(filter['typed_config']);
    const source = at(['http_filters', index]);
    if (name === EXT_AUTHZ) always.push({ filter: name, guard: { name: 'ext_authz', kind: 'envoy', source } });
    else if (name === BASIC_AUTH) always.push({ filter: name, guard: { name: 'basic_auth', kind: 'envoy', source } });
    else if (name === OAUTH2) always.push({ filter: name, guard: { name: 'oauth2', kind: 'envoy', source } });
    else if (name === RBAC) {
      gaps.push(gatewayGap('gateway-recognised-not-read', 'Envoy `rbac` filter policies are not interpreted; the access they grant or deny is not shown on endpoints.', source));
    } else if (name === JWT) {
      jwtRules = list(config['rules']).flatMap((ruleValue, ruleIndex) => {
        const rule = record(ruleValue);
        const match = routeMatch(record(rule['match']));
        if (match === undefined) return [];
        const requires = describeRequirement(rule['requires']);
        const guards: GatewayGuard[] = requires === undefined ? [] : [{ name: `jwt_authn ${requires}`, kind: 'envoy', source: at(['http_filters', index, 'typed_config', 'rules', ruleIndex]) }];
        return [{ match: match.match, guards }];
      });
      jwtRequirements = new Map(Object.entries(record(config['requirement_map'])).flatMap(([key, requirement]) => {
        const described = describeRequirement(requirement);
        return described === undefined ? [] : [[key, { name: `jwt_authn ${described}`, kind: 'envoy' as const, source }]];
      }));
    }
  }

  const routers: GatewayRouter[] = [];
  const routeConfig = record(manager.value['route_config']);
  for (const [hostIndex, hostValue] of list(routeConfig['virtual_hosts']).entries()) {
    const virtualHost = record(hostValue);
    const domains = strings(virtualHost['domains']).filter((domain) => domain !== '*');
    const hostDisabled = disabledFilters(record(virtualHost['typed_per_filter_config']));
    const routes: GatewayRoute[] = [];
    const entries = list(virtualHost['routes']);
    for (const [routeIndex, routeValue] of entries.entries()) {
      const route = record(routeValue);
      const path: YamlPath = ['route_config', 'virtual_hosts', hostIndex, 'routes', routeIndex];
      const match = routeMatch(record(route['match']));
      if (match === undefined) {
        gaps.push(gatewayGap('gateway-route-unread', 'Envoy route match is not one docgen reads (only `prefix`, `path`, `safe_regex` and `path_separated_prefix`).', at(path)));
        continue;
      }
      const perRoute = record(route['typed_per_filter_config']);
      const disabled = new Set([...hostDisabled, ...disabledFilters(perRoute)]);
      const guards: GatewayGuard[] = always.filter((item) => !disabled.has(item.filter)).map((item) => item.guard);
      const requirement = str(record(perRoute[JWT])['requirement_name']);
      const requirementGuard = requirement === undefined ? undefined : jwtRequirements.get(requirement);
      if (requirementGuard !== undefined && !disabled.has(JWT)) guards.push(requirementGuard);
      const explicitlyOpen = [...disabled].some((name) => always.some((item) => item.filter === name) || name === JWT);
      const action = record(route['route']);
      const upstreams = [
        ...(str(action['cluster']) === undefined ? [] : [str(action['cluster']) as string]),
        ...list(record(action['weighted_clusters'])['clusters']).map((item) => str(record(item)['name']) ?? '').filter(Boolean),
      ];
      const hosts = upstreams.flatMap((name) => [name, ...(clusters.get(name) ?? [])]);
      const rewrites: Rewrite[] = [];
      const prefixRewrite = str(action['prefix_rewrite']);
      if (prefixRewrite !== undefined && (match.match.type === 'prefix' || match.match.type === 'segment-prefix')) {
        rewrites.push({ type: 'prefix', from: match.match.value, to: prefixRewrite });
      }
      const regexRewrite = record(action['regex_rewrite']);
      const pattern = str(record(regexRewrite['pattern'])['regex']);
      if (pattern !== undefined) rewrites.push({ type: 'regex', pattern, replacement: (str(regexRewrite['substitution']) ?? '').replace(/\\(\d)/g, '$$$1') });
      const usesRules = requirement === undefined && !disabled.has(JWT) && jwtRules.length > 0;
      routes.push({
        label: `Envoy route ${str(route['name']) ?? `#${routeIndex + 1}`}`,
        source: at(path),
        upstreams: [...new Set(hosts)],
        forwards: route['route'] !== undefined,
        match: match.match,
        ...(match.methods === undefined ? {} : { methods: match.methods }),
        ...(domains.length > 0 ? { hosts: domains } : {}),
        rewrites,
        guards: guards.length === 0 && explicitlyOpen && !usesRules ? [{ name: PUBLIC_GUARD, kind: 'envoy', source: at(path) }] : guards,
        ...(usesRules ? { guardRules: jwtRules } : {}),
        // First match wins: earlier routes rank higher.
        priority: entries.length - routeIndex,
      });
    }
    routers.push({
      kind: 'envoy',
      id: `${file}#${discriminator}.${hostIndex}`,
      file,
      selection: 'priority',
      routes,
      globalGuards: always.map((item) => item.guard),
    });
  }
  return { routers, gaps };
}

/** Filter names a `typed_per_filter_config` switches off (`disabled: true`, or ext_authz's `disabled`). */
function disabledFilters(config: Record<string, Json>): readonly string[] {
  return Object.entries(config)
    .filter(([, value]) => record(value)['disabled'] === true || record(value)['disabled'] === 'true')
    .map(([name]) => name);
}

/** A jwt_authn requirement as text: `provider auth0`, `any of a, b`, `optional`. */
function describeRequirement(value: Json): string | undefined {
  const requirement = record(value);
  if (Object.keys(requirement).length === 0) return undefined;
  const provider = str(requirement['provider_name']);
  if (provider !== undefined) return provider;
  const providerAndAudiences = str(record(requirement['provider_and_audiences'])['provider_name']);
  if (providerAndAudiences !== undefined) return providerAndAudiences;
  if (requirement['allow_missing'] !== undefined || requirement['allow_missing_or_failed'] !== undefined) return '(optional)';
  const any = list(record(requirement['requires_any'])['requirements']).map(describeRequirement).filter(Boolean);
  if (any.length > 0) return `any of ${any.join(', ')}`;
  const all = list(record(requirement['requires_all'])['requirements']).map(describeRequirement).filter(Boolean);
  if (all.length > 0) return `all of ${all.join(', ')}`;
  return undefined;
}

/** An Envoy RouteMatch as a path match. */
function routeMatch(match: Record<string, Json>): { match: PathMatch; methods?: readonly string[] } | undefined {
  const methods = list(match['headers']).flatMap((header) => {
    const body = record(header);
    if (str(body['name']) !== ':method') return [];
    const exact = str(body['exact_match']) ?? str(record(body['string_match'])['exact']);
    return exact === undefined ? [] : [exact.toUpperCase()];
  });
  const otherHeaders = list(match['headers']).some((header) => str(record(header)['name']) !== ':method');
  if (otherHeaders || list(match['query_parameters']).length > 0) return undefined;
  const withMethods = methods.length > 0 ? { methods } : {};
  const caseInsensitive = record(match)['case_sensitive'] === false ? { flags: 'i' } : {};
  const prefix = str(match['prefix']);
  if (prefix !== undefined) return { match: { type: 'prefix', value: prefix }, ...withMethods };
  const exact = str(match['path']);
  if (exact !== undefined) return { match: { type: 'exact', value: exact }, ...withMethods };
  const separated = str(match['path_separated_prefix']);
  if (separated !== undefined) return { match: { type: 'segment-prefix', value: separated }, ...withMethods };
  const regex = str(record(match['safe_regex'])['regex']) ?? str(match['regex']);
  if (regex !== undefined) return { match: { type: 'regex', value: `^(?:${regex})$`, ...caseInsensitive }, ...withMethods };
  return undefined;
}
