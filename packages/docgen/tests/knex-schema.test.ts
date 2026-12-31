import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { knexProvider } from '../src/extract/schema/knex.js';
import type { SchemaEntry } from '../src/types/entries.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'knex-app');

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-knex-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const run = (root: string): Promise<SchemaProviderResult> => knexProvider.run({ root, exclude: [] });

function table(result: SchemaProviderResult, name: string): SchemaEntry | undefined {
  return result.entries.find((entry) => entry.name === name);
}

function field(entry: SchemaEntry | undefined, name: string) {
  return entry?.fields.find((candidate) => candidate.name === name);
}

const migration = (body: string): string => `exports.up = async function (knex) {\n${body}\n};\n`;

describe('Knex migrations', () => {
  // The page describes the database after every migration has run, not the
  // tables as first created.
  it('lists the tables that exist after all migrations', async () => {
    const result = await run(FIXTURE);
    expect(result.entries.map((entry) => entry.name)).toEqual(['audit.events', 'organisations', 'posts', 'users']);
  });

  it('marks entries as read from the syntax tree', async () => {
    const result = await run(FIXTURE);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('reads column types and constraints', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(field(users, 'id')).toEqual({ name: 'id', type: 'increments', nullable: false, isPrimaryKey: true });
    expect(field(users, 'email')).toEqual({ name: 'email', type: 'string', nullable: false, isUnique: true });
    expect(field(users, 'is_active')).toEqual({
      name: 'is_active',
      type: 'boolean',
      nullable: false,
      defaultValue: 'true',
    });
    expect(field(users, 'org_id')).toEqual({ name: 'org_id', type: 'integer', nullable: true });
  });

  it('adds the columns timestamps() creates', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(field(users, 'created_at')).toMatchObject({ type: 'timestamp', nullable: false });
    expect(field(users, 'updated_at')).toMatchObject({ type: 'timestamp', nullable: false });
  });

  it('folds a later alterTable into the table', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(field(users, 'legacy_code')).toBeUndefined();
    expect(field(users, 'nickname')).toBeUndefined();
    expect(field(users, 'display_name')).toEqual({ name: 'display_name', type: 'string', nullable: true });
    expect(field(users, 'phone')?.type).toBe('string');
  });

  it('applies dropTable and renameTable', async () => {
    const result = await run(FIXTURE);
    expect(table(result, 'scratch')).toBeUndefined();
    expect(table(result, 'orgs')).toBeUndefined();
    expect(field(table(result, 'organisations'), 'name')?.nullable).toBe(false);
  });

  it('follows a foreign key through a table rename', async () => {
    expect(table(await run(FIXTURE), 'users')?.relations).toEqual([
      { field: 'org_id', targetModel: 'organisations', cardinality: 'many-to-one' },
    ]);
  });

  it('reads table-level foreign keys, unique constraints and indexes', async () => {
    const result = await run(FIXTURE);
    expect(table(result, 'posts')?.relations).toEqual([
      { field: 'author_id', targetModel: 'users', cardinality: 'many-to-one' },
    ]);
    expect(table(result, 'posts')?.indexes).toEqual([{ fields: ['author_id', 'body'], unique: true }]);
    expect(table(result, 'users')?.indexes).toEqual([{ name: 'users_org_email_idx', fields: ['org_id', 'email'] }]);
  });

  it('reads an enum column and its default', async () => {
    expect(field(table(await run(FIXTURE), 'posts'), 'status')).toEqual({
      name: 'status',
      type: 'enu',
      nullable: false,
      defaultValue: "'draft'",
    });
  });

  it('ignores the down migration', async () => {
    expect(table(await run(FIXTURE), 'never')).toBeUndefined();
  });

  it('qualifies a table created under withSchema', async () => {
    const events = table(await run(FIXTURE), 'audit.events');
    expect(field(events, 'id')).toEqual({ name: 'id', type: 'bigIncrements', nullable: false, isPrimaryKey: true });
    expect(field(events, 'payload')?.type).toBe('jsonb');
  });

  it('records what it could not fold instead of guessing', async () => {
    const result = await run(FIXTURE);
    const unread = result.gaps.filter((gap) => gap.kind === 'knex-migration-not-fully-read');

    expect(result.entries.some((entry) => entry.name.startsWith('shard_'))).toBe(false);
    expect(unread.every((gap) => gap.source?.file === 'migrations/20240301000000_raw.js')).toBe(true);
    expect(unread.map((gap) => gap.message).join('\n')).toMatch(/raw/);
    expect(unread.map((gap) => gap.message).join('\n')).toMatch(/loop/);
    expect(unread.map((gap) => gap.message).join('\n')).toMatch(/column name/);
  });

  it('skips migrations that live in a test directory', async () => {
    expect(table(await run(FIXTURE), 'test_only')).toBeUndefined();
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await run(FIXTURE))).toBe(JSON.stringify(await run(FIXTURE)));
  });
});

