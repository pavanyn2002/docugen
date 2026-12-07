import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaRelation } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { compareStrings } from '../../util/sort.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import {
  isDjangoFieldExpression,
  readDjangoField,
  readSqlAlchemyField,
  readSqlModelField,
  scanCoreTables,
  scanPythonClasses,
} from './python-model-scan.js';
import type { FieldReading, RawAttribute, RawClass, RawCoreTable } from './python-model-scan.js';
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
    for (const relative of files) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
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

    const built = buildPythonModels(scanned, coreTables, sqlalchemyFiles);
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
  const collectAttributes = (raw: RawClass, visiting: ReadonlySet<RawClass>): readonly RawAttribute[] => {
    const merged = new Map<string, RawAttribute>();
    for (const base of [...raw.bases].reverse()) {
      const parent = resolveBase(raw, base);
      if (parent === undefined || visiting.has(parent) || isTable(parent)) continue;
      for (const attribute of collectAttributes(parent, new Set([...visiting, raw]))) {
        merged.set(attribute.name, attribute);
      }
    }
    for (const attribute of raw.attributes) merged.set(attribute.name, attribute);
    return [...merged.values()];
  };

  const inheritedFrom = new Set<RawClass>();
  for (const raw of scanned) {
    for (const base of raw.bases) {
      const parent = resolveBase(raw, base);
      if (parent !== undefined) inheritedFrom.add(parent);
    }
  }

  const entries: SchemaEntry[] = [];
  const gaps: Gap[] = [];
  const classes: PythonModelClass[] = [];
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
    const relations: SchemaRelation[] = [];
    const foreignKeyTargets: string[] = [];
    const pendingRelations: { field: string; targetClass: string }[] = [];

    for (const attribute of collectAttributes(raw, new Set())) {
      const reading = readAttribute(kind.orm, attribute);
      if (reading.field !== undefined) fields.push(reading.field);
      if (reading.relation !== undefined) relations.push(reading.relation);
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

    entries.push({
      id: `schema:table:${resolved}`,
      source: { file: raw.file, line: raw.startLine },
      extractionMethod: 'regex',
      certainty: 'low',
      name: resolved,
      kind: 'table',
      ...(resolved === raw.className ? {} : { modelName: raw.className }),
      fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
      indexes: [],
      relations: [...relations].sort((a, b) => compareStrings(a.field, b.field)),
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
    entries.push({
      id: `schema:table:${core.tableName}`,
      source: { file: core.file, line: core.startLine },
      extractionMethod: 'regex',
      certainty: 'low',
      name: core.tableName,
      kind: 'table',
      fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
      indexes: [],
      relations: readings
        .flatMap((reading) => (reading.relation === undefined ? [] : [reading.relation]))
        .sort((a, b) => compareStrings(a.field, b.field)),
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

  return { entries: resolveRelationshipCardinality(entries, classes), gaps, classes };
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

function readAttribute(orm: PythonOrm, attribute: RawAttribute): FieldReading {
  if (orm === 'django') return readDjangoField(attribute);
  if (orm === 'sqlmodel') return readSqlModelField(attribute);
  return readSqlAlchemyField(attribute);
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
function importedModule(from: RawClass, base: string): string | undefined {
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
