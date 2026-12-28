import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import { resolveImport } from '../../util/modules.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { literalString, parseSourceFile, ts, walk } from '../../util/ts-ast.js';
import { loadPathAliases } from '../../util/tsconfig.js';
import type { PathAlias } from '../../util/tsconfig.js';
import { scanDrizzleFile } from './drizzle-scan.js';
import type { DrizzleFileScan, ImportBinding, RawColumn, RawRelation, RawTable, VariableRef } from './drizzle-scan.js';
import { JS_SOURCE_GLOB, JS_TEST_GLOBS, propertyKey } from './js-schema-sources.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Drizzle ORM table declarations.
 *
 * Drizzle schemas are ordinary TypeScript, so they are read from the syntax
 * tree: `pgTable('users', { ... })` and its MySQL / SQLite counterparts, tables
 * on a `pgSchema`, tables made by a `pgTableCreator`, views, and `relations()`.
 *
 * The file-level reading is in drizzle-scan.ts. This file resolves what one
 * file says about another — `references(() => orgs.id)` names a variable, and
 * the page needs the table that variable holds.
 */
export const drizzleProvider: SchemaProvider = {
  id: 'drizzle',
  name: 'Drizzle ORM',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg([JS_SOURCE_GLOB], {
        cwd: context.root,
        ignore: [...context.exclude, ...JS_TEST_GLOBS],
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort(compareStrings);
    if (files.length === 0) return EMPTY_RESULT;

    const scans = new Map<string, DrizzleFileScan>();
    let snakeCase = false;

    for (const relative of files) {
      const isConfig = /(?:^|\/)drizzle\.config\.[cm]?[jt]s$/.test(relative);
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      if (!contents.includes('drizzle-orm') && !isConfig) continue;
      if (contents.includes('casing') && declaresSnakeCase(relative, contents)) snakeCase = true;
      if (!contents.includes('drizzle-orm')) continue;

      const scan = scanDrizzleFile(relative, contents);
      if (scan.tables.length > 0 || scan.relations.length > 0 || scan.gaps.length > 0 || scan.builders.size > 0 || scan.sharedColumns.size > 0) {
        scans.set(relative, scan);
      }
    }

    if (![...scans.values()].some((scan) => scan.tables.length > 0 || scan.gaps.length > 0)) return EMPTY_RESULT;

    const resolver = new Resolver(context.root, new Set(files), scans, await loadPathAliases(context.root));
    return assemble([...scans.values()], resolver, snakeCase);
  },
};

/** `casing: 'snake_case'` in a Drizzle config or a `drizzle(...)` call. */
function declaresSnakeCase(file: string, contents: string): boolean {
  let found = false;
  walk(parseSourceFile(file, contents), (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      propertyKey(node.name) === 'casing' &&
      literalString(node.initializer) === 'snake_case'
    ) {
      found = true;
    }
  });
  return found;
}

