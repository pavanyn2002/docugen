import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaReference } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { compareStrings } from '../../util/sort.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import {
  isDjangoFieldExpression,
  readDjangoField,
  readSqlAlchemyField,
  readSqlModelField,
  scanCoreTables,
  scanMappedAliases,
  scanPythonClasses,
} from './python-model-scan.js';
import { readTableConstraints } from './python-relations.js';
import type { NameRef, RelationshipLinks } from './python-relations.js';
import type { FieldReading, RawAttribute, RawClass, RawCoreTable } from './python-model-scan.js';
import { readPythonImports, stripPythonComments } from '../endpoints/python.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Django, SQLAlchemy (including Flask-SQLAlchemy) and SQLModel models.
 *
 * This is the one provider that reads source code without a real parser, which
 * SPEC 6.1 permits only as a last resort. Every entry is therefore marked
 * `regex` / low certainty, and the extractor reports that Python models were
 * read heuristically so a reader knows to verify them.
 *
 * Model declarations are among the most regular Python there is — a class
 * header and one assignment per field — which is what makes this tolerable
 * rather than reckless. Anything less regular is skipped, not guessed.
 *
 * Reading is two passes. python-model-scan.ts records every class; this file
 * classifies them once all files are read, because `class Article(Timestamped)`
 * is a model only by virtue of a base class that usually lives elsewhere.
 */
