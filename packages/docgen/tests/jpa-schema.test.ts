import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildJpaSchema, jpaProvider, scanJpaTypes } from '../src/extract/schema/jpa.js';
import type { JpaParse } from '../src/extract/schema/jpa.js';
import type { SchemaEntry, SchemaField } from '../src/types/entries.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';
import { loadJvmGrammars } from '../src/extract/jvm-tree.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'spring-app');

const run = (): Promise<SchemaProviderResult> => jpaProvider.run({ root: FIXTURE, exclude: [] });
const table = (result: { entries: readonly SchemaEntry[] }, name: string): SchemaEntry | undefined =>
  result.entries.find((entry) => entry.name === name);
const field = (entry: SchemaEntry | undefined, name: string): SchemaField | undefined =>
  entry?.fields.find((candidate) => candidate.name === name);
const parse = (file: string, source: string): JpaParse => buildJpaSchema(scanJpaTypes(file, source));

beforeAll(() => loadJvmGrammars());

describe('JPA entities', () => {
  it('lists one table per @Entity and @JoinTable, and none for a @MappedSuperclass', async () => {
    const result = await run();

    expect(result.entries.map((entry) => entry.name).sort()).toEqual([
      'customers',
      'legacy_records',
      'order_tags',
      'purchase_order',
      'shipping_labels',
    ]);
  });

  it('inherits columns through a chain of mapped superclasses', async () => {
    const result = await run();

    const customers = table(result, 'customers');
    expect(field(customers, 'id')).toMatchObject({ type: 'Long', isPrimaryKey: true, nullable: false });
    expect(field(customers, 'created_at')).toMatchObject({ type: 'Instant', nullable: false });
  });

  it('reads @Column constraints and derives snake_case column names', async () => {
    const result = await run();

    const customers = table(result, 'customers');
    expect(field(customers, 'email')).toMatchObject({ type: 'String', nullable: false, isUnique: true });
    expect(field(customers, 'full_name')).toMatchObject({ type: 'String', nullable: false });
  });

  it('skips static, transient, commented-out and string-quoted fields', async () => {
    const result = await run();

    const names = table(result, 'customers')?.fields.map((candidate) => candidate.name) ?? [];
    expect(names).not.toContain('serial_version_uid');
    expect(names).not.toContain('display_label');
    expect(names).not.toContain('removed_column');
    expect(names).not.toContain('fake');
    expect(names).not.toContain('local');
  });

  it('derives the table name when @Table is absent, and says it did', async () => {
    const result = await run();

    expect(table(result, 'purchase_order')?.modelName).toBe('PurchaseOrder');
    const gap = result.gaps.find((candidate) => candidate.kind === 'jpa-table-name-derived');
    expect(gap?.message).toContain('purchase_order');
    expect(gap?.message).not.toContain('customers');
  });

  it('records relations with their cardinality and the join column', async () => {
    const result = await run();

    const order = table(result, 'purchase_order');
    expect(order?.relations).toEqual([
      { field: 'customer', targetModel: 'Customer', cardinality: 'many-to-one' },
      { field: 'tags', targetModel: 'Tag', cardinality: 'many-to-many' },
    ]);
    expect(field(order, 'customer_id')).toMatchObject({ nullable: false });
    expect(field(order, 'quantity')).toMatchObject({ type: 'int', nullable: false });
    expect(field(order, 'total')).toMatchObject({ type: 'BigDecimal', nullable: true });
    expect(table(result, 'customers')?.relations).toEqual([
      { field: 'orders', targetModel: 'PurchaseOrder', cardinality: 'one-to-many' },
    ]);
  });

  it('reads indexes declared on @Table', async () => {
    const result = await run();

    expect(table(result, 'customers')?.indexes).toEqual([
      { name: 'idx_customers_email', fields: ['email'], unique: true },
    ]);
  });

  it('reports what it could not expand rather than leaving it out silently', async () => {
    const result = await run();

    const kinds = result.gaps.map((gap) => gap.kind);
    expect(kinds).toContain('jpa-embedded-not-expanded');
    expect(kinds).toContain('jpa-superclass-unresolved');
    expect(kinds).not.toContain('java-parsed-heuristically');
    expect(result.gaps.find((gap) => gap.kind === 'jpa-superclass-unresolved')?.message).toContain('ExternalBase');
  });

  it('marks every entry as read from the syntax tree and links it to the class', async () => {
    const result = await run();

    const customers = table(result, 'customers');
    expect(customers?.extractionMethod).toBe('ast');
    expect(customers?.certainty).toBe('high');
    expect(customers?.source).toEqual({ file: 'src/main/java/com/example/shop/model/Customer.java', line: 8 });
  });

  it('is deterministic across runs', async () => {
    expect(await run()).toEqual(await run());
  });

  it('returns nothing for a repository with no entities', async () => {
    const result = await jpaProvider.run({ root: path.join(TEST_DIR, 'fixtures', 'plain-node'), exclude: [] });

    expect(result).toEqual({ entries: [], gaps: [] });
  });
});

