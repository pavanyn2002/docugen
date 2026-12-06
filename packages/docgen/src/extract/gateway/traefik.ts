import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter, Rewrite } from './types.js';
import { gatewayGap } from './types.js';
import { parseTraefikRule } from './traefik-rule.js';
import { readToml } from './toml.js';
import { joinPaths } from './paths.js';
import { k8s, list, record, refAt, str, strings } from './yaml.js';
import type { Json } from './yaml.js';

/**
 * Traefik: dynamic configuration files (YAML and TOML), Docker Compose labels,
 * and the `IngressRoute` / `Middleware` CRDs.
 *
 * A router's middlewares run in order: guards (`forwardAuth`, `basicAuth`,
 * `digestAuth`, `ipAllowList`) are recorded, path middlewares (`stripPrefix`,
 * `addPrefix`, `replacePath`) become rewrites, and a `chain` is expanded.
 */

export type TraefikProvider = 'file' | 'docker' | 'kubernetescrd';

interface MiddlewareDef {
  readonly type: string;
  readonly config: Record<string, Json>;
  readonly source: SourceRef;
  readonly provider: TraefikProvider;
  readonly namespace?: string;
}

/** Middlewares by `name@provider`; CRD middlewares also as `namespace-name@kubernetescrd`. */
export type TraefikRegistry = ReadonlyMap<string, MiddlewareDef>;

const GUARD_TYPES: Readonly<Record<string, string>> = {
  forwardauth: 'forwardAuth',
  basicauth: 'basicAuth',
  digestauth: 'digestAuth',
  ipallowlist: 'ipAllowList',
  ipwhitelist: 'ipWhiteList',
};

const NON_GUARD_TYPES = new Set([
  'headers', 'compress', 'ratelimit', 'retry', 'redirectscheme', 'redirectregex', 'circuitbreaker', 'buffering',
  'inflightreq', 'errors', 'passtlsclientcert', 'contenttype', 'grpcweb',
]);

export interface ResolvedMiddlewares {
  readonly guards: readonly GatewayGuard[];
  readonly rewrites: readonly Rewrite[];
  readonly gaps: readonly Gap[];
}

/** Turn a router's middleware references into guards and rewrites, in run order. */
export function resolveTraefikMiddlewares(
  refs: readonly string[],
  provider: TraefikProvider,
  registry: TraefikRegistry,
  at: SourceRef,
  namespace?: string,
  depth = 0,
): ResolvedMiddlewares {
  const guards: GatewayGuard[] = [];
  const rewrites: Rewrite[] = [];
  const gaps: Gap[] = [];
  for (const ref of refs) {
    const [name, explicit] = ref.includes('@') ? (ref.split('@', 2) as [string, string]) : [ref, undefined];
    const wanted = (explicit ?? provider).toLowerCase();
    const def =
      registry.get(`${name}@${wanted}`) ??
      (wanted === 'kubernetescrd' && namespace !== undefined ? registry.get(`${namespace}-${name}@kubernetescrd`) : undefined);
    if (def === undefined) {
      gaps.push(gatewayGap(
        'gateway-reference-unresolved',
        `Traefik middleware \`${ref}\` is not defined in any file docgen read. It may authenticate callers; ` +
          'the endpoints its routers reach are shown without it.',
        at,
      ));
      continue;
    }
    const type = def.type.toLowerCase();
    const guard = GUARD_TYPES[type];
    if (guard !== undefined) {
      guards.push({ name: guard, kind: 'traefik', source: def.source });
    } else if (type === 'chain') {
      if (depth > 8) continue;
      const inner = resolveTraefikMiddlewares(strings(def.config['middlewares']), def.provider, registry, def.source, def.namespace, depth + 1);
      guards.push(...inner.guards);
      rewrites.push(...inner.rewrites);
      gaps.push(...inner.gaps);
    } else if (type === 'stripprefix') {
      rewrites.push({ type: 'strip-any', prefixes: strings(def.config['prefixes']) });
    } else if (type === 'stripprefixregex') {
      for (const regex of strings(def.config['regex'])) rewrites.push({ type: 'regex', pattern: `^(?:${regex})`, replacement: '' });
    } else if (type === 'addprefix') {
      rewrites.push({ type: 'prefix', from: '', to: str(def.config['prefix']) ?? '' });
    } else if (type === 'replacepath') {
      rewrites.push({ type: 'full', path: str(def.config['path']) ?? '/' });
    } else if (type === 'replacepathregex') {
      rewrites.push({ type: 'regex', pattern: str(def.config['regex']) ?? '', replacement: str(def.config['replacement']) ?? '' });
    } else if (type === 'plugin' || !NON_GUARD_TYPES.has(type)) {
      gaps.push(gatewayGap(
        'gateway-plugin-unclassified',
        `Traefik middleware \`${name}\` is a \`${def.type}\` middleware, which docgen does not classify. It may ` +
          'authenticate or reject callers; its effect is not shown on the endpoints it applies to.',
        def.source,
      ));
    }
  }
  return { guards, rewrites, gaps };
}