/** Drizzle's own camelCase -> snake_case rule, used when the config asks for it. */
export function drizzleSnakeCase(key: string): string {
  const words = key.replace(/['’]/g, '').match(/[\da-z]+|[A-Z]+(?![a-z])|[A-Z][\da-z]+/g) ?? [];
  return words.map((word) => word.toLowerCase()).join('_');
}

interface ModuleExports {
  /** `export { a as b } from './x'` and `import { a } ...; export { a }`. */
  readonly named: ReadonlyMap<string, ImportBinding>;
  /** `export * from './x'`. */
  readonly stars: readonly string[];
}

/** Follows a variable to the table it holds, across imports and barrel files. */
class Resolver {
  private readonly exportsCache = new Map<string, ModuleExports>();

  constructor(
    private readonly root: string,
    private readonly files: ReadonlySet<string>,
    private readonly scans: ReadonlyMap<string, DrizzleFileScan>,
    private readonly aliases: readonly PathAlias[],
  ) {}

  async table(fromFile: string, ref: VariableRef): Promise<RawTable | undefined> {
    return this.lookup(fromFile, ref, (scan, name) => scan.tables.find((table) => table.variable === name));
  }

  async builder(fromFile: string, binding: ImportBinding): Promise<string | undefined> {
    const target = resolveImport(fromFile, binding.specifier, this.files, this.aliases);
    if (target === undefined) return undefined;
    return this.exported(target, binding.imported, (scan, name) => scan.builders.get(name), new Set());
  }

  async sharedColumns(fromFile: string, binding: ImportBinding): Promise<readonly RawColumn[] | undefined> {
    const target = resolveImport(fromFile, binding.specifier, this.files, this.aliases);
    if (target === undefined) return undefined;
    return this.exported(target, binding.imported, (scan, name) => scan.sharedColumns.get(name), new Set());
  }

  private async lookup<T>(
    fromFile: string,
    ref: VariableRef,
    pick: (scan: DrizzleFileScan, name: string) => T | undefined,
  ): Promise<T | undefined> {
    const scan = this.scans.get(fromFile);
    if (ref.namespace !== undefined) {
      const specifier = scan?.namespaces.get(ref.namespace);
      const target = specifier === undefined ? undefined : resolveImport(fromFile, specifier, this.files, this.aliases);
      return target === undefined ? undefined : this.exported(target, ref.variable, pick, new Set());
    }
    const local = scan === undefined ? undefined : pick(scan, ref.variable);
    if (local !== undefined) return local;

    const binding = scan?.imports.get(ref.variable);
    if (binding === undefined) return undefined;
    const target = resolveImport(fromFile, binding.specifier, this.files, this.aliases);
    return target === undefined ? undefined : this.exported(target, binding.imported, pick, new Set());
  }

  private async exported<T>(
    file: string,
    name: string,
    pick: (scan: DrizzleFileScan, name: string) => T | undefined,
    seen: Set<string>,
  ): Promise<T | undefined> {
    if (seen.has(file)) return undefined;
    seen.add(file);

    const scan = this.scans.get(file);
    const direct = scan === undefined ? undefined : pick(scan, name);
    if (direct !== undefined) return direct;

    const exports = await this.exportsOf(file);
    const renamed = exports.named.get(name);
    if (renamed !== undefined) {
      const target = resolveImport(file, renamed.specifier, this.files, this.aliases);
      if (target !== undefined) {
        const found = await this.exported(target, renamed.imported, pick, seen);
        if (found !== undefined) return found;
      }
    }
    for (const specifier of exports.stars) {
      const target = resolveImport(file, specifier, this.files, this.aliases);
      if (target === undefined) continue;
      const found = await this.exported(target, name, pick, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** Re-exports of a module. Read on demand: most files are never asked. */
  private async exportsOf(file: string): Promise<ModuleExports> {
    const cached = this.exportsCache.get(file);
    if (cached !== undefined) return cached;

    const named = new Map<string, ImportBinding>();
    const stars: string[] = [];
    let contents = '';
    try {
      contents = await readRepoText(path.join(this.root, file));
    } catch {
      // An unreadable barrel simply resolves nothing.
    }
    const source = parseSourceFile(file, contents);
    const imported = new Map<string, ImportBinding>();

    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const specifier = literalString(statement.moduleSpecifier);
        const bindings = statement.importClause?.namedBindings;
        if (specifier === undefined || bindings === undefined || !ts.isNamedImports(bindings)) continue;
        for (const element of bindings.elements) {
          imported.set(element.name.text, { specifier, imported: (element.propertyName ?? element.name).text });
        }
      }
      if (!ts.isExportDeclaration(statement)) continue;
      const specifier = literalString(statement.moduleSpecifier);
      const clause = statement.exportClause;
      if (clause === undefined) {
        if (specifier !== undefined) stars.push(specifier);
        continue;
      }
      if (!ts.isNamedExports(clause)) continue;
      for (const element of clause.elements) {
        const original = (element.propertyName ?? element.name).text;
        const binding = specifier === undefined ? imported.get(original) : { specifier, imported: original };
        if (binding !== undefined) named.set(element.name.text, binding);
      }
    }

    const result = { named, stars };
    this.exportsCache.set(file, result);
    return result;
  }
}

interface Assembled {
  readonly table: RawTable;
  readonly columns: readonly RawColumn[];
  /** Property key -> database column name. */
  readonly names: ReadonlyMap<string, string>;
  readonly relations: KeyedRelation[];
}

async function assemble(
  scans: readonly DrizzleFileScan[],
  resolver: Resolver,
  snakeCase: boolean,
): Promise<SchemaProviderResult> {
  const gaps: Gap[] = scans.flatMap((scan) => [...scan.gaps]);
  const assembled = new Map<RawTable, Assembled>();
  let namedFromKey = 0;

  for (const scan of scans) {
    for (const table of scan.tables) {
      const columns: RawColumn[] = [];
      const dropped: string[] = [];

      // Columns spread in from another file, then the table's own on top.
      for (const spread of table.spreads) {
        const shared = await resolver.sharedColumns(table.file, spread);
        if (shared === undefined) dropped.push(`...${spread.imported}`);
        else columns.push(...shared);
      }
      for (const column of table.columns) {
        if (column.builderImport === undefined) {
          columns.push(column);
          continue;
        }
        // An imported builder counts only if that import is a Drizzle enum or
        // custom type; an arbitrary helper proves nothing about the column.
        const type = await resolver.builder(table.file, column.builderImport);
        if (type === undefined) dropped.push(column.key);
        else columns.push({ ...column, type });
      }

      if (dropped.length > 0) {
        gaps.push({
          extractor: 'schema',
          kind: 'drizzle-column-unresolved',
          message:
            `Column(s) ${dropped.map((key) => `'${key}'`).join(', ')} of '${table.name}' come from an import ` +
            'that could not be followed to a Drizzle column builder, so they are not listed.',
          source: table.source,
        });
      }

      const names = new Map<string, string>();
      for (const column of columns) {
        if (column.dbName === undefined) namedFromKey += 1;
        names.set(column.key, column.dbName ?? (snakeCase ? drizzleSnakeCase(column.key) : column.key));
      }
      assembled.set(table, { table, columns, names, relations: [] });
    }
  }

  // Foreign keys declared on columns and in the table's extra config.
  for (const item of assembled.values()) {
    const { table, names } = item;
    const link = async (columns: readonly [string, ...string[]], target: VariableRef, source: Gap['source']): Promise<void> => {
      const resolved = await resolver.table(table.file, target);
      const [field] = columns;
      item.relations.push({
        field,
        targetModel: resolved?.name ?? target.variable,
        cardinality: 'many-to-one',
        key: { kind: 'foreign-key', columns, ...(source === undefined ? {} : { source }) },
      });
      if (resolved === undefined) {
        gaps.push({
          extractor: 'schema',
          kind: 'drizzle-reference-unresolved',
          message:
            `'${table.name}.${field}' references '${target.variable}', which could not be followed to a Drizzle ` +
            'table in this repository. The variable name is shown in place of the table name.',
          ...(source === undefined ? {} : { source }),
        });
      }
    };

    for (const column of item.columns) {
      if (column.reference !== undefined) await link([names.get(column.key) ?? column.key], column.reference, column.source);
    }
    for (const foreignKey of table.foreignKeys) {
      const [first, ...rest] = foreignKey.keys.map((key) => names.get(key) ?? key);
      if (first !== undefined) await link([first, ...rest], foreignKey.target, table.source);
    }
  }

  // relations(): attached to the table the first argument names.
  for (const scan of scans) {
    for (const declared of scan.relations) {
      const owner = await resolver.table(scan.file, declared.owner);
      const item = owner === undefined ? undefined : assembled.get(owner);
      if (item === undefined) {
        gaps.push({
          extractor: 'schema',
          kind: 'drizzle-relations-owner-unresolved',
          message:
            `relations(${declared.owner.variable}, ...) names a table that could not be found in this ` +
            'repository, so its relations are not listed.',
          source: declared.source,
        });
        continue;
      }

      for (const relation of declared.relations) {
        const target = await resolver.table(scan.file, relation.target);
        if (target === undefined) {
          gaps.push({
            extractor: 'schema',
            kind: 'drizzle-reference-unresolved',
            message:
              `Relation '${item.table.name}.${relation.field}' targets '${relation.target.variable}', which could ` +
              'not be followed to a Drizzle table. The variable name is shown in place of the table name.',
            source: relation.source,
          });
        }
        item.relations.push({
          field: relation.field,
          targetModel: target?.name ?? relation.target.variable,
          cardinality: relationCardinality(relation.kind, relation.fieldKeys, item),
          key: relationKey(relation, item, target === undefined ? undefined : assembled.get(target)),
        });
      }
    }
  }

  if (namedFromKey > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'drizzle-column-name-from-key',
      message: snakeCase
        ? `${namedFromKey} Drizzle column(s) declare no database name. A Drizzle config sets casing to ` +
          'snake_case, so their property keys were converted to snake_case.'
        : `${namedFromKey} Drizzle column(s) declare no database name, so the property key is shown as ` +
          "written. If the database connection sets a 'casing' option that docgen did not see, the real " +
          'column names differ.',
    });
  }

  const entries = [...assembled.values()]
    .map(toEntry)
    .sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file));
  return entries.length === 0 && gaps.length === 0 ? EMPTY_RESULT : { entries, gaps: sortGaps(gaps) };
}

