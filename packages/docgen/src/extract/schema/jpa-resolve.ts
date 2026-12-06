import type { SchemaRelation } from '../../types/entries.js';
import { snakeCase } from './jpa-scan.js';
import type { JpaColumn, JpaEmbedded, JpaImplicitJoin, JpaJoinTable, JpaType } from './jpa-scan.js';

/**
 * What a JPA class contributes once the classes around it are known: the
 * columns of its mapped superclasses, the flattened columns of its
 * embeddables, and the keys other tables refer to it by.
 */

export type JpaIndex = ReadonlyMap<string, JpaType>;

export interface Resolved {
  readonly fields: readonly JpaColumn[];
  readonly relations: readonly SchemaRelation[];
  readonly embedded: readonly JpaEmbedded[];
  readonly elementCollections: readonly string[];
  readonly joinTables: readonly JpaJoinTable[];
  readonly implicitJoins: readonly JpaImplicitJoin[];
  /** The nearest ancestor that is itself an entity, when there is one. */
  readonly parentEntity?: JpaType;
  /** A superclass named in the source that is not a JPA type in this repository. */
  readonly unresolvedSuperclass?: string;
}

/** A type's own members plus everything its mapped superclasses contribute. */
export function resolve(type: JpaType, byName: JpaIndex): Resolved {
  let fields = type.fields;
  let relations = type.relations;
  let embedded = type.embedded;
  let elementCollections = type.elementCollections;
  let joinTables = type.joinTables;
  let implicitJoins = type.implicitJoins;
  const result = (extra: Partial<Resolved>): Resolved => ({
    fields,
    relations,
    embedded,
    elementCollections,
    joinTables,
    implicitJoins,
    ...extra,
  });

  const seen = new Set<string>([type.name]);
  let current = type.superclass;
  while (current !== undefined) {
    // A cycle cannot compile, but a same-named class in another package can
    // make one appear by simple name.
    if (seen.has(current)) break;
    seen.add(current);

    const ancestor = byName.get(current);
    if (ancestor === undefined || ancestor.role === 'embeddable' || ancestor.role === 'room-entity') {
      // An embeddable may extend a plain class; only an entity's unknown base is worth reporting.
      return result(type.role === 'embeddable' ? {} : { unresolvedSuperclass: current });
    }
    if (ancestor.role === 'entity') return result({ parentEntity: ancestor });

    // The subclass wins on a clash: that is what @AttributeOverride and a
    // redeclared field both mean in practice.
    fields = mergeFields(ancestor.fields, fields);
    relations = [...ancestor.relations, ...relations];
    embedded = [...ancestor.embedded, ...embedded];
    elementCollections = [...ancestor.elementCollections, ...elementCollections];
    joinTables = [...ancestor.joinTables, ...joinTables];
    implicitJoins = [...ancestor.implicitJoins, ...implicitJoins];
    current = ancestor.superclass;
  }
  return result({});
}

export function mergeFields<T extends { readonly name: string }>(inherited: readonly T[], own: readonly T[]): readonly T[] {
  const ownNames = new Set(own.map((field) => field.name));
  return [...inherited.filter((field) => !ownNames.has(field.name)), ...own];
}

/** The root entity of a hierarchy and the strategy it declares. JPA's default is single-table. */
export function hierarchyRoot(parent: JpaType, byName: JpaIndex): { readonly root: JpaType; readonly strategy: string } {
  const seen = new Set<string>();
  let current: JpaType | undefined = parent;
  let root = parent;
  let strategy: string | undefined;
  while (current !== undefined && !seen.has(current.name)) {
    seen.add(current.name);
    if (current.role === 'entity') {
      root = current;
      // Walking upwards, so the last one seen is the root's: the one JPA reads.
      if (current.inheritance !== undefined) strategy = current.inheritance;
    }
    current = current.superclass === undefined ? undefined : byName.get(current.superclass);
  }
  return { root, strategy: strategy ?? 'SINGLE_TABLE' };
}

export interface Expanded {
  readonly fields: readonly JpaColumn[];
  readonly relations: readonly SchemaRelation[];
  /** Embedded values whose class is not an @Embeddable in this repository. */
  readonly unexpanded: readonly string[];
}

/**
 * The columns of the embedded values, flattened into the owning table. A
 * column keeps the embeddable's own name for it unless the owner overrides it
 * with `@AttributeOverride`; the values of an `@EmbeddedId` are the key.
 */
export function expandEmbedded(embedded: readonly JpaEmbedded[], byName: JpaIndex, depth = 0): Expanded {
  const fields: JpaColumn[] = [];
  const relations: SchemaRelation[] = [];
  const unexpanded: string[] = [];
  for (const value of embedded) {
    const embeddable = byName.get(value.type);
    if (embeddable === undefined || embeddable.role !== 'embeddable' || depth > 4) {
      unexpanded.push(value.field);
      continue;
    }
    const inner = resolve(embeddable, byName);
    const nested = expandEmbedded(inner.embedded, byName, depth + 1);
    unexpanded.push(...nested.unexpanded.map((name) => `${value.field}.${name}`));
    for (const column of [...inner.fields, ...nested.fields]) {
      const attribute = attributeOf(embeddable, column, byName);
      const override = attribute === undefined ? undefined : value.overrides.get(attribute);
      fields.push({
        ...column,
        ...(override === undefined ? {} : { name: override, derived: false }),
        ...(value.isId ? { isPrimaryKey: true, nullable: false } : {}),
      });
    }
    relations.push(...inner.relations);
  }
  return { fields, relations, unexpanded };
}

/** The Java attribute a column came from, for matching `@AttributeOverride(name = ...)`. */
function attributeOf(embeddable: JpaType, column: JpaColumn, byName: JpaIndex): string | undefined {
  const attributes = embeddable.attributes ?? [];
  const match = attributes.find((candidate) => candidate.column === column.name);
  if (match !== undefined) return match.attribute;
  const parent = embeddable.superclass === undefined ? undefined : byName.get(embeddable.superclass);
  return parent === undefined || parent === embeddable ? undefined : attributeOf(parent, column, byName);
}

/**
 * The primary-key columns of an entity: its own `@Id` fields, an `@EmbeddedId`'s
 * columns, or, for a subclass, its hierarchy root's key.
 */
export function keyColumns(entity: JpaType, byName: JpaIndex, seen: ReadonlySet<string> = new Set()): readonly JpaColumn[] {
  if (seen.has(entity.name)) return [];
  const resolved = resolve(entity, byName);
  if (resolved.parentEntity !== undefined) {
    return keyColumns(hierarchyRoot(resolved.parentEntity, byName).root, byName, new Set([...seen, entity.name]));
  }
  const own = resolved.fields.filter((column) => column.isPrimaryKey === true);
  const embedded = expandEmbedded(resolved.embedded.filter((value) => value.isId), byName).fields;
  return [...own, ...embedded];
}

/** `<field>_<key column>`, as JPA names an unnamed join column, in Spring Boot's snake_case. */
export function implicitJoinColumn(field: string, keyColumn: string): string {
  return snakeCase(`${field}_${keyColumn}`);
}
