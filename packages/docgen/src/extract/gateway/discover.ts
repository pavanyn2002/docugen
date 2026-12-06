import fs from 'node:fs/promises';
import path from 'node:path';
import fg from '../../util/glob.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { readYaml } from './yaml.js';
import type { YamlRead } from './yaml.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Finding gateway and proxy configuration in a repository.
 *
 * File names say little (a Kong file is `kong.yaml`, `deck.yaml` or anything
 * else; an Ingress lives in any YAML file), so candidates are globbed by
 * extension and kept only when their text carries a marker of a gateway this
 * pass reads. The marker test is a substring check, so files that are not
 * gateway configuration are never parsed.
 */

export interface GatewaySource {
  /** Repo-relative POSIX path. */
  readonly file: string;
  readonly text: string;
  readonly format: 'yaml' | 'json' | 'toml' | 'nginx' | 'xml' | 'bicep';
  /** Parsed documents, for YAML and JSON. */
  readonly yaml?: YamlRead;
}

/** Files larger than this are generated or vendored, not hand-written gateway config. */
const MAX_BYTES = 2_000_000;

const STRUCTURED_MARKER = new RegExp(
  [
    '_format_version',
    'Kong(?:Cluster)?Plugin',
    'konghq\\.com/',
    'nginx\\.ingress\\.kubernetes\\.io/',
    'traefik\\.(?:http\\.|ingress\\.kubernetes\\.io/|io/|containo\\.us/)',
    '\\bkind["\']?\\s*:\\s*["\']?(?:Ingress|HTTPRoute|GRPCRoute|IngressRoute|Middleware|SecurityPolicy|RequestAuthentication|AuthorizationPolicy|KongIngress)\\b',
    '^\\s*["\']?http["\']?\\s*:\\s*$',
    'http_filters',
    'AWS::(?:Serverless|ApiGateway)',
    'x-amazon-apigateway',
    'global-auth-url',
  ].join('|'),
  'm',
);

