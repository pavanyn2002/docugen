import { beforeAll, describe, expect, it } from 'vitest';
import { buildEntSchema, parseEntSchemas } from '../src/extract/schema/ent.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

beforeAll(() => loadGrammar('go'));

const USER = [
  'package schema',
  'import (',
  '\t"entgo.io/ent"',
  '\t"entgo.io/ent/schema/field"',
  '\t"entgo.io/ent/schema/edge"',
  '\t"entgo.io/ent/schema/index"',
  ')',
  'type User struct {',
  '\tent.Schema',
  '}',
  'func (User) Mixin() []ent.Mixin {',
  '\treturn []ent.Mixin{ TimeMixin{}, mixin.AnnotateFields{} }',
  '}',
  'func (User) Fields() []ent.Field {',
  '\treturn []ent.Field{',
  '\t\tfield.String("name").Optional(),',
  '\t\tfield.String("email").Unique().StorageKey("email_address"),',
  '\t\tfield.Int("age").Default(18),',
  '\t\thelpers.CommonField(),',
  '\t}',
  '}',
  'func (User) Edges() []ent.Edge {',
  '\treturn []ent.Edge{ edge.To("pets", Pet.Type) }',
  '}',
  'func (User) Indexes() []ent.Index {',
  '\treturn []ent.Index{ index.Fields("name", "email").Unique() }',
  '}',
].join('\n');

const PET = [
  'package schema',
  'import ("entgo.io/ent"; "entgo.io/ent/dialect/entsql"; "entgo.io/ent/schema")',
  'type Pet struct { ent.Schema }',
  'func (Pet) Fields() []ent.Field { return []ent.Field{ field.UUID("id", uuid.UUID{}) } }',
  'func (Pet) Edges() []ent.Edge {',
  '\treturn []ent.Edge{ edge.From("owner", User.Type).Ref("pets").Unique() }',
  '}',
  'func (Pet) Annotations() []schema.Annotation {',
  '\treturn []schema.Annotation{ entsql.Annotation{Table: "animals"} }',
  '}',
].join('\n');

const MIXIN = [
  'package schema',
  'import ("entgo.io/ent"; "entgo.io/ent/schema/mixin")',
  'type TimeMixin struct { mixin.Schema }',
  'func (TimeMixin) Fields() []ent.Field { return []ent.Field{ field.Time("created_at") } }',
].join('\n');

describe('ent schemas', () => {
  let result: ReturnType<typeof buildEntSchema>;
  beforeAll(() => {
    result = buildEntSchema([
      parseEntSchemas('ent/schema/user.go', USER),
      parseEntSchemas('ent/schema/pet.go', PET),
      parseEntSchemas('ent/schema/mixin.go', MIXIN),
    ]);
  });
  const table = (name: string) => result.entries.find((entry) => entry.name === name);

  it('names tables by annotation or by ent default, and reports derived names', () => {
    expect(result.entries.map((entry) => [entry.name, entry.modelName])).toEqual([
      ['animals', 'Pet'],
      ['users', 'User'],
    ]);
    expect(result.gaps.find((gap) => gap.kind === 'ent-table-name-derived')?.message).toContain('users');
  });

  it('reads fields with their modifiers, the implied id, and local mixins', () => {
    expect(table('users')?.fields).toEqual([
      { name: 'age', type: 'Int', nullable: false, defaultValue: '18' },
      { name: 'created_at', type: 'Time', nullable: false },
      { name: 'email_address', type: 'String', nullable: false, isUnique: true },
      { name: 'id', type: 'Int', nullable: false, isPrimaryKey: true },
      { name: 'name', type: 'String', nullable: true },
    ]);
    expect(table('animals')?.fields).toEqual([{ name: 'id', type: 'UUID', nullable: false, isPrimaryKey: true }]);
    expect(table('users')?.indexes).toEqual([{ fields: ['name', 'email_address'], unique: true }]);
    expect(table('users')?.extractionMethod).toBe('ast');
  });

  it('pairs an edge with its inverse to state cardinality', () => {
    expect(table('users')?.relations).toEqual([{ field: 'pets', targetModel: 'animals', cardinality: 'one-to-many' }]);
    expect(table('animals')?.relations).toEqual([{ field: 'owner', targetModel: 'users', cardinality: 'many-to-one' }]);
  });

  it('reports what it cannot read instead of dropping it', () => {
    const kinds = result.gaps.map((gap) => gap.kind);
    expect(kinds).toContain('ent-schema-element-unresolved');
    expect(kinds).toContain('ent-mixin-not-expanded');
    expect(kinds).toContain('ent-edge-columns-not-listed');
  });
});
