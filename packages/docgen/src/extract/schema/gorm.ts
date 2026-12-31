import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { resolveGoImportDir } from '../endpoints/go-packages.js';
import { GO_SCHEMA_IGNORE, goSnakeCase, parseGormStructs } from './gorm-parse.js';
import type { GormFileParse, GormRawField, GormStruct } from './gorm-parse.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

export { goSnakeCase, parseGormStructs } from './gorm-parse.js';
export type { GormFileParse, GormRawField, GormStruct } from './gorm-parse.js';

/**
 * GORM models.
 *
 * A GORM table is an ordinary Go struct; nothing in its declaration says
 * "model". What makes it one is how it is used, so this reads three signals —
 * an embedded `gorm.Model`, a `gorm:"..."` tag, or an appearance in
 * `AutoMigrate(...)` — and treats a struct with none of them as plain data.
 *
 * Each file is read from its Go syntax tree (gorm-parse.ts), so entries are
 * `ast` / high certainty. Names that GORM derives by convention rather than
 * reading from the source are still reported as such: the tree proves what
 * the struct says, not what a NamingStrategy configured at runtime does.
 */

/** GORM's default table name: the struct name, snake-cased and pluralised. */
export function gormTableName(structName: string): string {
  const snake = goSnakeCase(structName);
  if (/[^aeiou]y$/.test(snake)) return `${snake.slice(0, -1)}ies`;
  if (/(?:s|x|z|ch|sh)$/.test(snake)) return `${snake}es`;
  return `${snake}s`;
}

/** `column:email;uniqueIndex` -> lower-cased setting names. GORM itself matches them case-insensitively. */
function tagSettings(tag: string | undefined): ReadonlyMap<string, string> {
  const settings = new Map<string, string>();
  for (const part of (tag ?? '').split(';')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(':');
    if (colon === -1) settings.set(trimmed.toLowerCase(), '');
    else settings.set(trimmed.slice(0, colon).trim().toLowerCase(), trimmed.slice(colon + 1).trim());
  }
  return settings;
}

interface Located {
  readonly dir: string;
  readonly parse: GormFileParse;
  readonly struct: GormStruct;
}

const GORM_MODEL_FIELDS: readonly GormRawField[] = Object.freeze([
  { name: 'ID', type: 'uint', gormTag: 'primaryKey' },
  { name: 'CreatedAt', type: 'time.Time' },
  { name: 'UpdatedAt', type: 'time.Time' },
  { name: 'DeletedAt', type: 'gorm.DeletedAt', gormTag: 'index' },
]);

/** Types that belong to a request, never to a table row. */
const HTTP_CONTEXT_TYPE = /\b(?:gin\.Context|echo\.Context|fiber\.Ctx|http\.Request|http\.ResponseWriter|context\.Context)\b/;

const NULLABLE_TYPE = /^(?:\*|sql\.Null|gorm\.DeletedAt$|null\.|pgtype\.)/;

