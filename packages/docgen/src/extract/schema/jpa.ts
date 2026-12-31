import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { loadJvmGrammars } from '../jvm-tree.js';
import type { JvmFile } from '../jvm-tree.js';
import { JVM_TEST_GLOBS } from '../test-sources.js';
import { jpaTypesOf, readJpaFile, snakeCase } from './jpa-scan.js';
import type { JpaColumn, JpaJoinTable, JpaType } from './jpa-scan.js';
import { expandEmbedded, hierarchyRoot, implicitJoinColumn, keyColumns, mergeFields, resolve } from './jpa-resolve.js';
import type { JpaIndex } from './jpa-resolve.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

export { scanJpaTypes } from './jpa-scan.js';
export type { JpaType } from './jpa-scan.js';

/**
 * JPA / Hibernate entities, from the Java and Kotlin syntax trees.
 *
 * An entity is the most regular class in a Spring codebase: a handful of
 * annotations and one field per column. What cannot be done per file is
 * everything a table inherits or borrows: a `@MappedSuperclass` holds the
 * common `id`, an `@Embeddable` holds a group of columns, single-table
 * inheritance folds subclasses into their root's table, and an unnamed join
 * column is named after the key of the entity it points at. Classes are
 * therefore read first and resolved together.
 *
 * Names the code does not state follow Spring Boot's default naming
 * (snake_case physical names, `SpringImplicitNamingStrategy`); every such
 * name is reported once in a gap, and a naming strategy configured in
 * `application.properties` / `.yml` is reported too.
 */
export const jpaProvider: SchemaProvider = {
  id: 'jpa',
  name: 'JPA entities',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/*.java', '**/*.kt'], {
        cwd: context.root,
        ignore: [...context.exclude, ...JVM_TEST_GLOBS],
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort(compareStrings);
    if (files.length === 0) return EMPTY_RESULT;

    const candidates = new Map<string, string>();
    for (const relative of files) {
      const contents = await readText(context.root, relative);
      if (contents === undefined) continue;
      if (!/@(?:[\w.]+\.)?(?:Entity|MappedSuperclass|Embeddable)\b/.test(contents)) continue;
      candidates.set(relative, contents);
    }
    if (candidates.size === 0) return EMPTY_RESULT;

    await loadJvmGrammars();
    const parsed: JvmFile[] = [...candidates].map(([relative, contents]) => readJpaFile(relative, contents));
    let types = parsed.flatMap((file) => jpaTypesOf(file));

    // A name given as `Tables.USERS` usually lives in another file. The rest of
    // the repository is only read when some name actually needs it.
    if (types.some((type) => type.unresolvedNames.length > 0)) {
      const shared = sharedConstants();
      for (const file of parsed) shared.add(file.constants);
      for (const relative of files) {
        if (candidates.has(relative)) continue;
        const contents = await readText(context.root, relative);
        if (contents === undefined || !/\bstatic\s+final\s+String\b|\bconst\s+val\b|\binterface\b/.test(contents)) continue;
        shared.add(readJpaFile(relative, contents).constants);
      }
      const constants = shared.result();
      types = parsed.flatMap((file) => jpaTypesOf(file, constants));
    }

    const syntaxGaps = parsed.flatMap((file) => (file.syntaxGap === undefined ? [] : [file.syntaxGap]));
    const strategyGap = await namingStrategyGap(context);
    const result = buildJpaSchema(types);
    const gaps = [...result.gaps, ...syntaxGaps, ...(strategyGap !== undefined && result.entries.length > 0 ? [strategyGap] : [])];
    return result.entries.length === 0 && gaps.length === 0 ? EMPTY_RESULT : { entries: result.entries, gaps };
  },
};

