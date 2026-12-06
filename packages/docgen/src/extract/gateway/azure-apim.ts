import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter } from './types.js';
import { gatewayGap } from './types.js';
import { readYaml, record, str } from './yaml.js';

/**
 * Azure API Management policies.
 *
 * Read where the repository says which API a policy belongs to: the APIOps
 * layout, `apis/<api>/policy.xml` beside `apis/<api>/apiInformation.json`
 * (whose `path` is the public URL suffix and `serviceUrl` the backend), with
 * the service-wide `policy.xml` above `apis/`. An API policy inherits the
 * service policy where its `<inbound>` contains `<base />`. Operation-level
 * policies, policies in Bicep / ARM templates and policy files outside that
 * layout are recognised and reported, not read: the operation or API they
 * attach to is not stated next to them.
 *
 * `authentication-basic`, `authentication-certificate` and
 * `authentication-managed-identity` authenticate API Management to the
 * backend, not the caller; they are not guards.
 */

export interface ApimFiles {
  read(file: string): Promise<string | undefined>;
}

interface PolicyRead {
  readonly guards: readonly GatewayGuard[];
  /** Index in `guards` where `<base />` sits, or undefined when the policy does not inherit. */
  readonly base?: number;
}

const KIND = 'azure-apim' as const;

/** Guards in a policy document's `<inbound>` section, in order. */
export function readPolicy(xml: string, file: string): PolicyRead {
  const text = xml.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
  const inboundStart = text.search(/<inbound\b[^>]*>/);
  if (inboundStart < 0) return { guards: [] };
  const inboundEnd = text.indexOf('</inbound>', inboundStart);
  const inbound = text.slice(inboundStart, inboundEnd < 0 ? undefined : inboundEnd);
  const lineAt = (offset: number): number => text.slice(0, inboundStart + offset).split('\n').length;
  const guards: GatewayGuard[] = [];
  let base: number | undefined;
  // Only top-level elements of <inbound> matter; nested `<choose>` branches make a guard conditional.
  let depth = 0;
  for (const match of inbound.matchAll(/<(\/?)([A-Za-z][\w-]*)([^>]*?)(\/?)>/g)) {
    const [, closing, name, attributes, selfClosing] = match as unknown as [string, string, string, string, string];
    if (name === 'inbound') continue;
    if (closing === '/') {
      depth -= 1;
      continue;
    }
    const topLevel = depth === 0;
    if (selfClosing !== '/') depth += 1;
    if (!topLevel) continue;
    const source: SourceRef = { file, line: lineAt(match.index ?? 0) };
    const attribute = (key: string): string | undefined => new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`).exec(attributes)?.[1];
    if (name === 'base') base = guards.length;
    else if (name === 'validate-jwt' || name === 'validate-azure-ad-token' || name === 'validate-client-certificate') guards.push({ name, kind: KIND, source });
    else if (name === 'check-header') guards.push({ name: `check-header ${attribute('name') ?? ''}`.trim(), kind: KIND, source });
    else if (name === 'ip-filter') guards.push({ name: `ip-filter ${attribute('action') ?? 'allow'}`, kind: KIND, source });
  }
  return { guards, ...(base === undefined ? {} : { base }) };
}

export async function readAzureApim(sources: readonly GatewaySource[], files: ApimFiles): Promise<GatewayReadResult> {
  const gaps: Gap[] = [];
  const read: GatewayFileRead[] = [];
  const routes: GatewayRoute[] = [];
  let globalGuards: readonly GatewayGuard[] = [];
  let routerFile: string | undefined;
  const policies = new Map(sources.filter((source) => source.format === 'xml').map((source) => [source.file, source.text]));

  for (const source of sources) {
    if (source.format === 'bicep' || ((source.format === 'json' || source.format === 'yaml') && /Microsoft\.ApiManagement\/service[^'"]*\/policies/.test(source.text))) {
      gaps.push(gatewayGap('gateway-recognised-not-read', 'Azure API Management policies in an infrastructure template are recognised but not read; the operations they attach to are not matched to endpoints.', { file: source.file }));
    }
  }

  for (const [file, xml] of [...policies.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const segments = file.split('/');
    const isServicePolicy = path.posix.basename(file) === 'policy.xml' && [...policies.keys()].some((other) => other.startsWith(`${path.posix.dirname(file) === '.' ? '' : `${path.posix.dirname(file)}/`}apis/`));
    if (isServicePolicy && !segments.includes('apis')) {
      globalGuards = readPolicy(xml, file).guards;
      routerFile ??= file;
      read.push({ file, kind: KIND });
    }
  }

  for (const [file, xml] of [...policies.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const segments = file.split('/');
    const apisIndex = segments.lastIndexOf('apis');
    if (read.some((item) => item.file === file)) continue;
    if (apisIndex < 0 || path.posix.basename(file) !== 'policy.xml') {
      gaps.push(gatewayGap('gateway-recognised-not-read', 'Azure API Management policy file is outside the APIOps layout (`apis/<api>/policy.xml`), so the API it applies to is not known; it is not matched to endpoints.', { file }));
      continue;
    }
    if (segments.length !== apisIndex + 3) {
      gaps.push(gatewayGap('gateway-recognised-not-read', 'Azure API Management operation policy is recognised but not read: the operation\'s URL template is not stated beside it.', { file }));
      continue;
    }
    const directory = path.posix.dirname(file);
    const informationText = await files.read(`${directory}/apiInformation.json`);
    const information = informationText === undefined ? {} : record(record(readYaml(informationText).docs[0]?.value)['properties']);
    const suffix = str(information['path']);
    if (suffix === undefined) {
      gaps.push(gatewayGap('gateway-recognised-not-read', `Azure API Management API policy has no \`apiInformation.json\` with a \`path\` beside it, so its public path is not known.`, { file }));
      continue;
    }
    const policy = readPolicy(xml, file);
    const guards = policy.base === undefined ? policy.guards : [...policy.guards.slice(0, policy.base), ...globalGuards, ...policy.guards.slice(policy.base)];
    const serviceUrl = str(information['serviceUrl']) ?? '';
    const backend = /^https?:\/\/([^/:]+)(?::\d+)?(\/[^?#]*)?/.exec(serviceUrl);
    const prefix = `/${suffix.replace(/^\/+|\/+$/g, '')}`;
    routes.push({
      label: `API Management API ${segments[apisIndex + 1] ?? suffix}`,
      source: { file },
      upstreams: [segments[apisIndex + 1] ?? '', ...(backend?.[1] === undefined ? [] : [backend[1]])].filter(Boolean),
      forwards: true,
      match: { type: 'segment-prefix', value: prefix },
      rewrites: [{ type: 'prefix', from: prefix, to: backend?.[2] ?? '' }],
      guards,
      priority: prefix.length,
    });
    routerFile ??= file;
    read.push({ file, kind: KIND });
  }

  const routers: GatewayRouter[] = routerFile === undefined ? [] : [{ kind: KIND, id: `azure-apim:${routerFile}`, file: routerFile, selection: 'priority', routes, globalGuards }];
  return { routers, gaps, files: read };
}
