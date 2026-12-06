import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter, PathMatch, Rewrite } from './types.js';
import { gatewayGap } from './types.js';
import { kongAnnotationGuards, kongGlobalGuards } from './kong-k8s.js';
import type { KongPluginRegistry } from './kong-k8s.js';
import { resolveTraefikMiddlewares } from './traefik.js';
import type { TraefikRegistry } from './traefik.js';
import { k8s, list, record, refAt, str } from './yaml.js';
import type { Json, YamlDoc } from './yaml.js';

/**
 * Gateway API `HTTPRoute` and `GRPCRoute` objects.
 *
 * The routes themselves carry no authentication; it is attached by the
 * implementation: an Envoy Gateway `SecurityPolicy` targeting the route or its
 * Gateway, a `konghq.com/plugins` annotation, or an `ExtensionRef` filter
 * naming a Traefik `Middleware` or a `KongPlugin`. Those are read; any other
 * `ExtensionRef` is reported, since it may authenticate.
 */

interface SecurityPolicy {
  readonly guards: readonly GatewayGuard[];
  readonly targetKind: string;
  readonly targetName: string;
  readonly namespace: string;
}

const SECURITY_FIELDS: readonly [string, string][] = [
  ['jwt', 'jwt'],
  ['oidc', 'oidc'],
  ['basicAuth', 'basicAuth'],
  ['apiKeyAuth', 'apiKeyAuth'],
  ['extAuth', 'extAuth'],
  ['authorization', 'authorization'],
];

function readSecurityPolicies(sources: readonly GatewaySource[]): readonly SecurityPolicy[] {
  const policies: SecurityPolicy[] = [];
  for (const source of sources) {
    for (const doc of source.yaml?.docs ?? []) {
      const object = k8s(doc.value);
      if (object.kind !== 'SecurityPolicy' || !/envoyproxy/.test(object.apiVersion)) continue;
      const guards: GatewayGuard[] = SECURITY_FIELDS.filter(([field]) => object.spec[field] !== undefined).map(([field, name]) => ({
        name,
        kind: 'envoy-gateway',
        source: refAt(source.file, doc, ['spec', field]),
      }));
      const targets = [...list(object.spec['targetRefs']), ...(object.spec['targetRef'] === undefined ? [] : [object.spec['targetRef']])];
      for (const target of targets) {
        const ref = record(target);
        policies.push({ guards, targetKind: str(ref['kind']) ?? '', targetName: str(ref['name']) ?? '', namespace: object.namespace });
      }
    }
  }
  return policies;
}

export function readGatewayApi(sources: readonly GatewaySource[], kongPlugins: KongPluginRegistry, traefik: TraefikRegistry): GatewayReadResult {
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  const policies = readSecurityPolicies(sources);
  const byRouter = new Map<string, { file: string; routes: GatewayRoute[] }>();

  for (const source of sources) {
    for (const doc of source.yaml?.docs ?? []) {
      const object = k8s(doc.value);
      if ((object.kind !== 'HTTPRoute' && object.kind !== 'GRPCRoute') || !/gateway\.networking\.k8s\.io/.test(object.apiVersion)) continue;
      if (!files.some((item) => item.file === source.file)) files.push({ file: source.file, kind: 'gateway-api' });
      const parents = list(object.spec['parentRefs']).map((parent) => str(record(parent)['name']) ?? '').filter(Boolean).sort();
      const hostnames = list(object.spec['hostnames']).map((host) => str(host) ?? '').filter(Boolean);
      const routePolicies = policies.filter((policy) => policy.targetKind === object.kind && policy.targetName === object.name && policy.namespace === object.namespace);
      const gatewayPolicies = policies.filter((policy) => policy.targetKind === 'Gateway' && parents.includes(policy.targetName));
      const policyGuards = (routePolicies.length > 0 ? routePolicies : gatewayPolicies).flatMap((policy) => policy.guards);
      const kong = kongAnnotationGuards(object.annotations['konghq.com/plugins'], object.namespace, kongPlugins, refAt(source.file, doc, ['metadata', 'annotations']));
      gaps.push(...kong.gaps);
      const kongGuards = object.annotations['konghq.com/plugins'] !== undefined || parents.some((parent) => /kong/i.test(parent))
        ? [...kongGlobalGuards(kongPlugins), ...kong.guards]
        : kong.guards;

      for (const [ruleIndex, ruleValue] of list(object.spec['rules']).entries()) {
        const rule = record(ruleValue);
        const at = refAt(source.file, doc, ['spec', 'rules', ruleIndex]);
        const filters = readFilters(rule['filters'], object.namespace, kongPlugins, traefik, source.file, doc, ['spec', 'rules', ruleIndex, 'filters']);
        gaps.push(...filters.gaps);
        const upstreams = list(rule['backendRefs']).map((backend) => str(record(backend)['name']) ?? '').filter(Boolean);
        const matches = list(rule['matches']);
        for (const matchValue of matches.length === 0 ? [{}] : matches) {
          const matchSpec = record(matchValue);
          const read = object.kind === 'GRPCRoute' ? grpcMatch(matchSpec) : httpMatch(matchSpec);
          if (read === undefined) {
            gaps.push(gatewayGap('gateway-route-unread', `${object.kind} \`${object.name}\` rule ${ruleIndex + 1} has a match docgen does not read.`, at));
            continue;
          }
          const rewrites: Rewrite[] = filters.rewrite === undefined
            ? []
            : filters.rewrite.type === 'prefix' && read.match.type === 'segment-prefix'
              ? [{ type: 'prefix', from: read.match.value, to: filters.rewrite.to }]
              : filters.rewrite.type === 'full' ? [{ type: 'full', path: filters.rewrite.to }] : [];
          const route: GatewayRoute = {
            label: `${object.kind} ${object.name} rule ${ruleIndex + 1}`,
            source: at,
            upstreams,
            forwards: !filters.redirect,
            match: read.match,
            ...(read.methods === undefined ? {} : { methods: read.methods }),
            rewrites,
            guards: [...policyGuards, ...kongGuards, ...filters.guards],
            priority: read.priority,
          };
          for (const host of hostnames.length === 0 ? [''] : hostnames) {
            const key = `${parents.join(',')}\u0000${host}`;
            const entry = byRouter.get(key) ?? { file: source.file, routes: [] };
            entry.routes.push(host === '' ? route : { ...route, hosts: [host] });
            byRouter.set(key, entry);
          }
        }
      }
    }
  }

  const routers: GatewayRouter[] = [...byRouter.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => ({
      kind: 'gateway-api',
      id: `gateway-api:${key.replace('\u0000', ':')}`,
      file: entry.file,
      selection: 'priority',
      routes: entry.routes,
      globalGuards: [],
    }));
  return { routers, gaps, files };
}

