import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayKind, GatewayReadResult, GatewayRoute, GatewayRouter, PathMatch, Rewrite } from './types.js';
import { gatewayGap } from './types.js';
import { compareStrings } from '../../util/sort.js';
import { kongAnnotationGuards, kongGlobalGuards } from './kong-k8s.js';
import type { KongPluginRegistry } from './kong-k8s.js';
import { resolveTraefikMiddlewares } from './traefik.js';
import type { TraefikRegistry } from './traefik.js';
import { k8s, list, record, refAt, str, strings } from './yaml.js';
import type { Json, YamlDoc } from './yaml.js';

/**
 * Kubernetes `Ingress` objects, for the controller that serves them:
 * ingress-nginx (its `nginx.ingress.kubernetes.io/*` annotations), the Kong
 * Ingress Controller (`konghq.com/plugins` naming `KongPlugin` objects) and
 * Traefik (`traefik.ingress.kubernetes.io/router.middlewares`). Gateway API
 * `HTTPRoute` objects are read in `gateway-api.ts`.
 */

const NGINX = 'nginx.ingress.kubernetes.io/';

/** Ingress classes of controllers this pass does not read. A custom class name is assumed to be ingress-nginx. */
const OTHER_CONTROLLER = /^(?:istio|gce|gce-internal|alb|aws-alb|haproxy|contour|ambassador|emissary|azure\/application-gateway|azure-application-gateway|cilium|openshift-default|skipper|apisix|pomerium|citrix|f5|nginx-plus|webapprouting\.kubernetes\.azure\.com)$/;

/** Which controller serves an Ingress; `other` for one this pass does not read. */
function controllerOf(object: ReturnType<typeof k8s>): 'ingress-nginx' | 'kong' | 'traefik' | 'other' {
  const ingressClass = (str(object.spec['ingressClassName']) ?? object.annotations['kubernetes.io/ingress.class'] ?? '').toLowerCase();
  const keys = Object.keys(object.annotations);
  if (ingressClass.includes('kong') || keys.some((key) => key.startsWith('konghq.com/'))) return 'kong';
  if (ingressClass.includes('traefik') || keys.some((key) => key.startsWith('traefik.ingress.kubernetes.io/'))) return 'traefik';
  if (OTHER_CONTROLLER.test(ingressClass) && !keys.some((key) => key.startsWith(NGINX))) return 'other';
  return 'ingress-nginx';
}

interface IngressContext {
  readonly kongPlugins: KongPluginRegistry;
  readonly traefik: TraefikRegistry;
  readonly nginxGlobal: readonly GatewayGuard[];
}