async function readText(root: string, relative: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(root, relative), 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Constants visible from other files: only the `Class.NAME` form is shared,
 * and a name declared twice with different values is dropped as ambiguous.
 */
function sharedConstants(): { add(constants: ReadonlyMap<string, string>): void; result(): Map<string, string> } {
  const shared = new Map<string, string>();
  const ambiguous = new Set<string>();
  return {
    add(constants) {
      for (const [name, value] of constants) {
        if (!name.includes('.')) continue;
        if (shared.has(name) && shared.get(name) !== value) ambiguous.add(name);
        shared.set(name, value);
      }
    },
    result() {
      const resolved = new Map(shared);
      for (const name of ambiguous) resolved.delete(name);
      return resolved;
    },
  };
}

const DEFAULT_STRATEGIES = /CamelCaseToUnderscoresNamingStrategy|SpringPhysicalNamingStrategy|SpringImplicitNamingStrategy/;

/** A Hibernate naming strategy set in Spring configuration changes every derived name. */
async function namingStrategyGap(context: SchemaProviderContext): Promise<Gap | undefined> {
  const configs = (
    await fg(['**/application*.properties', '**/application*.yml', '**/application*.yaml'], {
      cwd: context.root,
      ignore: [...context.exclude, ...JVM_TEST_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);
  for (const relative of configs) {
    const text = await readText(context.root, relative);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    const index = lines.findIndex((line) => /(?:physical|implicit)[-_]strategy\s*[:=]/.test(line) && !line.trimStart().startsWith('#'));
    if (index === -1) continue;
    const value = (lines[index] as string).replace(/^[^:=]*[:=]\s*/, '').trim();
    if (DEFAULT_STRATEGIES.test(value)) continue;
    return {
      extractor: 'schema',
      kind: 'jpa-naming-strategy-configured',
      message:
        `${relative} configures the Hibernate naming strategy '${value}'. Table, column and join-table names ` +
        "that the entities do not state were derived with Spring Boot's default snake_case naming and may " +
        'differ from the names this strategy produces.',
      source: { file: relative, line: index + 1 },
    };
  }
  return undefined;
}

export interface JpaParse {
  readonly entries: readonly SchemaEntry[];
  readonly gaps: readonly Gap[];
}

/** A table under construction: an entity's own table, before single-table subclasses are folded in. */
interface Draft {
  readonly entity: JpaType;
  readonly tableName: string;
  fields: readonly JpaColumn[];
  relations: readonly KeyedRelation[];
}

/**
 * Mapped superclasses that come from a library rather than the repository,
 * with the columns the library declares. Quarkus' `PanacheEntity` holds the
 * generated `Long id` key of every entity built on it; `PanacheEntityBase`
 * holds nothing. Used only when the repository declares no class of that name.
 */
const LIBRARY_SUPERCLASSES: readonly JpaType[] = [
  { name: 'PanacheEntity', fields: [{ name: 'id', type: 'Long', nullable: false, isPrimaryKey: true }], attributes: [{ attribute: 'id', column: 'id' }] },
  { name: 'PanacheEntityBase', fields: [] },
].map((library) => ({
  file: '',
  line: 0,
  role: 'mapped-superclass' as const,
  unresolvedNames: [],
  indexes: [],
  relations: [],
  embedded: [],
  elementCollections: [],
  joinTables: [],
  implicitJoins: [],
  inverseSides: [],
  foreignColumns: [],
  ...library,
}));

/** Entities with one simple name can live in several modules; each keeps its own table. */
const keyOf = (type: JpaType): string => `${type.file}:${type.line}`;
const bySource = (a: JpaType, b: JpaType): number => compareStrings(a.file, b.file) || a.line - b.line;

/** Turn scanned classes into tables, resolving what each inherits, embeds and refers to. */
export function buildJpaSchema(types: readonly JpaType[]): JpaParse {
  // Simple names are all the source gives us. Two classes sharing one is rare
  // inside a single persistence unit; the first by path is used, deterministically.
  const byName = new Map<string, JpaType>();
  for (const type of [...types].sort(bySource)) if (!byName.has(type.name)) byName.set(type.name, type);
  for (const library of LIBRARY_SUPERCLASSES) {
    if (!byName.has(library.name) && types.some((type) => type.superclass === library.name)) byName.set(library.name, library);
  }

  const gaps: Gap[] = [];
  const derivedTables: string[] = [];
  const derivedColumns = new Set<string>();
  const unresolvedJoins = new Set<string>();

  // Foreign keys declared from the other side. Typed as the owning class, the
  // same way an explicit @ManyToOne join column is.
  const inbound = new Map<string, JpaColumn[]>();
  for (const type of types) {
    for (const foreign of type.foreignColumns) {
      const bucket = inbound.get(foreign.targetModel) ?? [];
      bucket.push({ name: foreign.column, type: type.name, nullable: true });
      inbound.set(foreign.targetModel, bucket);
    }
  }

  for (const type of [...types].sort(bySource)) reportTypeGaps(type, gaps);

  const entities = types.filter((type) => type.role === 'entity').sort(bySource);
  const tableOf = (entity: JpaType): string => entity.tableName ?? snakeCase(entity.entityName ?? entity.name);
  const drafts = new Map<string, Draft>();
  const joinTables: { owner: JpaType; ownerTable: string; joinTable: JpaJoinTable }[] = [];
  const singleTableChildren = new Map<string, Draft[]>();

  for (const entity of entities) {
    const source = { file: entity.file, line: entity.line };
    const resolved = resolve(entity, byName);
    if (resolved.unresolvedSuperclass !== undefined) {
      gaps.push({
        extractor: 'schema',
        kind: 'jpa-superclass-unresolved',
        message:
          `'${entity.name}' extends '${resolved.unresolvedSuperclass}', which is not a @MappedSuperclass ` +
          'or @Entity found in this repository. Any columns it contributes are not listed.',
        source,
      });
    }

    const expanded = expandEmbedded(resolved.embedded, byName);
    if (expanded.unexpanded.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'jpa-embedded-not-expanded',
        message:
          `'${entity.name}' embeds ${[...expanded.unexpanded].sort(compareStrings).join(', ')}, whose class is not an ` +
          '@Embeddable found in this repository. The columns of that @Embedded or @EmbeddedId value are part of ' +
          'this table but are not listed.',
        source,
      });
    }
    if (resolved.elementCollections.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'jpa-element-collection-not-expanded',
        message:
          `'${entity.name}' declares @ElementCollection ${[...resolved.elementCollections].sort(compareStrings).join(', ')}. ` +
          'Each is stored in its own collection table, which is not listed.',
        source,
      });
    }

    let fields: readonly JpaColumn[] = [...resolved.fields, ...expanded.fields];
    let relations: readonly KeyedRelation[] = [...resolved.relations, ...expanded.relations];
    const implicitColumns = new Map<string, string>();

    // Unnamed join columns, named after the key of the entity they point at.
    for (const join of resolved.implicitJoins) {
      const target = byName.get(join.target);
      const keys = target?.role === 'entity' ? keyColumns(target, byName) : [];
      if (keys.length !== 1) {
        unresolvedJoins.add(`${entity.name}.${join.field}`);
        continue;
      }
      const name = implicitJoinColumn(join.field, (keys[0] as JpaColumn).name);
      fields = [...fields, {
        name,
        type: join.type,
        nullable: !join.required,
        ...(join.isPrimaryKey ? { isPrimaryKey: true } : {}),
        ...(join.isUnique ? { isUnique: true } : {}),
        derived: true,
      }];
      implicitColumns.set(join.field, name);
    }
    const storedIn = resolved.parentEntity === undefined ? undefined : hierarchyRoot(resolved.parentEntity, byName);
    const ownerTable = tableOf(storedIn?.strategy === 'SINGLE_TABLE' ? storedIn.root : entity);
    relations = relations.map((relation) => {
      const column = implicitColumns.get(relation.field);
      const joinTable = resolved.joinTables.find((candidate) => candidate.field === relation.field);
      if (relation.key === undefined) return relation;
      if (joinTable !== undefined && relation.key.keySide === 'join-table') {
        return { ...relation, key: { ...relation.key, through: joinTableName(joinTable, ownerTable) } };
      }
      if (column === undefined || relation.key.ownsUnnamedKey !== true) return relation;
      const { ownsUnnamedKey: _unnamed, ...key } = relation.key;
      return { ...relation, key: { ...key, columns: [column] } };
    });

    if (fields.length === 0 && relations.length === 0 && resolved.embedded.length === 0 && resolved.parentEntity === undefined) {
      gaps.push({
        extractor: 'schema',
        kind: 'jpa-entity-fields-not-read',
        message: `'${entity.name}' is an @Entity but no persistent field could be read from it, so its table is not listed.`,
        source,
      });
      continue;
    }

    if (resolved.parentEntity !== undefined) {
      const { root, strategy } = hierarchyRoot(resolved.parentEntity, byName);
      if (strategy === 'SINGLE_TABLE') {
        // Stored in the root's table. A subclass column must allow NULL there:
        // the rows of every other class in the hierarchy leave it empty.
        const child: Draft = {
          entity,
          tableName: tableOf(root),
          fields: fields.map(({ isPrimaryKey: _key, ...column }) => ({ ...column, nullable: true })),
          // For the same reason the class's own "required" does not hold for the table.
          relations: relations.map(({ key, ...relation }) => {
            if (key === undefined) return relation;
            const { optional: _optional, ...rest } = key;
            return { ...relation, key: rest };
          }),
        };
        singleTableChildren.set(keyOf(root), [...(singleTableChildren.get(keyOf(root)) ?? []), child]);
        for (const joinTable of resolved.joinTables) joinTables.push({ owner: entity, ownerTable: tableOf(root), joinTable });
        continue;
      }
      if (strategy === 'TABLE_PER_CLASS') {
        const inherited = resolve(resolved.parentEntity, byName);
        const inheritedEmbedded = expandEmbedded(inherited.embedded, byName).fields;
        fields = mergeFields([...inherited.fields, ...inheritedEmbedded], fields);
        relations = [...inherited.relations, ...relations];
      } else {
        // JOINED: the subclass table's key is also a foreign key to the parent's.
        const keys = keyColumns(root, byName);
        if (keys.length === 1) {
          const key = keys[0] as JpaColumn;
          const name = entity.primaryKeyJoinColumn ?? key.name;
          fields = mergeFields([{ name, type: key.type, nullable: false, isPrimaryKey: true }], fields);
          relations = [...relations, { field: name, targetModel: resolved.parentEntity.name, cardinality: 'one-to-one' }];
        } else {
          gaps.push({
            extractor: 'schema',
            kind: 'jpa-joined-key-not-listed',
            message:
              `'${entity.name}' is a joined subclass of '${resolved.parentEntity.name}'. Its table also ` +
              "holds a key column referencing the parent's primary key, which is not listed because that key could not be read.",
            source,
          });
        }
      }
    }

    // The entity's own declaration of a column wins over one implied from afar.
    fields = mergeFields(inbound.get(entity.name) ?? [], fields);
    const tableName = tableOf(entity);
    // An entity whose declared name could not be resolved is reported on its
    // own; listing it here would claim it declares no @Table name at all.
    if (entity.tableName === undefined && entity.tableNameUnresolved !== true) derivedTables.push(tableName);
    drafts.set(keyOf(entity), { entity, tableName, fields, relations });
    for (const joinTable of resolved.joinTables) joinTables.push({ owner: entity, ownerTable: tableName, joinTable });
  }

  // Fold single-table subclasses into their root's table, with its discriminator.
  for (const [rootKey, children] of singleTableChildren) {
    const draft = drafts.get(rootKey);
    if (draft === undefined) continue;
    let fields = draft.fields;
    for (const child of [...children].sort((a, b) => bySource(a.entity, b.entity))) {
      fields = [...fields, ...child.fields.filter((column) => !fields.some((existing) => existing.name === column.name))];
      draft.relations = [...draft.relations, ...child.relations];
    }
    const discriminator = draft.entity.discriminatorColumn;
    if (!fields.some((column) => column.name === (discriminator ?? 'dtype'))) {
      fields = [...fields, { name: discriminator ?? 'dtype', type: 'String', nullable: false, ...(discriminator === undefined ? { derived: true } : {}) }];
    }
    draft.fields = fields;
  }

  const entries: SchemaEntry[] = [...drafts.values()].map((draft) => {
    for (const column of draft.fields) if (column.derived === true) derivedColumns.add(`${draft.tableName}.${column.name}`);
    return entryOf(draft.tableName, draft.entity.name, { file: draft.entity.file, line: draft.entity.line }, draft.fields, draft.entity.indexes, draft.relations);
  });

  entries.push(...joinTableEntries(joinTables, byName, gaps, derivedColumns, derivedTables));

  if (unresolvedJoins.size > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'jpa-join-column-unresolved',
      message:
        `${unresolvedJoins.size} to-one relation(s) own a foreign-key column without naming it in @JoinColumn: ` +
        `${[...unresolvedJoins].sort(compareStrings).join(', ')}. JPA names it after the target's primary key, which ` +
        'is not a single column of an entity in this repository, so the column is not listed.',
    });
  }
  if (derivedTables.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'jpa-table-name-derived',
      message:
        `${derivedTables.length} JPA entit${derivedTables.length === 1 ? 'y declares' : 'ies declare'} no ` +
        "@Table name, so the table name was derived with Spring Boot's default snake_case naming " +
        `strategy: ${[...derivedTables].sort(compareStrings).join(', ')}. A custom naming strategy or ` +
        'plain Hibernate (which keeps the class name) would name them differently.',
    });
  }
  if (derivedColumns.size > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'jpa-column-names-derived',
      message:
        `${derivedColumns.size} column name(s) are not written in @Column / @JoinColumn / @DiscriminatorColumn and were ` +
        "derived with Spring Boot's default naming (attribute names in snake_case; join columns as " +
        '<attribute>_<referenced key>; discriminator dtype). A custom naming strategy or plain Hibernate would name ' +
        'them differently.',
    });
  }

  return {
    entries: entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file)),
    gaps,
  };
}

