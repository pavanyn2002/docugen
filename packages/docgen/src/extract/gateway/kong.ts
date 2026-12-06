import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter, Rewrite } from './types.js';
import { gatewayGap } from './types.js';
import { trimSlash } from './paths.js';
import { bool, list, record, refAt, str, strings } from './yaml.js';
import type { Json, YamlDoc, YamlPath } from './yaml.js';

/**
 * Kong declarative configuration (`kong.yml`, decK state files).
 *
 * Kong applies one instance of each plugin per request, the most specific one:
 * a route's plugin replaces the service's of the same name, which replaces the
 * global one; `enabled: false` at a more specific level switches it off.
 * Consumer-scoped plugins apply to a caller, not a route, and are not guards
 * of the route.
 */

/** Authentication plugins: a request without valid credentials is rejected. */
const AUTH_PLUGINS: ReadonlySet<string> = new Set([
  'jwt', 'key-auth', 'key-auth-enc', 'oauth2', 'basic-auth', 'hmac-auth', 'ldap-auth', 'ldap-auth-advanced',
  'openid-connect', 'oauth2-introspection', 'mtls-auth', 'jwt-signer', 'vault-auth', 'saml', 'header-cert-auth',
  'opa',
]);

/** Bundled plugins that do not decide whether a caller may reach the route. */
const NON_GUARD_PLUGINS: ReadonlySet<string> = new Set([
  // `session` restores a login another auth plugin made; with no session it lets the request through.
  'session',
  'cors', 'rate-limiting', 'rate-limiting-advanced', 'response-ratelimiting', 'request-transformer',
  'request-transformer-advanced', 'response-transformer', 'response-transformer-advanced', 'correlation-id',
  'request-size-limiting', 'proxy-cache', 'proxy-cache-advanced', 'prometheus', 'datadog', 'statsd',
  'statsd-advanced', 'zipkin', 'opentelemetry', 'file-log', 'http-log', 'tcp-log', 'udp-log', 'syslog', 'loggly',
  'kafka-log', 'kafka-upstream', 'aws-lambda', 'azure-functions', 'pre-function', 'post-function', 'grpc-gateway',
  'grpc-web', 'bot-detection', 'request-validator', 'oas-validation', 'canary', 'forward-proxy',
  'route-transformer-advanced', 'route-by-header', 'upstream-timeout', 'acme', 'redirect', 'xml-threat-protection',
  'json-threat-protection', 'degraphql', 'graphql-proxy-cache-advanced', 'graphql-rate-limiting-advanced',
  'websocket-size-limit', 'websocket-validator', 'exit-transformer', 'mocking', 'jq', 'standard-webhooks',
  'request-termination-advanced', 'tls-handshake-modifier', 'tls-metadata-headers', 'app-dynamics',
  'ai-proxy-advanced', 'ai-semantic-cache', 'ai-rate-limiting-advanced', 'ai-prompt-compressor', 'ai-proxy', 'ai-prompt-guard', 'ai-prompt-template', 'ai-prompt-decorator',
  'ai-request-transformer', 'ai-response-transformer', 'confluent', 'injection-protection', 'upstream-oauth',
]);

export type PluginGuardOutcome =
  | { readonly type: 'guard'; readonly name: string }
  | { readonly type: 'none' }
  | { readonly type: 'unknown' };

/** What a Kong plugin amounts to as a guard, from its name and config. */
export function kongPluginGuard(plugin: string, config: Json): PluginGuardOutcome {
  const settings = record(config);
  if (AUTH_PLUGINS.has(plugin)) {
    const anonymous = str(settings['anonymous']);
    return { type: 'guard', name: anonymous !== undefined && anonymous !== '' ? `${plugin} (anonymous allowed)` : plugin };
  }
  if (plugin === 'acl') {
    const allow = strings(settings['allow'] ?? settings['whitelist']);
    const deny = strings(settings['deny'] ?? settings['blacklist']);
    const parts = [...(allow.length > 0 ? [`allow=${allow.join(',')}`] : []), ...(deny.length > 0 ? [`deny=${deny.join(',')}`] : [])];
    return { type: 'guard', name: ['acl', ...parts].join(' ') };
  }
  if (plugin === 'request-termination') {
    const status = str(settings['status_code']) ?? '503';
    return { type: 'guard', name: `request-termination ${status}` };
  }
  if (plugin === 'ip-restriction') {
    const allow = strings(settings['allow'] ?? settings['whitelist']);
    return { type: 'guard', name: allow.length > 0 ? `ip-restriction allow=${allow.join(',')}` : 'ip-restriction' };
  }
  if (NON_GUARD_PLUGINS.has(plugin)) return { type: 'none' };
  return { type: 'unknown' };
}

/** The gap for a plugin docgen cannot classify; it may or may not reject callers. */
export function unclassifiedPluginGap(plugin: string, source: SourceRef, gateway = 'Kong'): Gap {
  return gatewayGap(
    'gateway-plugin-unclassified',
    `${gateway} plugin \`${plugin}\` is not a bundled plugin docgen knows. It may authenticate or reject callers; ` +
      'its effect is not shown on the endpoints it applies to.',
    source,
  );
}