export const pythonModelsProvider: SchemaProvider = {
  id: 'python-models',
  name: 'Django / SQLAlchemy / SQLModel models',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/*.py'], {
        cwd: context.root,
        ignore: [...context.exclude, ...PYTHON_TEST_GLOBS],
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort();

    if (files.length === 0) return EMPTY_RESULT;

    const scanned: RawClass[] = [];
    const coreTables: RawCoreTable[] = [];
    const sqlalchemyFiles = new Set<string>();
    const mappedAliases = new Map<string, string[]>();
    for (const relative of files) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      for (const alias of scanMappedAliases(contents)) mappedAliases.set(alias, [...(mappedAliases.get(alias) ?? []), relative]);
      if (!MODEL_FILE_HINT.test(contents)) continue;
      // An Alembic revision declares frozen stand-in models for its data
      // migration (Mealie: `class Category(SqlAlchemyBase): __tablename__ =
      // "categories"` with only an id). They are a snapshot, not the schema;
      // read as models they listed 33 extra copies of real tables, some ahead
      // of the real definition.
      if (ALEMBIC_REVISION.test(contents) && ALEMBIC_DOWN_REVISION.test(contents)) continue;
      if (SQLALCHEMY_FILE_HINT.test(contents)) sqlalchemyFiles.add(relative);
      scanned.push(...scanPythonClasses(relative, contents));
      coreTables.push(...scanCoreTables(relative, contents));
    }

    const built = buildPythonModels(scanned, coreTables, sqlalchemyFiles, await mappedAliasLookup(context.root, files, mappedAliases));
    const gaps: Gap[] = [...built.gaps];
    const classes = built.classes;
    const entries = built.entries;

    if (entries.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'python-parsed-heuristically',
        message:
          `${entries.length} Python model(s) were read with pattern matching rather than a real parser. ` +
          'Field types and constraints should be verified before being relied on.',
      });
    }

    const derived = classes.filter((entry) => entry.tableNameDerived).map((entry) => entry.tableName);
    if (derived.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'django-table-name-derived',
        message:
          `${derived.length} Django model(s) declare no explicit db_table, so the table name was ` +
          "derived from Django's default of <app_label>_<modelname>: " +
          `${[...derived].sort(compareStrings).join(', ')}. The app label was taken from the ` +
          'package directory, which is the Django convention but can be overridden in the app config.',
      });
    }

    const implicit = classes.filter((entry) => entry.hasImplicitPrimaryKey).map((entry) => entry.tableName);
    if (implicit.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'django-implicit-primary-key',
        message:
          `${implicit.length} Django model(s) declare no primary key, so Django adds an implicit ` +
          `'id' column: ${[...implicit].sort(compareStrings).join(', ')}. Its concrete type follows ` +
          "the project's DEFAULT_AUTO_FIELD setting (AutoField or BigAutoField) and is not read here.",
      });
    }

    return entries.length === 0 && gaps.length === 0 ? EMPTY_RESULT : { entries, gaps };
  },
};

/** `revision = "abc"` and `down_revision = ...` at module level mark an Alembic revision file. */
const ALEMBIC_REVISION = /^revision\s*(?::[^=\n]+)?=/m;
const ALEMBIC_DOWN_REVISION = /^down_revision\s*(?::[^=\n]+)?=/m;

type MappedAliasLookup = (file: string, name: string) => boolean;

/**
 * Follows a name from the file that uses it to the `Tracked = Mapped` that
 * defines it, through the modules that re-export it.
 */
async function mappedAliasLookup(
  root: string,
  files: readonly string[],
  /** Alias name to the files that assign it. */
  aliases: ReadonlyMap<string, readonly string[]>,
): Promise<MappedAliasLookup> {
  if (aliases.size === 0) return () => false;
  const importsOf = new Map<string, ReadonlyMap<string, string>>();
  for (const file of files) {
    try {
      const contents = await readRepoText(path.join(root, file));
      if ([...aliases.keys()].some((name) => contents.includes(name))) importsOf.set(file, readPythonImports(stripPythonComments(contents)));
    } catch {
      continue;
    }
  }
  const reaches = (file: string, name: string, seen: Set<string>): boolean => {
    const declaring = aliases.get(name) ?? [];
    if (declaring.includes(file)) return true;
    const module = importedModule({ file, imports: importsOf.get(file) }, name);
    if (module === undefined || seen.has(file)) return false;
    if (declaring.some((candidate) => moduleCouldDefine(module, candidate))) return true;
    // Shared by the whole search: a file that led nowhere once does so by any path.
    seen.add(file);
    return [...importsOf.keys()].some((candidate) => !seen.has(candidate) && definesModule(module, candidate) && reaches(candidate, name, seen));
  };
  const known = new Map<string, boolean>();
  return (file, name) => {
    if (!aliases.has(name)) return false;
    const key = `${file}\u0000${name}`;
    const found = known.get(key) ?? reaches(file, name, new Set());
    known.set(key, found);
    return found;
  };
}

/** Cheap pre-filter so files that cannot hold a model are never scanned. */
const MODEL_FILE_HINT =
  /models\.[A-Z]|declarative_base|DeclarativeBase|__tablename__|\bColumn\s*\(|mapped_column\s*\(|\bSQLModel\b|\.Model\b/;

/** A file that could declare SQLAlchemy models against a base it does not define. */
const SQLALCHEMY_FILE_HINT = /sqlalchemy|sqlmodel|declarative_base|DeclarativeBase|__tablename__|mapped_column/i;

export type PythonOrm = 'django' | 'sqlalchemy' | 'sqlmodel';

/**
 * What a parsed class contributes beyond its entry.
 *
 * Kept alongside the entries rather than inside them because it answers
 * cross-file questions — which side of a relationship holds the foreign key,
 * and which table names were derived rather than declared.
 */
export interface PythonModelClass {
  readonly file: string;
  readonly className: string;
  readonly tableName: string;
  readonly orm: PythonOrm;
  /** True when the table name came from Django's naming convention, not the source. */
  readonly tableNameDerived: boolean;
  /** True when Django will add the implicit `id` column recorded on the entry. */
  readonly hasImplicitPrimaryKey: boolean;
  /** Table or class names this class holds a ForeignKey to. */
  readonly foreignKeyTargets: readonly string[];
  /** `relationship()` fields whose cardinality needs the other class to decide. */
  readonly pendingRelations: readonly { readonly field: string; readonly targetClass: string }[];
}

export interface PythonModelParse {
  readonly entries: readonly SchemaEntry[];
  readonly gaps: readonly Gap[];
  readonly classes: readonly PythonModelClass[];
}

/** Read the models of a single file. Base classes in other files are not seen. */
export function parsePythonModels(file: string, contents: string): PythonModelParse {
  return buildPythonModels(scanPythonClasses(file, contents), scanCoreTables(file, contents));
}

/** An attribute with the class that declares it, whose imports its names resolve through. */
interface OwnedAttribute extends RawAttribute {
  readonly declaredIn: RawClass;
}

/** A model's relations while the classes and tables they name are still being read. */
interface PendingEntry {
  readonly entry: SchemaEntry;
  readonly raw?: RawClass;
  readonly file: string;
  readonly relations: readonly { readonly relation: KeyedRelation; readonly links?: RelationshipLinks }[];
  /** Keys declared in `__table_args__` or beside the columns of a Core table. */
  readonly tableKeys: readonly SchemaReference[];
  readonly uniqueKeys: readonly (readonly string[])[];
  /** Attribute name to the column it is stored in. */
  readonly columnOf: ReadonlyMap<string, string>;
}

interface Classification {
  readonly orm: PythonOrm;
  /** Flask-SQLAlchemy names a table after the class when none is declared. */
  readonly flask: boolean;
}

/** Classify every scanned class and emit one entry per class that is a table. */
export function buildPythonModels(
  scanned: readonly RawClass[],
  coreTables: readonly RawCoreTable[] = [],
  /** Files that mention SQLAlchemy; when given, only their classes may lean on the `Base` convention. */
  sqlalchemyFiles?: ReadonlySet<string>,
  /** Whether a name means SQLAlchemy's `Mapped` in a file. */
  isMappedAlias: MappedAliasLookup = () => false,
): PythonModelParse {
  const byName = new Map<string, RawClass[]>();
  for (const raw of scanned) byName.set(raw.className, [...(byName.get(raw.className) ?? []), raw]);

  /** A base named in `from`, preferring a class in the same file. */
  const resolveBase = (from: RawClass, base: string): RawClass | undefined => {
    const candidates = (byName.get(lastSegment(base)) ?? []).filter((candidate) => candidate !== from);
    const local = candidates.find((candidate) => candidate.file === from.file);
    if (local !== undefined) return local;
    // A name is not unique across a repository. NetBox has an `OwnerMixin` that
    // is a Django model and another that is a DRF serializer; its
    // `ConfigTemplateSerializer` imports the serializer one, and matching by
    // name alone made the serializer a table. When the base is imported, only
    // a class the import could reach is it; when none is, it is defined
    // somewhere this pass did not read.
    const module = importedModule(from, base);
    if (module === undefined) return candidates[0];
    return candidates.find((candidate) => moduleCouldDefine(module, candidate.file));
  };

  const classified = new Map<RawClass, Classification | undefined>();
  const classify = (raw: RawClass, visiting: ReadonlySet<RawClass>): Classification | undefined => {
    if (classified.has(raw)) return classified.get(raw);
    if (visiting.has(raw)) return undefined;
    const next = new Set([...visiting, raw]);

    let result: Classification | undefined;
    for (const base of raw.bases) {
      result = classifyRootBase(base, raw) ?? undefined;
      if (result !== undefined) break;
      const parent = resolveBase(raw, base);
      if (parent !== undefined) result = classify(parent, next);
      if (result !== undefined) break;
    }
    // An unresolved `Base`-like name is the declarative base by convention
    // (`Base = declarative_base()` is an assignment, not a class). A base that
    // resolves to a class in this repository was classified above: if that
    // found no ORM, it is not one. NetBox's django-tables2 `BaseTable` was
    // otherwise read as a declarative base and every UI table became a "table".
    // The class's own file must also mention SQLAlchemy: Sentry's
    // `OrganizationEventsEndpointBase` is defined in a file never scanned.
    if (
      result === undefined &&
      (sqlalchemyFiles === undefined || sqlalchemyFiles.has(raw.file)) &&
      raw.bases.some((base) => /Base/.test(base) && !/BaseModel$/.test(base) && resolveBase(raw, base) === undefined)
    ) {
      result = { orm: 'sqlalchemy', flask: false };
    }
    classified.set(raw, result);
    return result;
  };

  const isTable = (raw: RawClass): boolean => {
    const kind = classify(raw, new Set());
    if (kind === undefined || raw.createsNoTable) return false;
    if (kind.orm === 'sqlmodel') return raw.declaresTable;
    if (kind.orm === 'django') return true;
    // The declarative root itself is never a table, whatever it declares.
    if (raw.bases.some((base) => /^(?:\w+\.)*(?:DeclarativeBase|MappedAsDataclass)$/.test(base))) return false;
    // A subclass of a mapped class that names no table of its own is
    // single-table inheritance: its columns live in the parent's table.
    return raw.tableName !== undefined || !hasMappedParent(raw);
  };

  const hasMappedParent = (raw: RawClass): boolean =>
    raw.bases.some((base) => {
      const parent = resolveBase(raw, base);
      return parent !== undefined && classify(parent, new Set())?.orm === 'sqlalchemy' && isTable(parent);
    });

  /** Attributes a class ends up with: inherited from non-table bases, then its own. */
  const collectAttributes = (raw: RawClass, visiting: ReadonlySet<RawClass>): readonly OwnedAttribute[] => {
    const merged = new Map<string, OwnedAttribute>();
    for (const base of [...raw.bases].reverse()) {
      const parent = resolveBase(raw, base);
      if (parent === undefined || visiting.has(parent) || isTable(parent)) continue;
      for (const attribute of collectAttributes(parent, new Set([...visiting, raw]))) {
        merged.set(attribute.name, attribute);
      }
    }
    for (const attribute of raw.attributes) merged.set(attribute.name, { ...attribute, declaredIn: raw });
    return [...merged.values()];
  };

  const inheritedFrom = new Set<RawClass>();
  for (const raw of scanned) {
    for (const base of raw.bases) {
      const parent = resolveBase(raw, base);
      if (parent !== undefined) inheritedFrom.add(parent);
    }
  }

  const pendingEntries: PendingEntry[] = [];
  const gaps: Gap[] = [];
  const classes: PythonModelClass[] = [];
  const nullableThroughWrapper: string[] = [];
  const flaskDerived: string[] = [];

  for (const raw of scanned) {
    const kind = classify(raw, new Set());
    if (kind === undefined) continue;

    if (kind.orm === 'sqlalchemy' && !raw.createsNoTable && raw.tableName === undefined && hasMappedParent(raw)) {
      gaps.push({
        extractor: 'schema',
        kind: 'sqlalchemy-single-table-inheritance',
        message:
          `'${raw.className}' extends a mapped class and declares no __tablename__, so it shares its ` +
          "parent's table. Any columns it adds are not listed on that table.",
        source: { file: raw.file, line: raw.startLine },
      });
      continue;
    }

    if (!isTable(raw)) {
      // An abstract base nobody in this repository inherits: its columns land
      // on models docgen cannot see, so say so rather than drop them silently.
      const ownFields = raw.attributes.filter((attribute) => isDjangoFieldExpression(attribute.expression));
      if (kind.orm === 'django' && raw.createsNoTable && ownFields.length > 0 && !inheritedFrom.has(raw)) {
        gaps.push({
          extractor: 'schema',
          kind: 'python-abstract-model-not-expanded',
          message:
            `'${raw.className}' is an abstract or proxy Django model, so it is not a table of its own. ` +
            `No model in this repository inherits its ${ownFields.length} field(s); if models elsewhere ` +
            'do, those columns are not documented here.',
          source: { file: raw.file, line: raw.startLine },
        });
      }
      continue;
    }

    const fields: SchemaField[] = [];
    const relations: PendingEntry['relations'][number][] = [];
    const columnOf = new Map<string, string>();
    const wrapped: string[] = [];
    const foreignKeyTargets: string[] = [];
    const pendingRelations: { field: string; targetClass: string }[] = [];

    for (const attribute of collectAttributes(raw, new Set())) {
      const reading = readAttribute(kind.orm, attribute, (name) => isMappedAlias(attribute.declaredIn.file, name));
      if (reading.field !== undefined) {
        fields.push(reading.field);
        columnOf.set(attribute.name, reading.field.name);
      }
      if (reading.relation !== undefined) {
        const { relation, links } = reading;
        // Django's `'self'` is the model it is written on.
        const own = relation.key?.target === 'self' ? { ...relation, key: { ...relation.key, target: raw.className } } : relation;
        relations.push({ relation: own, ...(links === undefined ? {} : { links }) });
      }
      if (reading.nullableNotFromField === true) wrapped.push(attribute.name);
      if (reading.foreignKeyTarget !== undefined) foreignKeyTargets.push(reading.foreignKeyTarget);
      if (reading.pendingTargetClass !== undefined) {
        pendingRelations.push({ field: attribute.name, targetClass: reading.pendingTargetClass });
      }
    }

    if (fields.length === 0 && relations.length === 0) continue;

    if (kind.orm === 'django') gaps.push(...djangoInheritanceGaps(raw, resolveBase, isTable));

    // Django adds `id` to any model that declares no primary key of its own.
    // Omitting it showed a table with no key at all, which reads as a defect in
    // the schema rather than a limit of the reader.
    const hasImplicitPrimaryKey =
      kind.orm === 'django' && !fields.some((candidate) => candidate.isPrimaryKey === true);
    if (hasImplicitPrimaryKey) {
      fields.push({ name: 'id', type: 'AutoField', nullable: false, isPrimaryKey: true });
    }

    const djangoDerived =
      kind.orm === 'django' && raw.tableName === undefined
        ? djangoTableName(raw.file, raw.className, raw.appLabel)
        : undefined;
    const conventional =
      raw.tableName !== undefined
        ? undefined
        : kind.orm === 'sqlmodel'
          ? raw.className.toLowerCase()
          : kind.flask
            ? snakeCase(raw.className)
            : undefined;
    const resolved = raw.tableName ?? djangoDerived ?? conventional ?? raw.className;
    if (kind.flask && raw.tableName === undefined) flaskDerived.push(resolved);

    nullableThroughWrapper.push(...wrapped.map((name) => `${resolved}.${columnOf.get(name) ?? name}`));
    pendingEntries.push({
      raw,
      file: raw.file,
      relations,
      columnOf,
      ...tableConstraints(raw.tableArgs, columnOf, { file: raw.file, line: raw.startLine }),
      entry: {
        id: `schema:table:${resolved}`,
        source: { file: raw.file, line: raw.startLine },
        extractionMethod: 'regex',
        certainty: 'low',
        name: resolved,
        kind: 'table',
        ...(resolved === raw.className ? {} : { modelName: raw.className }),
        fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
        indexes: [],
        relations: [],
      },
    });

    classes.push({
      file: raw.file,
      className: raw.className,
      tableName: resolved,
      orm: kind.orm,
      tableNameDerived: djangoDerived !== undefined,
      hasImplicitPrimaryKey,
      foreignKeyTargets,
      pendingRelations,
    });
  }

  for (const core of coreTables) {
    const readings = core.columns.map((column) => readSqlAlchemyField(column));
    const fields = readings.flatMap((reading) => (reading.field === undefined ? [] : [reading.field]));
    if (fields.length === 0) continue;
    const columnOf = new Map(fields.map((field) => [field.name, field.name]));
    pendingEntries.push({
      file: core.file,
      relations: readings.flatMap((reading) => (reading.relation === undefined ? [] : [{ relation: reading.relation }])),
      columnOf,
      ...tableConstraints(core.body, columnOf, { file: core.file, line: core.startLine }),
      entry: {
        id: `schema:table:${core.tableName}`,
        source: { file: core.file, line: core.startLine },
        extractionMethod: 'regex',
        certainty: 'low',
        name: core.tableName,
        kind: 'table',
        fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
        indexes: [],
        relations: [],
      },
    });
  }

  if (flaskDerived.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'flask-sqlalchemy-table-name-derived',
      message:
        `${flaskDerived.length} Flask-SQLAlchemy model(s) declare no __tablename__, so the table name ` +
        "was derived from Flask-SQLAlchemy's default of the class name in snake_case: " +
        `${[...flaskDerived].sort(compareStrings).join(', ')}.`,
    });
  }

  if (nullableThroughWrapper.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'sqlalchemy-nullability-through-wrapper',
      message:
        `${nullableThroughWrapper.length} foreign-key column(s) are annotated with a wrapper type rather than SQLAlchemy's ` +
        "own Mapped[...]. Their row in the column table shows SQLAlchemy's default for a column with no annotation " +
        '(nullable); their relationship shows what the wrapper says where it was found to be an alias of Mapped, and ' +
        'unknown where it was not.',
      certainty: 'low',
      affects: [...nullableThroughWrapper].sort(compareStrings),
    });
  }

  return { entries: resolveRelationshipCardinality(linkRelations(pendingEntries, coreTables), classes), gaps, classes };
}