function joinTableName(joinTable: JpaJoinTable, ownerTable: string): string {
  return joinTable.name ?? snakeCase(`${ownerTable}_${joinTable.field}`);
}

function entryOf(
  tableName: string,
  modelName: string | undefined,
  source: { file: string; line: number },
  columns: readonly JpaColumn[],
  indexes: SchemaEntry['indexes'],
  relations: readonly KeyedRelation[],
): SchemaEntry {
  // Two embedded values can map an attribute to the same column; the table has it once.
  const seen = new Set<string>();
  const fields: SchemaField[] = columns
    .filter((column) => (seen.has(column.name) ? false : (seen.add(column.name), true)))
    .map(({ derived: _derived, ...column }) => column);
  return {
    id: `schema:table:${tableName}`,
    source,
    extractionMethod: 'ast',
    certainty: 'high',
    name: tableName,
    kind: 'table',
    ...(modelName === undefined || tableName === modelName ? {} : { modelName }),
    fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
    indexes,
    ...relationsOf(relations),
  };
}

/**
 * One table per join table a relation implies. Its name and columns are the
 * ones `@JoinTable` writes; otherwise JPA's defaults in Spring Boot's naming:
 * `<owning table>_<attribute>`, with `<owner>_<owner key>` and
 * `<attribute>_<target key>` columns.
 */
