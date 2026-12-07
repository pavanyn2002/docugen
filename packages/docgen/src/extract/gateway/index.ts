import fs from 'node:fs/promises';
import path from 'node:path';
import fg from '../../util/glob.js';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, GatewayPolicySummary } from '../../types/entries.js';
import type { ResolvedConfig } from '../../config/schema.js';
import { compareStrings } from '../../util/sort.js';
import { toPosix } from '../../util/paths.js';
import type { GatewaySource } from './discover.js';
import { discoverGatewaySources } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter } from './types.js';
import { GATEWAY_KIND_ORDER, gatewayGap, guardLabel } from './types.js';
import { readKong } from './kong.js';
import { buildKongPluginRegistry } from './kong-k8s.js';
import { readKubernetes } from './kubernetes.js';
import { readGatewayApi } from './gateway-api.js';
import { buildTraefikRegistry, readTraefik } from './traefik.js';
import { readNginx } from './nginx.js';
import { readEnvoy } from './envoy.js';
import { readIstio } from './istio.js';
import { readAwsTemplates } from './aws.js';
import { readAwsOpenApiFiles } from './aws-openapi.js';
import { readServerless } from './aws-serverless.js';
import { readAzureApim } from './azure-apim.js';
import { readExplicitGuards } from './explicit.js';
import { ApplicationMap, isHttp } from './map.js';
import type { Mapping } from './map.js';
import { evaluate } from './evaluate.js';
import type { PreparedRoute, PreparedRouter } from './evaluate.js';

/**
 * Guards applied by API gateways and reverse proxies, read from configuration
 * committed in the repository and attached to the endpoints behind them.
 *
 * Runs after every endpoint reader. A gateway guard is prepended to the
 * endpoint's `middleware` (the gateway runs first) as
 * `<guard> (gateway: <kind>)`, so `api.md`, `snapshot.json` and
 * `docgen diff` (which reports a lost guard as `security`) see it with no
 * change of their own. Nothing is executed; a route that cannot be tied to an
 * application, or that covers an endpoint only for some requests, is a gap.
 */

export interface GatewayPassResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** `gateway:<kind>` for each gateway kind read. */
  readonly detected: readonly string[];
  readonly summary: readonly GatewayPolicySummary[];
}

