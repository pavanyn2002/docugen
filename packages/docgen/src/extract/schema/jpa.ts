import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaRelation } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { readJavaSource, snakeCase } from '../java-source.js';
import { createSharedConstants } from '../endpoints/spring-constants.js';
import { JVM_TEST_GLOBS } from '../test-sources.js';
import { scanJpaTypes } from './jpa-scan.js';
import type { JpaType } from './jpa-scan.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

export { scanJpaTypes } from './jpa-scan.js';
export type { JpaType } from './jpa-scan.js';

/**
 * JPA / Hibernate entities, from Java and Kotlin source.
 *
 * Like the Python model reader this works without a real parser (see
 * java-source.ts), so every entry is `regex` / low certainty and the result
 * says so. What makes it worth having anyway is that an entity is the most
 * regular class in a Spring codebase: a handful of annotations and one field
 * per column.
 *
 * The part that cannot be done per file is inheritance. A `@MappedSuperclass`
 * is not a table, but its fields are columns of every entity below it — and
 * the common `id` lives there, so a reader that ignores it lists every table
 * without a primary key. Classes are therefore scanned first and resolved
 * together.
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
      if (!/@(?:[\w.]+\.)?(?:Entity|MappedSuperclass)\b/.test(contents)) continue;
      candidates.set(relative, contents);
    }

    let types = [...candidates].flatMap(([relative, contents]) => scanJpaTypes(relative, contents));

    // A name given as `Tables.USERS` usually lives in another file. The rest of
    // the repository is only read when some name actually needs it.
    if (types.some((type) => type.unresolvedNames.length > 0)) {
      const shared = createSharedConstants();
      for (const relative of files) {
        const contents = candidates.get(relative) ?? (await readText(context.root, relative));
        if (contents === undefined || !/\bString\b|\bconst\s+val\b/.test(contents)) continue;
        shared.add(readJavaSource(relative, contents));
      }
      const constants = shared.result();
      types = [...candidates].flatMap(([relative, contents]) => scanJpaTypes(relative, contents, constants));
    }

    const result = buildJpaSchema(types);
    return result.entries.length === 0 && result.gaps.length === 0 ? EMPTY_RESULT : result;
  },
};

async function readText(root: string, relative: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(root, relative), 'utf8');
  } catch {
    return undefined;
  }
}

export interface JpaParse {
  readonly entries: readonly SchemaEntry[];
  readonly gaps: readonly Gap[];
}

interface Resolved {
  readonly fields: readonly SchemaField[];
  readonly relations: readonly SchemaRelation[];
  readonly embedded: readonly string[];
  readonly elementCollections: readonly string[];
  /** The nearest ancestor that is itself an entity, when there is one. */
  readonly parentEntity?: JpaType;
  /** A superclass named in the source that is not a JPA type in this repository. */
  readonly unresolvedSuperclass?: string;
}

