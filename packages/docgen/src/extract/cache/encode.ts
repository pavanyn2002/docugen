/**
 * Store an extractor result as JSON only when it can be given back exactly.
 *
 * A cached run must produce byte-identical files to an uncached one, and
 * renderers may tell `{ a: undefined }` from `{}` (`'a' in entry`) or rely on
 * two entries sharing one `source` object. So an `undefined` property or array
 * slot is kept with a marker string, and an object reached more than once is
 * stored once and referenced, so decoding rebuilds the same sharing. Any value
 * JSON would still alter (a Map or Set, a class instance, a Date, -0, NaN,
 * Infinity, a sparse array, a cycle, a getter, a string that looks like a
 * marker) makes the result uncacheable: the caller then recomputes it on
 * every run, as before.
 */

const MARK = '\u0000docgen:';
const UNDEFINED = `${MARK}undefined`;
const REF = `${MARK}ref:`;

interface Encoded {
  /** The value, with shared objects replaced by `REF<n>`. */
  readonly v: unknown;
  /** Shared objects, each encoded the same way; referenced by index. */
  readonly s: readonly unknown[];
}

class Unfaithful extends Error {}

/** JSON text for `value`, or undefined when the value cannot round-trip exactly. */
export function encodeFaithfully(value: unknown): string | undefined {
  try {
    const counts = new Map<object, number>();
    countReferences(value, counts, new Set());
    const shared = new Map<object, number>();
    for (const [object, count] of counts) if (count > 1) shared.set(object, shared.size);
    const table: unknown[] = new Array<unknown>(shared.size);
    for (const [object, index] of shared) table[index] = prepareObject(object, shared);
    const encoded: Encoded = { v: prepare(value, shared), s: table };
    return JSON.stringify(encoded);
  } catch (error) {
    if (error instanceof Unfaithful) return undefined;
    throw error;
  }
}

/** The inverse of {@link encodeFaithfully}. Throws on malformed text; callers treat that as a miss. */
export function decodeFaithfully(text: string): unknown {
  const encoded = JSON.parse(text) as Encoded;
  if (encoded === null || typeof encoded !== 'object' || !Array.isArray(encoded.s)) throw new Error('malformed encoded value');
  const built = new Map<number, unknown>();
  const resolve = (index: number): unknown => {
    if (built.has(index)) return built.get(index);
    if (!Number.isInteger(index) || index < 0 || index >= encoded.s.length) throw new Error('dangling reference');
    // Shared objects form no cycles (encoding refuses them), so building depth-first terminates.
    const value = restore(encoded.s[index], resolve);
    built.set(index, value);
    return value;
  };
  return restore(encoded.v, resolve);
}

function countReferences(value: unknown, counts: Map<object, number>, ancestors: Set<object>): void {
  if (value === null || typeof value !== 'object') return;
  if (ancestors.has(value)) throw new Unfaithful('cycle');
  const seen = counts.get(value) ?? 0;
  counts.set(value, seen + 1);
  if (seen > 0) return;
  ancestors.add(value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) countReferences(item, counts, ancestors);
  ancestors.delete(value);
}

function prepare(value: unknown, shared: ReadonlyMap<object, number>): unknown {
  if (value === undefined) return UNDEFINED;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.startsWith(MARK)) throw new Unfaithful('marker-like string');
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) throw new Unfaithful('number');
    return value;
  }
  if (typeof value !== 'object') throw new Unfaithful(typeof value);
  const index = shared.get(value);
  return index === undefined ? prepareObject(value, shared) : `${REF}${index}`;
}

function prepareObject(value: object, shared: ReadonlyMap<object, number>): unknown {
  if (Array.isArray(value)) {
    if (Object.keys(value).length !== value.length) throw new Unfaithful('array with holes or extra keys');
    return value.map((item) => prepare(item, shared));
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Unfaithful('class instance');
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Unfaithful('symbol key');
  const out: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || descriptor.enumerable !== true || descriptor.get !== undefined) {
      throw new Unfaithful('hidden or accessor property');
    }
    // `__proto__` would become a prototype assignment on decode.
    if (key === '__proto__') throw new Unfaithful('__proto__ key');
    out[key] = prepare(descriptor.value, shared);
  }
  return out;
}

function restore(value: unknown, resolve: (index: number) => unknown): unknown {
  if (typeof value === 'string') {
    if (value === UNDEFINED) return undefined;
    if (value.startsWith(REF)) return resolve(Number(value.slice(REF.length)));
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => restore(item, resolve));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = restore(item, resolve);
    return out;
  }
  return value;
}
