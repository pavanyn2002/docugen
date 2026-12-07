import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';

/**
 * Shared plumbing for the readers that fill `ShapeRef.fields` for the Java /
 * Kotlin, Go, C#, PHP and Ruby endpoint readers.
 *
 * The endpoint readers name a request or response shape; a shape reader finds
 * the declaration that name refers to and reads its fields. The rules every
 * shape reader follows:
 *
 * - `fields` is set only when the declaration was found and read. A name that
 *   resolves to nothing, or to several declarations, keeps its name only:
 *   absent means "not read", never "has no fields".
 * - `fieldsComplete: false` when part of the declaration could not be read (a
 *   base class or embedded type outside the repository, a spread, a computed
 *   key). The listed fields are then a subset.
 * - A field's `shape` names another declaration only when that declaration
 *   was resolved. Shapes are not expanded recursively, so a cycle (`Node` with
 *   a `children: List<Node>` field) needs no special handling beyond the
 *   inheritance and embedding walks, which keep a visited set.
 * - Nothing here adds, removes or reorders an endpoint, a guard or a gap.
 */

/**
 * Which way a shape travels. `optional` means "may be absent from the
 * payload", which depends on the direction: a client may leave out of a
 * request any field the server does not require, while a server leaves out of
 * a response only what its serializer omits (`omitempty`, `@JsonInclude`,
 * `JsonIgnoreCondition.WhenWritingNull`, Laravel `when`).
 */
export type ShapeRole = 'request' | 'response';

/** The fields read for one shape: undefined when the declaration was not read. */
export interface ShapeFields {
  readonly fields: readonly ShapeField[];
  readonly complete: boolean;
}

/** `shape` with `fields` and `fieldsComplete` set from `read`; `shape` itself when nothing was read. */
export function withFields(shape: ShapeRef, read: ShapeFields | undefined): ShapeRef {
  if (read === undefined) return shape;
  return { ...shape, fields: read.fields, fieldsComplete: read.complete };
}

/**
 * Apply `fill` to every request and response shape of `entries`. An entry
 * whose shapes are unchanged is returned as is (same object), so ordering and
 * identity downstream do not change.
 */
export function fillEntryShapes(
  entries: readonly EndpointEntry[],
  fill: (shape: ShapeRef, entry: EndpointEntry, role: ShapeRole) => ShapeRef,
): EndpointEntry[] {
  return entries.map((entry) => {
    const request = entry.requestShape === undefined || entry.requestShape.fields !== undefined ? entry.requestShape : fill(entry.requestShape, entry, 'request');
    const response = entry.responseShape === undefined || entry.responseShape.fields !== undefined ? entry.responseShape : fill(entry.responseShape, entry, 'response');
    if (request === entry.requestShape && response === entry.responseShape) return entry;
    return {
      ...entry,
      ...(request === undefined ? {} : { requestShape: request }),
      ...(response === undefined ? {} : { responseShape: response }),
    };
  });
}

/** A memo keyed by string, so a shape used by many endpoints is read once. */
export function memo<T>(compute: (key: string) => T): (key: string) => T {
  const cache = new Map<string, T>();
  return (key) => {
    if (cache.has(key)) return cache.get(key) as T;
    const value = compute(key);
    cache.set(key, value);
    return value;
  };
}

/**
 * Merge inherited fields: base-class fields first, in declaration order, then
 * the type's own. A field redeclared lower down replaces the inherited one
 * (one property on the wire), keeping the inherited position.
 */
export function mergeInherited(inherited: readonly ShapeField[], own: readonly ShapeField[]): ShapeField[] {
  const out = [...inherited];
  for (const field of own) {
    const index = out.findIndex((item) => item.name === field.name);
    if (index === -1) out.push(field);
    else out[index] = field;
  }
  return out;
}

/** A field with only the flags that are true, so output stays small and stable. */
export function shapeField(input: {
  readonly name: string;
  readonly type: string;
  readonly optional?: boolean;
  readonly nullable?: boolean;
  readonly list?: boolean;
  readonly shape?: string;
}): ShapeField {
  return {
    name: input.name,
    type: input.type,
    ...(input.optional === true ? { optional: true } : {}),
    ...(input.nullable === true ? { nullable: true } : {}),
    ...(input.list === true ? { list: true } : {}),
    ...(input.shape === undefined ? {} : { shape: input.shape }),
  };
}