/**
 * `many` is the one side. `one` with `fields` holds the foreign key: it is
 * many-to-one unless that key is itself unique, which makes it one-to-one.
 * `one` without `fields` is the far side of a one-to-one.
 */
function relationCardinality(
  kind: 'one' | 'many',
  fieldKeys: readonly string[],
  owner: Assembled,
): NonNullable<SchemaRelation['cardinality']> {
  if (kind === 'many') return 'one-to-many';
  if (fieldKeys.length === 0) return 'one-to-one';
  if (fieldKeys.length > 1) return 'many-to-one';

  const key = fieldKeys[0] as string;
  const column = owner.columns.find((candidate) => candidate.key === key);
  const solePrimaryKey =
    column?.primaryKey === true || owner.table.compositeKeys.some((keys) => keys.length === 1 && keys[0] === key);
  const uniqueIndex = owner.table.indexes.some((index) => index.unique && index.keys.length === 1 && index.keys[0] === key);
  return column?.unique === true || solePrimaryKey || uniqueIndex ? 'one-to-one' : 'many-to-one';
}

/** `fields` and `references` name the key; Drizzle pairs the other end by `relationName`, or by there being only one. */
function relationKey(relation: RawRelation, owner: Assembled, target: Assembled | undefined): NonNullable<KeyedRelation['key']> {
  const base = {
    kind: 'navigation' as const,
    collection: relation.kind === 'many',
    pair: relation.name ?? '',
    source: relation.source,
  };
  if (relation.fieldKeys.length === 0) return { ...base, keySide: 'target' };
  return {
    ...base,
    keySide: 'source',
    columns: relation.fieldKeys.map((key) => owner.names.get(key) ?? key),
    ...(relation.referenceKeys.length === 0 || target === undefined
      ? {}
      : { targetColumns: relation.referenceKeys.map((key) => target.names.get(key) ?? key) }),
  };
}