function conditionalPluginGap(plugin: string, source: SourceRef): Gap {
  return gatewayGap(
    'gateway-plugin-conditional',
    `Kong plugin \`${plugin}\` has a \`condition\` expression, so it applies only to some requests; docgen does not ` +
      'evaluate plugin conditions and shows it on no endpoint.',
    source,
  );
}

interface PluginAt {
  readonly name: string;
  readonly enabled: boolean;
  /** A plugin `condition` expression: it applies only to the requests the expression matches. */
  readonly conditional: boolean;
  readonly config: Json;
  readonly source: SourceRef;
}

export function readKong(sources: readonly GatewaySource[]): GatewayReadResult {
  const routers: GatewayRouter[] = [];
  const gaps: Gap[] = [];
  const files: { file: string; kind: 'kong' }[] = [];
  for (const source of sources) {
    for (const [index, doc] of (source.yaml?.docs ?? []).entries()) {
      const root = record(doc.value);
      if (root['_format_version'] === undefined) continue;
      files.push({ file: source.file, kind: 'kong' });
      const read = readDeclarative(source.file, doc, index);
      routers.push(read.router);
      gaps.push(...read.gaps);
    }
  }
  return { routers, gaps, files: dedupeFiles(files) };
}

function dedupeFiles<T extends { file: string }>(files: readonly T[]): readonly T[] {
  const seen = new Set<string>();
  return files.filter((item) => (seen.has(item.file) ? false : (seen.add(item.file), true)));
}

