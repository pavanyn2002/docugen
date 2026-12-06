import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter, PathMatch } from './types.js';
import { gatewayGap } from './types.js';
import { templateRegex } from './paths.js';
import { k8s, list, record, refAt, str, strings } from './yaml.js';
import type { Json } from './yaml.js';

/**
 * Istio `AuthorizationPolicy` (with `RequestAuthentication`), enforced by the
 * sidecar in front of a workload.
 *
 * A `RequestAuthentication` alone rejects only invalid tokens; a request with
 * no token passes. Authentication is *required* by an AuthorizationPolicy:
 * an ALLOW rule whose source needs `requestPrincipals`, or a DENY rule for
 * `notRequestPrincipals: ["*"]`. Each rule is a route of the workload's
 * router; `index.ts` evaluates them with Istio's order (CUSTOM, then DENY,
 * then ALLOW, where a workload with any ALLOW policy denies what no ALLOW
 * rule matches). Paths are matched against the path the sidecar sees, which
 * is the application's path.
 */

const ROOT_NAMESPACES = new Set(['istio-system']);

export function readIstio(sources: readonly GatewaySource[]): GatewayReadResult {
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  const byWorkload = new Map<string, { upstreams: readonly string[]; file: string; routes: GatewayRoute[] }>();
  const jwtWorkloads = new Map<string, { readonly name: string; readonly source: SourceRef }>();

  for (const source of sources) {
    for (const doc of source.yaml?.docs ?? []) {
      const object = k8s(doc.value);
      if (!/istio\.io/.test(object.apiVersion)) continue;
      if (object.kind === 'RequestAuthentication') {
        jwtWorkloads.set(workloadKey(object.spec, object.namespace).key, { name: object.name, source: refAt(source.file, doc, ['metadata', 'name']) });
        if (!files.some((item) => item.file === source.file)) files.push({ file: source.file, kind: 'istio' });
      }
      if (object.kind !== 'AuthorizationPolicy') continue;
      if (!files.some((item) => item.file === source.file)) files.push({ file: source.file, kind: 'istio' });
      const action = (str(object.spec['action']) ?? 'ALLOW').toUpperCase();
      const at = refAt(source.file, doc, ['metadata', 'name']);
      if (action === 'AUDIT') continue;
      if (action !== 'ALLOW' && action !== 'DENY' && action !== 'CUSTOM') {
        gaps.push(gatewayGap('gateway-route-unread', `AuthorizationPolicy \`${object.name}\` has action \`${action}\`, which docgen does not read.`, at));
        continue;
      }
      const workload = workloadKey(object.spec, object.namespace);
      const entry = byWorkload.get(workload.key) ?? { upstreams: workload.upstreams, file: source.file, routes: [] };
      const rules = list(object.spec['rules']);
      // An ALLOW policy with no rules allows nothing; a DENY policy with none denies nothing.
      if (rules.length === 0 && action === 'ALLOW') {
        entry.routes.push(istioRoute(`AuthorizationPolicy ${object.name}`, at, { type: 'regex', value: '^$' }, undefined, 'ALLOW', undefined));
      }
      for (const [index, ruleValue] of rules.entries()) {
        const rule = record(ruleValue);
        const ruleAt = refAt(source.file, doc, ['spec', 'rules', index]);
        const guardName = sourceGuard(rule, action, object.name, str(record(object.spec['provider'])['name']));
        const operations = list(rule['to']).map((to) => record(record(to)['operation']));
        const label = `AuthorizationPolicy ${object.name} rule ${index + 1}`;
        if (operations.some((operation) => operation['notPaths'] !== undefined || operation['notMethods'] !== undefined || operation['hosts'] !== undefined || operation['ports'] !== undefined)) {
          gaps.push(gatewayGap('gateway-route-unread', `${label} uses notPaths, notMethods, hosts or ports, which docgen does not read; the rule is not applied to endpoints.`, ruleAt));
          continue;
        }
        if (guardName === null) {
          gaps.push(gatewayGap('gateway-route-unread', `${label} has a \`from\` or \`when\` condition docgen does not read; the rule is not applied to endpoints.`, ruleAt));
          continue;
        }
        const guard: GatewayGuard | undefined = guardName === undefined ? undefined : { name: guardName, kind: 'istio', source: ruleAt };
        for (const operation of operations.length === 0 ? [{}] : operations) {
          const paths = strings((operation as Record<string, Json>)['paths']);
          const methods = strings((operation as Record<string, Json>)['methods']).map((method) => method.toUpperCase());
          for (const match of paths.length === 0 ? [{ type: 'all' } as PathMatch] : paths.map(istioPath)) {
            entry.routes.push(istioRoute(label, ruleAt, match, methods.length === 0 ? undefined : methods, action, guard));
          }
        }
      }
      byWorkload.set(workload.key, entry);
    }
  }

  const routers: GatewayRouter[] = [...byWorkload.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => ({
      kind: 'istio',
      id: `istio:${key}`,
      file: entry.file,
      selection: 'istio',
      routes: entry.routes,
      globalGuards: [],
      upstreams: entry.upstreams,
    }));
  // A RequestAuthentication that no policy backs validates tokens but does not require one.
  for (const [key, at] of [...jwtWorkloads.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const required = [...byWorkload.entries()].some(([workload, entry]) =>
      (workload === key || workload === 'mesh') && entry.routes.some((route) => /jwt required/.test(route.istio?.guard?.name ?? '')));
    if (!required) {
      gaps.push(gatewayGap(
        'gateway-jwt-optional',
        `RequestAuthentication \`${at.name}\` validates a token when one is sent, but no AuthorizationPolicy docgen read requires ` +
          'one (`requestPrincipals`), so requests without a token are not rejected by it. No guard is shown for it.',
        at.source,
      ));
    }
  }
  return { routers, gaps, files };
}

function istioRoute(label: string, source: GatewayRoute['source'], match: PathMatch, methods: readonly string[] | undefined, action: 'ALLOW' | 'DENY' | 'CUSTOM', guard: GatewayGuard | undefined): GatewayRoute {
  return {
    label,
    source,
    upstreams: [],
    forwards: true,
    match,
    ...(methods === undefined ? {} : { methods }),
    rewrites: [],
    guards: [],
    istio: { action, ...(guard === undefined ? {} : { guard }) },
    priority: 0,
  };
}

/** The workload a policy selects: its label values, or the namespace (mesh-wide in the root namespace). */
function workloadKey(spec: Record<string, Json>, namespace: string): { key: string; upstreams: readonly string[] } {
  const labels = record(record(spec['selector'])['matchLabels']);
  const values = Object.entries(labels).map(([key, value]) => `${key}=${str(value) ?? ''}`).sort();
  const targets = [...list(spec['targetRefs']), ...(spec['targetRef'] === undefined ? [] : [spec['targetRef']])]
    .map((target) => str(record(target)['name']) ?? '')
    .filter(Boolean);
  if (values.length === 0 && targets.length === 0) {
    return { key: ROOT_NAMESPACES.has(namespace) ? 'mesh' : `namespace:${namespace}`, upstreams: [] };
  }
  const upstreams = [
    ...['app', 'app.kubernetes.io/name', 'service', 'name'].map((key) => str(labels[key])).filter((value): value is string => value !== undefined),
    ...targets,
  ];
  return { key: `${namespace}:${[...values, ...targets].join(',')}`, upstreams: [...new Set(upstreams)] };
}

/**
 * What a rule's `from` / `when` amount to as a guard. `undefined` means no
 * condition on the caller (an open ALLOW, an unconditional DENY); `null`
 * means a condition docgen does not read.
 */
function sourceGuard(rule: Record<string, Json>, action: string, policy: string, provider: string | undefined): string | undefined | null {
  if (action === 'CUSTOM') return `ext_authz ${provider ?? '(provider not named)'} (AuthorizationPolicy ${policy})`;
  const sources = list(rule['from']).map((from) => record(record(from)['source']));
  const conditions = list(rule['when']).map((when) => str(record(when)['key']) ?? '');
  const parts: string[] = [];
  for (const source of sources) {
    const keys = Object.keys(source);
    if (action === 'ALLOW') {
      if (source['requestPrincipals'] !== undefined) parts.push('jwt required');
      if (source['principals'] !== undefined) parts.push('mTLS principals');
      if (source['namespaces'] !== undefined) parts.push(`namespaces ${strings(source['namespaces']).join(',')}`);
      if (source['ipBlocks'] !== undefined || source['remoteIpBlocks'] !== undefined) parts.push('ipBlocks');
      if (keys.some((key) => !['requestPrincipals', 'principals', 'namespaces', 'ipBlocks', 'remoteIpBlocks'].includes(key))) return null;
    } else {
      if (keys.length === 1 && strings(source['notRequestPrincipals']).includes('*')) parts.push('jwt required');
      else if (keys.length === 1 && strings(source['notPrincipals']).includes('*')) parts.push('mTLS required');
      else if (keys.length === 1 && source['notIpBlocks'] !== undefined) parts.push('ipBlocks');
      else return null;
    }
  }
  for (const key of conditions) {
    if (/^request\.auth\.claims/.test(key) || key === 'request.auth.principal' || key === 'request.auth.audiences') parts.push(`claim ${key.replace(/^request\.auth\./, '')}`);
    else return null;
  }
  if (action === 'DENY' && sources.length === 0 && conditions.length === 0) return `deny (AuthorizationPolicy ${policy})`;
  if (parts.length === 0) return undefined;
  return `${[...new Set(parts)].join(', ')} (AuthorizationPolicy ${policy})`;
}

/** Istio operation paths: exact, `prefix*`, `*suffix`, `*`, or `{*}` / `{**}` templates. */
function istioPath(path: string): PathMatch {
  if (path === '*') return { type: 'all' };
  if (path.includes('{*}') || path.includes('{**}')) {
    return { type: 'regex', value: templateRegex(path.replace(/\{\*\*\}/g, '\u0001').replace(/\{\*\}/g, '\u0002')).replace(/\u0001/g, '.+').replace(/\u0002/g, '[^/]+') };
  }
  if (path.endsWith('*')) return { type: 'prefix', value: path.slice(0, -1) };
  if (path.startsWith('*')) return { type: 'regex', value: templateRegex(path.slice(1)).slice(1) };
  return { type: 'exact', value: path };
}
