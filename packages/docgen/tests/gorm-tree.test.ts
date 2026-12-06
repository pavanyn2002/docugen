import { beforeAll, describe, expect, it } from 'vitest';
import { buildGormSchema, parseGormStructs } from '../src/extract/schema/gorm.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

beforeAll(() => loadGrammar('go'));

const build = (source: string) => buildGormSchema([parseGormStructs('models/models.go', source)]);

describe('GORM on the Go syntax tree', () => {
  it('reads structs declared in a type group and generic structs', () => {
    const parsed = parseGormStructs(
      'm.go',
      'package m\nimport "gorm.io/gorm"\ntype (\n\tUser struct {\n\t\tgorm.Model\n\t}\n\tPage[T any] struct {\n\t\tItems []T\n\t}\n)\n',
    );
    expect(parsed.structs.map((item) => [item.name, item.line, item.embedded])).toEqual([
      ['User', 4, ['gorm.Model']],
      ['Page', 7, []],
    ]);
  });

  it('keeps a tag value with escaped quotes and a field list sharing one tag', () => {
    const parsed = parseGormStructs(
      'm.go',
      'package m\ntype A struct {\n\tFirst, Last string `gorm:"index:idx_name" json:"-"`\n\tNote string "gorm:\\"default:\'x\'\\""\n}\n',
    );
    expect(parsed.structs[0]?.fields).toEqual([
      { name: 'First', type: 'string', gormTag: 'index:idx_name' },
      { name: 'Last', type: 'string', gormTag: 'index:idx_name' },
      { name: 'Note', type: 'string', gormTag: "default:'x'" },
    ]);
  });

  it('reports a TableName() method whose body is not a single literal return', () => {
    const result = build(
      'package models\nimport "gorm.io/gorm"\ntype Item struct {\n\tgorm.Model\n}\n' +
        'func (Item) TableName() string {\n\tif prefix != "" {\n\t\treturn prefix + "items"\n\t}\n\treturn "items"\n}\n',
    );
    expect(result.entries.map((entry) => entry.name)).toEqual(['items']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('gorm-table-name-unresolved');
  });

  it('accepts value and qualified AutoMigrate arguments and reports the rest', () => {
    const parsed = parseGormStructs(
      'db/migrate.go',
      'package db\nimport "gorm.io/gorm"\nfunc M(db *gorm.DB, models []any) {\n\tdb.AutoMigrate(models.User{}, &Post{Title: "x"}, new(models.Tag))\n\tdb.AutoMigrate(models...)\n}\n',
    );
    expect(parsed.migrated).toEqual([{ qualifier: 'models', name: 'User' }, { name: 'Post' }, { qualifier: 'models', name: 'Tag' }]);
    expect(parsed.gaps?.map((gap) => [gap.kind, gap.source?.line])).toEqual([['gorm-automigrate-argument-unresolved', 5]]);
  });

  it('reports a GORM file that does not parse completely', () => {
    const result = build('package models\nimport "gorm.io/gorm"\ntype User struct {\n\tgorm.Model\n\tName string `gorm:"index"\n}\nfunc (\n');
    expect(result.gaps.map((gap) => gap.kind)).toContain('source-syntax-error');
  });

  it('marks entries as read from the syntax tree', () => {
    const result = build('package models\nimport "gorm.io/gorm"\ntype User struct {\n\tgorm.Model\n}\n');
    expect(result.entries[0]).toMatchObject({ extractionMethod: 'ast', certainty: 'high' });
  });
});
