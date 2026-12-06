import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { singularize } from '../inflect.js';
import {
  RUBY_IGNORE_GLOBS,
  parseRubyArgs,
  readRubySource,
  rubyLiteral,
  rubyLiteralList,
  rubyStatements,
} from '../ruby-source.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

/**
 * The Rails schema dump, `db/schema.rb`.
 *
 * Rails writes this file itself from the live database after every migration,
 * one `create_table` block per table in a fixed layout. That makes it the
 * framework's own statement of the schema rather than application code, so it
 * is read line by line and its entries are high certainty — unlike the
 * migrations, which are arbitrary Ruby and are deliberately not replayed.
 */
const SCHEMA_FILE_GLOBS = ['db/schema.rb', '**/db/schema.rb', 'db/*_schema.rb', '**/db/*_schema.rb'];

/**
 * SQL dumps that restate a schema.rb this provider has read.
 *
 * A Rails app keeps one dump format, but a repository that switched formats
 * often still holds both `db/schema.rb` and `db/structure.sql`. Reading the
 * second through the SQL provider listed every table twice and reported the
 * two as having drifted. Globs are returned only for a `db/` directory whose
 * schema.rb actually yielded tables; a lone structure.sql is still read.
 */
export async function railsStructureSqlGlobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<readonly string[]> {
  const files = (
    await fg(SCHEMA_FILE_GLOBS, {
      cwd: args.root,
      ignore: [...args.exclude, ...RUBY_IGNORE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const directories = new Set<string>();
  for (const file of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    if (parseRailsSchema(file, contents).entries.length > 0) directories.add(path.posix.dirname(file));
  }
  return [...directories]
    .sort(compareStrings)
    .flatMap((directory) => [`${directory}/structure.sql`, `${directory}/*_structure.sql`]);
}

export const railsSchemaProvider: SchemaProvider = {
  id: 'rails-schema',
  name: 'Rails schema.rb',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const ignore = [...context.exclude, ...RUBY_IGNORE_GLOBS];
    const files = (
      await fg(SCHEMA_FILE_GLOBS, {
        cwd: context.root,
        ignore,
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort(compareStrings);

    const entries: SchemaEntry[] = [];
    const gaps: Gap[] = [];

    for (const file of [...new Set(files)]) {
      let contents: string;
      try {
        contents = await fs.readFile(path.join(context.root, file), 'utf8');
      } catch {
        continue;
      }
      const parsed = parseRailsSchema(file, contents);
      entries.push(...parsed.entries);
      gaps.push(...parsed.gaps);
    }

    if (files.length === 0) {
      // Migrations without a dump: replaying arbitrary Ruby would be guesswork.
      const migrations = (
        await fg(['db/migrate/*.rb', '**/db/migrate/*.rb'], { cwd: context.root, ignore, onlyFiles: true })
      )
        .map(toPosix)
        .sort(compareStrings);
      const structure = await fg(['db/structure.sql', '**/db/structure.sql'], {
        cwd: context.root,
        ignore,
        onlyFiles: true,
      });
      if (migrations.length > 0 && structure.length === 0) {
        gaps.push({
          extractor: 'schema',
          kind: 'rails-schema-file-missing',
          message:
            `${migrations.length} Rails migration(s) were found but no db/schema.rb or db/structure.sql. ` +
            'Migrations are not replayed, so the database schema is not documented. Run `rails db:schema:dump` ' +
            'and commit the result.',
          source: { file: migrations[0] as string },
        });
      }
    }

    return entries.length === 0 && gaps.length === 0 ? EMPTY_RESULT : { entries, gaps };
  },
};

interface TableDraft {
  readonly name: string;
  readonly line: number;
  readonly fields: SchemaField[];
  readonly indexes: SchemaIndex[];
  readonly relations: SchemaRelation[];
}

export function parseRailsSchema(
  file: string,
  contents: string,
): { readonly entries: readonly SchemaEntry[]; readonly gaps: readonly Gap[] } {
  const tables = new Map<string, TableDraft>();
  const gaps: Gap[] = [];
  let current: TableDraft | undefined;
  // Rails 7 stamps the dump with its version; from 5.1 an implicit key is a
  // bigint. Older dumps carry no version, and there the implicit key was an
  // integer before 5.1 — so without the stamp the type cannot be told.
  const versioned = /ActiveRecord::Schema\[\d/.test(contents);
  const implicitKeys: string[] = [];

  for (const statement of rubyStatements(readRubySource(contents))) {
    const createTable = /^create_table\s+([\s\S]*?)\s+do\s*\|\w+\|\s*$/.exec(statement.code);
    if (createTable?.[1] !== undefined) {
      const args = parseRubyArgs(createTable[1]);
      const name = rubyLiteral(args.positional[0] ?? '');
      if (name === undefined) {
        current = undefined;
        continue;
      }
      current = { name, line: statement.line, fields: [], indexes: [], relations: [] };
      tables.set(name, current);
      const keys = primaryKeyFields(args.options, versioned ? 'bigint' : 'primary_key');
      if (!versioned && keys.some((key) => key.type === 'primary_key')) implicitKeys.push(name);
      current.fields.push(...keys);
      continue;
    }

    if (/^end\b/.test(statement.masked)) {
      current = undefined;
      continue;
    }

    const column = /^t\.([a-z_]\w*)\s*([\s\S]*)$/.exec(statement.code);
    if (column !== null && current !== undefined) {
      readColumn(current, column[1] as string, parseRubyArgs(stripParens(column[2] as string)));
      continue;
    }

    const foreignKey = /^add_foreign_key\s+([\s\S]*)$/.exec(statement.code);
    if (foreignKey?.[1] !== undefined) {
      const args = parseRubyArgs(stripParens(foreignKey[1]));
      const from = rubyLiteral(args.positional[0] ?? '');
      const to = rubyLiteral(args.positional[1] ?? '');
      const table = from === undefined ? undefined : tables.get(from);
      if (table === undefined || to === undefined) continue;
      const columnOption = args.options.get('column');
      const field = columnOption === undefined ? `${singularize(to)}_id` : rubyLiteral(columnOption);
      if (field !== undefined) table.relations.push({ field, targetModel: to, cardinality: 'many-to-one' });
      continue;
    }

    const addIndex = /^add_index\s+([\s\S]*)$/.exec(statement.code);
    if (addIndex?.[1] !== undefined) {
      const args = parseRubyArgs(stripParens(addIndex[1]));
      const table = tables.get(rubyLiteral(args.positional[0] ?? '') ?? '');
      if (table !== undefined) pushIndex(table, args.positional[1], args.options);
    }
  }

  const entries: SchemaEntry[] = [...tables.values()].map((table) => {
    const uniqueColumns = new Set(
      table.indexes.filter((index) => index.unique === true && index.fields.length === 1).map((index) => index.fields[0]),
    );
    return {
      id: `schema:table:${table.name}`,
      source: { file, line: table.line },
      extractionMethod: 'schema' as const,
      certainty: 'high' as const,
      name: table.name,
      kind: 'table' as const,
      fields: table.fields
        .map((field) => (uniqueColumns.has(field.name) ? { ...field, isUnique: true } : field))
        .sort((a, b) => compareStrings(a.name, b.name)),
      indexes: table.indexes,
      relations: [...table.relations].sort((a, b) => compareStrings(a.field, b.field)),
    };
  });

  if (implicitKeys.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'rails-implicit-primary-key-type',
      message:
        `${implicitKeys.length} table(s) rely on Rails' implicit 'id' key and the schema dump carries no Rails ` +
        'version, so whether that key is an integer (before Rails 5.1) or a bigint is not known: ' +
        `${[...implicitKeys].sort(compareStrings).join(', ')}.`,
      source: { file },
    });
  }

  return { entries: entries.sort((a, b) => compareStrings(a.name, b.name)), gaps };
}

function stripParens(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1) : trimmed;
}

/** The key Rails creates for `create_table`: `id bigint` unless told otherwise. */
function primaryKeyFields(options: ReadonlyMap<string, string>, implicitType: string): readonly SchemaField[] {
  const id = options.get('id');
  const primaryKey = options.get('primary_key');
  // A composite or renamed key is declared on the columns themselves.
  if (id === 'false') return [];
  if (primaryKey !== undefined && rubyLiteral(primaryKey) === undefined) return [];
  const type = id === undefined ? implicitType : (rubyLiteral(id) ?? implicitType);
  return [{ name: primaryKey === undefined ? 'id' : (rubyLiteral(primaryKey) as string), type, nullable: false, isPrimaryKey: true }];
}

function readColumn(
  table: TableDraft,
  method: string,
  args: ReturnType<typeof parseRubyArgs>,
): void {
  if (method === 'index') {
    pushIndex(table, args.positional[0], args.options);
    return;
  }
  if (method === 'timestamps') {
    table.fields.push(
      { name: 'created_at', type: 'datetime', nullable: false },
      { name: 'updated_at', type: 'datetime', nullable: false },
    );
    return;
  }
  // Constraints and exclusion rules are not columns.
  if (method === 'check_constraint' || method === 'exclusion_constraint' || method === 'unique_constraint') return;

  const nullable = args.options.get('null') !== 'false';
  const defaultValue = args.options.get('default');

  if (method === 'references' || method === 'belongs_to') {
    for (const written of args.positional) {
      const name = rubyLiteral(written);
      if (name === undefined) continue;
      const typeOption = args.options.get('type');
      table.fields.push({ name: `${name}_id`, type: (typeOption && rubyLiteral(typeOption)) || 'bigint', nullable });
      if (args.options.get('polymorphic') === 'true') {
        table.fields.push({ name: `${name}_type`, type: 'string', nullable });
      }
    }
    return;
  }

  // `t.column "name", :type` spells the type as an argument.
  const names = method === 'column' ? args.positional.slice(0, 1) : args.positional;
  const type = method === 'column' ? (rubyLiteral(args.positional[1] ?? '') ?? 'unknown') : method;
  for (const written of names) {
    const name = rubyLiteral(written);
    if (name === undefined) continue;
    table.fields.push({
      name,
      type,
      nullable: method === 'primary_key' ? false : nullable,
      ...(method === 'primary_key' ? { isPrimaryKey: true } : {}),
      ...(defaultValue === undefined ? {} : { defaultValue }),
    });
  }
}

function pushIndex(table: TableDraft, columns: string | undefined, options: ReadonlyMap<string, string>): void {
  const fields = columns === undefined ? undefined : rubyLiteralList(columns);
  // An expression index (`"lower(email)"`) still names what it covers; a computed list does not.
  if (fields === undefined || fields.length === 0) return;
  const nameOption = options.get('name');
  const name = nameOption === undefined ? undefined : rubyLiteral(nameOption);
  table.indexes.push({
    ...(name === undefined ? {} : { name }),
    fields,
    ...(options.get('unique') === 'true' ? { unique: true } : {}),
  });
}