describe('Knex migration shapes', () => {
  it('reads a single-string reference and a composite primary key', async () => {
    const root = await makeRepo({
      'migrations/001_init.js': migration(
        "  await knex.schema.createTable('likes', (t) => {\n" +
          "    t.uuid('user').notNullable().references('users.id').onDelete('CASCADE');\n" +
          "    t.uuid('post').notNullable();\n" +
          "    t.primary(['user', 'post']);\n" +
          '  });',
      ),
    });
    const likes = table(await run(root), 'likes');
    expect(likes?.relations).toEqual([{ field: 'user', targetModel: 'users', cardinality: 'many-to-one' }]);
    expect(likes?.fields.every((item) => item.isPrimaryKey === true && item.nullable === false)).toBe(true);
  });

  it('keeps separate migration directories apart', async () => {
    const root = await makeRepo({
      'billing/migrations/001.js': migration("  await knex.schema.createTable('invoices', (t) => { t.increments('id'); });"),
      'core/migrations/001.js': migration(
        "  await knex.schema.createTable('invoices', (t) => { t.increments('id'); t.string('ref'); });",
      ),
      'core/migrations/002.js': migration("  await knex.schema.dropTable('invoices');"),
    });
    const result = await run(root);
    expect(result.entries.map((entry) => entry.source.file)).toEqual(['billing/migrations/001.js']);
  });

  it('reports an alterTable on a table these migrations never created', async () => {
    const root = await makeRepo({
      'migrations/001.js': migration("  await knex.schema.alterTable('ghosts', (t) => { t.string('name'); });"),
    });
    const result = await run(root);
    expect(result.entries).toEqual([]);
    expect(result.gaps[0]?.message).toContain('ghosts');
  });

  it('alters a column in place with alter()', async () => {
    const root = await makeRepo({
      'migrations/001.js': migration("  await knex.schema.createTable('a', (t) => { t.string('code'); });"),
      'migrations/002.js': migration("  await knex.schema.alterTable('a', (t) => { t.text('code').notNullable().alter(); });"),
    });
    expect(table(await run(root), 'a')?.fields).toEqual([{ name: 'code', type: 'text', nullable: false }]);
  });

  it('reports a Kysely migration, which has a different builder, instead of reading it', async () => {
    const root = await makeRepo({
      'migrations/001.ts':
        "import { Kysely } from 'kysely';\n" +
        'export async function up(db: Kysely<any>): Promise<void> {\n' +
        "  await db.schema.createTable('person').addColumn('id', 'serial').execute();\n" +
        '}\n',
    });
    const result = await run(root);
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['kysely-migrations-not-read']);
  });

  it('does not read schema calls outside an exported up function', async () => {
    const root = await makeRepo({
      'scripts/reset.js': "async function reset(knex) {\n  await knex.schema.createTable('tmp', (t) => { t.increments('id'); });\n}\n",
    });
    // Not folded into the schema, but reported: the table is real.
    const result = await run(root);
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['knex-schema-outside-migration']);
  });

  it('reads ES module and object-export forms of up', async () => {
    const root = await makeRepo({
      'migrations/001.mjs': "export const up = (knex) => knex.schema.createTable('one', (t) => { t.increments('id'); });\n",
      'migrations/002.js':
        "module.exports = {\n  up: (knex) => knex.schema.createTable('two', (t) => { t.increments('id'); }),\n  down: () => {},\n};\n",
    });
    expect((await run(root)).entries.map((entry) => entry.name)).toEqual(['one', 'two']);
  });
});

describe('Knex review regressions', () => {
  it('reports a createTable call outside a migration instead of dropping it', async () => {
    const root = await makeRepo({
      'src/db/setup.js':
        "const knex = require('knex')(config);\n" +
        'async function setup() {\n' +
        "  await knex.schema.createTable('audit_log', (t) => {\n    t.increments('id');\n  });\n" +
        '}\nmodule.exports = { setup };\n',
    });
    const result = await run(root);
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['knex-schema-outside-migration']);
    expect(result.gaps[0]?.source?.file).toBe('src/db/setup.js');
  });

  it('does not report a createTable call that only appears in a comment or string', async () => {
    const root = await makeRepo({
      'src/schema/knex-reader.ts':
        '/**\n * Reads a Knex table builder:\n *\n *   knex.schema.createTable(\'users\', (t) => { ... })\n */\n' +
        "// knex.schema.createTable('also_a_comment')\n" +
        "export const example = \"knex.schema.createTable('in_a_string')\";\n",
    });
    expect(await run(root)).toEqual({ entries: [], gaps: [] });
  });

  it('reports the line of the real call when a comment mentions createTable first', async () => {
    const root = await makeRepo({
      'src/db/setup.js':
        "// Uses knex.schema.createTable( below.\n" +
        "const knex = require('knex')(config);\n" +
        "await knex.schema.createTable('audit_log', (t) => { t.increments('id'); });\n",
    });
    const result = await run(root);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['knex-schema-outside-migration']);
    expect(result.gaps[0]?.source?.line).toBe(3);
  });
});