function httpMatch(spec: Record<string, Json>): { match: PathMatch; methods?: readonly string[]; priority: number } | undefined {
  const pathSpec = record(spec['path']);
  const type = str(pathSpec['type']) ?? 'PathPrefix';
  const value = str(pathSpec['value']) ?? '/';
  const method = str(spec['method']);
  const methods = method === undefined ? {} : { methods: [method.toUpperCase()] };
  // Header and query matches narrow the route to some requests only.
  if (list(spec['headers']).length > 0 || list(spec['queryParams']).length > 0) return undefined;
  const bonus = method === undefined ? 0 : 0.5;
  if (type === 'Exact') return { match: { type: 'exact', value }, ...methods, priority: 1_000_000 + value.length + bonus };
  if (type === 'PathPrefix') return { match: { type: 'segment-prefix', value }, ...methods, priority: value.length + bonus };
  if (type === 'RegularExpression') return { match: { type: 'regex', value: `^(?:${value})$` }, ...methods, priority: 500_000 + value.length + bonus };
  return undefined;
}

function grpcMatch(spec: Record<string, Json>): { match: PathMatch; methods?: readonly string[]; priority: number } | undefined {
  const method = record(spec['method']);
  const service = str(method['service']);
  const name = str(method['method']);
  if ((str(method['type']) ?? 'Exact') !== 'Exact') return undefined;
  if (service === undefined) return { match: { type: 'all' }, priority: 0 };
  if (name === undefined) return { match: { type: 'prefix', value: `/${service}/` }, priority: service.length };
  return { match: { type: 'exact', value: `/${service}/${name}` }, priority: 1_000_000 + service.length + name.length };
}

interface FilterRead {
  readonly guards: readonly GatewayGuard[];
  readonly rewrite?: { readonly type: 'prefix' | 'full'; readonly to: string };
  readonly redirect: boolean;
  readonly gaps: readonly Gap[];
}

function readFilters(
  value: Json,
  namespace: string,
  kongPlugins: KongPluginRegistry,
  traefik: TraefikRegistry,
  file: string,
  doc: YamlDoc,
  path: readonly (string | number)[],
): FilterRead {
  const guards: GatewayGuard[] = [];
  const gaps: Gap[] = [];
  let rewrite: FilterRead['rewrite'];
  let redirect = false;
  for (const [index, filterValue] of list(value).entries()) {
    const filter = record(filterValue);
    const type = str(filter['type']);
    const at: SourceRef = refAt(file, doc, [...path, index]);
    if (type === 'RequestRedirect') redirect = true;
    if (type === 'URLRewrite') {
      const pathRewrite = record(record(filter['urlRewrite'])['path']);
      const kind = str(pathRewrite['type']);
      if (kind === 'ReplacePrefixMatch') rewrite = { type: 'prefix', to: str(pathRewrite['replacePrefixMatch']) ?? '/' };
      if (kind === 'ReplaceFullPath') rewrite = { type: 'full', to: str(pathRewrite['replaceFullPath']) ?? '/' };
    }
    if (type === 'ExtensionRef') {
      const ref = record(filter['extensionRef']);
      const kind = str(ref['kind']) ?? '';
      const name = str(ref['name']) ?? '';
      if (kind === 'Middleware') {
        const read = resolveTraefikMiddlewares([`${name}@kubernetescrd`], 'kubernetescrd', traefik, at, namespace);
        guards.push(...read.guards);
        gaps.push(...read.gaps);
      } else if (kind === 'KongPlugin') {
        const read = kongAnnotationGuards(name, namespace, kongPlugins, at);
        guards.push(...read.guards);
        gaps.push(...read.gaps);
      } else {
        gaps.push(gatewayGap(
          'gateway-plugin-unclassified',
          `ExtensionRef filter \`${kind}/${name}\` is not one docgen reads. It may authenticate callers; ` +
            'its effect is not shown on the endpoints it applies to.',
          at,
        ));
      }
    }
  }
  return { guards, ...(rewrite === undefined ? {} : { rewrite }), redirect, gaps };
}
