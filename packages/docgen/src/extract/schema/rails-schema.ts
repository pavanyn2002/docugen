import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ancestor, descendants, lineOf, loadGrammar, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { singularize } from '../inflect.js';
import {
  RUBY_TREE_IGNORE_GLOBS,
  rubyArgs,
  rubyBlock,
  rubyBlockParameter,
  rubyBodyStatements,
  rubyLiteral,
  rubyLiteralList,
  rubyMethodName,
} from '../ruby-literals.js';
import type { RubyArgs } from '../ruby-literals.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

/**
 * The Rails schema dump, `db/schema.rb`.
 *
 * Rails writes this file itself from the live database after every migration,
 * one `create_table` block per table in a fixed layout. That makes it the
 * framework's own statement of the schema rather than application code, so its
 * entries are high certainty — unlike the migrations, which are arbitrary Ruby
 * and are deliberately not replayed. It is read from its Ruby syntax tree.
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
      ignore: [...args.exclude, ...RUBY_TREE_IGNORE_GLOBS],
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
    await loadGrammar('ruby');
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
    const ignore = [...context.exclude, ...RUBY_TREE_IGNORE_GLOBS];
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
      await loadGrammar('ruby');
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

/**
 * Read one schema dump. Synchronous: the Ruby grammar must be loaded
 * (`loadGrammar('ruby')`) first.
 */
export function parseRailsSchema(
  file: string,
  contents: string,
): { readonly entries: readonly SchemaEntry[]; readonly gaps: readonly Gap[] } {
  return withTreeSync('ruby', contents, (root) => readSchemaTree(file, contents, root));
}

function readSchemaTree(
  file: string,
  contents: string,
  root: SyntaxNode,
): { readonly entries: readonly SchemaEntry[]; readonly gaps: readonly Gap[] } {
  const tables = new Map<string, TableDraft>();
  const gaps: Gap[] = [];
  // Rails 7 stamps the dump with its version; from 5.1 an implicit key is a
  // bigint. Older dumps carry no version, and there the implicit key was an
  // integer before 5.1 — so without the stamp the type cannot be told.
  const versioned = /ActiveRecord::Schema\[\d/.test(contents);
  const implicitKeys: string[] = [];
  const calls = descendants(root, 'call');
  // A `t.index` inside a table block is not a schema-level statement.
  const topLevel = (call: SyntaxNode): boolean => ancestor(call, 'call') === undefined || isDefineBlockCall(call);

  for (const call of calls) {
    if (rubyMethodName(call) !== 'create_table' || !topLevel(call)) continue;
    const args = rubyArgs(call);
    const name = rubyLiteral(args.positional[0]);
    if (name === undefined) {
      gaps.push({
        extractor: 'schema',
        kind: 'rails-schema-table-unresolved',
        message: `A create_table in ${file} names its table with an expression that is not a literal, so it is not listed.`,
        source: { file, line: lineOf(call) },
      });
      continue;
    }
    const table: TableDraft = { name, line: lineOf(call), fields: [], indexes: [], relations: [] };
    tables.set(name, table);
    const keys = primaryKeyFields(args.options, versioned ? 'bigint' : 'primary_key');
    if (!versioned && keys.some((key) => key.type === 'primary_key')) implicitKeys.push(name);
    table.fields.push(...keys);

    const block = rubyBlock(call);
    const variable = block === undefined ? undefined : rubyBlockParameter(block);
    for (const statement of rubyBodyStatements(block)) {
      if (statement.type !== 'call') continue;
      const receiver = statement.childForFieldName('receiver');
      const method = rubyMethodName(statement);
      if (receiver?.type !== 'identifier' || receiver.text !== variable || method === undefined) continue;
      readColumn(table, method, rubyArgs(statement));
    }
  }

  // Scenic's `create_view "name", sql_definition: <<-SQL ... SQL`: the view is
  // part of the schema, but its columns are whatever the SQL selects.
  const views: { name: string; line: number }[] = [];
  for (const call of calls) {
    if (rubyMethodName(call) !== 'create_view' || !topLevel(call)) continue;
    const name = rubyLiteral(rubyArgs(call).positional[0]);
    if (name !== undefined && !tables.has(name)) views.push({ name, line: lineOf(call) });
  }

  for (const call of calls) {
    const method = rubyMethodName(call);
    if ((method !== 'add_foreign_key' && method !== 'add_index') || !topLevel(call)) continue;
    const args = rubyArgs(call);
    const table = tables.get(rubyLiteral(args.positional[0]) ?? '');
    if (table === undefined) continue;
    if (method === 'add_index') {
      pushIndex(table, args.positional[1], args.options);
      continue;
    }
    const to = rubyLiteral(args.positional[1]);
    if (to === undefined) continue;
    const columnOption = args.options.get('column');
    const fieldName = columnOption === undefined ? `${singularize(to)}_id` : rubyLiteral(columnOption);
    if (fieldName !== undefined) table.relations.push({ field: fieldName, targetModel: to, cardinality: 'many-to-one' });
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
        .map((item) => (uniqueColumns.has(item.name) ? { ...item, isUnique: true } : item))
        .sort((a, b) => compareStrings(a.name, b.name)),
      indexes: table.indexes,
      relations: [...table.relations].sort((a, b) => compareStrings(a.field, b.field)),
    };
  });

  for (const view of views) {
    entries.push({
      id: `schema:view:${view.name}`,
      source: { file, line: view.line },
      extractionMethod: 'schema',
      certainty: 'high',
      name: view.name,
      kind: 'view',
      fields: [],
      indexes: [],
      relations: [],
    });
  }
  if (views.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'rails-schema-view-columns-not-read',
      message:
        `${views.length} database view(s) are defined with SQL in the schema dump, so they are listed without their ` +
        `columns: ${views.map((view) => view.name).sort(compareStrings).join(', ')}.`,
      source: { file, line: (views[0] as { line: number }).line },
    });
  }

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
  const syntax = syntaxErrorGap('schema', file, root, 'Tables');
  if (syntax !== undefined) gaps.push(syntax);

  return { entries: entries.sort((a, b) => compareStrings(a.name, b.name)), gaps };
}

