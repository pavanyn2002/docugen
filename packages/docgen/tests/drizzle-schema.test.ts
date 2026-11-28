import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { drizzleGeneratedMigrationGlobs, drizzleProvider } from '../src/extract/schema/drizzle.js';
import type { SchemaEntry } from '../src/types/entries.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'drizzle-app');

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-drizzle-'));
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

const run = (root: string): Promise<SchemaProviderResult> => drizzleProvider.run({ root, exclude: [] });

function table(result: SchemaProviderResult, name: string): SchemaEntry | undefined {
  return result.entries.find((entry) => entry.name === name);
}

function field(entry: SchemaEntry | undefined, name: string) {
  return entry?.fields.find((candidate) => candidate.name === name);
}

const gapKinds = (result: SchemaProviderResult): readonly string[] => result.gaps.map((gap) => gap.kind);

describe('Drizzle tables', () => {
  it('lists every table declared through a Drizzle table function', async () => {
    const result = await run(FIXTURE);
    expect(result.entries.map((entry) => entry.name)).toEqual([
      'active_users',
      'app_audits',
      'auth.sessions',
      'organisations',
      'post_tags',
      'posts',
      'users',
    ]);
  });

  it('marks entries as read from the syntax tree', async () => {
    const result = await run(FIXTURE);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('keeps the variable name when it differs from the table name', async () => {
    const result = await run(FIXTURE);
    expect(table(result, 'organisations')?.modelName).toBe('orgs');
    expect(table(result, 'users')?.modelName).toBeUndefined();
  });

  it('reads column names, types and constraints', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(field(users, 'id')).toEqual({ name: 'id', type: 'serial', nullable: false, isPrimaryKey: true });
    expect(field(users, 'email')).toEqual({ name: 'email', type: 'varchar', nullable: false, isUnique: true });
    expect(field(users, 'display_name')).toEqual({ name: 'display_name', type: 'text', nullable: true });
    expect(field(users, 'is_active')).toEqual({
      name: 'is_active',
      type: 'boolean',
      nullable: false,
      defaultValue: 'true',
    });
  });

  it('types an enum column by the enum it uses', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(field(users, 'role')).toEqual({
      name: 'role',
      type: 'user_role',
      nullable: false,
      defaultValue: "'member'",
    });
  });

  it('expands a spread of a column object declared in the same file', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(field(users, 'created_at')).toEqual({
      name: 'created_at',
      type: 'timestamp',
      nullable: false,
      defaultValue: 'now()',
    });
    expect(field(users, 'updated_at')?.nullable).toBe(true);
  });

  it('resolves a reference to a table in another file by its database name', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(users?.relations).toContainEqual({
      field: 'org_id',
      targetModel: 'organisations',
      cardinality: 'many-to-one',
    });
  });

  it('keeps the variable name and records a gap when a referenced table cannot be found', async () => {
    const result = await run(FIXTURE);
    expect(table(result, 'users')?.relations).toContainEqual({
      field: 'manager_id',
      targetModel: 'missingTable',
      cardinality: 'many-to-one',
    });
    expect(gapKinds(result)).toContain('drizzle-reference-unresolved');
  });

  it('reads relations() with the cardinality the columns prove', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(users?.relations).toContainEqual({ field: 'posts', targetModel: 'posts', cardinality: 'one-to-many' });
    expect(users?.relations).toContainEqual({
      field: 'org',
      targetModel: 'organisations',
      cardinality: 'many-to-one',
    });
  });

  it('reads indexes from the array form of the third argument', async () => {
    const users = table(await run(FIXTURE), 'users');
    expect(users?.indexes).toEqual([
      { name: 'users_email_org_key', fields: ['email', 'org_id'], unique: true },
      { name: 'users_org_idx', fields: ['org_id'] },
    ]);
  });

  it('reads a composite primary key from the object form of the third argument', async () => {
    const postTags = table(await run(FIXTURE), 'post_tags');
    expect(field(postTags, 'post_id')).toMatchObject({ isPrimaryKey: true, nullable: false });
    expect(field(postTags, 'tag')).toMatchObject({ isPrimaryKey: true, nullable: false });
  });

  it('uses the property key when a column is given no database name, and says so', async () => {
    const result = await run(FIXTURE);
    expect(field(table(result, 'posts'), 'title')).toEqual({ name: 'title', type: 'text', nullable: false });
    expect(gapKinds(result)).toContain('drizzle-column-name-from-key');
  });

  it('omits a column built by a function it cannot prove is a Drizzle builder', async () => {
    const result = await run(FIXTURE);
    expect(field(table(result, 'posts'), 'slug')).toBeUndefined();
    expect(result.gaps.find((gap) => gap.kind === 'drizzle-column-unresolved')?.message).toContain('slug');
  });

  it('qualifies a table declared on a pgSchema', async () => {
    expect(field(table(await run(FIXTURE), 'auth.sessions'), 'token')?.isPrimaryKey).toBe(true);
  });

  it('applies a table creator whose prefix is a literal template', async () => {
    expect(table(await run(FIXTURE), 'app_audits')?.modelName).toBe('audits');
  });

  it('records a gap instead of a name when the table name is computed', async () => {
    const result = await run(FIXTURE);
    const names = result.entries.map((entry) => entry.name);
    expect(names).not.toContain('rows');
    expect(names.some((name) => name.includes('TABLE_NAME'))).toBe(false);
    expect(result.gaps.filter((gap) => gap.kind === 'drizzle-table-name-computed')).toHaveLength(2);
  });

  it('does not read a look-alike helper that is not imported from Drizzle', async () => {
    expect(table(await run(FIXTURE), 'tenants')).toBeUndefined();
  });

  it('lists a view as a view', async () => {
    const view = table(await run(FIXTURE), 'active_users');
    expect(view?.kind).toBe('view');
    expect(view?.fields.map((item) => item.name)).toEqual(['email', 'id']);
  });

  it('skips test files and commented-out code', async () => {
    const names = (await run(FIXTURE)).entries.map((entry) => entry.name);
    expect(names).not.toContain('fake_for_test');
    expect(names).not.toContain('commented_out');
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await run(FIXTURE))).toBe(JSON.stringify(await run(FIXTURE)));
  });
});