/** Constraints written beside the columns, with attribute names turned into column names. */
function tableConstraints(
  text: string | undefined,
  columnOf: ReadonlyMap<string, string>,
  source: { readonly file: string; readonly line: number },
): Pick<PendingEntry, 'tableKeys' | 'uniqueKeys'> {
  if (text === undefined) return { tableKeys: [], uniqueKeys: [] };
  const constraints = readTableConstraints(text);
  const named = (columns: readonly string[]): string[] => columns.map((column) => columnOf.get(column) ?? column);
  const primaryKey = new Set(named(constraints.primaryKey));
  return {
    uniqueKeys: constraints.uniqueKeys.map(named),
    tableKeys: constraints.foreignKeys.map((key) => {
      const columns = named(key.columns);
      return {
        field: columns.join(', '),
        target: key.table,
        kind: 'foreign-key' as const,
        columns,
        ...(key.targetColumns.length === 0 ? {} : { targetColumns: key.targetColumns }),
        ...(columns.every((column) => primaryKey.has(column)) ? { nullable: false } : {}),
        ...(key.name === undefined ? {} : { constraint: key.name }),
        source,
      };
    }),
  };
}

/** Resolve the classes, tables and columns that relationships name, now that all are read. */
function linkRelations(pending: readonly PendingEntry[], coreTables: readonly RawCoreTable[]): readonly SchemaEntry[] {
  const byClass = new Map<string, PendingEntry[]>();
  for (const item of pending) {
    if (item.raw !== undefined) byClass.set(item.raw.className, [...(byClass.get(item.raw.className) ?? []), item]);
  }
  const byVariable = new Map<string, RawCoreTable[]>();
  for (const core of coreTables) {
    if (core.variable !== undefined) byVariable.set(core.variable, [...(byVariable.get(core.variable) ?? []), core]);
  }
  /** The one candidate, preferring the file that names it; a name shared by several others is not guessed at. */
  const pick = <T extends { readonly file: string }>(candidates: readonly T[] | undefined, file: string): T | undefined => {
    const local = candidates?.filter((candidate) => candidate.file === file) ?? [];
    return local.length === 1 ? local[0] : candidates?.length === 1 ? candidates[0] : undefined;
  };

  /** `secondary=user_groups`, `secondary="user_groups"`, `secondary=UserGroup.__table__`, `link_model=UserGroup`. */
  const throughTable = (text: string, file: string): string | undefined => {
    const literal = /^["']([\w.]+)["']$/.exec(text)?.[1];
    if (literal !== undefined) {
      const name = literal.split('.').pop() as string;
      return pick(byVariable.get(name), file)?.tableName ?? name;
    }
    const segments = /^[A-Za-z_][\w.]*$/.test(text) ? text.split('.').filter((segment) => !segment.startsWith('__')) : [];
    const name = segments.pop();
    if (name === undefined) return undefined;
    return pick(byVariable.get(name), file)?.tableName ?? pick(byClass.get(name), file)?.entry.name;
  };

  const keyColumns = (item: PendingEntry): ReadonlySet<string> =>
    new Set([...item.relations.map(({ relation }) => relation.key), ...item.tableKeys]
      .flatMap((key) => (key?.kind === 'foreign-key' ? (key.columns ?? []) : [])));

  const link = (item: PendingEntry, relation: KeyedRelation, links: RelationshipLinks | undefined): KeyedRelation => {
    if (links === undefined || relation.key === undefined) return relation;
    if (links.secondary !== undefined) {
      const through = throughTable(links.secondary, item.file);
      return { ...relation, key: { ...relation.key, keySide: 'join-table', ...(through === undefined ? {} : { through }) } };
    }

    const target = pick(byClass.get(relation.targetModel), item.file);
    /** The columns the references name on one model, when every one of them is on it. */
    const columnsOn = (refs: readonly NameRef[], side: PendingEntry | undefined): readonly string[] | undefined => {
      if (side === undefined || refs.length === 0) return undefined;
      const columns = refs.map((ref) => {
        const named = ref.owner === undefined ? side === item : ref.owner === side.raw?.className || ref.owner === side.entry.name;
        return named ? side.columnOf.get(ref.name) : undefined;
      });
      return columns.every((column) => column !== undefined) ? (columns as string[]) : undefined;
    };
    const bind = (columns: readonly string[], keySide: 'source' | 'target'): KeyedRelation => ({
      ...relation,
      key: {
        ...(relation.key as NonNullable<KeyedRelation['key']>),
        columns,
        // Both ends of a self-reference are this table; which end this is follows from what it holds.
        keySide: item === target ? (relation.key?.collection === false ? 'source' : 'target') : keySide,
      },
    });
    const own = columnsOn(links.foreignKeys, item);
    if (own !== undefined) return bind(own, 'source');
    const theirs = columnsOn(links.foreignKeys, target);
    if (theirs !== undefined) return bind(theirs, 'target');

    // `primaryjoin="User.id == Order.created_by"` names the key column when
    // exactly one of the columns it compares is a foreign key.
    const joined = ([[item, 'source'], [target, 'target']] as const).flatMap(([side, keySide]) => {
      if (side === undefined || (keySide === 'target' && side === item)) return [];
      const keys = keyColumns(side);
      return links.primaryJoin.flatMap((ref) => {
        const column = columnsOn([ref], side)?.[0];
        return column !== undefined && keys.has(column) ? [{ column, keySide }] : [];
      });
    });
    return joined.length === 1 ? bind([(joined[0] as { column: string }).column], (joined[0] as { keySide: 'source' | 'target' }).keySide) : relation;
  };

  return pending.map((item) => {
    const linked = relationsOf(item.relations.map(({ relation, links }) => link(item, relation, links)));
    const references = [...(linked.references ?? []), ...item.tableKeys];
    return {
      ...item.entry,
      relations: linked.relations,
      ...(references.length === 0 ? {} : { references }),
      ...(item.uniqueKeys.length === 0 ? {} : { uniqueKeys: item.uniqueKeys }),
    };
  });
}

/** A base that settles the ORM on its own, without looking at other classes. */
function classifyRootBase(base: string, raw: RawClass): Classification | null {
  if (/(?:^|\.)models\.Model$/.test(base)) return { orm: 'django', flask: false };
  if (/^(?:\w+\.)*SQLModel$/.test(base)) return { orm: 'sqlmodel', flask: false };
  // `db.Model` is Flask-SQLAlchemy's declarative base.
  if (/^\w+\.Model$/.test(base)) return { orm: 'sqlalchemy', flask: true };
  if (base === 'Model') {
    // A bare `Model` is imported from either ORM; the fields say which.
    return raw.attributes.some((attribute) => isDjangoFieldExpression(attribute.expression))
      ? { orm: 'django', flask: false }
      : { orm: 'sqlalchemy', flask: false };
  }
  if (/^(?:\w+\.)*(?:DeclarativeBase|MappedAsDataclass)$/.test(base)) return { orm: 'sqlalchemy', flask: false };
  return null;
}

function readAttribute(orm: PythonOrm, attribute: RawAttribute, isMappedAlias: (name: string) => boolean): FieldReading {
  if (orm === 'django') return readDjangoField(attribute);
  if (orm === 'sqlmodel') return readSqlModelField(attribute);
  return readSqlAlchemyField(attribute, isMappedAlias);
}

/** What Django inheritance leaves undocumented on a concrete model. */
function djangoInheritanceGaps(
  raw: RawClass,
  resolveBase: (from: RawClass, base: string) => RawClass | undefined,
  isTable: (candidate: RawClass) => boolean,
): readonly Gap[] {
  const gaps: Gap[] = [];
  const external: string[] = [];
  const concreteParents: string[] = [];

  for (const base of raw.bases) {
    if (/(?:^|\.)models\.Model$/.test(base) || base === 'Model' || base === 'object') continue;
    const parent = resolveBase(raw, base);
    if (parent === undefined) external.push(base);
    else if (isTable(parent)) concreteParents.push(parent.className);
  }

  if (external.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'python-external-base-not-expanded',
      message:
        `'${raw.className}' inherits from ${external.join(', ')}, which ${external.length === 1 ? 'is' : 'are'} ` +
        'not defined in this repository. Any columns inherited from there are not listed.',
      source: { file: raw.file, line: raw.startLine },
    });
  }
  if (concreteParents.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'django-multi-table-inheritance',
      message:
        `'${raw.className}' extends the concrete model ${concreteParents.join(', ')}. Django stores it in ` +
        'its own table holding only its own columns plus a one-to-one pointer to the parent row; the ' +
        'pointer column is not listed.',
      source: { file: raw.file, line: raw.startLine },
    });
  }
  return gaps;
}