const SERVERLESS_FILE = /(?:^|\/)serverless\.ya?ml$/;
const NGINX_MARKER = /\b(?:location|server|http)\b[^;{}]*\{/;
const TOML_MARKER = /^\s*\[\[?\s*(?:http\.(?:routers|middlewares|services)|entryPoints)/m;
const APIM_MARKER = /<policies\b/;
const APIM_IAC_MARKER = /Microsoft\.ApiManagement\/service[^'"]*\/policies/;

const SKIP_JSON = /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|composer\.(?:json|lock)|[^/]*\.lock\.json|\.eslintrc[^/]*|jsconfig\.json|\.babelrc[^/]*|pnpm-lock\.yaml)$/;

/**
 * Translation catalogues: thousands of YAML and JSON files in a large
 * repository (4,493 of Discourse's 4,946), and never gateway configuration.
 */
const SKIP_DIRECTORY = /(?:^|\/)(?:locales?|i18n|l10n|translations)\//;

/** Files read at once: sequential reads of thousands of small files are slow on Windows. */
const READ_CONCURRENCY = 16;

export async function discoverGatewaySources(root: string, exclude: readonly string[]): Promise<readonly GatewaySource[]> {
  return scanCandidates(root, exclude, classify);
}

/**
 * Read the candidate files a few at a time and keep what `pick` returns, in
 * path order. Only kept results stay in memory, not every file's text.
 */
async function scanCandidates<T>(root: string, exclude: readonly string[], pick: (file: string, text: string) => T | undefined): Promise<readonly T[]> {
  const files = await candidateFiles(root, exclude);
  const picked: (T | undefined)[] = new Array<T | undefined>(files.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const index = next++;
      const file = files[index]!;
      const text = await readSmall(path.join(root, file));
      if (text !== undefined) picked[index] = pick(file, text);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, worker));
  return picked.filter((item): item is T => item !== undefined);
}

/** A gateway kind found in the repository, with the first file that shows it. */
export interface DetectedGateway {
  readonly kind: string;
  readonly name: string;
  readonly file: string;
}

const KIND_MARKERS: readonly (readonly [RegExp, string, string])[] = [
  [/_format_version|Kong(?:Cluster)?Plugin|konghq\.com\//, 'kong', 'Kong'],
  [/nginx\.ingress\.kubernetes\.io\/|\bkind["']?\s*:\s*["']?Ingress\b/, 'kubernetes-ingress', 'Kubernetes Ingress'],
  [/\bkind["']?\s*:\s*["']?(?:HTTPRoute|GRPCRoute)\b/, 'gateway-api', 'Kubernetes Gateway API'],
  [/traefik\.(?:http\.|io\/|containo\.us\/|ingress\.kubernetes\.io\/)|\[\[?\s*http\.(?:routers|middlewares)|^\s*["']?(?:routers|middlewares)["']?\s*:/m, 'traefik', 'Traefik'],
  [/http_filters/, 'envoy', 'Envoy'],
  [/security\.istio\.io/, 'istio', 'Istio'],
  [/gateway\.envoyproxy\.io/, 'envoy-gateway', 'Envoy Gateway'],
  [/AWS::(?:Serverless|ApiGateway)|x-amazon-apigateway/, 'aws-apigateway', 'AWS API Gateway'],
  [/<policies\b|Microsoft\.ApiManagement\//, 'azure-apim', 'Azure API Management'],
];

/**
 * Which gateway and proxy kinds the repository configures, for the stack
 * report. A marker test only: the endpoints extractor does the reading.
 */
export async function detectGateways(root: string, exclude: readonly string[]): Promise<readonly DetectedGateway[]> {
  const perFile = await scanCandidates(root, exclude, (file, text): readonly DetectedGateway[] | undefined => {
    const format = classifyText(file, text);
    if (format === undefined) return undefined;
    if (format === 'nginx') return [{ kind: 'nginx', name: 'nginx', file }];
    return [
      ...(SERVERLESS_FILE.test(file) ? [{ kind: 'aws-apigateway', name: 'AWS API Gateway', file }] : []),
      ...KIND_MARKERS.filter(([marker]) => marker.test(text)).map(([, kind, name]) => ({ kind, name, file })),
    ];
  });
  // The first file in path order names each kind.
  const found = new Map<string, DetectedGateway>();
  for (const gateway of perFile.flat()) if (!found.has(gateway.kind)) found.set(gateway.kind, gateway);
  return [...found.values()].sort((a, b) => compareStrings(a.kind, b.kind));
}

async function candidateFiles(root: string, exclude: readonly string[]): Promise<readonly string[]> {
  const files = (
    await fg(
      [
        '**/*.{yml,yaml,json,toml,xml,bicep}',
        '**/*.conf',
        '**/*.conf.template',
        '**/*.nginx',
        '**/nginx.conf*',
        '**/sites-available/*',
        '**/sites-enabled/*',
      ],
      { cwd: root, ignore: [...exclude], onlyFiles: true, dot: true, followSymbolicLinks: false },
    )
  )
    .map(toPosix)
    .sort(compareStrings);
  return [...new Set(files)].filter((file) => !SKIP_JSON.test(file) && !SKIP_DIRECTORY.test(file));
}

async function readSmall(absolute: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(absolute);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    return await readRepoText(absolute);
  } catch {
    return undefined;
  }
}

/** Decide what a file is from its name and a marker in its text; undefined when it is not gateway config. */
export function classify(file: string, text: string): GatewaySource | undefined {
  const format = classifyText(file, text);
  if (format === undefined) return undefined;
  return format === 'yaml' || format === 'json' ? { file, text, format, yaml: readYaml(text) } : { file, text, format };
}

function classifyText(file: string, text: string): GatewaySource['format'] | undefined {
  const extension = path.posix.extname(file).toLowerCase();
  if (extension === '.yml' || extension === '.yaml' || extension === '.json') {
    if (!SERVERLESS_FILE.test(file) && !STRUCTURED_MARKER.test(text) && !APIM_IAC_MARKER.test(text)) return undefined;
    // A bare `http:` key is a Traefik file-provider marker only alongside `routers` or `middlewares`.
    if (!SERVERLESS_FILE.test(file) && !hasStrongMarker(text) && !/\b(?:routers|middlewares)\s*:/.test(text)) return undefined;
    return extension === '.json' ? 'json' : 'yaml';
  }
  if (extension === '.toml') return TOML_MARKER.test(text) ? 'toml' : undefined;
  if (extension === '.xml') return APIM_MARKER.test(text) ? 'xml' : undefined;
  if (extension === '.bicep') return APIM_IAC_MARKER.test(text) ? 'bicep' : undefined;
  return NGINX_MARKER.test(stripNginxComments(text)) ? 'nginx' : undefined;
}

function hasStrongMarker(text: string): boolean {
  const withoutHttp = new RegExp(STRUCTURED_MARKER.source.replace('|^\\s*["\']?http["\']?\\s*:\\s*$', ''), 'm');
  return withoutHttp.test(text) || APIM_IAC_MARKER.test(text);
}

function stripNginxComments(text: string): string {
  return text.replace(/#[^\n]*/g, '');
}
