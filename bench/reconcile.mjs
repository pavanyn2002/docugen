/**
 * Sort the disagreements between an endpoint list and its reference by what
 * they are. This is reporting only: precision and recall stay exact-match
 * numbers, and the minimums in the manifest apply to those.
 *
 * Nothing here knows a repository. A pair is equivalent only when the two
 * paths, compared segment by segment, say the same thing in another notation:
 *
 * - `wildcard`: one side writes the rest of the path as `*`, the other as a parameter;
 * - `values`: one side has a parameter where the other lists its values;
 * - `optional`: the code's route has an optional part, which the reference lists as its own route;
 * - `any-method`: the code accepts every method, the reference lists one.
 *
 * `incorrect` is an extracted route that is a referenced one with the front of
 * its path missing. Whatever is left on the code side is `undocumented` when
 * the last fixed part of its path is written in the file it is said to come
 * from, and `unconfirmed` otherwise. Neither is counted as right or wrong.
 */
const segments = (path) => path.split('/').filter((part) => part !== '');
const isWildcard = (part) => part === '*' || part === '**';

/** How two different normalised paths can name the same route, or undefined. */
export function equivalence(code, reference) {
  const [a, b] = [segments(code), segments(reference)];
  const rest = a.length > 0 && isWildcard(a.at(-1)) ? a.slice(0, -1) : undefined;
  if (rest !== undefined && (b.length === a.length || b.length === rest.length)) {
    if (rest.every((part, index) => part === b[index]) && (b.length === rest.length || b.at(-1) === '{}')) return 'wildcard';
  }
  if (a.length !== b.length) return undefined;
  let fixed = 0;
  for (const [index, part] of a.entries()) {
    if (part === b[index]) { if (part !== '{}') fixed += 1; continue; }
    const literal = part === '{}' ? b[index] : b[index] === '{}' ? part : undefined;
    if (literal === undefined || isWildcard(literal)) return undefined;
  }
  // `/{}/{}` against `/users/me` shares nothing: that is not the same route.
  return fixed > 0 ? 'values' : undefined;
}

const split = (key) => { const space = key.indexOf(' '); return [key.slice(0, space), key.slice(space + 1)]; };

/**
 * @param {{ missing: string[], unexpected: string[], listed: number, matched: number, extracted: number, unresolved: number,
 *   alternates?: Map<string, string>, writtenIn: (key: string, text: string) => boolean }} input keys are `METHOD /normalised/path`; `alternates` maps
 *   the long form of a route with optional parts to the key it was compared under
 */
export function reconcile({ missing, unexpected, alternates = new Map(), matched, listed, extracted, unresolved, writtenIn }) {
  const equivalent = [];
  const used = new Set();
  const incorrect = [];
  const stillMissing = [];
  for (const key of missing) {
    const [method, path] = split(key);
    const optional = [...alternates].find(([long]) => { const [other, longPath] = split(long); return other === method && (longPath === path || equivalence(longPath, path) !== undefined); });
    if (optional !== undefined) {
      equivalent.push({ reference: key, code: [optional[1]], how: 'optional' });
      continue;
    }
    const candidates = unexpected.map((other) => [other, ...split(other)]).filter(([, otherMethod]) => otherMethod === method || otherMethod === 'ALL');
    const pairs = candidates
      .map(([other, otherMethod, otherPath]) => ({ other, how: otherPath === path ? 'any-method' : equivalence(otherPath, path), exact: otherMethod === method }))
      .filter((pair) => pair.how !== undefined);
    const best = pairs.filter((pair) => pair.exact).length > 0 ? pairs.filter((pair) => pair.exact) : pairs;
    if (best.length > 0) {
      for (const pair of best) used.add(pair.other);
      equivalent.push({ reference: key, code: best.map((pair) => pair.other), how: best[0].how });
      continue;
    }
    const shortened = candidates.find(([, , otherPath]) => segments(otherPath).some((part) => part !== '{}' && !isWildcard(part)) && path.endsWith(otherPath) && path !== otherPath);
    if (shortened !== undefined) {
      used.add(shortened[0]);
      incorrect.push({ reference: key, code: shortened[0] });
    }
    // A route with the wrong path is also a route the reader does not find.
    stillMissing.push(key);
  }
  const left = unexpected.filter((key) => !used.has(key));
  const confirmed = (key) => {
    const last = segments(split(key)[1]).filter((part) => part !== '{}' && !isWildcard(part)).at(-1);
    return last !== undefined && writtenIn(key, last.replaceAll('{}', ''));
  };
  return {
    exact: matched,
    equivalent,
    missing: stillMissing,
    incorrect,
    undocumented: left.filter(confirmed),
    unconfirmed: left.filter((key) => !confirmed(key)),
    unresolved,
    duplicate: listed - extracted,
  };
}
