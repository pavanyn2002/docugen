import type { EndpointEntry, ShapeRef } from '../types/entries.js';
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
 * Catalogue the request and response shapes of `entries`, plus `extra`
 * (shapes only referenced from other shapes' fields, which readers list on
 * `EndpointsResult.shapes`).
 */
export function catalogShapes(entries: readonly EndpointEntry[], extra: readonly ShapeRef[] = []): ShapeCatalog {
  const byIdentity = new Map<string, ShapeRef>();
  const add = (shape: ShapeRef | undefined): void => {
    if (shape === undefined) return;
    const id = identity(shape);
    const known = byIdentity.get(id);
    byIdentity.set(id, known === undefined ? shape : better(known, shape));
  };
  for (const entry of entries) {
    add(entry.requestShape);
    add(entry.responseShape);
  }
  for (const shape of extra) add(shape);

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