/**
 * The module path (`users/api/serializers_/mixins`) a base is imported from in
 * its class's file, or undefined when the file does not import it.
 */
function importedModule(from: { readonly file: string; readonly imports?: ReadonlyMap<string, string> | undefined }, base: string): string | undefined {
  const [head, ...rest] = base.split('.');
  const specifier = head === undefined ? undefined : from.imports?.get(head);
  if (specifier === undefined) return undefined;
  // `from x.mixins import OwnerMixin` binds the class: its module is the
  // specifier less the name. `from x import mixins` + `mixins.OwnerMixin`
  // binds a module, and any further dotted segments are packages below it.
  const dots = /^\.*/.exec(specifier)?.[0].length ?? 0;
  const named = specifier.slice(dots).split('.').filter((part) => part.length > 0);
  const parts = rest.length === 0 ? named.slice(0, -1) : [...named, ...rest.slice(0, -1)];
  if (dots === 0) return parts.join('/');
  let directory = path.posix.dirname(from.file);
  for (let up = 1; up < dots; up += 1) directory = path.posix.dirname(directory);
  return path.posix.join('/', directory, ...parts);
}

/**
 * Whether a class in `file` could be what an import of `module` names: the
 * module itself, or a module inside that package (a re-export from its
 * `__init__.py`). An absolute module may sit below a source root (`netbox/`);
 * a relative one (leading `/`) is anchored at the repository root.
 */