/** Collect every Traefik middleware definition from the sources. */
export function buildTraefikRegistry(sources: readonly GatewaySource[]): TraefikRegistry {
  const registry = new Map<string, MiddlewareDef>();
  const add = (name: string, provider: TraefikProvider, definition: Record<string, Json>, source: SourceRef, namespace?: string): void => {
    const [type, config] = Object.entries(definition)[0] ?? [];
    if (type === undefined) return;
    const def: MiddlewareDef = { type, config: record(config), source, provider, ...(namespace === undefined ? {} : { namespace }) };
    if (!registry.has(`${name}@${provider}`)) registry.set(`${name}@${provider}`, def);
    if (provider === 'kubernetescrd') registry.set(`${namespace || 'default'}-${name}@kubernetescrd`, def);
  };
  for (const source of sources) {
    if (source.format === 'toml') {
      const toml = readToml(source.text);
      for (const [name, value] of Object.entries(record(record(toml.value['http'])['middlewares']))) {
        add(name, 'file', record(value), { file: source.file, ...lineOf(toml.lines, `http.middlewares.${name}`) });
      }
      continue;
    }
    for (const doc of source.yaml?.docs ?? []) {
      const root = record(doc.value);
      for (const [name, value] of Object.entries(record(record(root['http'])['middlewares']))) {
        add(name, 'file', record(value), refAt(source.file, doc, ['http', 'middlewares', name]));
      }
      const object = k8s(doc.value);
      if (object.kind === 'Middleware' && /traefik/.test(object.apiVersion)) {
        add(object.name, 'kubernetescrd', object.spec, refAt(source.file, doc, ['metadata', 'name']), object.namespace);
      }
      for (const [service, labels] of composeLabels(root)) {
        for (const [key, value] of labels) {
          const match = /^traefik\.http\.middlewares\.([^.]+)\.([^.]+)(?:\.(.+))?$/i.exec(key);
          if (match === null) continue;
          const [, name, type, option] = match as unknown as [string, string, string, string | undefined];
          const existing = registry.get(`${name}@docker`);
          const config = { ...(existing?.config ?? {}) };
          if (option !== undefined) config[option.toLowerCase()] = value;
          registry.set(`${name}@docker`, {
            type,
            config,
            source: existing?.source ?? refAt(source.file, doc, ['services', service, 'labels']),
            provider: 'docker',
          });
        }
      }
    }
  }
  return registry;
}

function lineOf(lines: ReadonlyMap<string, number>, key: string): { line?: number } {
  const line = lines.get(key);
  return line === undefined ? {} : { line };
}

/** `services.<name>.labels` of a Compose file, as key/value pairs (list or map form). */
function composeLabels(root: Record<string, Json>): readonly (readonly [string, readonly (readonly [string, string])[]])[] {
  const out: [string, [string, string][]][] = [];
  for (const [service, value] of Object.entries(record(root['services']))) {
    const labels = record(value)['labels'];
    const pairs: [string, string][] = Array.isArray(labels)
      ? labels.flatMap((item) => {
          const text = str(item) ?? '';
          const equals = text.indexOf('=');
          return equals < 0 ? [] : [[text.slice(0, equals).trim(), text.slice(equals + 1).trim()] as [string, string]];
        })
      : Object.entries(record(labels)).map(([key, item]) => [key, str(item) ?? ''] as [string, string]);
    if (pairs.some(([key]) => /^traefik\./i.test(key))) out.push([service, pairs]);
  }
  return out;
}