function joinTableEntries(
  joinTables: readonly { owner: JpaType; ownerTable: string; joinTable: JpaJoinTable }[],
  byName: JpaIndex,
  gaps: Gap[],
  derivedColumns: Set<string>,
  derivedTables: string[],
): SchemaEntry[] {
  const entries: SchemaEntry[] = [];
  const unresolved: string[] = [];
  for (const { owner, ownerTable, joinTable } of joinTables) {
    const name = joinTableName(joinTable, ownerTable);
    if (joinTable.name === undefined) derivedTables.push(name);
    const target = byName.get(joinTable.target);
    const ownerKeys = keyColumns(owner, byName);
    const targetKeys = target?.role === 'entity' ? keyColumns(target, byName) : [];
    // The owner side is named after the attribute that maps back to it, or the entity when none does.
    const back = target?.inverseSides.find((side) => side.mappedBy === joinTable.field && side.target === owner.name)?.field;
    const ownerColumn = joinTable.joinColumns[0] ??
      (ownerKeys.length === 1 ? snakeCase(`${back ?? owner.entityName ?? owner.name}_${(ownerKeys[0] as JpaColumn).name}`) : undefined);
    const targetColumn = joinTable.inverseJoinColumns[0] ??
      (targetKeys.length === 1 ? snakeCase(`${joinTable.field}_${(targetKeys[0] as JpaColumn).name}`) : undefined);
    if (joinTable.joinColumns.length > 1 || joinTable.inverseJoinColumns.length > 1 || ownerColumn === undefined || targetColumn === undefined) {
      unresolved.push(`${name} (${owner.name}.${joinTable.field})`);
    }
    const columns: JpaColumn[] = [];
    const relations: KeyedRelation[] = [];
    if (ownerColumn !== undefined) {
      columns.push({ name: ownerColumn, type: owner.name, nullable: false, ...(joinTable.joinColumns[0] === undefined ? { derived: true } : {}) });
      relations.push({ field: ownerColumn, targetModel: owner.name, cardinality: 'many-to-one' });
    }
    if (targetColumn !== undefined && targetColumn !== ownerColumn) {
      columns.push({ name: targetColumn, type: joinTable.target, nullable: false, ...(joinTable.inverseJoinColumns[0] === undefined ? { derived: true } : {}) });
      relations.push({ field: targetColumn, targetModel: joinTable.target, cardinality: 'many-to-one' });
    }
    for (const column of columns) if (column.derived === true) derivedColumns.add(`${name}.${column.name}`);
    entries.push(entryOf(name, undefined, { file: owner.file, line: joinTable.line }, columns, [], relations));
  }
  if (unresolved.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'jpa-join-table-columns-unresolved',
      message:
        `${unresolved.length} join table(s) have columns docgen could not name: ${[...unresolved].sort(compareStrings).join(', ')}. ` +
        'They are neither written in @JoinTable nor derivable from a single-column primary key of an entity in this ' +
        'repository, so those columns are not listed.',
    });
  }
  return entries;
}

function reportTypeGaps(type: JpaType, gaps: Gap[]): void {
  const source = { file: type.file, line: type.line };
  if (type.role === 'room-entity') {
    gaps.push({
      extractor: 'schema',
      kind: 'room-entity-not-extracted',
      message: `'${type.name}' is an Android Room @Entity, not a JPA one. Room tables are not read, so it is not listed.`,
      source,
    });
  }
  if (type.unresolvedNames.length > 0) {
    const described = type.unresolvedNames.map((unresolved) => `${unresolved.subject} (${unresolved.expression})`).join(', ');
    gaps.push({
      extractor: 'schema',
      kind: 'jpa-name-unresolved',
      message:
        `'${type.name}' names its ${described} with an expression that is not a string literal or a ` +
        'constant docgen could resolve. The name shown instead is derived from the Java name by ' +
        'convention and is unverified; a join column named this way is not listed.',
      source,
    });
  }
}
