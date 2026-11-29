import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sqlDdlProvider, upMigrationSql } from '../src/extract/schema/sql-ddl.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-sql-code-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

// immich's server keeps its whole schema in Kysely migrations of raw SQL; read
// only as .sql files, it had no tables and no gap saying why.
describe('raw SQL in code migrations', () => {
  it('reads the up step only, sql.raw calls, and loops over literal arrays, in filename order', async () => {
    const root = await repository({
      'server/src/schema/migrations/1744910873969-Initial.ts':
        "import { Kysely, sql } from 'kysely';\n" +
        'export async function up(db: Kysely<any>): Promise<void> {\n' +
        '  await sql`CREATE TABLE "users" ("id" uuid NOT NULL, "email" character varying NOT NULL, CONSTRAINT "PK_users" PRIMARY KEY ("id"));`.execute(db);\n' +
        '  await sql`CREATE TABLE "albums" ("id" uuid NOT NULL, "ownerId" uuid NOT NULL);`.execute(db);\n' +
        '}\n' +
        'export async function down(db: Kysely<any>): Promise<void> {\n' +
        '  await sql`DROP TABLE "users";`.execute(db);\n' +
        '}\n',
      'server/src/schema/migrations/1752267649968-StandardizeNames.ts':
        "import { Kysely, sql } from 'kysely';\n" +
        "const tables = [{ oldName: 'albums', newName: 'album' }, { oldName: 'users', newName: 'user' }];\n" +
        'export async function up(db: Kysely<any>): Promise<void> {\n' +
        '  for (const { oldName, newName } of tables) {\n' +
        '    await sql.raw(`ALTER TABLE "${oldName}" RENAME TO "${newName}"`).execute(db);\n' +
        '  }\n' +
        '  await sql`ALTER TABLE "album" ADD "description" text;`.execute(db);\n' +
        '}\n' +
        'export async function down(): Promise<void> {}\n',
      'server/src/schema/migrations/1760000000000-Computed.ts':
        "import { Kysely, sql } from 'kysely';\n" +
        'export async function up(db: Kysely<any>): Promise<void> {\n' +
        '  await sql.raw(`CREATE TABLE "${prefix()}_x" ("id" int)`).execute(db);\n' +
        '}\n',
    });
    const result = await sqlDdlProvider.run({ root, exclude: [] });
    const tables = Object.fromEntries(result.entries.map((entry) => [entry.name, entry.fields.map((field) => field.name)]));
    expect(tables).toEqual({ album: ['id', 'ownerId', 'description'], user: ['id', 'email'] });
    expect(result.entries.find((entry) => entry.name === 'user')?.source).toEqual({
      file: 'server/src/schema/migrations/1744910873969-Initial.ts',
      line: 3,
    });
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['sql-migration-template-interpolated']);
  });

  it('reads every template outside a down step when there is no up function', () => {
    const { blocks } = upMigrationSql('m.js', "module.exports = { async run(db) { await db.query(sql`CREATE TABLE t (id int)`); }, down: async () => { sql`DROP TABLE t`; } };\n");
    expect(blocks.map((block) => block.text)).toEqual(['CREATE TABLE t (id int)']);
  });
});