function moduleCouldDefine(module: string, file: string): boolean {
  const own = `/${file.replace(/(?:\/__init__)?\.py$/, '')}`;
  const anchored = module.startsWith('/') ? module : undefined;
  if (anchored !== undefined) {
    return anchored === '/' || own === anchored || own.startsWith(`${anchored}/`);
  }
  if (module === '') return true;
  return own.endsWith(`/${module}`) || own.includes(`/${module}/`);
}

/** Whether `file` is the module itself, not one inside its package. */
function definesModule(module: string, file: string): boolean {
  const own = `/${file.replace(/(?:\/__init__)?\.py$/, '')}`;
  return module.startsWith('/') ? own === module : module !== '' && own.endsWith(`/${module}`);
}

function lastSegment(dotted: string): string {
  return dotted.split('.').pop() ?? dotted;
}

/** `BlogPost` -> `blog_post`, `HTTPLog` -> `http_log`: Flask-SQLAlchemy's rule. */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * Django's default table name: `<app_label>_<modelname>`, lowercased.
 *
 * The app label defaults to the name of the app package, which is the directory
 * holding `models.py` (or the parent of a `models/` package). Falling back to
 * the class name instead named a table `Tag` when the database holds `blog_tag`
 * — a statement about the datastore that the datastore does not agree with.
 * Returns undefined when no package directory can be identified, so the caller
 * degrades to the class name rather than inventing a prefix.
 */
