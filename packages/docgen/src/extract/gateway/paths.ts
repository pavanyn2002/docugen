import type { PathMatch, Rewrite } from './types.js';

/**
 * Path arithmetic for the gateway pass: turning a code path into concrete
 * request paths, undoing a gateway's rewrites, and testing a gateway's match.
 *
 * A code path has parameters (`:id`, `{id}`, `<int:id>`, `[id]`, `*`). A
 * gateway match is tested against the path with each parameter replaced by a
 * sample value. Two different samples are used: a match that holds for both
 * covers the endpoint, one that holds for neither does not, and one that holds
 * for only one covers it only for some values (`location ~ ^/users/[0-9]+$`
 * against `/users/:id`), which the caller reports instead of guessing.
 */

/** Sample values for one path segment and for a catch-all, per sample run. */
const SAMPLES: readonly { readonly segment: string; readonly rest: string }[] = [
  { segment: '1', rest: '1/2' },
  { segment: 'docgen-sample', rest: 'docgen-sample/x' },
];

export const SAMPLE_COUNT = SAMPLES.length;

/** True when a code path segment is a catch-all parameter. */
function isCatchAll(segment: string): boolean {
  return (
    segment === '*' ||
    segment === '**' ||
    /^\*[A-Za-z_]\w*$/.test(segment) ||
    /^\{\*{1,2}[^}]*\}$/.test(segment) ||
    /^\{[^}]*(?:\.\.\.|\+|:path)\}$/.test(segment) ||
    /^<path:[^>]+>$/.test(segment) ||
    /^\[\[?\.\.\.[^\]]+\]\]?$/.test(segment) ||
    /^:[A-Za-z_]\w*[*+]$/.test(segment) ||
    segment === '(.*)'
  );
}

/** True when a code path segment is a single-segment parameter. */
function isParameter(segment: string): boolean {
  return (
    /^:[A-Za-z_]\w*\??(?:\([^)]*\))?$/.test(segment) ||
    /^\{[^}]+\}$/.test(segment) ||
    /^<[^>]+>$/.test(segment) ||
    /^\[[^\]]+\]$/.test(segment) ||
    /^\(\?P?<\w+>[^)]*\)$/.test(segment)
  );
}

