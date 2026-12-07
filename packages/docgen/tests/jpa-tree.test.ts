import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildJpaSchema, jpaProvider, scanJpaTypes } from '../src/extract/schema/jpa.js';
import type { JpaParse } from '../src/extract/schema/jpa.js';
import { loadJvmGrammars } from '../src/extract/jvm-tree.js';
import type { SchemaEntry, SchemaField } from '../src/types/entries.js';

const parseAll = (files: Record<string, string>): JpaParse =>
  buildJpaSchema(Object.entries(files).flatMap(([file, source]) => scanJpaTypes(file, source)));
const table = (result: JpaParse, name: string): SchemaEntry | undefined => result.entries.find((entry) => entry.name === name);
const field = (entry: SchemaEntry | undefined, name: string): SchemaField | undefined =>
  entry?.fields.find((candidate) => candidate.name === name);
const names = (entry: SchemaEntry | undefined): readonly string[] => entry?.fields.map((candidate) => candidate.name) ?? [];

beforeAll(() => loadJvmGrammars());

describe('JPA embeddables', () => {
  it('flattens @Embedded columns into the owning table, with @AttributeOverrides', () => {
    const result = parseAll({
      'Address.java': `@Embeddable public class Address {
          private String street;
          @Column(name = "zip_code", nullable = false) private String zip;
        }`,
      'Customer.java': `@Entity @Table(name = "customers") public class Customer {
          @Id private Long id;
          @Embedded private Address home;
          @Embedded
          @AttributeOverrides({ @AttributeOverride(name = "street", column = @Column(name = "work_street")) })
          private Address work;
        }`,
    });

    // Both values map the zip to the same column; the override renames only the work street.
    expect(names(table(result, 'customers'))).toEqual(['id', 'street', 'work_street', 'zip_code']);
    expect(field(table(result, 'customers'), 'zip_code')).toEqual({ name: 'zip_code', type: 'String', nullable: false });
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-embedded-not-expanded');
  });

  it('makes the columns of an @EmbeddedId the primary key', () => {
    const result = parseAll({
      'Keys.java': `@Embeddable class OrderLineId { private Long orderId; private Integer lineNo; }
        @Entity @Table(name = "order_lines") class OrderLine { @EmbeddedId private OrderLineId id; private int qty; }`,
    });

    expect(field(table(result, 'order_lines'), 'order_id')).toMatchObject({ isPrimaryKey: true, nullable: false });
    expect(field(table(result, 'order_lines'), 'line_no')).toMatchObject({ isPrimaryKey: true, nullable: false });
  });

  it('reports an embedded value whose class is not in the repository', () => {
    const result = parseAll({ 'A.java': '@Entity @Table(name = "a") class A { @Id Long id; @Embedded Money price; }' });

    expect(result.gaps.find((gap) => gap.kind === 'jpa-embedded-not-expanded')?.message).toContain('price');
  });
});

describe('JPA relations', () => {
  it('names an unnamed join column after the target key', () => {
    const result = parseAll({
      'Pet.java': `@Entity @Table(name = "pets") class Pet { @Id private Integer id; @ManyToOne(optional = false) private Owner owner; }
        @Entity @Table(name = "owners") class Owner { @Id @Column(name = "owner_key") private Integer id; }`,
    });

    expect(field(table(result, 'pets'), 'owner_owner_key')).toEqual({ name: 'owner_owner_key', type: 'Owner', nullable: false });
    expect(result.gaps.map((gap) => gap.kind)).toContain('jpa-column-names-derived');
  });

  it('reports an unnamed join column whose target key is unknown', () => {
    const result = parseAll({ 'Pet.java': '@Entity @Table(name = "pets") class Pet { @Id Integer id; @ManyToOne Vet vet; }' });

    expect(result.gaps.find((gap) => gap.kind === 'jpa-join-column-unresolved')?.message).toContain('Pet.vet');
  });

  it('lists a @JoinTable as its own table with its join columns', () => {
    const result = parseAll({
      'Vet.java': `@Entity @Table(name = "vets") class Vet { @Id Integer id;
          @ManyToMany @JoinTable(name = "vet_specialties", joinColumns = @JoinColumn(name = "vet_id"),
            inverseJoinColumns = @JoinColumn(name = "specialty_id")) Set<Specialty> specialties; }
        @Entity @Table(name = "specialties") class Specialty { @Id Integer id; @ManyToMany(mappedBy = "specialties") Set<Vet> vets; }`,
    });

    expect(table(result, 'vet_specialties')).toMatchObject({
      fields: [
        { name: 'specialty_id', type: 'Specialty', nullable: false },
        { name: 'vet_id', type: 'Vet', nullable: false },
      ],
      relations: [
        { field: 'specialty_id', targetModel: 'Specialty', cardinality: 'many-to-one' },
        { field: 'vet_id', targetModel: 'Vet', cardinality: 'many-to-one' },
      ],
    });
    // The inverse side has no join table of its own.
    expect(result.entries.map((entry) => entry.name).sort()).toEqual(['specialties', 'vet_specialties', 'vets']);
  });

  it("derives a join table's name and columns by Spring Boot's defaults when @JoinTable is absent", () => {
    const result = parseAll({
      'Post.java': `@Entity class BlogPost { @Id Long id; @ManyToMany Set<Tag> tags; }
        @Entity class Tag { @Id Long id; @ManyToMany(mappedBy = "tags") Set<BlogPost> posts; }`,
    });

    expect(names(table(result, 'blog_post_tags'))).toEqual(['posts_id', 'tags_id']);
    expect(result.gaps.find((gap) => gap.kind === 'jpa-table-name-derived')?.message).toContain('blog_post_tags');
  });
});