/**
 * Statements directly inside `ActiveRecord::Schema.define do ... end` (or
 * inside any block that is not a `create_table`), which is where Rails writes
 * `create_table`, `add_index` and `add_foreign_key`.
 */
function isDefineBlockCall(call: SyntaxNode): boolean {
  const enclosing = ancestor(call, 'call');
  return enclosing !== undefined && rubyMethodName(enclosing) !== 'create_table';
}

/** The key Rails creates for `create_table`: `id bigint` unless told otherwise. */
function primaryKeyFields(options: ReadonlyMap<string, SyntaxNode>, implicitType: string): readonly SchemaField[] {
  const id = options.get('id');
  const primaryKey = options.get('primary_key');
  // A composite or renamed key is declared on the columns themselves.
  if (id?.type === 'false') return [];
  const keyName = primaryKey === undefined ? 'id' : rubyLiteral(primaryKey);
  if (keyName === undefined) return [];
  const type = id === undefined ? implicitType : (rubyLiteral(id) ?? implicitType);
  return [{ name: keyName, type, nullable: false, isPrimaryKey: true }];
}

function readColumn(table: TableDraft, method: string, args: RubyArgs): void {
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

  const nullable = args.options.get('null')?.type !== 'false';
  const defaultValue = args.options.get('default')?.text;

  if (method === 'references' || method === 'belongs_to') {
    for (const written of args.positional) {
      const name = rubyLiteral(written);
      if (name === undefined) continue;
      table.fields.push({ name: `${name}_id`, type: rubyLiteral(args.options.get('type')) || 'bigint', nullable });
      if (args.options.get('polymorphic')?.type === 'true') {
        table.fields.push({ name: `${name}_type`, type: 'string', nullable });
      }
    }
    return;
  }

  // `t.column "name", :type` spells the type as an argument.
  const names = method === 'column' ? args.positional.slice(0, 1) : args.positional;
  const type = method === 'column' ? (rubyLiteral(args.positional[1]) ?? 'unknown') : method;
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

function pushIndex(table: TableDraft, columns: SyntaxNode | undefined, options: ReadonlyMap<string, SyntaxNode>): void {
  const fields = rubyLiteralList(columns);
  // An expression index (`"lower(email)"`) still names what it covers; a computed list does not.
  if (fields === undefined || fields.length === 0) return;
  const name = rubyLiteral(options.get('name'));
  table.indexes.push({
    ...(name === undefined ? {} : { name }),
    fields,
    ...(options.get('unique')?.type === 'true' ? { unique: true } : {}),
    ...(options.has('where') ? { partial: true } : {}),
  });
}
