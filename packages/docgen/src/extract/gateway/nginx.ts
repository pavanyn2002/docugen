import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { GatewaySource } from './discover.js';
import type { GatewayFileRead, GatewayGuard, GatewayReadResult, GatewayRoute, GatewayRouter, GuardRule, PathMatch, Rewrite } from './types.js';
import { PUBLIC_GUARD, gatewayGap } from './types.js';
import { parseNginx } from './nginx-syntax.js';
import type { NginxDirective } from './nginx-syntax.js';

/**
 * nginx configuration: `server` blocks become routers and `location` blocks
 * their routes.
 *
 * Access directives (`auth_request`, `auth_basic`, `auth_jwt`, `allow` /
 * `deny`, `satisfy`) are inherited from `http` to `server` to `location`
 * unless a level sets its own; `allow` / `deny` are replaced as a group, as
 * nginx does. `auth_request off` and its kin at a level are a deliberate
 * opening, recorded as `public`. `include` pulls in repository files; a path
 * that cannot be found in the repository is reported.
 */

export interface NginxFiles {
  /** Text of a repo-relative file, or undefined when it does not exist. */
  read(file: string): Promise<string | undefined>;
  /** Repo-relative files matching a glob, sorted. */
  glob(pattern: string): Promise<readonly string[]>;
}

type Setting = { readonly value: string; readonly source: SourceRef } | 'off';

interface AccessState {
  readonly authRequest?: Setting;
  readonly authBasic?: Setting;
  readonly authJwt?: Setting;
  readonly access?: readonly { readonly rule: 'allow' | 'deny'; readonly value: string; readonly source: SourceRef }[];
  readonly satisfy?: 'all' | 'any';
}

/** Files nginx ships with that a repository rarely contains; a missing one is not a gap. */
const STANDARD_INCLUDES = /(?:^|\/)(?:mime\.types|fastcgi_params|fastcgi\.conf|proxy_params|uwsgi_params|scgi_params|koi-utf|koi-win|win-utf|modules-enabled\/\*\.conf|snippets\/(?:fastcgi-php|snakeoil)\.conf)$/;
const INSTALL_PREFIXES = ['/etc/nginx/', '/usr/local/nginx/conf/', '/usr/local/etc/nginx/', '/opt/bitnami/nginx/conf/', '/etc/openresty/', '/usr/local/openresty/nginx/conf/'];
const PASS_DIRECTIVES = new Set(['proxy_pass', 'fastcgi_pass', 'uwsgi_pass', 'grpc_pass', 'scgi_pass', 'memcached_pass']);

export async function readNginx(sources: readonly GatewaySource[], files: NginxFiles): Promise<GatewayReadResult> {
  const gaps: Gap[] = [];
  const read: GatewayFileRead[] = [];
  const nginxSources = sources.filter((source) => source.format === 'nginx');

  // Expand includes; a file another file includes is read there, not on its own.
  const included = new Set<string>();
  const expanded = new Map<string, readonly NginxDirective[]>();
  for (const source of nginxSources) {
    const parsed = parseNginx(source.text, source.file);
    if (parsed.error !== undefined) {
      gaps.push(gatewayGap('gateway-config-unreadable', `nginx file was not read: ${parsed.error.message}.`, { file: source.file, line: parsed.error.line }));
      continue;
    }
    expanded.set(source.file, await expand(parsed.directives, source.file, source.file, files, included, gaps, 0));
  }

  const routers: GatewayRouter[] = [];
  for (const [file, directives] of expanded) {
    if (included.has(file)) continue;
    const http = directives.find((directive) => directive.name === 'http');
    // A `conf.d` file holds `server` blocks at its top level: it is http-level text.
    const httpDirectives = http?.block ?? directives;
    const upstreams = collectUpstreams(httpDirectives);
    const httpState = stateOf(httpDirectives, {});
    let serverIndex = 0;
    for (const server of httpDirectives.filter((directive) => directive.name === 'server' && directive.block !== undefined)) {
      serverIndex += 1;
      const block = server.block ?? [];
      const serverState = stateOf(block, httpState);
      const routes = locations(block, serverState, upstreams, gaps);
      routers.push({
        kind: 'nginx',
        id: `${file}#server${serverIndex}`,
        file: server.file,
        selection: 'nginx',
        routes,
        globalGuards: guardsOf(serverState, { file: server.file, line: server.line }),
      });
    }
    if (serverIndex > 0 || http !== undefined) read.push({ file, kind: 'nginx' });
  }
  return { routers, gaps, files: read };
}