/** The code path with every parameter replaced by sample number `index`. */
export function samplePath(codePath: string, index: number): string {
  const sample = SAMPLES[index] ?? (SAMPLES[0] as (typeof SAMPLES)[number]);
  const segments = codePath.split('/').map((segment) => {
    if (isCatchAll(segment)) return sample.rest;
    if (isParameter(segment)) return sample.segment;
    // `{id}` embedded in a segment, e.g. `file.{ext}` or `v{version}`.
    return segment.replace(/\{[^}/]+\}|:[A-Za-z_]\w*/g, sample.segment);
  });
  const joined = segments.join('/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}

/** `/api/` → `/api`, `/` → ``. Paths in prefix arithmetic carry no trailing slash. */
export function trimSlash(value: string): string {
  const withLead = value.startsWith('/') || value === '' ? value : `/${value}`;
  return withLead.replace(/\/+$/, '');
}

/** Join path pieces with exactly one slash between them. */
export function joinPaths(...parts: readonly string[]): string {
  const joined = parts.filter((part) => part !== '').join('/').replace(/\/{2,}/g, '/');
  return joined.startsWith('/') ? joined : `/${joined}`;
}

/** Collapse repeated slashes, which every gateway here normalises. */
function collapse(path: string): string {
  return path.replace(/\/{2,}/g, '/') || '/';
}

/** True when `match` selects the public path. */
export function matchesPath(match: PathMatch, path: string): boolean {
  switch (match.type) {
    case 'all':
      return true;
    case 'prefix':
      return path.startsWith(match.value);
    case 'segment-prefix': {
      const value = trimSlash(match.value);
      return value === '' || path === value || path === `${value}/` || path.startsWith(`${value}/`);
    }
    case 'exact':
      return path === match.value;
    case 'regex': {
      const regex = compileRegex(match.value, match.flags);
      return regex !== undefined && regex.test(path);
    }
  }
}

const regexCache = new Map<string, RegExp | undefined>();

/** A JavaScript RegExp for a gateway regex, or undefined when it does not compile. */
export function compileRegex(source: string, flags = ''): RegExp | undefined {
  const key = `${flags}/${source}`;
  if (regexCache.has(key)) return regexCache.get(key);
  let regex: RegExp | undefined;
  try {
    // PCRE / RE2 named groups `(?P<name>` are `(?<name>` in JavaScript; `(?i)` becomes a flag.
    let body = source.replace(/\(\?P<(\w+)>/g, '(?<$1>');
    let extra = flags;
    if (body.startsWith('(?i)')) {
      body = body.slice(4);
      if (!extra.includes('i')) extra += 'i';
    }
    regex = new RegExp(body, extra);
  } catch {
    regex = undefined;
  }
  regexCache.set(key, regex);
  return regex;
}

/** Substitute `$1`, `${1}`, `\1`, `$name` from a match into a replacement. */
function substitute(replacement: string, match: RegExpExecArray): string {
  return replacement.replace(/\$\{(\w+)\}|\$(\d+|[A-Za-z_]\w*)|\\(\d)/g, (_all, braced: string | undefined, plain: string | undefined, back: string | undefined) => {
    const key = braced ?? plain ?? back ?? '';
    const value = /^\d+$/.test(key) ? match[Number(key)] : match.groups?.[key];
    return value ?? '';
  });
}

/** Apply one rewrite in the request direction; undefined when it does not apply to the path. */
export function applyRewrite(rewrite: Rewrite, path: string): string | undefined {
  switch (rewrite.type) {
    case 'prefix': {
      const from = trimSlash(rewrite.from);
      if (!(path === from || path.startsWith(`${from}/`) || from === '')) {
        // A plain string prefix (`location /api` + `proxy_pass http://app/v1`) still replaces.
        if (!path.startsWith(rewrite.from)) return undefined;
        return collapse(`${rewrite.to}${path.slice(rewrite.from.length)}`);
      }
      return collapse(joinPaths(trimSlash(rewrite.to), path.slice(from.length)));
    }
    case 'strip-any': {
      for (const prefix of rewrite.prefixes) {
        const trimmed = trimSlash(prefix);
        if (path === trimmed || path.startsWith(`${trimmed}/`)) return collapse(path.slice(trimmed.length) || '/');
      }
      return path;
    }
    case 'regex': {
      const regex = compileRegex(rewrite.pattern, rewrite.flags);
      if (regex === undefined) return undefined;
      const found = regex.exec(path);
      if (found === null) return path;
      return collapse(path.slice(0, found.index) + substitute(rewrite.replacement, found) + path.slice(found.index + found[0].length));
    }
    case 'full':
      return rewrite.path;
  }
}

/** Every public path a rewrite could have turned into `upstream`, or `ANY` when all of them can. */
export const ANY_PATH = Symbol('any public path');
export type Inverted = readonly (string | typeof ANY_PATH)[];

/**
 * Undo one rewrite. Candidates are generated from the rewrite's shape and kept
 * only when applying the rewrite to them gives `upstream` back, so a guess
 * never survives into the result.
 */
function invertOne(rewrite: Rewrite, upstream: string): Inverted {
  switch (rewrite.type) {
    case 'prefix': {
      const from = trimSlash(rewrite.from);
      const to = trimSlash(rewrite.to);
      if (!(to === '' || upstream === to || upstream.startsWith(`${to}/`))) return [];
      const rest = upstream.slice(to.length);
      const candidates = rest === '' || rest === '/' ? [from === '' ? '/' : from, `${from}/`] : [`${from}${rest}`];
      return candidates.filter((candidate) => applyRewrite(rewrite, candidate) === collapse(upstream));
    }
    case 'strip-any': {
      const candidates = rewrite.prefixes.flatMap((prefix) => {
        const trimmed = trimSlash(prefix);
        return upstream === '/' ? [trimmed || '/', `${trimmed}/`] : [`${trimmed}${upstream}`];
      });
      return unique(candidates.filter((candidate) => applyRewrite(rewrite, candidate) === upstream));
    }
    case 'regex': {
      const candidates = regexCandidates(rewrite.pattern, rewrite.replacement, upstream);
      return unique(candidates.filter((candidate) => applyRewrite(rewrite, candidate) === collapse(upstream)));
    }
    case 'full':
      return upstream === rewrite.path ? [ANY_PATH] : [];
  }
}

/**
 * Candidate public paths for a regex rewrite. The literal text before the
 * first group of the pattern is the public prefix; the replacement's literal
 * text before its first reference is the upstream prefix. That covers the
 * forms gateways document (`/api(/|$)(.*)` → `/$2`, `^/api/(.*)$` → `/v1/$1`).
 */
function regexCandidates(pattern: string, replacement: string, upstream: string): readonly string[] {
  const publicPrefix = literalPrefix(pattern);
  const upstreamPrefix = replacement.split(/\$|\\\d/)[0] ?? '';
  if (!upstream.startsWith(upstreamPrefix)) return [];
  const rest = upstream.slice(upstreamPrefix.length);
  const base = publicPrefix.replace(/\/+$/, '');
  return [`${base}/${rest}`, `${base}${rest}`, `${base}/${rest.replace(/^\/+/, '')}`, base || '/', `${base}/`].map(collapse);
}

/** The literal text a regex starts with, up to its first metacharacter (`^/api/v1(/|$)` → `/api/v1`). */
export function literalPrefix(pattern: string): string {
  let source = pattern.startsWith('(?i)') ? pattern.slice(4) : pattern;
  if (source.startsWith('^')) source = source.slice(1);
  let out = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string;
    if (char === '\\') {
      const next = source[index + 1];
      // `\d`, `\w`, `\s` are classes, not text.
      if (next === undefined || /[A-Za-z0-9]/.test(next)) break;
      out += next;
      index += 1;
      continue;
    }
    if ('([{.*+?|$'.includes(char)) {
      // A quantifier makes the previous character optional, so it is not literal either.
      if ('*+?{'.includes(char)) out = out.slice(0, -1);
      break;
    }
    out += char;
  }
  return out;
}

/** Undo a chain of rewrites (request order) for one upstream path. */
export function invertRewrites(rewrites: readonly Rewrite[], upstream: string): Inverted {
  let current: Inverted = [upstream];
  for (const rewrite of [...rewrites].reverse()) {
    const next: (string | typeof ANY_PATH)[] = [];
    for (const path of current) {
      if (path === ANY_PATH) next.push(ANY_PATH);
      else next.push(...invertOne(rewrite, path));
    }
    current = uniqueInverted(next);
  }
  return current;
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function uniqueInverted(values: readonly (string | typeof ANY_PATH)[]): Inverted {
  return [...new Set(values)];
}

/** True when a rewrite's regex compiles, so it can be undone at all. */
export function rewriteReadable(rewrite: Rewrite): boolean {
  return rewrite.type !== 'regex' || compileRegex(rewrite.pattern, rewrite.flags) !== undefined;
}

/**
 * A path template with `{param}` / `{proxy+}` / `*` wildcards as an anchored
 * regex (AWS resource paths, Istio operation paths, Traefik `{name}` rules).
 */
export function templateRegex(template: string, options: { readonly star?: 'segment' | 'any' } = {}): string {
  let out = '';
  for (let index = 0; index < template.length; index += 1) {
    const char = template[index] as string;
    if (char === '{') {
      const close = template.indexOf('}', index);
      if (close > index) {
        const inner = template.slice(index + 1, close);
        const colon = inner.indexOf(':');
        if (colon >= 0) out += `(?:${inner.slice(colon + 1)})`;
        else out += inner.endsWith('+') ? '.+' : '[^/]+';
        index = close;
        continue;
      }
    }
    if (char === '*') {
      out += options.star === 'segment' ? '[^/]*' : '.*';
      continue;
    }
    out += /[.+?^$()[\]\\|]/.test(char) ? `\\${char}` : char;
  }
  return `^${out}$`;
}