/** Read every gateway in the repository and the explicit config. */
export async function readGateways(args: {
  readonly root: string;
  readonly exclude: readonly string[];
  readonly config: ResolvedConfig;
}): Promise<GatewayReadResult & { readonly sources: readonly GatewaySource[] }> {
  const sources = await discoverGatewaySources(args.root, args.exclude);
  const gaps: Gap[] = [];
  const structured: GatewaySource[] = [];
  for (const source of sources) {
    if (source.yaml?.error === undefined) {
      structured.push(source);
      continue;
    }
    // A Helm template is Go template text, not YAML, until it is rendered.
    if (/\{\{[-\s]/.test(source.text)) {
      gaps.push(gatewayGap('gateway-recognised-not-read', 'Gateway configuration in a template (Helm / Go template) is recognised but not read: its values are only known once rendered.', { file: source.file }));
    } else {
      gaps.push(gatewayGap('gateway-config-unreadable', `Gateway configuration is not valid YAML: ${source.yaml.error.message}.`, { file: source.file, ...(source.yaml.error.line === undefined ? {} : { line: source.yaml.error.line }) }));
    }
    // Documents before the error are still read.
    if (source.yaml.docs.length > 0) structured.push(source);
  }

  const files = {
    read: async (file: string): Promise<string | undefined> => {
      try {
        const absolute = path.join(args.root, file);
        if (!absolute.startsWith(path.resolve(args.root))) return undefined;
        return await fs.readFile(absolute, 'utf8');
      } catch {
        return undefined;
      }
    },
    glob: async (pattern: string): Promise<readonly string[]> =>
      (await fg([pattern], { cwd: args.root, ignore: [...args.exclude], onlyFiles: true, dot: true })).map(toPosix).sort(compareStrings),
  };
  const configText = args.config.configFile === undefined ? undefined : await files.read(path.relative(args.root, args.config.configFile));

  const traefikRegistry = buildTraefikRegistry(structured);
  const kongPlugins = buildKongPluginRegistry(structured);
  const reads: GatewayReadResult[] = [
    readExplicitGuards(args.config, configText),
    readAwsTemplates(structured),
    readAwsOpenApiFiles(structured),
    readServerless(sources),
    await readAzureApim(structured, files),
    readKong(structured),
    readTraefik(structured, traefikRegistry),
    readKubernetes(structured, kongPlugins, traefikRegistry),
    readGatewayApi(structured, kongPlugins, traefikRegistry),
    await readNginx(structured, files),
    readEnvoy(structured),
    readIstio(structured),
  ];
  return {
    sources,
    routers: reads.flatMap((read) => read.routers),
    gaps: [...gaps, ...reads.flatMap((read) => read.gaps)],
    files: reads.flatMap((read) => read.files),
  };
}

/** The gateway pass of the endpoints extractor. */
export async function applyGatewayPolicies(args: {
  readonly root: string;
  readonly exclude: readonly string[];
  readonly config: ResolvedConfig;
  readonly entries: readonly EndpointEntry[];
  readonly workspaces: readonly string[];
}): Promise<GatewayPassResult> {
  const read = await readGateways(args);
  if (read.files.length === 0 && read.gaps.length === 0) {
    return { entries: args.entries, gaps: [], detected: [], summary: [] };
  }
  const gaps: Gap[] = [...read.gaps];
  const applications = new ApplicationMap(args.entries, args.workspaces, (args.config as Partial<ResolvedConfig>).gateways);
  const routers = [...read.routers].sort(
    (a, b) => GATEWAY_KIND_ORDER.indexOf(a.kind) - GATEWAY_KIND_ORDER.indexOf(b.kind) || compareStrings(a.id, b.id),
  );
  const prepared = routers.map((router) => prepare(router, applications, gaps));

  const reachedRoutes = new Set<GatewayRoute>();
  const partial = new Map<PreparedRouter, EndpointEntry[]>();
  const differ = new Map<PreparedRouter, { entry: EndpointEntry; variants: readonly string[] }[]>();
  const attached = new Map<string, { labels: Set<string>; endpoints: Set<string> }>();

  const entries = args.entries.map((entry) => {
    if (!isHttp(entry) || entry.application === undefined || entry.finalPathResolved === false) return entry;
    const guards: GatewayGuard[] = [];
    for (const item of prepared) {
      const outcome = evaluate(entry, item);
      if (outcome.type === 'unreached') {
        if (item.applications.has(entry.application)) guards.push(...item.router.globalGuards);
        continue;
      }
      for (const route of outcome.via) reachedRoutes.add(route);
      if (outcome.type === 'partial') {
        partial.set(item, [...(partial.get(item) ?? []), entry]);
        continue;
      }
      if (outcome.type === 'differ') differ.set(item, [...(differ.get(item) ?? []), { entry, variants: outcome.variants }]);
      guards.push(...outcome.guards);
    }
    if (guards.length === 0) return entry;
    const labels: string[] = [];
    for (const guard of guards) {
      const label = guardLabel(guard);
      if (labels.includes(label) || entry.middleware.includes(label)) continue;
      labels.push(label);
      const record = attached.get(guard.source.file) ?? { labels: new Set<string>(), endpoints: new Set<string>() };
      record.labels.add(label);
      record.endpoints.add(entry.id);
      attached.set(guard.source.file, record);
    }
    return labels.length === 0 ? entry : { ...entry, middleware: [...labels, ...entry.middleware] };
  });

  for (const [item, list] of partial) {
    gaps.push(gatewayGap(
      'gateway-partial-match',
      `${describeRouter(item.router)} reaches ${list.length} endpoint${list.length === 1 ? '' : 's'} only for some requests ` +
        `(some parameter values or methods take another route or none): ${sample(list.map(endpointLabel))}. ` +
        'No guard from it is shown on them.',
      { file: item.router.file },
    ));
  }
  for (const [item, list] of differ) {
    gaps.push(gatewayGap(
      'gateway-guards-differ',
      `${describeRouter(item.router)} reaches ${list.length} endpoint${list.length === 1 ? '' : 's'} through routes with different guards ` +
        `(${sample(list.map(({ entry, variants }) => `${endpointLabel(entry)}: ${variants.join(' / ')}`))}). Only the guards every route applies are shown.`,
      { file: item.router.file },
    ));
  }
  for (const item of prepared) {
    for (const { route, mapping } of item.routes) {
      if (mapping.type !== 'mapped' || !route.forwards || !hasGuards(route) || reachedRoutes.has(route) || item.router.selection === 'istio') continue;
      gaps.push(gatewayGap(
        'gateway-route-unmatched',
        `${route.label} applies ${guardNames(route)} and forwards to ${[...mapping.applications].sort(compareStrings).join(', ')} (${mapping.by}), ` +
          'but no endpoint docgen found in that application is reached through it.',
        route.source,
      ));
    }
  }

  const kinds = [...new Set(read.files.map((file) => file.kind))].sort(compareStrings);
  return {
    entries,
    gaps: dedupeGaps(gaps),
    detected: kinds.map((kind) => `gateway:${kind}`),
    summary: summarise(read.files, read.routers, attached),
  };
}

function prepare(router: GatewayRouter, applications: ApplicationMap, gaps: Gap[]): PreparedRouter {
  const routes: PreparedRoute[] = [];
  const visit = (list: readonly GatewayRoute[]): void => {
    for (const route of list) {
      const mapping: Mapping = route.forwards ? applications.map(route, router) : { type: 'unmapped', reason: 'it does not forward' };
      routes.push({ route, mapping });
      if (route.forwards && mapping.type === 'unmapped' && hasGuards(route) && router.selection !== 'istio') {
        gaps.push(gatewayGap(
          'gateway-route-unmapped',
          `${route.label} applies ${guardNames(route)}, but docgen cannot tell which application it forwards to: ${mapping.reason}. ` +
            'Map it with `gateways.services` in docgen.config.json.',
          route.source,
        ));
      }
      visit(route.nginx?.children ?? []);
    }
  };
  visit(router.routes);

  const needsRouterMapping = router.selection === 'istio' || router.applications !== undefined || (routes.every((item) => item.mapping.type !== 'mapped') && router.globalGuards.length > 0);
  const routerMapping = needsRouterMapping
    ? applications.map({ label: describeRouter(router), source: { file: router.file }, upstreams: [], forwards: true, match: { type: 'all' }, rewrites: [], guards: [], priority: 0 }, router)
    : undefined;
  const hasAnyGuard = router.globalGuards.length > 0 || router.routes.some((route) => route.istio?.guard !== undefined || route.istio?.action === 'ALLOW');
  if (routerMapping?.type === 'unmapped' && hasAnyGuard && router.kind !== 'config') {
    gaps.push(gatewayGap(
      'gateway-route-unmapped',
      `${describeRouter(router)} applies guards, but docgen cannot tell which application it fronts: ${routerMapping.reason}. ` +
        'Map it with `gateways.services` in docgen.config.json.',
      { file: router.file },
    ));
  } else if (routerMapping?.type === 'unmapped' && router.kind === 'config') {
    gaps.push(gatewayGap('gateway-config-application-unknown', `Configured gateway guard: ${routerMapping.reason}.`, { file: router.file }));
  }
  const mappedApps = new Set<string>([
    ...routes.flatMap((item) => (item.mapping.type === 'mapped' && item.route.forwards ? [...item.mapping.applications] : [])),
    ...(routerMapping?.type === 'mapped' ? [...routerMapping.applications] : []),
  ]);
  return {
    router,
    routes: router.applications === undefined ? routes : routes.map((item) => ({ ...item, mapping: routerMapping ?? item.mapping })),
    applications: mappedApps,
    ...(routerMapping === undefined ? {} : { routerMapping }),
  };
}

function hasGuards(route: GatewayRoute): boolean {
  return route.guards.length > 0 || (route.guardRules ?? []).some((rule) => rule.guards.length > 0) || route.istio?.guard !== undefined;
}

function guardNames(route: GatewayRoute): string {
  const names = [...route.guards, ...(route.guardRules ?? []).flatMap((rule) => rule.guards), ...(route.istio?.guard === undefined ? [] : [route.istio.guard])].map((guard) => `\`${guardLabel(guard)}\``);
  return [...new Set(names)].join(', ');
}

function describeRouter(router: GatewayRouter): string {
  const what: Record<string, string> = {
    kong: 'Kong configuration', traefik: 'Traefik', 'ingress-nginx': 'ingress-nginx', 'gateway-api': 'Gateway API routes',
    'envoy-gateway': 'Envoy Gateway', nginx: 'nginx server', envoy: 'Envoy virtual host', istio: 'Istio policies',
    'aws-apigateway': 'AWS API Gateway', 'azure-apim': 'Azure API Management', config: 'configured gateway guard',
  };
  return `${what[router.kind] ?? router.kind} \`${router.id}\``;
}

function endpointLabel(entry: EndpointEntry): string {
  return `${entry.method} ${entry.path}`;
}

function sample(values: readonly string[]): string {
  const sorted = [...new Set(values)].sort(compareStrings);
  return sorted.length <= 5 ? sorted.join(', ') : `${sorted.slice(0, 5).join(', ')} and ${sorted.length - 5} more`;
}

function dedupeGaps(gaps: readonly Gap[]): readonly Gap[] {
  const seen = new Set<string>();
  return gaps.filter((gap) => {
    const key = `${gap.kind}\u0000${gap.source?.file ?? ''}\u0000${gap.source?.line ?? 0}\u0000${gap.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function summarise(
  files: readonly GatewayFileRead[],
  routers: readonly GatewayRouter[],
  attached: ReadonlyMap<string, { labels: ReadonlySet<string>; endpoints: ReadonlySet<string> }>,
): readonly GatewayPolicySummary[] {
  const routeCounts = new Map<string, number>();
  const count = (list: readonly GatewayRoute[]): void => {
    for (const route of list) {
      routeCounts.set(route.source.file, (routeCounts.get(route.source.file) ?? 0) + 1);
      count(route.nginx?.children ?? []);
    }
  };
  for (const router of routers) count(router.routes);
  const unique = new Map<string, GatewayFileRead>();
  for (const file of files) if (!unique.has(`${file.file}\u0000${file.kind}`)) unique.set(`${file.file}\u0000${file.kind}`, file);
  return [...unique.values()]
    .map((file) => ({
      file: file.file,
      kind: file.kind,
      routes: routeCounts.get(file.file) ?? 0,
      guards: [...(attached.get(file.file)?.labels ?? [])].sort(compareStrings),
      endpoints: attached.get(file.file)?.endpoints.size ?? 0,
    }))
    .sort((a, b) => compareStrings(a.file, b.file) || compareStrings(a.kind, b.kind));
}
