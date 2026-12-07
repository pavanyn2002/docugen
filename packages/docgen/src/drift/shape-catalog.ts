import type { EndpointEntry, ShapeField, ShapeRef } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';

/**
 * Every distinct request and response shape of a set of endpoints, with a
 * stable key, shared by the snapshot (`shapes` section) and api.md (the
 * "Request and response shapes" section) so both name a shape the same way.
 *
 * A shape is identified by its kind, name and declaring file. Its key is
 * `kind:name`, and gets ` @ <file>` only when two shapes share `kind:name`
 * (two `CreateDto` classes in different modules). File paths are left out
 * otherwise for the same reason endpoints leave out their application scope:
 * moving a DTO file must not read as one shape removed and another added.
 */
export interface CatalogedShape {
  readonly key: string;
  readonly shape: ShapeRef;
}

export interface ShapeCatalog {
  /** Every shape, sorted by key. */
  readonly shapes: readonly CatalogedShape[];
  /** Key of a shape reference taken from an endpoint or from the catalogue input. */
  keyOf(shape: ShapeRef): string | undefined;
  /**
   * Key of the shape a field of `parent` refers to by name: the one shape of
   * that name of the same kind, preferring the parent's own file. Undefined
   * when no such shape is catalogued or the name is ambiguous.
   */
  fieldShapeKey(parent: ShapeRef, name: string): string | undefined;
}

const identity = (shape: ShapeRef): string => `${shape.kind}\u0000${shape.name}\u0000${shape.source?.file ?? ''}`;

/**
 * Of two references to the same declaration, the one that says more: with
 * fields over without, complete over incomplete, then more fields. Ties are
 * broken on the serialised value so the choice never depends on input order.
 */
function better(a: ShapeRef, b: ShapeRef): ShapeRef {
  const rank = (shape: ShapeRef): number[] => [
    shape.fields === undefined ? 0 : 1,
    shape.fieldsComplete === true ? 1 : 0,
    shape.fields?.length ?? 0,
  ];
  const ra = rank(a);
  const rb = rank(b);
  for (let index = 0; index < ra.length; index += 1) {
    if ((ra[index] as number) !== (rb[index] as number)) return (ra[index] as number) > (rb[index] as number) ? a : b;
  }
  return compareStrings(JSON.stringify(a), JSON.stringify(b)) <= 0 ? a : b;
}

/**
 * Two readings of the same declaration, both with fields. Some readers read a
 * shape once per direction, because "may be absent" depends on it (a Go field
 * a request may leave out is always written to a response, unless
 * `omitempty`). The snapshot keeps one entry per declaration, so the readings
 * are joined in a way that stays true of both: a field is optional when it may
 * be absent either way, nullable when it may be null either way, and optional
 * when only one reading lists it. The result is complete only when both are.
 * Identical readings (TypeScript, Python) come back unchanged.
 */
function merged(a: ShapeRef, b: ShapeRef): ShapeRef {
  const base = better(a, b);
  const other = base === a ? b : a;
  if (JSON.stringify(base.fields) === JSON.stringify(other.fields) && base.fieldsComplete === other.fieldsComplete) return base;
  const otherByName = new Map((other.fields ?? []).map((field) => [field.name, field]));
  const baseNames = new Set((base.fields ?? []).map((field) => field.name));
  const join = (field: ShapeField, peer: ShapeField | undefined): ShapeField => {
    const optional = peer === undefined || field.optional === true || peer.optional === true;
    const nullable = field.nullable === true || peer?.nullable === true;
    const { optional: _optional, nullable: _nullable, ...rest } = field;
    return { ...rest, ...(optional ? { optional: true } : {}), ...(nullable ? { nullable: true } : {}) };
  };
  const fields = [
    ...(base.fields ?? []).map((field) => join(field, otherByName.get(field.name))),
    ...(other.fields ?? []).filter((field) => !baseNames.has(field.name)).map((field) => join(field, undefined)),
  ];
  return { ...base, fields, fieldsComplete: base.fieldsComplete === true && other.fieldsComplete === true };
}

/**
 * Catalogue the request and response shapes of `entries`, plus `extra`
 * (shapes only referenced from other shapes' fields, which readers list on
 * `EndpointsResult.shapes`).
 */
export function catalogShapes(entries: readonly EndpointEntry[], extra: readonly ShapeRef[] = []): ShapeCatalog {
  // Every distinct reading of each declaration, joined once in a fixed order
  // so the result never depends on the order endpoints were read in.
  const readings = new Map<string, Map<string, ShapeRef>>();
  const add = (shape: ShapeRef | undefined): void => {
    if (shape === undefined) return;
    const id = identity(shape);
    const known = readings.get(id) ?? new Map<string, ShapeRef>();
    known.set(JSON.stringify(shape), shape);
    readings.set(id, known);
  };
  for (const entry of entries) {
    add(entry.requestShape);
    add(entry.responseShape);
  }
  for (const shape of extra) add(shape);
  const byIdentity = new Map<string, ShapeRef>();
  for (const [id, known] of readings) {
    const sorted = [...known.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([, shape]) => shape);
    const read = sorted.filter((shape) => shape.fields !== undefined);
    byIdentity.set(id, read.length > 0 ? read.reduce(merged) : sorted.reduce(better));
  }

  const byName = new Map<string, ShapeRef[]>();
  for (const shape of byIdentity.values()) {
    const plain = `${shape.kind}:${shape.name}`;
    byName.set(plain, [...(byName.get(plain) ?? []), shape]);
  }
  const keyById = new Map<string, string>();
  const shapes: CatalogedShape[] = [];
  for (const [plain, group] of byName) {
    for (const shape of group) {
      const key = group.length === 1 ? plain : `${plain} @ ${shape.source?.file ?? '?'}`;
      keyById.set(identity(shape), key);
      shapes.push({ key, shape });
    }
  }
  shapes.sort((a, b) => compareStrings(a.key, b.key));

  const sameName = new Map<string, CatalogedShape[]>();
  for (const item of shapes) sameName.set(item.shape.name, [...(sameName.get(item.shape.name) ?? []), item]);

  return {
    shapes,
    keyOf: (shape) => keyById.get(identity(shape)),
    fieldShapeKey: (parent, name) => {
      const candidates = (sameName.get(name) ?? []).filter((item) => item.shape.kind === parent.kind);
      if (candidates.length === 1) return candidates[0]?.key;
      const local = candidates.filter((item) => item.shape.source?.file === parent.source?.file);
      return local.length === 1 ? local[0]?.key : undefined;
    },
  };
}