describe('Drizzle shapes seen in real repositories', () => {
  it('reads the callback form and namespace builders', async () => {
    const root = await makeRepo({
      'schema.ts':
        "import { pgTable } from 'drizzle-orm/pg-core';\n" +
        "import * as pg from 'drizzle-orm/pg-core';\n\n" +
        "export const Post = pgTable('post', (t) => ({\n" +
        '  id: t.uuid().notNull().primaryKey().defaultRandom(),\n' +
        '  title: t.varchar({ length: 256 }).notNull(),\n' +
        '  authorId: t.text().references(() => Author.id),\n' +
        '}));\n\n' +
        "export const Author = pg.pgTable('author', { id: pg.text('id').primaryKey() });\n",
    });
    const result = await run(root);
    expect(field(table(result, 'post'), 'title')).toEqual({ name: 'title', type: 'varchar', nullable: false });
    expect(table(result, 'post')?.relations).toEqual([
      { field: 'authorId', targetModel: 'author', cardinality: 'many-to-one' },
    ]);
    expect(field(table(result, 'author'), 'id')?.isPrimaryKey).toBe(true);
  });

  it('applies snake_case to key-named columns when the Drizzle config declares it', async () => {
    const root = await makeRepo({
      'drizzle.config.ts': "export default { dialect: 'postgresql', casing: 'snake_case' };\n",
      'schema.ts':
        "import { integer, pgTable } from 'drizzle-orm/pg-core';\n" +
        "export const items = pgTable('items', { ownerId: integer().notNull() });\n",
    });
    expect(field(table(await run(root), 'items'), 'owner_id')?.type).toBe('integer');
  });

  it('follows a table re-exported through a barrel file', async () => {
    const root = await makeRepo({
      'db/users.ts':
        "import { pgTable, serial } from 'drizzle-orm/pg-core';\n" +
        "export const users = pgTable('app_users', { id: serial('id').primaryKey() });\n",
      'db/index.ts': "export * from './users';\n",
      'db/posts.ts':
        "import { integer, pgTable } from 'drizzle-orm/pg-core';\nimport { users } from './index';\n" +
        "export const posts = pgTable('posts', { userId: integer('user_id').references(() => users.id) });\n",
    });
    expect(table(await run(root), 'posts')?.relations).toEqual([
      { field: 'user_id', targetModel: 'app_users', cardinality: 'many-to-one' },
    ]);
  });

  it('reads a foreignKey() constraint and a one-to-one relation over a unique column', async () => {
    const root = await makeRepo({
      'schema.ts':
        "import { relations } from 'drizzle-orm';\n" +
        "import { foreignKey, integer, pgTable, serial } from 'drizzle-orm/pg-core';\n" +
        "export const users = pgTable('users', { id: serial('id').primaryKey() });\n" +
        "export const profiles = pgTable('profiles', {\n" +
        "  userId: integer('user_id').notNull().unique(),\n" +
        "  ownerId: integer('owner_id'),\n" +
        '}, (t) => ({ fk: foreignKey({ columns: [t.ownerId], foreignColumns: [users.id] }) }));\n' +
        'export const profilesRelations = relations(profiles, ({ one }) => ({\n' +
        '  user: one(users, { fields: [profiles.userId], references: [users.id] }),\n' +
        '}));\n',
    });
    const relations = table(await run(root), 'profiles')?.relations;
    expect(relations).toContainEqual({ field: 'owner_id', targetModel: 'users', cardinality: 'many-to-one' });
    expect(relations).toContainEqual({ field: 'user', targetModel: 'users', cardinality: 'one-to-one' });
  });

  it('reads sqlite and mysql tables', async () => {
    const root = await makeRepo({
      'a.ts':
        "import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';\n" +
        "export const notes = sqliteTable('notes', { id: integer('id').primaryKey(), body: text('body') });\n",
      'b.ts':
        "import { int, mysqlTable } from 'drizzle-orm/mysql-core';\n" +
        "export const counters = mysqlTable('counters', { n: int('n').notNull() });\n",
    });
    expect((await run(root)).entries.map((entry) => entry.name)).toEqual(['counters', 'notes']);
  });

  it('returns nothing for a repository without Drizzle', async () => {
    const root = await makeRepo({ 'index.ts': "export const pgTable = (name: string) => name;\npgTable('x');\n" });
    expect(await run(root)).toEqual({ entries: [], gaps: [] });
  });
});

