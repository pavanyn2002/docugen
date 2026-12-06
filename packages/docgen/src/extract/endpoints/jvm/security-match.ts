import type { HttpMethod } from '../../../types/entries.js';
import type { Matcher } from './spring-security.js';

/**
 * Does a Spring Security matcher cover a documented endpoint?
 *
 * An endpoint path is a template (`/orders/{id}`) standing for many URLs, so
 * the answer has three values: `all` (every request to the endpoint matches),
 * `some` (only some do: the pattern names one id, or one method of an `ALL`
 * mapping), `none`. Patterns follow Spring's AntPathMatcher / PathPattern
 * rules, which agree on everything used here: `*` is one segment, `**` (and
 * PathPattern's `{*name}`) any number including none, `{name}` one segment,
 * `{name:regex}` one segment matching the regex, and `?` / `*` inside a
 * segment are wildcards.
 */

export type Coverage = 'all' | 'some' | 'none';

export function combineAnd(a: Coverage, b: Coverage): Coverage {
  if (a === 'none' || b === 'none') return 'none';
  return a === 'all' && b === 'all' ? 'all' : 'some';
}

export function combineOr(a: Coverage, b: Coverage): Coverage {
  if (a === 'all' || b === 'all') return 'all';
  return a === 'some' || b === 'some' ? 'some' : 'none';
}

export function matcherCovers(matcher: Matcher, method: HttpMethod, routePath: string): Coverage {
  if (matcher.none === true) return 'none';
  const methodCoverage = methodCovers(matcher.method, method);
  if (methodCoverage === 'none') return 'none';
  let pathCoverage: Coverage = 'none';
  for (const pattern of matcher.patterns) {
    pathCoverage = combineOr(pathCoverage, matcher.regex === true ? regexCovers(pattern, routePath) : patternCovers(pattern, routePath));
    if (pathCoverage === 'all') break;
  }
  return combineAnd(methodCoverage, pathCoverage);
}

function methodCovers(wanted: HttpMethod | undefined, method: HttpMethod): Coverage {
  if (wanted === undefined) return 'all';
  if (method === 'ALL') return 'some';
  // A WebSocket handshake is a GET.
  const effective = method === 'WS' ? 'GET' : method;
  return effective === wanted ? 'all' : 'none';
}

function regexCovers(pattern: string, routePath: string): Coverage {
  if (/\{[^}]+\}/.test(routePath)) return 'some';
  try {
    return new RegExp(pattern).test(routePath) ? 'all' : 'none';
  } catch {
    return 'some';
  }
}

type Segment =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'var'; readonly regex?: string }
  | { readonly kind: 'multi' };

function patternSegments(pattern: string): (Segment | { kind: 'glob'; text: string })[] {
  return splitPath(pattern).map((segment) => {
    if (segment === '**' || /^\{\*[^}]*\}$/.test(segment)) return { kind: 'multi' as const };
    if (segment === '*') return { kind: 'var' as const };
    const variable = /^\{\s*[A-Za-z_][\w]*\s*(?::(.*))?\}$/.exec(segment);
    if (variable !== null) return variable[1] === undefined ? { kind: 'var' as const } : { kind: 'var' as const, regex: variable[1] };
    if (/[*?{]/.test(segment)) return { kind: 'glob' as const, text: segment };
    return { kind: 'literal' as const, text: segment };
  });
}

function endpointSegments(routePath: string): Segment[] {
  return splitPath(routePath).map((segment) => {
    if (/^\{\*[^}]*\}$/.test(segment) || segment === '**') return { kind: 'multi' as const };
    if (/\{[^}]*\}/.test(segment)) {
      const whole = /^\{\s*[A-Za-z_][\w]*\s*(?::(.*))?\}$/.exec(segment);
      return whole?.[1] === undefined ? { kind: 'var' as const } : { kind: 'var' as const, regex: whole[1] };
    }
    return { kind: 'literal' as const, text: segment };
  });
}

function splitPath(value: string): string[] {
  return value.split('/').filter((segment) => segment !== '');
}

export function patternCovers(pattern: string, routePath: string): Coverage {
  const wanted = patternSegments(pattern);
  const actual = endpointSegments(routePath);
  const memo = new Map<string, Coverage>();
  const match = (p: number, e: number): Coverage => {
    const key = `${p}:${e}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: Coverage;
    if (p === wanted.length) {
      result = e === actual.length ? 'all' : 'none';
    } else {
      const segment = wanted[p] as Segment | { kind: 'glob'; text: string };
      if (segment.kind === 'multi') {
        result = 'none';
        for (let skip = e; skip <= actual.length && result !== 'all'; skip += 1) result = combineOr(result, match(p + 1, skip));
      } else if (e === actual.length) {
        result = 'none';
      } else {
        const here = segmentCovers(segment, actual[e] as Segment);
        result = here === 'none' ? 'none' : combineAnd(here, match(p + 1, e + 1));
        // An endpoint's `{*rest}` may also stand for several segments.
        if ((actual[e] as Segment).kind === 'multi') result = combineOr(result, combineAnd('some', match(p + 1, e)));
      }
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

function segmentCovers(pattern: Segment | { kind: 'glob'; text: string }, actual: Segment): Coverage {
  if (actual.kind === 'multi') return 'some';
  if (pattern.kind === 'var') {
    if (pattern.regex === undefined) return 'all';
    if (actual.kind === 'literal') return testRegex(pattern.regex, actual.text);
    return actual.regex === pattern.regex ? 'all' : 'some';
  }
  if (pattern.kind === 'literal') {
    if (actual.kind === 'literal') return actual.text === pattern.text ? 'all' : 'none';
    return actual.regex === undefined || testRegex(actual.regex, pattern.text) !== 'none' ? 'some' : 'none';
  }
  if (pattern.kind === 'glob') {
    if (actual.kind === 'literal') return globRegex(pattern.text).test(actual.text) ? 'all' : 'none';
    return 'some';
  }
  return 'none';
}

function testRegex(source: string, text: string): Coverage {
  try {
    return new RegExp(`^(?:${source})$`).test(text) ? 'all' : 'none';
  } catch {
    return 'some';
  }
}

function globRegex(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] as string;
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '{') {
      const close = glob.indexOf('}', index);
      source += '[^/]+';
      index = close === -1 ? glob.length : close;
    } else source += char.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}