async function expand(
  directives: readonly NginxDirective[],
  file: string,
  rootFile: string,
  files: NginxFiles,
  included: Set<string>,
  gaps: Gap[],
  depth: number,
): Promise<readonly NginxDirective[]> {
  const out: NginxDirective[] = [];
  for (const directive of directives) {
    if (directive.name === 'include' && directive.args[0] !== undefined && depth < 10) {
      const targets = await resolveInclude(directive.args[0], file, rootFile, files);
      if (targets.length === 0) {
        if (!STANDARD_INCLUDES.test(directive.args[0])) {
          gaps.push(gatewayGap(
            'gateway-include-unresolved',
            `nginx \`include ${directive.args[0]}\` names no file in the repository. Directives in it, including ` +
              'access rules, were not read.',
            { file, line: directive.line },
          ));
        }
        continue;
      }
      for (const target of targets) {
        if (target === file) continue;
        included.add(target);
        const text = await files.read(target);
        if (text === undefined) continue;
        const parsed = parseNginx(text, target);
        if (parsed.error !== undefined) {
          gaps.push(gatewayGap('gateway-config-unreadable', `nginx file was not read: ${parsed.error.message}.`, { file: target, line: parsed.error.line }));
          continue;
        }
        out.push(...(await expand(parsed.directives, target, rootFile, files, included, gaps, depth + 1)));
      }
      continue;
    }
    out.push(directive.block === undefined
      ? directive
      : { ...directive, block: await expand(directive.block, file, rootFile, files, included, gaps, depth) });
  }
  return out;
}

/** Repository files an `include` names: relative to the configuration's root file, then to the including file. */
async function resolveInclude(pattern: string, file: string, rootFile: string, files: NginxFiles): Promise<readonly string[]> {
  if (pattern.includes('$')) return [];
  let relative = pattern;
  if (pattern.startsWith('/')) {
    const prefix = INSTALL_PREFIXES.find((candidate) => pattern.startsWith(candidate));
    if (prefix === undefined) return [];
    relative = pattern.slice(prefix.length);
  }
  for (const base of [...new Set([path.posix.dirname(rootFile), path.posix.dirname(file)])]) {
    const candidate = path.posix.normalize(path.posix.join(base, relative));
    if (candidate.startsWith('..')) continue;
    if (/[*?[]/.test(candidate)) {
      const matches = await files.glob(candidate);
      if (matches.length > 0) return matches;
    } else if ((await files.read(candidate)) !== undefined) {
      return [candidate];
    }
  }
  return [];
}

/** `upstream name { server host:port; }` blocks, name → server hosts. */
function collectUpstreams(directives: readonly NginxDirective[]): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const directive of directives) {
    if (directive.name !== 'upstream' || directive.args[0] === undefined) continue;
    const hosts = (directive.block ?? [])
      .filter((item) => item.name === 'server' && item.args[0] !== undefined)
      .map((item) => hostOf(item.args[0] as string))
      .filter((host): host is string => host !== undefined);
    out.set(directive.args[0], hosts);
  }
  return out;
}