describe('JPA inheritance', () => {
  it('gives a joined subclass the key column that references its parent', () => {
    const result = parseAll({
      'Shapes.java': `@Entity @Inheritance(strategy = InheritanceType.JOINED) @Table(name = "shapes") class Shape { @Id Long id; }
        @Entity @Table(name = "circles") @PrimaryKeyJoinColumn(name = "shape_id") class Circle extends Shape { double radius; }`,
    });

    expect(field(table(result, 'circles'), 'shape_id')).toEqual({ name: 'shape_id', type: 'Long', nullable: false, isPrimaryKey: true });
    expect(table(result, 'circles')?.relations).toContainEqual({ field: 'shape_id', targetModel: 'Shape', cardinality: 'one-to-one' });
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-joined-key-not-listed');
  });

  it('uses a declared discriminator column for a single-table hierarchy', () => {
    const result = parseAll({
      'Pay.java': `@Entity @Table(name = "payments") @DiscriminatorColumn(name = "kind") class Payment { @Id Long id; }
        @Entity class CardPayment extends Payment { @Column(nullable = false) String last4; }`,
    });

    expect(names(table(result, 'payments'))).toEqual(['id', 'kind', 'last4']);
    expect(field(table(result, 'payments'), 'last4')?.nullable).toBe(true);
  });
});

describe('JPA syntax-tree details', () => {
  it('skips @Formula fields and reads @ColumnDefault', () => {
    const result = parseAll({
      'A.java': `@Entity @Table(name = "a") class A { @Id Long id;
          @Formula("price * 2") BigDecimal doubled;
          @ColumnDefault("'new'") String status; }`,
    });

    expect(names(table(result, 'a'))).toEqual(['id', 'status']);
    expect(field(table(result, 'a'), 'status')?.defaultValue).toBe("'new'");
  });

  it('resolves a Kotlin companion constant and a constant concatenation', () => {
    const result = parseAll({
      'User.kt': `@Entity
        @Table(name = User.PREFIX + "users")
        class User {
          companion object {
            const val PREFIX = "app_"
          }
          @Id var id: Long? = null
        }`,
    });

    expect(result.entries.map((entry) => entry.name)).toEqual(['app_users']);
  });

  it('reports a Kotlin class the parser reads as an expression instead of missing it silently', async () => {
    // tree-sitter-kotlin reads this shape (a one-line companion body before an
    // annotated property) as an expression, without an ERROR node.
    const source = `@Entity
@Table(name = "users")
class User {
  companion object { const val A = "a" }
  @Id var id: Long? = null
}
`;
    const { readJpaFile } = await import('../src/extract/schema/jpa-scan.js');

    expect(readJpaFile('User.kt', source).syntaxGap).toMatchObject({ kind: 'source-syntax-error', source: { file: 'User.kt', line: 3 } });
  });

  it('does not read a string or comment that looks like an annotation', () => {
    const result = parseAll({
      'A.java': `@Entity @Table(name = "a") class A { @Id Long id;
          /* @Column(name = "ghost") private String ghost; */
          String note = "@Transient private String x;"; }`,
    });

    expect(names(table(result, 'a'))).toEqual(['id', 'note']);
  });
});

describe('JPA provider', () => {
  let root = '';
  afterAll(async () => {
    if (root !== '') await fs.rm(root, { recursive: true, force: true });
  });

  it('reports a file that does not parse and a configured naming strategy', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-jpa-'));
    await fs.mkdir(path.join(root, 'src/main/java'), { recursive: true });
    await fs.mkdir(path.join(root, 'src/main/resources'), { recursive: true });
    await fs.writeFile(path.join(root, 'src/main/java/A.java'), '@Entity @Table(name = "a") class A { @Id Long id; }\n');
    await fs.writeFile(path.join(root, 'src/main/java/B.java'), '@Entity @Table(name = "b") class B { @Id Long id; int ( }\n');
    await fs.writeFile(
      path.join(root, 'src/main/resources/application.properties'),
      'spring.jpa.hibernate.naming.physical-strategy=org.hibernate.boot.model.naming.PhysicalNamingStrategyStandardImpl\n',
    );

    const result = await jpaProvider.run({ root, exclude: [] });

    expect(result.entries.map((entry) => entry.name)).toContain('a');
    expect(result.gaps.find((gap) => gap.kind === 'source-syntax-error')?.source?.file).toBe('src/main/java/B.java');
    expect(result.gaps.find((gap) => gap.kind === 'jpa-naming-strategy-configured')?.source).toEqual({
      file: 'src/main/resources/application.properties',
      line: 1,
    });
  });
});

describe('JPA across modules and libraries', () => {
  it('keeps one table per entity when two modules declare classes with the same name', () => {
    const result = parseAll({
      'a/src/main/java/Fruit.java': '@Entity class Fruit { @Id Integer id; String name; }',
      'b/src/main/java/Fruit.java': '@Entity class Fruit { @Id Long id; String color; }',
    });

    expect(result.entries.map((entry) => entry.source.file).sort()).toEqual(['a/src/main/java/Fruit.java', 'b/src/main/java/Fruit.java']);
  });

  it("gives an entity built on Quarkus' PanacheEntity its generated id", () => {
    const result = parseAll({
      'Author.java': '@Entity class Author extends PanacheEntity { public String name; }',
      'Book.java': '@Entity class Book extends PanacheEntity { public String title; @ManyToOne public Author author; }',
    });

    expect(field(table(result, 'author'), 'id')).toEqual({ name: 'id', type: 'Long', nullable: false, isPrimaryKey: true });
    expect(names(table(result, 'book'))).toEqual(['author_id', 'id', 'title']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('jpa-superclass-unresolved');
  });
});