/** Turn scanned classes into tables, resolving what each inherits. */
export function buildJpaSchema(types: readonly JpaType[]): JpaParse {
  // Simple names are all the source gives us. Two classes sharing one is rare
  // inside a single persistence unit; the first by path is used, deterministically.
  const byName = new Map<string, JpaType>();
  for (const type of [...types].sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line)) {
    if (!byName.has(type.name)) byName.set(type.name, type);
  }

  const entries: SchemaEntry[] = [];
  const gaps: Gap[] = [];
  const derivedNames: string[] = [];

  // Foreign keys declared from the other side. Typed as the owning class, the
  // same way an explicit @ManyToOne join column is.
  const inbound = new Map<string, SchemaField[]>();
  for (const type of types) {
    for (const foreign of type.foreignColumns) {
      const bucket = inbound.get(foreign.targetModel) ?? [];
      bucket.push({ name: foreign.column, type: type.name, nullable: true });
      inbound.set(foreign.targetModel, bucket);
    }
  }

  for (const type of [...types].sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line)) {
    const source = { file: type.file, line: type.line };
    if (type.role === 'room-entity') {
      gaps.push({
        extractor: 'schema',
        kind: 'room-entity-not-extracted',
        message:
          `'${type.name}' is an Android Room @Entity, not a JPA one. Room tables are not read, so it is ` +
          'not listed.',
        source,
      });
    }
    if (type.unresolvedNames.length > 0) {
      const described = type.unresolvedNames
        .map((unresolved) => `${unresolved.subject} (${unresolved.expression})`)
        .join(', ');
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

  const entities = types
    .filter((type) => type.role === 'entity')
    .sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line);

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

    let fields = resolved.fields;
    let relations = resolved.relations;

    if (resolved.parentEntity !== undefined) {
      const strategy = rootStrategy(resolved.parentEntity, byName);
      if (strategy === 'SINGLE_TABLE') {
        // The subclass has no table of its own; publishing one would describe
        // a table the database does not contain.
        gaps.push({
          extractor: 'schema',
          kind: 'jpa-inheritance-not-expanded',
          message:
            `'${entity.name}' extends the entity '${resolved.parentEntity.name}' under single-table ` +
            "inheritance, so its columns are stored in the parent's table. They are not listed there.",
          source,
        });
        continue;
      }
      if (strategy === 'TABLE_PER_CLASS') {
        const inherited = resolve(resolved.parentEntity, byName);
        fields = mergeFields(inherited.fields, fields);
        relations = [...inherited.relations, ...relations];
      } else {
        gaps.push({
          extractor: 'schema',
          kind: 'jpa-joined-key-not-listed',
          message:
            `'${entity.name}' is a joined subclass of '${resolved.parentEntity.name}'. Its table also ` +
            "holds a key column referencing the parent's primary key, which is not listed.",
          source,
        });
      }
    }

    if (resolved.embedded.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'jpa-embedded-not-expanded',
        message:
          `'${entity.name}' embeds ${[...resolved.embedded].sort(compareStrings).join(', ')}. The columns ` +
          'of an @Embedded or @EmbeddedId value are part of this table but are not listed.',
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

    if (fields.length === 0 && relations.length === 0 && resolved.embedded.length === 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'jpa-entity-fields-not-read',
        message:
          `'${entity.name}' is an @Entity but no persistent field could be read from its body ` +
          '(for example Kotlin properties declared in the primary constructor), so its table is not listed.',
        source,
      });
      continue;
    }

    // The entity's own declaration of a column wins over one implied from afar.
    fields = mergeFields(inbound.get(entity.name) ?? [], fields);

    const tableName = entity.tableName ?? snakeCase(entity.entityName ?? entity.name);
    // An entity whose declared name could not be resolved is reported on its
    // own; listing it here would claim it declares no @Table name at all.
    if (entity.tableName === undefined && entity.tableNameUnresolved !== true) derivedNames.push(tableName);

    entries.push({
      id: `schema:table:${tableName}`,
      source,
      extractionMethod: 'regex',
      certainty: 'low',
      name: tableName,
      kind: 'table',
      ...(tableName === entity.name ? {} : { modelName: entity.name }),
      fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
      indexes: entity.indexes,
      relations: [...relations].sort((a, b) => compareStrings(a.field, b.field)),
    });
  }

  if (derivedNames.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'jpa-table-name-derived',
      message:
        `${derivedNames.length} JPA entit${derivedNames.length === 1 ? 'y declares' : 'ies declare'} no ` +
        "@Table name, so the table name was derived with Spring Boot's default snake_case naming " +
        `strategy: ${[...derivedNames].sort(compareStrings).join(', ')}. A custom naming strategy or ` +
        'plain Hibernate (which keeps the class name) would name them differently.',
    });
  }

  if (entries.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'java-parsed-heuristically',
      message:
        `${entries.length} JPA entit${entries.length === 1 ? 'y was' : 'ies were'} read with pattern ` +
        'matching rather than a real parser. Column names without an explicit @Column(name) follow ' +
        "Spring Boot's snake_case convention, types are the Java types as written, and a to-one " +
        'relation without @JoinColumn(name) has a foreign-key column that is not listed. Verify ' +
        'before relying on them.',
    });
  }

  return { entries, gaps };
}

/** A type's own members plus everything its mapped superclasses contribute. */
function resolve(type: JpaType, byName: ReadonlyMap<string, JpaType>): Resolved {
  let fields = type.fields;
  let relations = type.relations;
  let embedded = type.embedded;
  let elementCollections = type.elementCollections;

  const seen = new Set<string>([type.name]);
  let current = type.superclass;
  while (current !== undefined) {
    // A cycle cannot compile, but a same-named class in another package can
    // make one appear by simple name.
    if (seen.has(current)) break;
    seen.add(current);

    const ancestor = byName.get(current);
    if (ancestor === undefined || ancestor.role === 'embeddable' || ancestor.role === 'room-entity') {
      return { fields, relations, embedded, elementCollections, unresolvedSuperclass: current };
    }
    if (ancestor.role === 'entity') {
      return { fields, relations, embedded, elementCollections, parentEntity: ancestor };
    }

    // The subclass wins on a clash: that is what @AttributeOverride and a
    // redeclared field both mean in practice.
    fields = mergeFields(ancestor.fields, fields);
    relations = [...ancestor.relations, ...relations];
    embedded = [...ancestor.embedded, ...embedded];
    elementCollections = [...ancestor.elementCollections, ...elementCollections];
    current = ancestor.superclass;
  }

  return { fields, relations, embedded, elementCollections };
}

function mergeFields(inherited: readonly SchemaField[], own: readonly SchemaField[]): readonly SchemaField[] {
  const ownNames = new Set(own.map((field) => field.name));
  return [...inherited.filter((field) => !ownNames.has(field.name)), ...own];
}

/** The strategy is declared once, on the root entity. JPA's default is single-table. */
function rootStrategy(parent: JpaType, byName: ReadonlyMap<string, JpaType>): string {
  const seen = new Set<string>();
  let current: JpaType | undefined = parent;
  let strategy: string | undefined;
  while (current !== undefined && !seen.has(current.name)) {
    seen.add(current.name);
    // Walking upwards, so the last one seen is the root's — the one JPA reads.
    if (current.role === 'entity' && current.inheritance !== undefined) strategy = current.inheritance;
    current = current.superclass === undefined ? undefined : byName.get(current.superclass);
  }
  return strategy ?? 'SINGLE_TABLE';
}