function readDeclarative(file: string, doc: YamlDoc, docIndex: number): { router: GatewayRouter; gaps: readonly Gap[] } {
  const root = record(doc.value);
  const gaps: Gap[] = [];
  const pluginAt = (value: Json, at: YamlPath): PluginAt | undefined => {
    const plugin = record(value);
    const name = str(plugin['name']);
    if (name === undefined) return undefined;
    const conditional = plugin['condition'] !== undefined && plugin['condition'] !== null;
    return { name, enabled: bool(plugin['enabled']) !== false, conditional, config: plugin['config'], source: refAt(file, doc, at) };
  };

  // Top-level plugins: global, or scoped by a `service:` / `route:` reference.
  const globalPlugins: PluginAt[] = [];
  const byService = new Map<string, PluginAt[]>();
  const byRoute = new Map<string, PluginAt[]>();
  for (const [index, value] of list(root['plugins']).entries()) {
    const plugin = record(value);
    const at = pluginAt(value, ['plugins', index]);
    if (at === undefined || plugin['consumer'] !== undefined || plugin['consumer_group'] !== undefined) continue;
    const service = refName(plugin['service']);
    const route = refName(plugin['route']);
    if (route !== undefined) byRoute.set(route, [...(byRoute.get(route) ?? []), at]);
    else if (service !== undefined) byService.set(service, [...(byService.get(service) ?? []), at]);
    else globalPlugins.push(at);
  }

  // Upstream names to their targets' hosts: `host: users-upstream` resolves to the hosts behind it.
  const upstreamTargets = new Map<string, readonly string[]>();
  for (const value of list(root['upstreams'])) {
    const upstream = record(value);
    const name = str(upstream['name']);
    if (name === undefined) continue;
    upstreamTargets.set(name, list(upstream['targets']).map((target) => hostOf(str(record(target)['target']) ?? '')).filter(Boolean));
  }

  const services = new Map<string, { readonly value: Record<string, Json>; readonly path: YamlPath }>();
  for (const [index, value] of list(root['services']).entries()) {
    const service = record(value);
    const name = str(service['name']) ?? str(service['id']);
    if (name !== undefined) services.set(name, { value: service, path: ['services', index] });
  }

  const routes: GatewayRoute[] = [];
  const addRoute = (route: Record<string, Json>, path: YamlPath, service: { value: Record<string, Json>; path: YamlPath } | undefined, serviceRef: string | undefined): void => {
    const serviceName = service === undefined ? serviceRef : (str(service.value['name']) ?? str(service.value['id']));
    const routeName = str(route['name']) ?? str(route['id']);
    const effective = new Map<string, PluginAt>();
    for (const plugin of globalPlugins) effective.set(plugin.name, plugin);
    const servicePlugins = [
      ...(serviceName === undefined ? [] : (byService.get(serviceName) ?? [])),
      ...list(service?.value['plugins']).flatMap((value, index) => {
        const at = pluginAt(value, [...(service?.path ?? []), 'plugins', index]);
        return at === undefined || record(value)['consumer'] !== undefined ? [] : [at];
      }),
    ];
    for (const plugin of servicePlugins) effective.set(plugin.name, plugin);
    const routePlugins = [
      ...(routeName === undefined ? [] : (byRoute.get(routeName) ?? [])),
      ...list(route['plugins']).flatMap((value, index) => {
        const at = pluginAt(value, [...path, 'plugins', index]);
        return at === undefined || record(value)['consumer'] !== undefined ? [] : [at];
      }),
    ];
    for (const plugin of routePlugins) effective.set(plugin.name, plugin);

    const guards: GatewayGuard[] = [];
    for (const plugin of [...effective.values()]) {
      if (!plugin.enabled) continue;
      const outcome = kongPluginGuard(plugin.name, plugin.config);
      if (plugin.conditional && outcome.type !== 'none') gaps.push(conditionalPluginGap(plugin.name, plugin.source));
      else if (outcome.type === 'guard') guards.push({ name: outcome.name, kind: 'kong', source: plugin.source });
      else if (outcome.type === 'unknown') gaps.push(unclassifiedPluginGap(plugin.name, plugin.source));
    }

    const target = service === undefined ? {} : serviceTarget(service.value);
    const upstreams = [
      ...(serviceName === undefined ? [] : [serviceName]),
      ...(target.host === undefined ? [] : [target.host, ...(upstreamTargets.get(target.host) ?? [])]),
    ];
    const stripPath = bool(route['strip_path']) !== false;
    const servicePath = target.path ?? '';
    const paths = strings(route['paths']);
    const methods = strings(route['methods']).map((method) => method.toUpperCase());
    const hosts = strings(route['hosts']);
    const regexPriority = Number(str(route['regex_priority']) ?? '0') || 0;
    const base = {
      source: refAt(file, doc, path),
      upstreams: [...new Set(upstreams)],
      forwards: true,
      ...(methods.length > 0 ? { methods } : {}),
      ...(hosts.length > 0 ? { hosts } : {}),
      guards,
    };
    const label = `Kong route ${routeName ?? `#${routes.length + 1}`}`;
    if (paths.length === 0) {
      routes.push({ ...base, label, match: { type: 'all' }, rewrites: servicePath === '' ? [] : [{ type: 'prefix', from: '', to: servicePath }], priority: 0 });
      return;
    }
    for (const routePath of paths) {
      if (routePath.startsWith('~')) {
        const regex = `^(?:${routePath.slice(1)})`;
        const rewrites: Rewrite[] = stripPath
          ? [{ type: 'regex', pattern: regex, replacement: trimSlash(servicePath) }]
          : servicePath === '' ? [] : [{ type: 'prefix', from: '', to: servicePath }];
        routes.push({ ...base, label, match: { type: 'regex', value: regex }, rewrites, priority: 1_000_000 + regexPriority });
      } else {
        const rewrites: Rewrite[] = stripPath
          ? [{ type: 'prefix', from: routePath, to: servicePath }]
          : servicePath === '' ? [] : [{ type: 'prefix', from: '', to: servicePath }];
        routes.push({ ...base, label, match: { type: 'prefix', value: routePath }, rewrites, priority: routePath.length });
      }
    }
  };

  for (const [name, service] of [...services.entries()]) {
    for (const [index, value] of list(service.value['routes']).entries()) {
      addRoute(record(value), [...service.path, 'routes', index], service, name);
    }
  }
  for (const [index, value] of list(root['routes']).entries()) {
    const route = record(value);
    const serviceRef = refName(route['service']);
    addRoute(route, ['routes', index], serviceRef === undefined ? undefined : services.get(serviceRef), serviceRef);
  }

  const globalGuards: GatewayGuard[] = [];
  for (const plugin of globalPlugins) {
    if (!plugin.enabled || plugin.conditional) continue;
    const outcome = kongPluginGuard(plugin.name, plugin.config);
    if (outcome.type === 'guard') globalGuards.push({ name: outcome.name, kind: 'kong', source: plugin.source });
  }
  return {
    router: {
      kind: 'kong',
      id: `${file}#${docIndex}`,
      file,
      selection: 'priority',
      routes,
      globalGuards,
    },
    gaps,
  };
}

/** A `service:` / `route:` reference: a name string or `{ name }` / `{ id }`. */
function refName(value: Json): string | undefined {
  return str(value) ?? str(record(value)['name']) ?? str(record(value)['id']);
}

/** Host and path a Kong service forwards to, from `url` or `host` / `path`. */
function serviceTarget(service: Record<string, Json>): { readonly host?: string; readonly path?: string } {
  const url = str(service['url']);
  if (url !== undefined) {
    const match = /^[a-z]+:\/\/([^/:]+)(?::\d+)?(\/.*)?$/i.exec(url);
    if (match !== null) return { ...(match[1] === undefined ? {} : { host: match[1] }), ...(match[2] === undefined ? {} : { path: match[2] }) };
  }
  const host = str(service['host']);
  const path = str(service['path']);
  return { ...(host === undefined ? {} : { host }), ...(path === undefined ? {} : { path }) };
}

function hostOf(target: string): string {
  return target.replace(/:\d+$/, '');
}