describe('JPA parsing', () => {
  it('folds a single-table subclass into its root table instead of inventing one', () => {
    const result = parse(
      'Shapes.java',
      `@Entity @Table(name = "shapes") public class Shape { @Id private Long id; }
       @Entity class Circle extends Shape { private double radius; }`,
    );

    expect(result.entries.map((entry) => entry.name)).toEqual(['shapes']);
    // A subclass column allows NULL in the shared table; the discriminator is JPA's default DTYPE.
    expect(field(table(result, 'shapes'), 'radius')).toEqual({ name: 'radius', type: 'double', nullable: true });
    expect(field(table(result, 'shapes'), 'dtype')).toEqual({ name: 'dtype', type: 'String', nullable: false });
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-inheritance-not-expanded');
  });

  it('gives a joined subclass its own table', () => {
    const result = parse(
      'Shapes.java',
      `@Entity @Inheritance(strategy = InheritanceType.JOINED) public class Shape { @Id private Long id; }
       @Entity @Table(name = "circles") class Circle extends Shape { private double radius; }`,
    );

    expect(result.entries.map((entry) => entry.name).sort()).toEqual(['circles', 'shape']);
  });

  it('puts the join column of a unidirectional one-to-many on the many side', () => {
    const result = parse(
      'Owner.java',
      `@Entity @Table(name = "owners") public class Owner {
         @Id private Integer id;
         @OneToMany(cascade = CascadeType.ALL) @JoinColumn(name = "owner_id")
         private final List<Pet> pets = new ArrayList<>();
       }
       @Entity @Table(name = "pets") class Pet { @Id private Integer id; }`,
    );

    expect(field(table(result, 'pets'), 'owner_id')).toEqual({ name: 'owner_id', type: 'Owner', nullable: true });
    expect(field(table(result, 'owners'), 'owner_id')).toBeUndefined();
  });

  it('reads Kotlin entities declared with body properties', () => {
    const result = parse(
      'Pet.kt',
      `@Entity
       @Table(name = "pets")
       class Pet {
           @Id
           var id: Long? = null

           @Column(nullable = false)
           var name: String = ""

           @ManyToOne
           @JoinColumn(name = "owner_id")
           var owner: Owner? = null
       }`,
    );

    const pets = table(result, 'pets');
    expect(pets?.fields.map((candidate) => candidate.name)).toEqual(['id', 'name', 'owner_id']);
    expect(pets?.relations).toEqual([{ field: 'owner', targetModel: 'Owner', cardinality: 'many-to-one' }]);
  });

  it('flags an entity whose fields it could not read at all', () => {
    const result = parse('User.kt', '@Entity\nclass User(id: Long)');

    expect(result.gaps.map((gap) => gap.kind)).toContain('jpa-entity-fields-not-read');
  });

  it('reads Kotlin properties declared in the primary constructor', () => {
    const result = parse(
      'User.kt',
      '@Entity\n@Table(name = "users")\nclass User(\n  @Id @GeneratedValue val id: Long? = null,\n' +
        '  @Column(nullable = false, unique = true) var email: String,\n  var age: Int = 0,\n  notStored: String\n)',
    );

    expect(table(result, 'users')?.fields).toEqual([
      { name: 'age', type: 'Int', nullable: false },
      { name: 'email', type: 'String', nullable: false, isUnique: true },
      { name: 'id', type: 'Long', nullable: false, isPrimaryKey: true },
    ]);
  });
});

describe('JPA review regressions', () => {
  it('does not document entities declared in test sources', async () => {
    const result = await run();

    expect(result.entries.map((entry) => entry.name)).not.toContain('test_only_thing');
  });

  it('resolves a table and column name given as a constant', () => {
    const result = parse(
      'User.java',
      `@Entity
       @Table(name = User.TABLE)
       class User {
           static final String TABLE = "app_users";
           static final String EMAIL = "email_addr";
           @Id private Long id;
           @Column(name = EMAIL) private String emailAddress;
       }`,
    );

    expect(result.entries.map((entry) => entry.name)).toEqual(['app_users']);
    expect(table(result, 'app_users')?.fields.map((candidate) => candidate.name)).toEqual(['email_addr', 'id']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-table-name-derived');
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-name-unresolved');
  });

  it('resolves a constant declared in another file of the repository', async () => {
    const result = await run();

    expect(table(result, 'shipping_labels')?.modelName).toBe('ShippingLabel');
    expect(field(table(result, 'shipping_labels'), 'tracking_no')).toBeDefined();
  });

  it('reports a name it cannot resolve instead of presenting a derived one as declared', () => {
    const result = parse(
      'User.java',
      `@Entity
       @Table(name = Names.USERS)
       class User {
           @Id private Long id;
           @Column(name = Cols.EMAIL) private String emailAddress;
       }`,
    );

    const unresolved = result.gaps.filter((gap) => gap.kind === 'jpa-name-unresolved');
    expect(unresolved.map((gap) => gap.message).join(' ')).toContain('Names.USERS');
    expect(unresolved.map((gap) => gap.message).join(' ')).toContain('Cols.EMAIL');
    // The derived-name gap must not claim the entity declared no @Table name.
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-table-name-derived');
  });

  it('reads every variable of a multi-declarator field', () => {
    const result = parse(
      'Person.java',
      `@Entity
       @Table(name = "people")
       class Person {
           @Id private Long id;
           private int age, heightCm;
           private Map<String, Integer> scores = new HashMap<String, Integer>(), bonus;
       }`,
    );

    expect(table(result, 'people')?.fields.map((candidate) => candidate.name)).toEqual([
      'age',
      'bonus',
      'height_cm',
      'id',
      'scores',
    ]);
  });

  it('does not read an Android Room entity as a JPA table', () => {
    const result = parse(
      'Tag.kt',
      'import androidx.room.Entity\nimport androidx.room.PrimaryKey\n\n' +
        '@Entity(tableName = "tags_tbl")\nclass Tag {\n    @PrimaryKey\n    var id: Long = 0\n}',
    );

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['room-entity-not-extracted']);
  });
});
