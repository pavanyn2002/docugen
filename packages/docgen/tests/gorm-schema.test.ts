import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGormSchema, gormProvider, gormTableName, parseGormStructs } from '../src/extract/schema/gorm.js';
import { goSnakeCase } from '../src/extract/go-source.js';
import type { SchemaEntry } from '../src/types/entries.js';

// parseGormStructs reads the Go syntax tree synchronously.
beforeAll(() => loadGrammar('go'));

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'go-gin-app');

const run = async (): Promise<Awaited<ReturnType<typeof gormProvider.run>>> =>
  gormProvider.run({ root: FIXTURE, exclude: [] });
const table = (entries: readonly SchemaEntry[], name: string): SchemaEntry | undefined =>
  entries.find((entry) => entry.name === name);

describe('GORM naming', () => {
  it('snake-cases the way GORM does', () => {
    expect(goSnakeCase('PasswordHash')).toBe('password_hash');
    expect(goSnakeCase('AuthorID')).toBe('author_id');
    expect(goSnakeCase('ID')).toBe('id');
    expect(goSnakeCase('HTTPStatus')).toBe('http_status');
  });

  it('pluralises regular nouns for the default table name', () => {
    expect(gormTableName('ArticleModel')).toBe('article_models');
    expect(gormTableName('Category')).toBe('categories');
    expect(gormTableName('AuditEntry')).toBe('audit_entries');
    expect(gormTableName('Box')).toBe('boxes');
    expect(gormTableName('Day')).toBe('days');
  });
});

describe('GORM schema provider', () => {
  it('finds exactly the model structs', async () => {
    const result = await run();
    expect(result.entries.map((entry) => entry.name)).toEqual([
      'article_models',
      'audit_entries',
      'categories',
      'comment_models',
      'follow_models',
      'tag_models',
      'users',
    ]);
  });

  it('reads every entry from the syntax tree, with no heuristic gap', async () => {
    const result = await run();
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('go-parsed-heuristically');
  });

  it('uses a literal TableName() and otherwise reports the derived names', async () => {
    const result = await run();
    const users = table(result.entries, 'users');
    expect(users?.modelName).toBe('UserModel');
    expect(users?.source).toEqual({ file: 'users/models.go', line: 9 });
    const derived = result.gaps.find((gap) => gap.kind === 'gorm-table-name-derived');
    expect(derived?.message).toContain('article_models');
    expect(derived?.message).toContain('6 GORM model');
    expect(derived?.message).toMatch(/irregular/i);
  });

  it('reads columns, tags, and nullability', async () => {
    const users = table((await run()).entries, 'users');
    expect(users?.fields).toEqual([
      { name: 'email', type: 'string', isUnique: true },
      { name: 'id', type: 'uint', nullable: false, isPrimaryKey: true },
      { name: 'image', type: '*string', nullable: true },
      { name: 'nickname', type: 'sql.NullString', nullable: true },
      { name: 'password', type: 'string', nullable: false },
      { name: 'username', type: 'string' },
    ]);
    expect(users?.indexes).toEqual([{ fields: ['email'], unique: true }]);
  });

  it('expands an embedded gorm.Model', async () => {
    const tags = table((await run()).entries, 'tag_models');
    expect(tags?.fields.map((field) => field.name)).toEqual(['created_at', 'deleted_at', 'id', 'tag', 'updated_at']);
    expect(tags?.fields.find((field) => field.name === 'id')?.isPrimaryKey).toBe(true);
    expect(tags?.fields.find((field) => field.name === 'deleted_at')?.nullable).toBe(true);
  });

  it('treats ID as the primary key by convention and reads defaults', async () => {
    const result = await run();
    expect(table(result.entries, 'audit_entries')?.fields.find((field) => field.name === 'id')?.isPrimaryKey).toBe(true);
    expect(table(result.entries, 'comment_models')?.fields.find((field) => field.name === 'body')?.defaultValue).toBe("''");
  });

  it('reads relations and keeps relation fields out of the columns', async () => {
    const articles = table((await run()).entries, 'article_models');
    expect(articles?.relations).toEqual([
      { field: 'Author', targetModel: 'users', cardinality: 'many-to-one' },
      { field: 'Comments', targetModel: 'comment_models', cardinality: 'one-to-many' },
      { field: 'Tags', targetModel: 'tag_models', cardinality: 'many-to-many' },
    ]);
    expect(articles?.fields.map((field) => field.name)).toEqual([
      'author_id',
      'created_at',
      'deleted_at',
      'id',
      'slug',
      'title',
      'updated_at',
    ]);
  });

  it('resolves two belongs-to relations to the same model', async () => {
    const follows = table((await run()).entries, 'follow_models');
    expect(follows?.relations).toEqual([
      { field: 'FollowedBy', targetModel: 'users', cardinality: 'many-to-one' },
      { field: 'Following', targetModel: 'users', cardinality: 'many-to-one' },
    ]);
  });

  it('returns nothing for a repo with no Go', async () => {
    const result = await gormProvider.run({ root: path.join(FIXTURE, '..', 'plain-node'), exclude: [] });
    expect(result).toEqual({ entries: [], gaps: [] });
  });
});