function toEntry(item: Assembled): SchemaEntry {
  const { table, names } = item;
  const compositeKeyMembers = new Set(table.compositeKeys.flat());

  const byName = new Map<string, SchemaField>();
  for (const column of item.columns) {
    const isPrimaryKey = column.primaryKey || compositeKeyMembers.has(column.key);
    const name = names.get(column.key) ?? column.key;
    byName.set(name, {
      name,
      type: column.type,
      nullable: !column.notNull && !isPrimaryKey,
      ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
      ...(column.unique ? { isUnique: true } : {}),
      ...(column.defaultValue === undefined ? {} : { defaultValue: column.defaultValue }),
    });
  }

  const indexes: SchemaIndex[] = table.indexes
    .map((index) => ({
      ...(index.name === undefined ? {} : { name: index.name }),
      fields: index.keys.map((key) => names.get(key) ?? key),
      ...(index.unique ? { unique: true } : {}),
      ...(index.partial === true ? { partial: true } : {}),
    }))
    .sort((a, b) => compareStrings(a.name ?? '', b.name ?? '') || compareStrings(a.fields.join(','), b.fields.join(',')));

  const seen = new Set<string>();
  const relations = item.relations
    .filter((relation) => {
      const identity = `${relation.field}\u0000${relation.targetModel}\u0000${relation.cardinality ?? ''}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    })
    .sort((a, b) => compareStrings(a.field, b.field) || compareStrings(a.targetModel, b.targetModel));

  return {
    id: `schema:table:${table.name}`,
    source: table.source,
    extractionMethod: 'ast',
    certainty: 'high',
    name: table.name,
    kind: table.kind,
    ...(table.variable === table.name ? {} : { modelName: table.variable }),
    fields: [...byName.values()].sort((a, b) => compareStrings(a.name, b.name)),
    indexes,
    ...relationsOf(relations),
  };
}

function sortGaps(gaps: readonly Gap[]): readonly Gap[] {
  return [...gaps].sort(
    (a, b) =>
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
      (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
      compareStrings(a.message, b.message),
  );
}

/**
 * Where drizzle-kit writes generated SQL migrations.
 *
 * Those files are derived from the schema above. Read as a second schema they
 * double-count every table and report the two as having drifted, so the caller
 * excludes them from the SQL reader — as it does for Prisma's migrations.
 */
export async function drizzleGeneratedMigrationGlobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<readonly string[]> {
  const configs = (
    await fg(['**/drizzle.config.{ts,mts,cts,js,mjs,cjs}'], {
      cwd: args.root,
      ignore: [...args.exclude],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const globs = new Set<string>();
  for (const config of configs) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, config));
    } catch {
      continue;
    }
    // drizzle-kit's default output directory, relative to the config file.
    let out: string | undefined = 'drizzle';
    walk(parseSourceFile(config, contents), (node) => {
      if (ts.isPropertyAssignment(node) && propertyKey(node.name) === 'out') out = literalString(node.initializer);
    });
    // A computed `out` cannot be read. The conventional locations are excluded
    // instead; the journal search below finds the real one when it exists.
    if (out === undefined) {
      const conventional = path.posix.normalize(path.posix.join(path.posix.dirname(config), 'drizzle'));
      if (!conventional.startsWith('..')) globs.add(`${conventional}/**`);
      globs.add('**/drizzle/migrations/**');
      continue;
    }
    const directory = path.posix.normalize(path.posix.join(path.posix.dirname(config), out)).replace(/\/+$/, '');
    if (directory === '.' || directory.startsWith('..')) continue;
    globs.add(`${directory}/**`);
  }
  // `meta/_journal.json` is written only by drizzle-kit, next to the SQL it
  // generates. It proves an output directory whatever the config says.
  if (configs.length > 0) {
    const journals = await fg(['**/meta/_journal.json'], { cwd: args.root, ignore: [...args.exclude], onlyFiles: true });
    for (const journal of journals.map(toPosix)) {
      const directory = path.posix.dirname(path.posix.dirname(journal));
      if (directory !== '.') globs.add(`${directory}/**`);
    }
  }
  return [...globs].sort(compareStrings);
}