/** Turn every parsed file into schema entries. Pure: no file system. */
export function buildGormSchema(parses: readonly GormFileParse[]): SchemaProviderResult {
  const dirOf = (file: string): string => {
    const dir = path.posix.dirname(file);
    return dir === '.' ? '' : dir;
  };
  const all: Located[] = parses.flatMap((parse) =>
    parse.structs.map((struct) => ({ dir: dirOf(parse.file), parse, struct })),
  );
  const dirs = new Set(all.map((item) => item.dir));
  const key = (dir: string, name: string): string => `${dir}\u0000${name}`;
  const byKey = new Map<string, Located>();
  for (const item of all) if (!byKey.has(key(item.dir, item.struct.name))) byKey.set(key(item.dir, item.struct.name), item);

  /** The struct a type name refers to, from the point of view of the file that wrote it. */
  const resolve = (from: GormFileParse, typeName: string): Located | undefined => {
    const [first, second] = typeName.split('.');
    if (first === undefined) return undefined;
    if (second === undefined) return byKey.get(key(dirOf(from.file), first));
    const importPath = from.imports.get(first);
    const dir = importPath === undefined ? undefined : resolveGoImportDir(importPath, dirs);
    return dir === undefined ? undefined : byKey.get(key(dir, second));
  };

  const isTagged = (item: Located, seen: ReadonlySet<Located> = new Set()): boolean => {
    if (seen.has(item)) return false;
    if (item.struct.embedded.includes('gorm.Model')) return true;
    if (item.struct.fields.some((field) => field.gormTag !== undefined)) return true;
    return item.struct.embedded.some((name) => {
      const target = resolve(item.parse, name);
      return target !== undefined && isTagged(target, new Set([...seen, item]));
    });
  };

  const migrated = new Set<Located>();
  const named = new Set<Located>();
  for (const parse of parses) {
    for (const item of parse.migrated) {
      const target = resolve(parse, item.qualifier === undefined ? item.name : `${item.qualifier}.${item.name}`);
      if (target !== undefined) migrated.add(target);
    }
    for (const name of parse.tableNames.keys()) {
      const target = byKey.get(key(dirOf(parse.file), name));
      if (target !== undefined) named.add(target);
    }
  }
  const ambiguous: Located[] = [];
  /** A primary key, by tag or by GORM's `ID` convention, on the struct or a base it embeds. */
  const hasKey = (item: Located, seen: ReadonlySet<Located>): boolean => {
    if (seen.has(item)) return false;
    if (item.struct.embedded.includes('gorm.Model')) return true;
    const keyed = item.struct.fields.some((field) => {
      const settings = tagSettings(field.gormTag);
      return field.name === 'ID' || settings.has('primarykey') || settings.has('primary_key');
    });
    if (keyed) return true;
    return item.struct.embedded.some((name) => {
      const target = resolve(item.parse, name);
      return target !== undefined && hasKey(target, new Set([...seen, item]));
    });
  };
  const models = all.filter((item) => {
    // Stated outright: migrated, given a table name, or built on gorm.Model.
    if (migrated.has(item) || named.has(item) || item.struct.embedded.includes('gorm.Model')) return true;
    // A repository that lists its tables in AutoMigrate has told us which
    // structs are tables. Anything else that merely looks like one (a
    // serializer embedding a model, a shared base struct) is not.
    if (migrated.size > 0) return false;
    return looksLikeModel(item);
  });

  /**
   * With no AutoMigrate to go by, a struct is taken for a table when it carries
   * GORM tags (its own, or through an embedded base struct) and is not itself
   * such a base. A struct holding a request context is a view of a model, not
   * a model, however much of one it embeds.
   */
  function looksLikeModel(item: Located): boolean {
    if (!isTagged(item)) return false;
    // Tags alone do not make a table: a struct that a raw query is scanned
    // into carries `column:` tags too. Without a primary key there is nothing
    // to tell the two apart, so it is reported instead of listed.
    if (!hasKey(item, new Set())) {
      if (!item.struct.fields.some((field) => HTTP_CONTEXT_TYPE.test(field.type))) ambiguous.push(item);
      return false;
    }
    if (item.struct.fields.some((field) => HTTP_CONTEXT_TYPE.test(field.type))) return false;
    const embedsATable = item.struct.embedded.some((name) => {
      const target = resolve(item.parse, name);
      return target !== undefined && (named.has(target) || target.struct.embedded.includes('gorm.Model'));
    });
    if (embedsATable) return false;
    // Embedded by another would-be table: this is that table's base struct.
    // Being embedded by a view does not make a model any less of a table.
    return !all.some(
      (other) =>
        !other.struct.fields.some((field) => HTTP_CONTEXT_TYPE.test(field.type)) &&
        other.struct.embedded.some((name) => resolve(other.parse, name) === item),
    );
  }
  const modelSet = new Set(models);

  // Unread AutoMigrate arguments and syntax errors, found while reading each file.
  const gaps: Gap[] = parses.flatMap((parse) => parse.gaps ?? []);
  // A struct embedded as a field of a table is a group of its columns, not a
  // table that went unrecognised.
  const embeddedAsField = new Set<Located>();
  for (const item of all) {
    for (const field of item.struct.fields) {
      if (!tagSettings(field.gormTag).has('embedded')) continue;
      const target = resolve(item.parse, field.type.replace(/^\*/, ''));
      if (target !== undefined) embeddedAsField.add(target);
    }
  }
  const unclear = ambiguous.filter((item) => !embeddedAsField.has(item) && !modelSet.has(item));
  if (unclear.length > 0) {
    const first = unclear[0] as Located;
    gaps.push({
      extractor: 'schema',
      kind: 'gorm-model-ambiguous',
      message:
        `${unclear.length} struct(s) carry gorm tags but no primary key, TableName(), gorm.Model or AutoMigrate entry, so ` +
        'docgen cannot tell a table from a query-result struct and lists neither: ' +
        `${unclear.map((item) => item.struct.name).sort(compareStrings).join(', ')}.`,
      source: { file: first.struct.file, line: first.struct.line },
    });
  }
  if (models.length === 0) return gaps.length === 0 ? EMPTY_RESULT : { entries: [], gaps };
  const derived: string[] = [];
  const tableOf = new Map<Located, string>();
  for (const item of models) {
    const declared = [...parses]
      .filter((parse) => dirOf(parse.file) === item.dir && parse.tableNames.has(item.struct.name))
      .map((parse) => parse.tableNames.get(item.struct.name))[0];
    const hasMethod = parses.some((parse) => dirOf(parse.file) === item.dir && parse.tableNames.has(item.struct.name));
    const name = declared ?? gormTableName(item.struct.name);
    tableOf.set(item, name);
    if (declared !== undefined) continue;
    if (hasMethod) {
      gaps.push({
        extractor: 'schema',
        kind: 'gorm-table-name-unresolved',
        message:
          `'${item.struct.name}' has a TableName() method that does not return a string literal, so its table is ` +
          `listed under GORM's default name '${name}', which is probably not the real one.`,
        source: { file: item.struct.file, line: item.struct.line },
      });
    } else derived.push(name);
  }

  /** A struct's own fields plus everything it embeds, in declaration order. */
  const flatten = (item: Located, seen: ReadonlySet<Located>): { field: GormRawField; from: GormFileParse }[] => {
    const out: { field: GormRawField; from: GormFileParse }[] = [];
    for (const name of item.struct.embedded) {
      if (name === 'gorm.Model') {
        out.push(...GORM_MODEL_FIELDS.map((field) => ({ field, from: item.parse })));
        continue;
      }
      const target = resolve(item.parse, name);
      if (target === undefined || seen.has(target)) {
        gaps.push({
          extractor: 'schema',
          kind: 'gorm-embedded-struct-unresolved',
          message:
            `'${item.struct.name}' embeds '${name}', which is not defined in this repository, so any columns it ` +
            'contributes are missing from this table.',
          source: { file: item.struct.file, line: item.struct.line },
        });
        continue;
      }
      out.push(...flatten(target, new Set([...seen, item])));
    }
    out.push(...item.struct.fields.map((field) => ({ field, from: item.parse })));
    return out;
  };

  const entries: SchemaEntry[] = models.map((item) => {
    const flat = flatten(item, new Set()).filter(({ field }) => /^[A-Z]/.test(field.name));
    const fieldNames = new Set(flat.map(({ field }) => field.name));
    const fields: SchemaField[] = [];
    const relations: KeyedRelation[] = [];
    const indexGroups = new Map<string, { name?: string; fields: string[]; unique: boolean; partial?: boolean }>();
    let anonymousIndexes = 0;

    const addField = (field: GormRawField, from: GormFileParse, prefix: string, depth: number): void => {
      const settings = tagSettings(field.gormTag);
      // GORM v2 permissions: `-` and `-:all` mean the field is never read,
      // written or migrated. `-:migration` only keeps AutoMigrate from
      // creating it — PhotoPrism tags 25 of its associations that way to stop
      // GORM adding foreign-key constraints — and `->` / `<-` limit reads and
      // writes; all of these are still columns or relations of the model.
      const ignored = settings.get('-');
      if (ignored === '' || ignored?.toLowerCase() === 'all') return;

      // A field tagged `embedded` is not a column; the fields of its struct
      // are, each under the `embeddedPrefix` when one is given.
      if (settings.has('embedded')) {
        const embeddedTarget = resolve(from, field.type.replace(/^\*/, ''));
        if (embeddedTarget === undefined || depth > 4) {
          gaps.push({
            extractor: 'schema',
            kind: 'gorm-embedded-struct-unresolved',
            message:
              `'${item.struct.name}' embeds the field '${field.name}' of type '${field.type}', which is not defined in this ` +
              'repository, so the columns it contributes are missing from this table.',
            source: { file: item.struct.file, line: item.struct.line },
          });
          return;
        }
        const embeddedPrefix = `${prefix}${settings.get('embeddedprefix') ?? ''}`;
        for (const inner of flatten(embeddedTarget, new Set())) {
          if (/^[A-Z]/.test(inner.field.name)) addField(inner.field, inner.from, embeddedPrefix, depth + 1);
        }
        return;
      }

      const isSlice = field.type.startsWith('[]');
      const baseType = field.type.replace(/^\[\]/, '').replace(/^\*/, '');
      const target = resolve(from, baseType);
      if (target !== undefined && modelSet.has(target)) {
        relations.push(relationOf(field, settings, isSlice, target));
        return;
      }

      const column = `${prefix}${settings.get('column') ?? goSnakeCase(field.name)}`;
      const isPrimaryKey = settings.has('primarykey') || settings.has('primary_key');
      const isNotNull = settings.has('not null') || isPrimaryKey;
      const defaultValue = settings.get('default');
      for (const kind of ['index', 'uniqueindex'] as const) {
        if (!settings.has(kind)) continue;
        const indexName = (settings.get(kind) ?? '').split(',')[0]?.trim() ?? '';
        const groupKey = indexName === '' ? `\u0000${(anonymousIndexes += 1)}` : `${kind}:${indexName}`;
        const group = indexGroups.get(groupKey) ?? {
          ...(indexName === '' ? {} : { name: indexName }),
          fields: [],
          unique: kind === 'uniqueindex',
        };
        group.fields.push(column);
        // `uniqueIndex:idx,where:deleted_at IS NULL` is unique over some rows only.
        if (/,\s*where\s*:/i.test(settings.get(kind) ?? '')) group.partial = true;
        indexGroups.set(groupKey, group);
      }
      fields.push({
        name: column,
        type: field.type,
        ...(isNotNull ? { nullable: false } : NULLABLE_TYPE.test(field.type) ? { nullable: true } : {}),
        ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
        ...(settings.has('unique') ? { isUnique: true } : {}),
        ...(defaultValue === undefined ? {} : { defaultValue }),
      });
    };
    for (const { field, from } of flat) addField(field, from, '', 0);

    function relationOf(
      field: GormRawField,
      settings: ReadonlyMap<string, string>,
      isSlice: boolean,
      target: Located,
    ): KeyedRelation {
      const key = keyOf(field, settings, isSlice, target);
      const base = { field: field.name, targetModel: tableOf.get(target) ?? target.struct.name, key };
      if (settings.has('many2many')) return { ...base, cardinality: 'many-to-many' };
      if (isSlice) return { ...base, cardinality: 'one-to-many' };
      // The side holding the foreign key is the many side. GORM's convention
      // puts it at `<Field>ID` on this struct for belongs-to, and at
      // `<Owner>ID` on the other struct for has-one.
      const foreignKey = settings.get('foreignkey');
      if (fieldNames.has(foreignKey ?? `${field.name}ID`)) return { ...base, cardinality: 'many-to-one' };
      const targetFields = new Set(target.struct.fields.map((candidate) => candidate.name));
      if (targetFields.has(foreignKey ?? `${item.struct.name}ID`)) return { ...base, cardinality: 'one-to-one' };
      // Neither side proves it. Omitted rather than guessed.
      return base;
    }

    /** Where GORM keeps the key, in the same order it looks: this struct, then the other. */
    function keyOf(
      field: GormRawField,
      settings: ReadonlyMap<string, string>,
      isSlice: boolean,
      target: Located,
    ): NonNullable<KeyedRelation['key']> {
      const base = { kind: 'navigation' as const, collection: isSlice };
      const through = settings.get('many2many');
      if (through !== undefined) return { ...base, keySide: 'join-table', ...(through === '' ? {} : { through }) };
      const written = settings.get('foreignkey')?.split(',').map((name) => name.trim()).filter((name) => name !== '');
      const columnsOn = (candidates: readonly GormRawField[], names: readonly string[]): readonly string[] | undefined => {
        const columns = names.map((name) => {
          const found = candidates.find((candidate) => candidate.name === name);
          return found === undefined ? undefined : (tagSettings(found.gormTag).get('column') ?? goSnakeCase(name));
        });
        return columns.length > 0 && columns.every((column) => column !== undefined) ? (columns as string[]) : undefined;
      };
      const own = isSlice ? undefined : columnsOn(flat.map((candidate) => candidate.field), written ?? [`${field.name}ID`]);
      if (own !== undefined) return { ...base, keySide: 'source', columns: own };
      const theirs = columnsOn(target.struct.fields, written ?? [`${item.struct.name}ID`]);
      if (theirs !== undefined) return { ...base, keySide: 'target', columns: theirs };
      return isSlice ? { ...base, keySide: 'target' } : base;
    }

    // GORM treats a field named ID as the primary key when none is tagged.
    const resolvedFields = fields.some((field) => field.isPrimaryKey === true)
      ? fields
      : fields.map((field) => (field.name === 'id' ? { ...field, nullable: false, isPrimaryKey: true } : field));

    const indexes: SchemaIndex[] = [...indexGroups.values()].map((group) => ({
      ...(group.name === undefined ? {} : { name: group.name }),
      fields: group.fields,
      ...(group.unique ? { unique: true } : {}),
      ...(group.partial === true ? { partial: true } : {}),
    }));
    // A unique index over a single column makes that column unique.
    const uniqueColumns = new Set(
      indexes.filter((index) => index.unique === true && index.fields.length === 1).map((index) => index.fields[0]),
    );

    const name = tableOf.get(item) as string;
    return {
      id: `schema:table:${name}`,
      source: { file: item.struct.file, line: item.struct.line },
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: 'table',
      ...(name === item.struct.name ? {} : { modelName: item.struct.name }),
      fields: resolvedFields
        .map((field) => (uniqueColumns.has(field.name) ? { ...field, isUnique: true } : field))
        .sort((a, b) => compareStrings(a.name, b.name)),
      indexes: indexes.sort((a, b) => compareStrings(a.fields.join(','), b.fields.join(','))),
      ...relationsOf(relations),
    };
  });

  if (derived.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'gorm-table-name-derived',
      message:
        `${derived.length} GORM model(s) declare no TableName(), so the table name was derived from GORM's default ` +
        `of the snake-cased, pluralised struct name: ${[...derived].sort(compareStrings).join(', ')}. ` +
        'Irregular plurals, and a NamingStrategy or table prefix configured on the connection, may make the real name differ.',
    });
  }

  return {
    entries: entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file)),
    gaps: gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        compareStrings(a.message, b.message),
    ),
  };
}

export const gormProvider: SchemaProvider = {
  id: 'gorm',
  name: 'GORM models',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/*.go'], { cwd: context.root, ignore: [...context.exclude, ...GO_SCHEMA_IGNORE], onlyFiles: true })
    )
      .map(toPosix)
      .sort(compareStrings);
    if (files.length === 0) return EMPTY_RESULT;

    await loadGrammar('go');
    const parses: GormFileParse[] = [];
    for (const relative of files) {
      let contents: string;
      try {
        contents = await fs.readFile(path.join(context.root, relative), 'utf8');
      } catch {
        continue;
      }
      // A file with no struct and no migration call cannot contribute.
      if (!/\bstruct\b|AutoMigrate|TableName/.test(contents)) continue;
      parses.push(parseGormStructs(relative, contents));
    }
    // Without GORM anywhere, a struct with an `ID` field is just a struct.
    if (!parses.some((parse) => parse.usesGorm)) return EMPTY_RESULT;
    return buildGormSchema(parses);
  },
};
