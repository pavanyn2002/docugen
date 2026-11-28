import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mikroOrmProvider } from '../src/extract/schema/mikro-orm.js';
import type { SchemaEntry } from '../src/types/entries.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-mikro-'));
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

const run = async (files: Record<string, string>): Promise<SchemaProviderResult> =>
  mikroOrmProvider.run({ root: await makeRepo(files), exclude: [] });

const table = (result: SchemaProviderResult, name: string): SchemaEntry | undefined =>
  result.entries.find((entry) => entry.name === name);

const IMPORTS =
  "import { Entity, Enum, Index, ManyToOne, OneToMany, PrimaryKey, Property, Unique } from '@mikro-orm/core';\n";

const BASE =
  IMPORTS +
  'export abstract class BaseEntity {\n' +
  '  @PrimaryKey()\n  id!: number;\n\n' +
  "  @Property({ fieldName: 'created' })\n  createdAt: Date = new Date();\n" +
  '}\n';

const AUTHOR =
  IMPORTS +
  "import { BaseEntity } from './base';\nimport { Book } from './book';\n\n" +
  "@Entity({ tableName: 'authors' })\n" +
  'export class Author extends BaseEntity {\n' +
  '  @Property()\n  @Unique()\n  email!: string;\n\n' +
  "  @Property({ nullable: true, type: 'text' })\n  bio?: string;\n\n" +
  "  @Property({ default: 0 })\n  @Index()\n  bookCount: number = 0;\n\n" +
  '  @OneToMany(() => Book, (book) => book.author)\n  books = new Collection<Book>(this);\n\n' +
  '  notAColumn = 1;\n' +
  '}\n';

const BOOK =
  IMPORTS +
  "import { BaseEntity } from './base';\nimport { Author } from './author';\n\n" +
  '@Entity()\n' +
  'export class BookTag extends BaseEntity {\n' +
  '  @Property()\n  label!: string;\n' +
  '}\n\n' +
  '@Entity()\n' +
  'export class Book extends BaseEntity {\n' +
  '  @Property()\n  title!: string;\n\n' +
  "  @ManyToOne(() => Author, { fieldName: 'writer_id' })\n  author!: Author;\n\n" +
  '  @ManyToOne(() => Publisher)\n  publisher!: Publisher;\n' +
  '}\n';