/** Read every Traefik router from files, labels and CRDs. Ingress annotations are read with Ingress. */
export function readTraefik(sources: readonly GatewaySource[], registry: TraefikRegistry): GatewayReadResult {
  const gaps: Gap[] = [];
  const files: GatewayFileRead[] = [];
  const hostRoutes: GatewayRoute[] = [];
  const crdRoutes: GatewayRoute[] = [];
  const entryMiddlewares: string[] = [];
  const entrySources: SourceRef[] = [];

  const addRouter = (
    into: GatewayRoute[],
    name: string,
    rule: string | undefined,
    middlewares: readonly string[],
    provider: TraefikProvider,
    upstreams: readonly string[],
    priority: number | undefined,
    source: SourceRef,
    namespace?: string,
  ): void => {
    const resolved = resolveTraefikMiddlewares(middlewares, provider, registry, source, namespace);
    gaps.push(...resolved.gaps);
    const parsed = rule === undefined ? { alternatives: [{ match: { type: 'all' } as const }] } : parseTraefikRule(rule);
    if ('error' in parsed) {
      gaps.push(gatewayGap('gateway-route-unread', `Traefik router \`${name}\` was not read: ${parsed.error}.`, source));
      return;
    }
    for (const alternative of parsed.alternatives) {
      into.push({
        label: `Traefik router ${name}`,
        source,
        upstreams,
        forwards: true,
        match: alternative.match,
        ...(alternative.methods === undefined ? {} : { methods: alternative.methods }),
        ...(alternative.hosts === undefined ? {} : { hosts: alternative.hosts }),
        rewrites: resolved.rewrites,
        guards: resolved.guards,
        priority: priority ?? rule?.length ?? 0,
      });
    }
  };

  for (const source of sources) {
    if (source.format === 'toml') {
      const toml = readToml(source.text);
      if (toml.error !== undefined) {
        gaps.push(gatewayGap('gateway-config-unreadable', `Traefik TOML file was read only up to line ${toml.error.line}: ${toml.error.message}.`, { file: source.file, line: toml.error.line }));
      }
      const http = record(toml.value['http']);
      const services = record(http['services']);
      const routers = Object.entries(record(http['routers']));
      for (const [name, value] of routers) {
        const router = record(value);
        const service = str(router['service']);
        addRouter(hostRoutes, name, str(router['rule']), strings(router['middlewares']), 'file', serviceUpstreams(service, services), numberOf(router['priority']), { file: source.file, ...lineOf(toml.lines, `http.routers.${name}`) });
      }
      const entry = readEntryPoints(toml.value);
      entryMiddlewares.push(...entry);
      if (entry.length > 0) entrySources.push({ file: source.file });
      if (routers.length > 0 || Object.keys(record(http['middlewares'])).length > 0 || entry.length > 0) files.push({ file: source.file, kind: 'traefik' });
      continue;
    }
    let read = false;
    for (const doc of source.yaml?.docs ?? []) {
      const root = record(doc.value);
      const http = record(root['http']);
      const services = record(http['services']);
      for (const [name, value] of Object.entries(record(http['routers']))) {
        const router = record(value);
        const service = str(router['service']);
        addRouter(hostRoutes, name, str(router['rule']), strings(router['middlewares']), 'file', serviceUpstreams(service, services), numberOf(router['priority']), refAt(source.file, doc, ['http', 'routers', name]));
        read = true;
      }
      if (Object.keys(record(http['middlewares'])).length > 0) read = true;
      const entry = readEntryPoints(root);
      if (entry.length > 0) {
        entryMiddlewares.push(...entry);
        entrySources.push(refAt(source.file, doc, ['entryPoints']));
        read = true;
      }

      for (const [service, labels] of composeLabels(root)) {
        read = true;
        const serviceBody = record(record(root['services'])[service]);
        const enabled = labels.find(([key]) => key.toLowerCase() === 'traefik.enable')?.[1];
        if (enabled === 'false') continue;
        const upstreams = composeUpstreams(source.file, service, serviceBody);
        const routers = new Map<string, Map<string, string>>();
        for (const [key, value] of labels) {
          const match = /^traefik\.http\.routers\.([^.]+)\.(.+)$/i.exec(key);
          if (match === null) continue;
          const options = routers.get(match[1] as string) ?? new Map<string, string>();
          options.set((match[2] as string).toLowerCase(), value);
          routers.set(match[1] as string, options);
        }
        for (const [name, options] of [...routers.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
          addRouter(hostRoutes, name, options.get('rule'), strings(options.get('middlewares')), 'docker', upstreams, numberOf(options.get('priority')), refAt(source.file, doc, ['services', service, 'labels']));
        }
      }

      const object = k8s(doc.value);
      if (object.kind === 'IngressRoute' && /traefik/.test(object.apiVersion)) {
        read = true;
        for (const [index, value] of list(object.spec['routes']).entries()) {
          const route = record(value);
          if ((str(route['kind']) ?? 'Rule') !== 'Rule') continue;
          const middlewares = list(route['middlewares']).map((item) => {
            const ref = record(item);
            const namespace = str(ref['namespace']) ?? object.namespace;
            return `${namespace === '' ? '' : `${namespace}-`}${str(ref['name']) ?? ''}@kubernetescrd`;
          });
          const upstreams = list(route['services']).map((item) => str(record(item)['name']) ?? '').filter(Boolean);
          addRouter(crdRoutes, `${object.name}#${index + 1}`, str(route['match']), middlewares, 'kubernetescrd', upstreams, numberOf(route['priority']), refAt(source.file, doc, ['spec', 'routes', index]), object.namespace);
        }
      }
      if (object.kind === 'Middleware' && /traefik/.test(object.apiVersion)) read = true;
    }
    if (read) files.push({ file: source.file, kind: 'traefik' });
  }

  // Entry-point middlewares run for every router on that entry point.
  const entry = resolveTraefikMiddlewares([...new Set(entryMiddlewares)], 'file', registry, entrySources[0] ?? { file: '' });
  gaps.push(...entry.gaps);
  const withEntry = (route: GatewayRoute): GatewayRoute =>
    entry.guards.length === 0 ? route : { ...route, guards: [...entry.guards, ...route.guards] };

  const routers: GatewayRouter[] = [];
  if (hostRoutes.length > 0 || entry.guards.length > 0) {
    routers.push({ kind: 'traefik', id: 'traefik:file+docker', file: hostRoutes[0]?.source.file ?? entrySources[0]?.file ?? '', selection: 'priority', routes: hostRoutes.map(withEntry), globalGuards: entry.guards });
  }
  if (crdRoutes.length > 0) {
    routers.push({ kind: 'traefik', id: 'traefik:kubernetescrd', file: crdRoutes[0]?.source.file ?? '', selection: 'priority', routes: crdRoutes, globalGuards: [] });
  }
  return { routers, gaps, files };
}

/** `entryPoints.<name>.http.middlewares` from Traefik's static configuration. */
function readEntryPoints(root: Record<string, Json>): readonly string[] {
  return Object.values(record(root['entryPoints'])).flatMap((entry) => strings(record(record(entry)['http'])['middlewares']));
}

function numberOf(value: Json): number | undefined {
  const number = Number(str(value));
  return str(value) === undefined || !Number.isFinite(number) ? undefined : number;
}

/** A file-provider service's name and the hosts of its servers. */
function serviceUpstreams(service: string | undefined, services: Record<string, Json>): readonly string[] {
  if (service === undefined) return [];
  const name = service.split('@')[0] as string;
  const servers = list(record(record(services[name])['loadBalancer'])['servers']);
  const hosts = servers.map((server) => /^[a-z]+:\/\/([^/:]+)/i.exec(str(record(server)['url']) ?? '')?.[1]).filter((host): host is string => host !== undefined);
  return [...new Set([name, ...hosts])];
}

/** A Compose service's names and its build directory as `dir:<repo-relative>`. */
export function composeUpstreams(file: string, service: string, body: Record<string, Json>): readonly string[] {
  const out = [service];
  const container = str(body['container_name']);
  if (container !== undefined && container !== service) out.push(container);
  const build = body['build'];
  const context = str(build) ?? str(record(build)['context']);
  if (context !== undefined && !/^[a-z]+:\/\//i.test(context)) {
    const dir = path.posix.normalize(joinPaths(path.posix.dirname(file), context)).replace(/^\/+/, '').replace(/\/+$/, '');
    out.push(`dir:${dir === '.' ? '' : dir}`);
  }
  return out;
}