describe('parseGormStructs', () => {
  it('keeps an embedded struct it cannot expand by name', () => {
    const parsed = parseGormStructs(
      'm.go',
      'package m\nimport "gorm.io/gorm"\ntype A struct {\n\tbase.Timestamps\n\tName string `gorm:"index"`\n}\n',
    );
    expect(parsed.structs.map((item) => item.name)).toEqual(['A']);
    expect(parsed.structs[0]?.embedded).toEqual(['base.Timestamps']);
  });

  it('ignores a struct inside a comment', () => {
    const parsed = parseGormStructs('m.go', 'package m\n// type Ghost struct {\n//\tgorm.Model\n// }\n');
    expect(parsed.structs).toEqual([]);
  });
});

describe('which structs are tables', () => {
  const names = (source: string): readonly string[] =>
    buildGormSchema([parseGormStructs('m/models.go', source)]).entries.map((entry) => entry.name);

  it('does not mistake a serializer that embeds a model for a table', () => {
    const source = [
      'package m',
      'import ("gorm.io/gorm"; "github.com/gin-gonic/gin")',
      'type User struct {',
      '\tID uint `gorm:"primaryKey"`',
      '}',
      'type UserSerializer struct {',
      '\tC *gin.Context',
      '\tUser',
      '}',
      'type Post struct {',
      '\tgorm.Model',
      '}',
      'type PostView struct {',
      '\tPost',
      '\tExtra string',
      '}',
    ].join('\n');
    expect(names(source)).toEqual(['posts', 'users']);
  });

  it('trusts AutoMigrate over appearances when the repo uses it', () => {
    const source = [
      'package m',
      'import "gorm.io/gorm"',
      'type User struct {',
      '\tID uint `gorm:"primaryKey"`',
      '}',
      'type UserDTO struct {',
      '\tUser',
      '}',
      'func Migrate(db *gorm.DB) { db.AutoMigrate(&User{}) }',
    ].join('\n');
    expect(names(source)).toEqual(['users']);
  });

  it('puts the columns of a shared base struct on the tables that embed it', () => {
    const source = [
      'package m',
      'import "gorm.io/gorm"',
      'type Base struct {',
      '\tID uint `gorm:"primaryKey"`',
      '}',
      'type Order struct {',
      '\tBase',
      '\tTotal int',
      '}',
    ].join('\n');
    const result = buildGormSchema([parseGormStructs('m/models.go', source)]);
    expect(result.entries.map((entry) => entry.name)).toEqual(['orders']);
    expect(result.entries[0]?.fields.map((field) => field.name)).toEqual(['id', 'total']);
  });

  it('reports an embedded struct defined outside the repository', () => {
    const source = 'package m\nimport "gorm.io/gorm"\ntype A struct {\n\tgorm.Model\n\tbase.Audit\n}\n';
    const result = buildGormSchema([parseGormStructs('m/models.go', source)]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('gorm-embedded-struct-unresolved');
  });

  it('groups a named composite index', () => {
    const source = [
      'package m',
      'import "gorm.io/gorm"',
      'type Seat struct {',
      '\tgorm.Model',
      '\tRow int `gorm:"uniqueIndex:idx_seat"`',
      '\tNumber int `gorm:"uniqueIndex:idx_seat"`',
      '}',
    ].join('\n');
    const seat = buildGormSchema([parseGormStructs('m/models.go', source)]).entries[0];
    expect(seat?.indexes).toContainEqual({ name: 'idx_seat', fields: ['row', 'number'], unique: true });
    expect(seat?.fields.find((field) => field.name === 'row')?.isUnique).toBeUndefined();
  });
});

describe('GORM: structs that only look like tables', () => {
  const build = (source: string) => buildGormSchema([parseGormStructs('models/models.go', source)]);
  const header = 'package models\nimport "gorm.io/gorm"\nvar _ = gorm.ErrRecordNotFound\n';

  // A struct scanned into from a raw query carries column tags and nothing else.
  it('does not list a query-result struct with only column tags as a table', () => {
    const result = build(
      header +
        'type User struct {\n\tID uint `gorm:"primaryKey"`\n\tEmail string `gorm:"column:email"`\n}\n' +
        'type StatsRow struct {\n\tDay string `gorm:"column:day"`\n\tTotal int `gorm:"column:total"`\n}\n',
    );
    expect(result.entries.map((entry) => entry.name)).toEqual(['users']);
    const gap = result.gaps.find((item) => item.kind === 'gorm-model-ambiguous');
    expect(gap?.message).toContain('StatsRow');
  });

  it('expands an embedded struct field with its prefix instead of listing the field', () => {
    const result = build(
      header +
        'type User struct {\n\tID uint `gorm:"primaryKey"`\n\tAddress Address `gorm:"embedded;embeddedPrefix:addr_"`\n}\n' +
        'type Address struct {\n\tCity string\n\tZip string `gorm:"column:postcode"`\n}\n',
    );
    expect(result.entries.map((entry) => entry.name)).toEqual(['users']);
    expect(result.entries[0]?.fields.map((field) => field.name)).toEqual(['addr_city', 'addr_postcode', 'id']);
  });

  it('reports an embedded field whose struct is not in the repository', () => {
    const result = build(
      header + 'type User struct {\n\tID uint `gorm:"primaryKey"`\n\tAddress geo.Address `gorm:"embedded"`\n}\n',
    );
    expect(result.entries[0]?.fields.map((field) => field.name)).toEqual(['id']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('gorm-embedded-struct-unresolved');
  });
});