describe('MikroORM entities', () => {
  const files = { 'src/base.ts': BASE, 'src/author.ts': AUTHOR, 'src/book.ts': BOOK };

  it('lists entities, not the abstract base they extend', async () => {
    const result = await run(files);
    expect(result.entries.map((entry) => entry.name)).toEqual(['authors', 'book', 'book_tag']);
    expect(table(result, 'authors')?.modelName).toBe('Author');
  });

  it('derives the table name by the default naming strategy and says so', async () => {
    const result = await run(files);
    const gap = result.gaps.find((entry) => entry.kind === 'mikro-orm-table-name-derived');
    expect(gap?.message).toContain('book_tag');
    expect(gap?.message).not.toContain('authors');
  });

  it('reads columns, inherited ones included, with their database names', async () => {
    const authors = table(await run(files), 'authors');
    expect(authors?.fields).toEqual([
      { name: 'bio', type: 'text', nullable: true },
      { name: 'book_count', type: 'number', nullable: false, defaultValue: '0' },
      { name: 'created', type: 'Date', nullable: false },
      { name: 'email', type: 'string', nullable: false, isUnique: true },
      { name: 'id', type: 'number', nullable: false, isPrimaryKey: true },
    ]);
    expect(authors?.indexes).toEqual([{ fields: ['book_count'] }]);
  });

  it('reads relations and the join column only when it is named', async () => {
    const result = await run(files);
    const book = table(result, 'book');
    expect(book?.relations).toEqual([
      { field: 'author', targetModel: 'authors', cardinality: 'many-to-one' },
      { field: 'publisher', targetModel: 'Publisher', cardinality: 'many-to-one' },
    ]);
    expect(book?.fields.map((field) => field.name)).toEqual(['created', 'id', 'title', 'writer_id']);
    expect(table(result, 'authors')?.relations).toEqual([
      { field: 'books', targetModel: 'book', cardinality: 'one-to-many' },
    ]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('mikro-orm-join-column-not-listed');
  });

  it('does not read a TypeORM entity', async () => {
    const result = await run({
      'src/user.ts':
        "import { Column, Entity } from 'typeorm';\n@Entity()\nexport class User {\n  @Column()\n  name!: string;\n}\n",
    });
    expect(result).toEqual({ entries: [], gaps: [] });
  });

  it('reports a base class it cannot find', async () => {
    const result = await run({
      'src/thing.ts': IMPORTS + "import { Audited } from 'some-lib';\n@Entity()\nexport class Thing extends Audited {\n  @PrimaryKey()\n  id!: number;\n}\n",
    });
    expect(result.gaps.map((gap) => gap.kind)).toContain('mikro-orm-base-class-unresolved');
  });

  it('skips entities declared in test files', async () => {
    const result = await run({ ...files, 'src/__tests__/fake.ts': IMPORTS + '@Entity()\nexport class Fake {\n  @PrimaryKey()\n  id!: number;\n}\n' });
    expect(table(result, 'fake')).toBeUndefined();
  });
});

describe('MikroORM review regressions', () => {
  const HEAD = "import { Entity, EntitySchema, OneToOne, PrimaryKey, Property } from '@mikro-orm/core';\n";

  it('does not list a non-persisted property as a column', async () => {
    const result = await run({
      'src/a.ts':
        HEAD +
        '@Entity()\nexport class Person {\n  @PrimaryKey()\n  id!: number;\n\n' +
        '  @Property({ persist: false })\n  transient?: string;\n}\n',
    });
    expect(table(result, 'person')?.fields.map((field) => field.name)).toEqual(['id']);
  });

  it('gives a single-table-inheritance subclass and a virtual entity no table', async () => {
    const result = await run({
      'src/a.ts':
        HEAD +
        "@Entity({ discriminatorColumn: 'type' })\nexport class Person {\n  @PrimaryKey()\n  id!: number;\n}\n" +
        "@Entity({ discriminatorValue: 'employee' })\nexport class Employee extends Person {\n  @Property()\n  salary!: number;\n}\n" +
        "@Entity({ expression: 'select 1' })\nexport class ViewE {\n  @Property()\n  n!: number;\n}\n",
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['person']);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(
      expect.arrayContaining(['mikro-orm-inheritance-not-expanded', 'mikro-orm-virtual-entity-not-listed']),
    );
  });

  it('does not say the inverse side of a one-to-one holds the foreign key', async () => {
    const result = await run({
      'src/a.ts':
        HEAD +
        '@Entity()\nexport class Person {\n  @PrimaryKey()\n  id!: number;\n\n' +
        '  @OneToOne(() => Profile, (p) => p.person)\n  profile?: Profile;\n}\n' +
        "@Entity()\nexport class Profile {\n  @PrimaryKey()\n  id!: number;\n\n" +
        "  @OneToOne(() => Person, { fieldName: 'person_id' })\n  person!: Person;\n}\n",
    });
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('mikro-orm-join-column-not-listed');
    expect(table(result, 'person')?.relations).toEqual([
      { field: 'profile', targetModel: 'profile', cardinality: 'one-to-one' },
    ]);
  });

  it('reports EntitySchema and defineEntity declarations instead of dropping them', async () => {
    const result = await run({
      'src/a.ts': HEAD + "export const Book = new EntitySchema({ name: 'Book', tableName: 'books_tbl', properties: {} });\n",
      'src/b.ts': "import { defineEntity } from '@mikro-orm/core';\nexport const Tag = defineEntity({ name: 'Tag', properties: {} });\n",
    });
    expect(result.entries).toEqual([]);
    expect(result.gaps.filter((gap) => gap.kind === 'mikro-orm-entity-schema-not-extracted')).toHaveLength(2);
  });
});