describe('Drizzle generated migrations', () => {
  it('reports the output directory so its SQL is not read as a second schema', async () => {
    expect(await drizzleGeneratedMigrationGlobs({ root: FIXTURE, exclude: [] })).toEqual(['drizzle/**']);
  });

  it('reports nothing when no Drizzle config exists', async () => {
    const root = await makeRepo({ 'index.ts': 'export {};\n' });
    expect(await drizzleGeneratedMigrationGlobs({ root, exclude: [] })).toEqual([]);
  });
});

describe('Drizzle generated migrations, review regressions', () => {
  // A journal file is written only by drizzle-kit, so it proves an output directory.
  it('finds the output directory by its journal when `out` is computed', async () => {
    const root = await makeRepo({
      'drizzle.config.ts': "export default { schema: './src/schema.ts', out: process.env.OUT ?? './db/migrations' };\n",
      'db/migrations/meta/_journal.json': '{"version":"7","entries":[]}\n',
      'db/migrations/0000_init.sql': 'CREATE TABLE users (id int);\n',
    });
    const globs = await drizzleGeneratedMigrationGlobs({ root, exclude: [] });
    expect(globs).toContain('db/migrations/**');
    expect(globs).toEqual(expect.arrayContaining(['drizzle/**', '**/drizzle/migrations/**']));
  });

  it('uses the journal even when `out` is literal but stale', async () => {
    const root = await makeRepo({
      'drizzle.config.ts': "export default { schema: './src/schema.ts', out: './migrations' };\n",
      'packages/db/sql/meta/_journal.json': '{"version":"7","entries":[]}\n',
    });
    expect(await drizzleGeneratedMigrationGlobs({ root, exclude: [] })).toEqual(['migrations/**', 'packages/db/sql/**']);
  });
});
