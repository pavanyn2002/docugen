import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { schemaExtractor } from '../src/extract/schema/index.js';
import { reconcileWithMigrations } from '../src/extract/schema/reconcile.js';
import type { SchemaEntry, SchemaResult } from '../src/types/entries.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

async function extract(files: Record<string, string>): Promise<SchemaResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-reconcile-'));
  created.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  const config = await loadConfig({ root });
  return (await schemaExtractor.run({ root: config.root, config, logger: silent })) as SchemaResult;
}

const DRIZZLE = [
  "import { pgTable, serial, text, integer } from 'drizzle-orm/pg-core';",
  '',
  "export const employees = pgTable('employees', {",
  "  id: serial('id').primaryKey(),",
  "  fullName: text('full_name').notNull(),",
  '});',
  '',
  "export const shifts = pgTable('shifts', {",
  "  id: serial('id').primaryKey(),",
  "  employeeId: integer('employee_id').notNull(),",
  '});',
  '',
].join('\n');

const PACKAGE = JSON.stringify({ dependencies: { 'drizzle-orm': '^0.36.0' } });

describe('a table declared in code and in SQL migrations', () => {
  // The common real layout: an ORM schema the app is written against, and
  // hand-written migrations that are what the database runs.
  it('is listed once when the two agree on its columns', async () => {
    const result = await extract({
      'package.json': PACKAGE,
      'db/schema.ts': DRIZZLE,
      'supabase/migrations/001_init.sql':
        'create table employees (id serial primary key, full_name text not null);\n' +
        'create table shifts (id serial primary key, employee_id integer not null);\n',
    });

    expect(result.entries.map((entry) => entry.name)).toEqual(['employees', 'shifts']);
    expect(result.entries.every((entry) => entry.source.file === 'db/schema.ts')).toBe(true);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('duplicate-table-definition');

    const note = result.gaps.find((gap) => gap.kind === 'schema-confirmed-by-migrations');
    expect(note?.message).toContain('2 table(s)');
    expect(note?.message).toContain('employees, shifts');
  });

  it('keeps both and names the columns when they differ', async () => {
    const result = await extract({
      'package.json': PACKAGE,
      'db/schema.ts': DRIZZLE,
      'supabase/migrations/001_init.sql':
        'create table employees (id serial primary key, full_name text not null, hired_on date);\n' +
        'create table shifts (id serial primary key, employee_id integer not null);\n',
    });

    expect(result.entries.filter((entry) => entry.name === 'employees')).toHaveLength(2);
    expect(result.entries.filter((entry) => entry.name === 'shifts')).toHaveLength(1);

    const mismatch = result.gaps.find((gap) => gap.kind === 'schema-migration-mismatch');
    expect(mismatch?.message).toContain("Table 'employees'");
    expect(mismatch?.message).toContain('Only in migrations: hired_on.');
    expect(mismatch?.message).not.toContain('Only in code');
  });

  it('follows a later migration that adds the column', async () => {
    const result = await extract({
      'package.json': PACKAGE,
      'db/schema.ts': DRIZZLE.replace("fullName: text('full_name').notNull(),", "fullName: text('full_name').notNull(),\n  phone: text('phone'),"),
      'supabase/migrations/001_init.sql':
        'create table employees (id serial primary key, full_name text not null);\n' +
        'create table shifts (id serial primary key, employee_id integer not null);\n',
      'supabase/migrations/002_phone.sql': 'alter table employees add column phone text;\n',
    });

    expect(result.entries.map((entry) => entry.name)).toEqual(['employees', 'shifts']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('schema-migration-mismatch');
  });

  it('leaves a table that only one side declares alone', async () => {
    const result = await extract({
      'package.json': PACKAGE,
      'db/schema.ts': DRIZZLE,
      'supabase/migrations/001_init.sql': 'create table audit_log (id serial primary key, action text);\n',
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['audit_log', 'employees', 'shifts']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('schema-confirmed-by-migrations');
  });
});

describe('reconciliation rules', () => {
  const entry = (overrides: Partial<SchemaEntry>): SchemaEntry => ({
    id: 'schema:table:t',
    source: { file: 'db/schema.ts', line: 1 },
    extractionMethod: 'ast',
    certainty: 'high',
    name: 't',
    kind: 'table',
    fields: [{ name: 'id', type: 'serial' }],
    indexes: [],
    relations: [],
    ...overrides,
  });
  const sql = (overrides: Partial<SchemaEntry> = {}): SchemaEntry =>
    entry({ source: { file: 'migrations/001.sql', line: 1 }, extractionMethod: 'schema', ...overrides });

  it('compares column names without regard to case', () => {
    const result = reconcileWithMigrations([entry({}), sql({ fields: [{ name: 'ID', type: 'int' }] })]);
    expect(result.entries).toHaveLength(1);
  });

  it('does not reconcile across workspaces', () => {
    const result = reconcileWithMigrations([entry({ workspace: 'api' }), sql({ workspace: 'billing' })]);
    expect(result.entries).toHaveLength(2);
    expect(result.gaps).toEqual([]);
  });

  it('does not treat a model with no readable columns as agreeing', () => {
    const result = reconcileWithMigrations([entry({ fields: [] }), sql()]);
    expect(result.entries).toHaveLength(2);
  });

  it('leaves two models of one table to the duplicate report', () => {
    const result = reconcileWithMigrations([entry({}), entry({ source: { file: 'other.ts', line: 1 } }), sql()]);
    expect(result.entries).toHaveLength(3);
    expect(result.gaps).toEqual([]);
  });

  it('is deterministic', () => {
    const input = [entry({}), sql()];
    expect(JSON.stringify(reconcileWithMigrations(input))).toBe(JSON.stringify(reconcileWithMigrations(input)));
  });
});

describe('ALTER TABLE in SQL migrations', () => {
  const tableOf = async (sql: string) => {
    const result = await extract({ 'migrations/001.sql': sql });
    return result.entries;
  };
  const columns = (entries: readonly SchemaEntry[], name: string) =>
    (entries.find((entry) => entry.name === name)?.fields ?? []).map((field) => field.name).sort();

  // One statement routinely adds several columns. Reading only the first left
  // real columns out, and a comparison then called them missing.
  it('applies every action of a multi-column ADD', async () => {
    const entries = await tableOf(
      'create table sites (id serial primary key);' +
        'alter table public.sites add column latitude numeric(10,7), add column longitude numeric(10,7),' +
        '  add column geofence_radius_m integer not null default 250 check(geofence_radius_m between 25 and 5000);',
    );
    expect(columns(entries, 'sites')).toEqual(['geofence_radius_m', 'id', 'latitude', 'longitude']);
  });

  it('reads ADD without the COLUMN keyword and with IF NOT EXISTS', async () => {
    const entries = await tableOf(
      'create table t (id int);alter table t add a text;alter table if exists only t add column if not exists b text;',
    );
    expect(columns(entries, 't')).toEqual(['a', 'b', 'id']);
  });

  it('does not read a constraint or key as a column', async () => {
    const entries = await tableOf(
      'create table t (id int, owner_id int);' +
        'alter table t add constraint t_owner foreign key (owner_id) references owners(id), add primary key (id), add unique (owner_id), add check (id > 0);',
    );
    expect(columns(entries, 't')).toEqual(['id', 'owner_id']);
  });

  it('drops and renames columns, several per statement', async () => {
    const entries = await tableOf(
      'create table t (id int, a text, b text, c text);' +
        'alter table t drop column a, drop b cascade;alter table t rename column c to d;alter table t drop constraint whatever;',
    );
    expect(columns(entries, 't')).toEqual(['d', 'id']);
  });

  it('follows a table rename', async () => {
    const entries = await tableOf('create table old_name (id int);alter table old_name rename to new_name;alter table new_name add column x int;');
    expect(entries.map((entry) => entry.name)).toEqual(['new_name']);
    expect(columns(entries, 'new_name')).toEqual(['id', 'x']);
  });
});
