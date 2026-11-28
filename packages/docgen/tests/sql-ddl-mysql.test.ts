import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractColumnType, parseColumn, sqlDdlProvider } from '../src/extract/schema/sql-ddl.js';
import type { SchemaEntry } from '../src/types/entries.js';

const created: string[] = [];

async function run(sql: string): Promise<{ entries: readonly SchemaEntry[]; gaps: readonly { kind: string }[] }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-mysql-'));
  created.push(root);
  await fs.mkdir(path.join(root, 'sql'), { recursive: true });
  await fs.writeFile(path.join(root, 'sql', 'schema.sql'), sql, 'utf8');
  return sqlDdlProvider.run({ root, exclude: [] });
}

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

// The shape of a Navicat MySQL dump, as in macrozheng/mall's document/sql/mall.sql.
// Every column there was backtick-quoted, so all 669 were reported unreadable.
const MALL_TABLE = `
DROP TABLE IF EXISTS \`t\`;
CREATE TABLE \`t\`  (
  \`id\` bigint(20) NOT NULL AUTO_INCREMENT COMMENT 'x',
  \`name\` varchar(64) CHARACTER SET utf8 COLLATE utf8_general_ci DEFAULT NULL,
  \`note\` varchar(500) CHARSET utf8mb4 NULL COMMENT 'a unique, primary key-looking comment',
  \`body\` text,
  PRIMARY KEY (\`id\`) USING BTREE,
  INDEX \`ix\`(\`name\`) USING BTREE,
  UNIQUE KEY \`uk\` (\`name\`, \`note\`(10)),
  FULLTEXT KEY \`ft\` (\`body\`)
) ENGINE = InnoDB AUTO_INCREMENT = 1 CHARACTER SET = utf8 COMMENT = 'demo' ROW_FORMAT = DYNAMIC;
`;

describe('MySQL DDL', () => {
  it('reads backtick-quoted columns without gaps', async () => {
    const result = await run(MALL_TABLE);
    const table = result.entries.find((entry) => entry.name === 't');

    expect(result.gaps.filter((gap) => gap.kind === 'sql-column-unreadable')).toEqual([]);
    expect(table?.fields.map((field) => field.name)).toEqual(['id', 'name', 'note', 'body']);
  });

  it('stops the type at MySQL column options', async () => {
    const table = (await run(MALL_TABLE)).entries.find((entry) => entry.name === 't');
    const types = Object.fromEntries((table?.fields ?? []).map((field) => [field.name, field.type]));

    expect(types).toEqual({ id: 'bigint(20)', name: 'varchar(64)', note: 'varchar(500)', body: 'text' });
  });

  it('marks the key from PRIMARY KEY (...) USING BTREE', async () => {
    const table = (await run(MALL_TABLE)).entries.find((entry) => entry.name === 't');
    const id = table?.fields.find((field) => field.name === 'id');

    expect(id?.isPrimaryKey).toBe(true);
    expect(id?.nullable).toBe(false);
  });

  it('records INDEX / KEY / UNIQUE KEY / FULLTEXT lines as indexes, not columns', async () => {
    const table = (await run(MALL_TABLE)).entries.find((entry) => entry.name === 't');

    expect(table?.indexes).toEqual([
      { name: 'ix', fields: ['name'] },
      { name: 'uk', fields: ['name', 'note'], unique: true },
      { name: 'ft', fields: ['body'] },
    ]);
  });

  it('does not take keywords inside a COMMENT string as constraints', async () => {
    const table = (await run(MALL_TABLE)).entries.find((entry) => entry.name === 't');
    const note = table?.fields.find((field) => field.name === 'note');

    expect(note?.isUnique).toBeUndefined();
    expect(note?.isPrimaryKey).toBeUndefined();
  });

  it('reads a named CONSTRAINT ... PRIMARY KEY and UNIQUE', async () => {
    const result = await run(
      'CREATE TABLE orders (id int NOT NULL, code varchar(20), CONSTRAINT pk_orders PRIMARY KEY (id), CONSTRAINT uq_code UNIQUE (code));',
    );
    const table = result.entries.find((entry) => entry.name === 'orders');

    expect(table?.fields.find((field) => field.name === 'id')?.isPrimaryKey).toBe(true);
    expect(table?.indexes).toEqual([{ fields: ['code'], unique: true }]);
  });
});

describe('column parsing across dialects', () => {
  it.each([
    ['"Name" text', 'Name'],
    ['`name` text', 'name'],
    ['[Name] nvarchar(50)', 'Name'],
    ['name text', 'name'],
  ])('reads the name of %s', (definition, name) => {
    expect(parseColumn(definition)?.name).toBe(name);
  });

  // `character` begins the Postgres type `character varying`; only
  // `CHARACTER SET` is a MySQL option that ends the type.
  it('keeps character varying as a type', () => {
    expect(extractColumnType('character varying(255) NOT NULL')).toBe('character varying(255)');
    expect(extractColumnType('varchar(255) CHARACTER SET utf8 NOT NULL')).toBe('varchar(255)');
  });

  // Postgres allows a column called `key`; it must not be mistaken for an index.
  it('still reads a Postgres column named key', async () => {
    const result = await run('CREATE TABLE settings (key varchar(255) PRIMARY KEY, value text);');
    const table = result.entries.find((entry) => entry.name === 'settings');

    expect(table?.fields.map((field) => field.name)).toEqual(['key', 'value']);
    expect(table?.indexes).toEqual([]);
  });
});
