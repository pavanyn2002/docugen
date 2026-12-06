import fs from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { readYaml } from './yaml.js';
import type { YamlRead } from './yaml.js';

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
const NGINX_MARKER = /\b(?:location|server)\b[^;{}]*\{/;
const TOML_MARKER = /^\s*\[\[?\s*(?:http\.(?:routers|middlewares|services)|entryPoints)/m;
const APIM_MARKER = /<policies\b/;
const APIM_IAC_MARKER = /Microsoft\.ApiManagement\/service[^'"]*\/policies/;

const SKIP_JSON = /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|composer\.(?:json|lock)|[^/]*\.lock\.json|\.eslintrc[^/]*|jsconfig\.json|\.babelrc[^/]*)$/;

export async function discoverGatewaySources(root: string, exclude: readonly string[]): Promise<readonly GatewaySource[]> {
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

  const sources: GatewaySource[] = [];
  for (const file of [...new Set(files)]) {
    if (SKIP_JSON.test(file)) continue;
    const text = await readSmall(path.join(root, file));
    if (text === undefined) continue;
    const source = classify(file, text);
    if (source !== undefined) sources.push(source);
  }
  return sources;
}

async function readSmall(absolute: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(absolute);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    return await fs.readFile(absolute, 'utf8');
  } catch {
    return undefined;
  }
}

/** Decide what a file is from its name and a marker in its text; undefined when it is not gateway config. */
export function classify(file: string, text: string): GatewaySource | undefined {
  const extension = path.posix.extname(file).toLowerCase();
  if (extension === '.yml' || extension === '.yaml' || extension === '.json') {
    if (!SERVERLESS_FILE.test(file) && !STRUCTURED_MARKER.test(text) && !APIM_IAC_MARKER.test(text)) return undefined;
    // A bare `http:` key is a Traefik file-provider marker only alongside `routers` or `middlewares`.
    if (!SERVERLESS_FILE.test(file) && !hasStrongMarker(text) && !/\b(?:routers|middlewares)\s*:/.test(text)) return undefined;
    const format = extension === '.json' ? 'json' : 'yaml';
    return { file, text, format, yaml: readYaml(text) };
  }
  if (extension === '.toml') return TOML_MARKER.test(text) ? { file, text, format: 'toml' } : undefined;
  if (extension === '.xml') return APIM_MARKER.test(text) ? { file, text, format: 'xml' } : undefined;
  if (extension === '.bicep') return APIM_IAC_MARKER.test(text) ? { file, text, format: 'bicep' } : undefined;
  return NGINX_MARKER.test(stripNginxComments(text)) ? { file, text, format: 'nginx' } : undefined;
}

function hasStrongMarker(text: string): boolean {
  const withoutHttp = new RegExp(STRUCTURED_MARKER.source.replace('|^\\s*["\']?http["\']?\\s*:\\s*$', ''), 'm');
  return withoutHttp.test(text) || APIM_IAC_MARKER.test(text);
}

function stripNginxComments(text: string): string {
  return text.replace(/#[^\n]*/g, '');
}