function hostOf(address: string): string | undefined {
  const withoutScheme = address.replace(/^[a-z]+:\/\//i, '');
  if (withoutScheme.startsWith('unix:') || withoutScheme.includes('$')) return undefined;
  return withoutScheme.split('/')[0]?.replace(/:\d+$/, '') || undefined;
}

/** The access state a level sets, over what it inherits. */
function stateOf(block: readonly NginxDirective[], inherited: AccessState): AccessState {
  const at = (directive: NginxDirective): SourceRef => ({ file: directive.file, line: directive.line });
  const setting = (name: string, current: Setting | undefined): Setting | undefined => {
    const directive = [...block].reverse().find((item) => item.name === name);
    if (directive === undefined) return current;
    const value = directive.args.join(' ');
    return value === 'off' ? 'off' : { value, source: at(directive) };
  };
  const rules = block
    .filter((directive) => (directive.name === 'allow' || directive.name === 'deny') && directive.args[0] !== undefined)
    .map((directive) => ({ rule: directive.name as 'allow' | 'deny', value: directive.args[0] as string, source: at(directive) }));
  const satisfy = [...block].reverse().find((directive) => directive.name === 'satisfy')?.args[0];
  const authRequest = setting('auth_request', inherited.authRequest);
  const authBasic = setting('auth_basic', inherited.authBasic);
  const authJwt = setting('auth_jwt', inherited.authJwt);
  const access = rules.length > 0 ? rules : inherited.access;
  const satisfyValue = satisfy === 'any' || satisfy === 'all' ? satisfy : inherited.satisfy;
  return {
    ...(authRequest === undefined ? {} : { authRequest }),
    ...(authBasic === undefined ? {} : { authBasic }),
    ...(authJwt === undefined ? {} : { authJwt }),
    ...(access === undefined ? {} : { access }),
    ...(satisfyValue === undefined ? {} : { satisfy: satisfyValue }),
  };
}

/** The guards an access state amounts to, or `public` when authentication was switched off. */
function guardsOf(state: AccessState, at: SourceRef): readonly GatewayGuard[] {
  const auth: GatewayGuard[] = [];
  const add = (setting: Setting | undefined, name: (value: string) => string): void => {
    if (setting !== undefined && setting !== 'off') auth.push({ name: name(setting.value), kind: 'nginx', source: setting.source });
  };
  add(state.authRequest, (value) => `auth_request ${value}`);
  add(state.authBasic, () => 'auth_basic');
  add(state.authJwt, () => 'auth_jwt');
  const access = accessGuard(state.access ?? []);
  if (state.satisfy === 'any' && auth.length > 0 && access !== undefined) {
    return [{ name: `satisfy any (${[...auth.map((guard) => guard.name), access.name].join('; ')})`, kind: 'nginx', source: auth[0]?.source ?? access.source }];
  }
  const all = [...(access === undefined ? [] : [access]), ...auth];
  if (all.length > 0) return all;
  const off = [state.authRequest, state.authBasic, state.authJwt].some((setting) => setting === 'off');
  return off ? [{ name: PUBLIC_GUARD, kind: 'nginx', source: at }] : [];
}

function accessGuard(rules: readonly { rule: 'allow' | 'deny'; value: string; source: SourceRef }[]): GatewayGuard | undefined {
  if (rules.length === 0) return undefined;
  const source = rules[0]?.source as SourceRef;
  const denyAll = rules.findIndex((rule) => rule.rule === 'deny' && rule.value === 'all');
  if (denyAll >= 0) {
    const allows = rules.slice(0, denyAll).filter((rule) => rule.rule === 'allow').map((rule) => rule.value);
    if (allows.includes('all')) return undefined;
    return { name: allows.length === 0 ? 'deny all' : `allow ${allows.join(', ')}`, kind: 'nginx', source };
  }
  const denies = rules.filter((rule) => rule.rule === 'deny').map((rule) => rule.value);
  return denies.length === 0 ? undefined : { name: `deny ${denies.join(', ')}`, kind: 'nginx', source };
}

/** The `location` blocks of a level, as routes with their nested locations. */
function locations(
  block: readonly NginxDirective[],
  inherited: AccessState,
  upstreams: ReadonlyMap<string, readonly string[]>,
  gaps: Gap[],
): readonly GatewayRoute[] {
  const routes: GatewayRoute[] = [];
  for (const directive of block) {
    if (directive.name !== 'location' || directive.block === undefined) continue;
    const parsed = locationMatch(directive.args);
    const at: SourceRef = { file: directive.file, line: directive.line };
    if (parsed === undefined) continue;
    const inner = directive.block;
    const state = stateOf(inner, inherited);
    const guards = guardsOf(state, at);
    const pass = inner.find((item) => PASS_DIRECTIVES.has(item.name) && item.args[0] !== undefined);
    const internal = inner.some((item) => item.name === 'internal');
    const rewrites: Rewrite[] = [];
    let forwards = pass !== undefined && !internal;
    for (const rewrite of inner.filter((item) => item.name === 'rewrite' && item.args.length >= 2)) {
      const flag = rewrite.args[2];
      if (flag === 'redirect' || flag === 'permanent') continue;
      if (flag === 'last' || flag === undefined) {
        gaps.push(gatewayGap(
          'gateway-rewrite-unread',
          `nginx \`rewrite ${rewrite.args.slice(0, 2).join(' ')}${flag === undefined ? '' : ` ${flag}`}\` searches the locations again with the new path; ` +
            'docgen does not follow it, so this location is not matched to endpoints.',
          { file: rewrite.file, line: rewrite.line },
        ));
        forwards = false;
        continue;
      }
      rewrites.push({ type: 'regex', pattern: rewrite.args[0] as string, replacement: rewrite.args[1] as string });
    }
    const target = pass?.args[0] ?? '';
    const host = hostOf(target);
    const names = host === undefined ? [] : [host, ...(upstreams.get(host) ?? [])];
    const uri = /^[a-z]+:\/\/[^/]+(\/.*)$/i.exec(target)?.[1];
    if (pass?.name === 'proxy_pass' && uri !== undefined && !uri.includes('$') && rewrites.length === 0 && (parsed.modifier === '' || parsed.modifier === '^~')) {
      rewrites.push({ type: 'prefix', from: parsed.value, to: uri });
    }
    routes.push({
      label: `nginx location ${directive.args.join(' ')}`,
      source: at,
      upstreams: names,
      forwards,
      match: parsed.match,
      rewrites,
      guards,
      priority: 0,
      nginx: { modifier: parsed.modifier, children: locations(inner, state, upstreams, gaps) },
      ...limitExcept(inner),
    });
  }
  return routes;
}

/**
 * `limit_except GET { deny all; }`: every method outside the list is refused.
 * Read as a guard on the other methods, so `GET` keeps the location's guards
 * and `POST` gets `deny all (limit_except GET)`.
 */
function limitExcept(block: readonly NginxDirective[]): { readonly guardRules?: readonly GuardRule[] } {
  const directive = block.find((item) => item.name === 'limit_except');
  if (directive === undefined) return {};
  const inner = directive.block ?? [];
  const denies = inner.some((item) => item.name === 'deny' && item.args[0] === 'all');
  const auth = inner.some((item) => item.name === 'auth_basic' && item.args[0] !== 'off');
  if (!denies && !auth) return {};
  const listed = directive.args.map((method) => method.toUpperCase());
  const allowed = listed.includes('GET') ? [...listed, 'HEAD'] : listed;
  const others = HTTP_METHODS.filter((method) => !allowed.includes(method));
  const name = `${denies ? 'deny all' : 'auth_basic'} (limit_except ${directive.args.join(' ')})`;
  return {
    guardRules: [{ match: { type: 'all' }, methods: others, guards: [{ name, kind: 'nginx', source: { file: directive.file, line: directive.line } }] }],
  };
}

const HTTP_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'SEARCH'];

function locationMatch(args: readonly string[]): { modifier: '' | '=' | '^~' | '~' | '~*'; value: string; match: PathMatch } | undefined {
  const [first, second] = args;
  if (first === undefined || first.startsWith('@')) return undefined;
  const modifier = ['=', '^~', '~', '~*'].includes(first) ? (first as '=' | '^~' | '~' | '~*') : '';
  const value = modifier === '' ? first : second;
  if (value === undefined) return undefined;
  if (modifier === '=') return { modifier, value, match: { type: 'exact', value } };
  if (modifier === '~' || modifier === '~*') return { modifier, value, match: { type: 'regex', value, ...(modifier === '~*' ? { flags: 'i' } : {}) } };
  return { modifier, value, match: { type: 'prefix', value } };
}