export function djangoTableName(
  file: string,
  className: string,
  declaredAppLabel: string | undefined,
): string | undefined {
  const label = declaredAppLabel ?? appLabelFromPath(file);
  if (label === undefined) return undefined;
  return `${label}_${className.toLowerCase()}`;
}

function appLabelFromPath(file: string): string | undefined {
  const segments = path.posix.dirname(file).split('/').filter((segment) => segment.length > 0 && segment !== '.');
  // `blog/models/post.py` is a models package; the app is its parent.
  const withoutModelsPackage = segments[segments.length - 1] === 'models' ? segments.slice(0, -1) : segments;
  const label = withoutModelsPackage[withoutModelsPackage.length - 1];
  return label === undefined || label.length === 0 ? undefined : label.toLowerCase();
}

/**
 * Fill in the cardinality of every `relationship()` that needed another class.
 *
 * The side holding the foreign key is the many side. That is provable once both
 * classes have been read, so it is resolved here rather than guessed at parse
 * time — every `relationship()` used to be recorded as one-to-many, which
 * labelled the child side of an ordinary parent/child pair backwards.
 */
function resolveRelationshipCardinality(
  entries: readonly SchemaEntry[],
  classes: readonly PythonModelClass[],
): readonly SchemaEntry[] {
  const pending = classes.filter((entry) => entry.pendingRelations.length > 0);
  if (pending.length === 0) return entries;

  const byClassName = new Map<string, PythonModelClass>();
  for (const info of classes) {
    if (!byClassName.has(info.className)) byClassName.set(info.className, info);
  }
  const entryKey = (file: string, tableName: string): string => `${file}\u0000${tableName}`;
  const byEntryKey = new Map<string, PythonModelClass>();
  for (const info of pending) byEntryKey.set(entryKey(info.file, info.tableName), info);

  const holdsKeyTo = (holder: PythonModelClass, target: PythonModelClass): boolean =>
    holder.foreignKeyTargets.includes(target.tableName) ||
    holder.foreignKeyTargets.includes(target.className);

  return entries.map((entry) => {
    const owner = byEntryKey.get(entryKey(entry.source.file, entry.name));
    if (owner === undefined) return entry;

    const targets = new Map(owner.pendingRelations.map((item) => [item.field, item.targetClass]));
    let changed = false;
    const relations = entry.relations.map((relation) => {
      const targetClass = targets.get(relation.field);
      if (targetClass === undefined || relation.cardinality !== undefined) return relation;

      const target = byClassName.get(targetClass);
      if (target === undefined) return relation;

      // Whichever class holds the ForeignKey is the many side.
      if (holdsKeyTo(owner, target)) {
        changed = true;
        return { ...relation, cardinality: 'many-to-one' as const };
      }
      if (holdsKeyTo(target, owner)) {
        changed = true;
        return { ...relation, cardinality: 'one-to-many' as const };
      }
      // Neither side proves it. Omitted rather than guessed (SPEC rule 5).
      return relation;
    });

    return changed ? { ...entry, relations } : entry;
  });
}
