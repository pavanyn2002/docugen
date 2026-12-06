import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { buildGormSchema, parseGormStructs } from '../src/extract/schema/gorm.js';

// parseGormStructs reads the Go syntax tree synchronously.
beforeAll(() => loadGrammar('go'));

/**
 * GORM v2 field permissions. `-:migration` only keeps AutoMigrate from creating
 * the column or constraint; the field is still read and written. PhotoPrism
 * tags its associations that way (`gorm:"foreignKey:AlbumUID;references:AlbumUID;-:migration"`)
 * so GORM adds no foreign keys, and docgen used to drop every one of them.
 */
describe('GORM `-` permission tags', () => {
  const schemaOf = (...lines: string[]) => buildGormSchema([parseGormStructs('entity/models.go', lines.join('\n'))]);

  it('keeps a relation tagged -:migration', () => {
    const result = schemaOf(
      'package entity',
      'import "gorm.io/gorm"',
      'type Album struct {',
      '\tgorm.Model',
      '\tAlbumUID string',
      '}',
      'type Photo struct {',
      '\tgorm.Model',
      '\tAlbumUID string',
      '\tAlbum *Album `gorm:"foreignKey:AlbumUID;references:AlbumUID;-:migration"`',
      '}',
    );
    const photos = result.entries.find((entry) => entry.name === 'photos');
    expect(photos?.relations).toEqual([{ field: 'Album', targetModel: 'albums', cardinality: 'many-to-one' }]);
  });

  it('keeps a column tagged -:migration or with read/write permissions', () => {
    const result = schemaOf(
      'package entity',
      'import "gorm.io/gorm"',
      'type Label struct {',
      '\tgorm.Model',
      '\tSlug string `gorm:"-:migration"`',
      '\tCount int `gorm:"->"`',
      '}',
    );
    expect(result.entries[0]?.fields.map((field) => field.name)).toEqual(
      expect.arrayContaining(['slug', 'count']),
    );
  });

  it('still drops a field tagged - or -:all', () => {
    const result = schemaOf(
      'package entity',
      'import "gorm.io/gorm"',
      'type Label struct {',
      '\tgorm.Model',
      '\tScratch string `gorm:"-"`',
      '\tCache string `gorm:"-:all"`',
      '\tName string',
      '}',
    );
    const names = result.entries[0]?.fields.map((field) => field.name) ?? [];
    expect(names).toContain('name');
    expect(names).not.toContain('scratch');
    expect(names).not.toContain('cache');
  });
});