/** Split `A, B<C, D>, E` at top-level commas. */
export function splitTopLevel(text: string, separator = ','): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '<' || char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === '>' || char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part) => part !== '');
}

/** `Outer<A, B>` → `{ base: 'Outer', args: ['A', 'B'] }`; no type arguments → `args: []`. */
export function genericParts(type: string): { readonly base: string; readonly args: readonly string[] } {
  const text = type.trim();
  const open = text.indexOf('<');
  if (open === -1 || !text.endsWith('>')) return { base: text, args: [] };
  return { base: text.slice(0, open).trim(), args: splitTopLevel(text.slice(open + 1, -1)) };
}

/**
 * A read that also says which declarations its fields' `shape` names
 * resolved to: field `shape` name → the declaration (a reader's own handle).
 */
export interface NestedRead<T> extends ShapeFields {
  readonly nested: ReadonlyMap<string, T>;
}

/** A shape read for an endpoint, as the starting point of the nested walk. */
export interface NestedRoot<T> {
  readonly kind: string;
  readonly role: ShapeRole;
  readonly read: NestedRead<T>;
}

/** Nested declarations deeper than this are not read (a chain this long is almost always generated code). */
export const MAX_NESTED_DEPTH = 8;

/**
 * The declarations the fields of `roots` name, read with their fields, and
 * the ones their fields name in turn: what the snapshot's `shapes` section
 * needs so a change inside a nested type is seen. Each is read in the role of
 * the shape that refers to it, and named with the parent's kind and the
 * field's `shape` text, so the catalogue's `fieldShapeKey` links the two. A
 * visited set keyed by kind, role, name and declaration ends cycles; the walk
 * stops at {@link MAX_NESTED_DEPTH}. Sorted like the TypeScript resolver's
 * nested shapes (kind, name, file), each distinct reading once.
 */
export function collectNested<T>(
  roots: readonly NestedRoot<T>[],
  walk: {
    /** A stable identity for a declaration. */
    readonly id: (target: T) => string;
    readonly read: (target: T, role: ShapeRole) => NestedRead<T> | undefined;
    /** The reference the catalogue will see: same kind, name and source as the reader's endpoint shapes. */
    readonly ref: (name: string, kind: string, target: T) => ShapeRef;
  },
): ShapeRef[] {
  const out = new Map<string, ShapeRef>();
  const seen = new Set<string>();
  let level: { name: string; target: T; kind: string; role: ShapeRole }[] = [];
  const enqueue = (read: NestedRead<T>, kind: string, role: ShapeRole, into: typeof level): void => {
    for (const [name, target] of read.nested) {
      const key = `${kind}\u0000${role}\u0000${name}\u0000${walk.id(target)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      into.push({ name, target, kind, role });
    }
  };
  for (const root of roots) enqueue(root.read, root.kind, root.role, level);
  for (let depth = 1; depth <= MAX_NESTED_DEPTH && level.length > 0; depth += 1) {
    const next: typeof level = [];
    for (const item of level) {
      const read = walk.read(item.target, item.role);
      if (read === undefined) continue;
      const shape = withFields(walk.ref(item.name, item.kind, item.target), read);
      out.set(JSON.stringify(shape), shape);
      enqueue(read, item.kind, item.role, next);
    }
    level = next;
  }
  return sortShapes([...out.values()]);
}

/** Kind, name, then declaring file: the order `EndpointsResult.shapes` uses. */
export function sortShapes(shapes: readonly ShapeRef[]): ShapeRef[] {
  return [...shapes].sort(
    (a, b) =>
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.name, b.name) ||
      compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
      compareStrings(JSON.stringify(a), JSON.stringify(b)),
  );
}

/** Several readers' or applications' shapes as one list: each distinct reading once, sorted by {@link sortShapes}. */
export function mergeShapes(...lists: readonly (readonly ShapeRef[] | undefined)[]): ShapeRef[] {
  const out = new Map<string, ShapeRef>();
  for (const shape of lists.flatMap((list) => list ?? [])) out.set(JSON.stringify(shape), shape);
  return sortShapes([...out.values()]);
}
