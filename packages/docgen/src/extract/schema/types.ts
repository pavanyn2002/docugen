import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaReference, SchemaRelation } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';

/**
 * A schema source. Each ORM, DSL, or migration format is one provider.
 *
 * Providers are independent and additive: a repo using Prisma for one service
 * and raw SQL migrations for another yields both. A provider that finds nothing
 * returns empty — absence is not an error (SPEC rule 6).
 */
export interface SchemaProvider {
  readonly id: string;
  readonly name: string;
  run(context: SchemaProviderContext): Promise<SchemaProviderResult>;
}

export interface SchemaProviderContext {
  readonly root: string;
  readonly exclude: readonly string[];
}

export interface SchemaProviderResult {
  readonly entries: readonly SchemaEntry[];
  readonly gaps: readonly Gap[];
}

export const EMPTY_RESULT: SchemaProviderResult = Object.freeze({ entries: [], gaps: [] });

/**
 * A relation carrying what its reader knows about the key behind it, while a
 * table is being assembled. Kept on the relation so that inheritance, column
 * renames and folded migrations move both together.
 */
export interface KeyedRelation extends SchemaRelation {
  readonly key?: Omit<SchemaReference, 'field' | 'target'> & { readonly target?: string };
}

/** Follow a column rename in a relation: its field, and any key it is one column of. */
export function renameRelationColumn(relation: KeyedRelation, from: string, to: string): KeyedRelation {
  const { key } = relation;
  const columns = key?.columns?.map((column) => (column === from ? to : column));
  return {
    ...relation,
    ...(relation.field === from ? { field: to } : {}),
    ...(key === undefined || columns === undefined ? {} : { key: { ...key, columns } }),
  };
}

/** Split keyed relations into the entry's `relations` and `references`, sorted by field. */
export function relationsOf(relations: readonly KeyedRelation[]): Pick<SchemaEntry, 'relations' | 'references'> {
  const sorted = [...relations].sort((a, b) => compareStrings(a.field, b.field));
  const references = sorted.flatMap(({ field, targetModel, key }): SchemaReference[] =>
    key === undefined ? [] : [{ field, target: targetModel, ...key }],
  );
  return {
    relations: sorted.map(({ key: _key, ...relation }) => relation),
    ...(references.length === 0 ? {} : { references }),
  };
}