export function readKubernetes(sources: readonly GatewaySource[], kongPlugins: KongPluginRegistry, traefik: TraefikRegistry): GatewayReadResult {
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  const nginxGlobal = readNginxGlobalAuth(sources);
  const context: IngressContext = { kongPlugins, traefik, nginxGlobal: nginxGlobal.guards };
  if (nginxGlobal.file !== undefined) files.push({ file: nginxGlobal.file, kind: 'ingress-nginx' });

  // Routers by controller and host: ingress-nginx merges every Ingress for a host into one server.
  const byRouter = new Map<string, { kind: GatewayKind; file: string; routes: GatewayRoute[]; global: readonly GatewayGuard[] }>();
  for (const source of sources) {
    for (const doc of source.yaml?.docs ?? []) {
      const object = k8s(doc.value);
      if (object.kind !== 'Ingress') continue;
      const controller = controllerOf(object);
      if (controller === 'other') {
        // Its annotations are another controller's; one that names auth may be a guard docgen does not read.
        const auth = Object.keys(object.annotations).filter((key) => /auth|allowlist|whitelist|source-range/i.test(key)).sort(compareStrings);
        if (auth.length > 0) {
          gaps.push(gatewayGap(
            'gateway-recognised-not-read',
            `Ingress \`${object.name}\` is served by another ingress controller and sets ${auth.map((key) => `\`${key}\``).join(', ')}; ` +
              'docgen does not read that controller, so any guard it applies is not shown.',
            refAt(source.file, doc, ['metadata', 'annotations']),
          ));
        }
        continue;
      }
      const result = readIngress(source.file, doc, object, controller, context);
      gaps.push(...result.gaps);
      for (const route of result.routes) {
        const host = route.hosts?.[0] ?? '';
        const key = `${controller}\u0000${host}`;
        const entry = byRouter.get(key) ?? { kind: controller, file: source.file, routes: [], global: controller === 'ingress-nginx' ? context.nginxGlobal : controller === 'kong' ? kongGlobalGuards(kongPlugins) : [] };
        entry.routes.push(route);
        byRouter.set(key, entry);
      }
      if (!files.some((item) => item.file === source.file && item.kind === controller)) files.push({ file: source.file, kind: controller });
    }
  }
  const routers: GatewayRouter[] = [...byRouter.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, entry]) => ({
      kind: entry.kind,
      id: `ingress:${key.replace('\u0000', ':')}`,
      file: entry.file,
      selection: 'priority',
      routes: entry.routes,
      globalGuards: entry.global,
    }));

  return { routers, gaps, files };
}

/** `global-auth-url` in the ingress-nginx controller ConfigMap. */
function readNginxGlobalAuth(sources: readonly GatewaySource[]): { readonly guards: readonly GatewayGuard[]; readonly file?: string } {
  for (const source of sources) {
    for (const doc of source.yaml?.docs ?? []) {
      const object = k8s(doc.value);
      if (object.kind !== 'ConfigMap') continue;
      const url = str(record(record(doc.value)['data'])['global-auth-url']);
      if (url === undefined || url === '') continue;
      return { guards: [{ name: `global-auth-url ${stripQuery(url)}`, kind: 'ingress-nginx', source: refAt(source.file, doc, ['data', 'global-auth-url']) }], file: source.file };
    }
  }
  return { guards: [] };
}

/** The URL without its query, which may carry credentials; `?…` marks that one was dropped. */
function stripQuery(url: string): string {
  const index = url.indexOf('?');
  return index < 0 ? url : `${url.slice(0, index)}?…`;
}

function readIngress(
  file: string,
  doc: YamlDoc,
  object: ReturnType<typeof k8s>,
  controller: 'ingress-nginx' | 'kong' | 'traefik',
  context: IngressContext,
): { readonly routes: readonly GatewayRoute[]; readonly gaps: readonly Gap[] } {
  const gaps: Gap[] = [];
  const at = refAt(file, doc, ['metadata', 'name']);
  const annotation = (name: string): string | undefined => object.annotations[name];
  const guards: GatewayGuard[] = [];
  let useRegex = false;
  let rewriteTarget: string | undefined;
  let stripPath = false;

  if (controller === 'ingress-nginx') {
    const annotationRef = (name: string): SourceRef => refAt(file, doc, ['metadata', 'annotations', `${NGINX}${name}`]);
    if (annotation(`${NGINX}enable-global-auth`) !== 'false') guards.push(...context.nginxGlobal);
    const authUrl = annotation(`${NGINX}auth-url`);
    if (authUrl !== undefined) guards.push({ name: `auth-url ${stripQuery(authUrl)}`, kind: 'ingress-nginx', source: annotationRef('auth-url') });
    const authType = annotation(`${NGINX}auth-type`);
    if (authType !== undefined) guards.push({ name: `${authType}-auth`, kind: 'ingress-nginx', source: annotationRef('auth-type') });
    const tls = annotation(`${NGINX}auth-tls-verify-client`);
    if (tls === 'on') guards.push({ name: 'client-certificate', kind: 'ingress-nginx', source: annotationRef('auth-tls-verify-client') });
    else if (tls === 'optional' || tls === 'optional_no_ca') guards.push({ name: 'client-certificate (optional)', kind: 'ingress-nginx', source: annotationRef('auth-tls-verify-client') });
    const allow = annotation(`${NGINX}whitelist-source-range`) ?? annotation(`${NGINX}allowlist-source-range`);
    if (allow !== undefined) {
      const key = annotation(`${NGINX}whitelist-source-range`) !== undefined ? 'whitelist-source-range' : 'allowlist-source-range';
      guards.push({ name: `${key} ${strings(allow).join(',')}`, kind: 'ingress-nginx', source: annotationRef(key) });
    }
    if (authUrl === undefined && annotation(`${NGINX}auth-signin`) !== undefined) {
      gaps.push(gatewayGap('gateway-annotation-incomplete', `Ingress \`${object.name}\` sets \`auth-signin\` without \`auth-url\`; ingress-nginx performs no external authentication without it.`, at));
    }
    rewriteTarget = annotation(`${NGINX}rewrite-target`);
    useRegex = annotation(`${NGINX}use-regex`) === 'true' || (rewriteTarget !== undefined && /\$\d/.test(rewriteTarget));
  } else if (controller === 'kong') {
    const read = kongAnnotationGuards(annotation('konghq.com/plugins'), object.namespace, context.kongPlugins, refAt(file, doc, ['metadata', 'annotations', 'konghq.com/plugins']));
    guards.push(...kongGlobalGuards(context.kongPlugins), ...read.guards);
    gaps.push(...read.gaps);
    stripPath = annotation('konghq.com/strip-path') === 'true';
  } else {
    const refs = strings(annotation('traefik.ingress.kubernetes.io/router.middlewares'));
    const read = resolveTraefikMiddlewares(refs, 'kubernetescrd', context.traefik, refAt(file, doc, ['metadata', 'annotations']), object.namespace);
    guards.push(...read.guards);
    gaps.push(...read.gaps);
  }

  const routes: GatewayRoute[] = [];
  const pushRoute = (host: string | undefined, rawPath: string, pathType: string, service: string | undefined, source: SourceRef): void => {
    const match = ingressMatch(controller, rawPath, pathType, useRegex);
    const rewrites: Rewrite[] = [];
    if (controller === 'ingress-nginx' && rewriteTarget !== undefined) {
      rewrites.push(useRegex
        ? { type: 'regex', pattern: `^${rawPath}`, flags: 'i', replacement: rewriteTarget }
        : { type: 'prefix', from: rawPath, to: rewriteTarget });
    }
    if (controller === 'kong' && stripPath) rewrites.push({ type: 'prefix', from: rawPath, to: '' });
    routes.push({
      label: `Ingress ${object.name} path ${rawPath}`,
      source,
      upstreams: service === undefined ? [] : [service],
      forwards: true,
      match,
      ...(host === undefined || host === '' ? {} : { hosts: [host] }),
      rewrites,
      guards,
      // ingress-nginx orders locations longest path first; Exact paths beat prefixes.
      priority: rawPath.length + (pathType === 'Exact' ? 100_000 : 0),
    });
  };

  for (const [ruleIndex, ruleValue] of list(object.spec['rules']).entries()) {
    const rule = record(ruleValue);
    const host = str(rule['host']);
    for (const [pathIndex, pathValue] of list(record(rule['http'])['paths']).entries()) {
      const entry = record(pathValue);
      pushRoute(host, str(entry['path']) ?? '/', str(entry['pathType']) ?? 'ImplementationSpecific', backendService(entry['backend']), refAt(file, doc, ['spec', 'rules', ruleIndex, 'http', 'paths', pathIndex]));
    }
  }
  const fallback = object.spec['defaultBackend'] ?? object.spec['backend'];
  if (fallback !== undefined) pushRoute(undefined, '/', 'Prefix', backendService(fallback), refAt(file, doc, ['spec', object.spec['defaultBackend'] === undefined ? 'backend' : 'defaultBackend']));
  return { routes, gaps };
}

function backendService(value: Json): string | undefined {
  const backend = record(value);
  return str(record(backend['service'])['name']) ?? str(backend['serviceName']);
}

function ingressMatch(controller: string, rawPath: string, pathType: string, useRegex: boolean): PathMatch {
  if (controller === 'ingress-nginx' && useRegex) return { type: 'regex', value: `^${rawPath}`, flags: 'i' };
  if (pathType === 'Exact') return { type: 'exact', value: rawPath };
  if (pathType === 'Prefix') return { type: 'segment-prefix', value: rawPath };
  // ImplementationSpecific: a plain nginx / Kong / Traefik prefix.
  return { type: 'prefix', value: rawPath };
}
