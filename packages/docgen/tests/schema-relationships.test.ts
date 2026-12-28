// Mermaid needs a DOM to parse.
// @vitest-environment jsdom
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { diffSnapshots } from '../src/drift/diff.js';
import { buildSnapshot } from '../src/drift/snapshot.js';
import { schemaExtractor } from '../src/extract/schema/index.js';
import { buildEvidenceGraph } from '../src/graph/from-extraction.js';
import { renderErd } from '../src/render/diagrams.js';
import { validateMermaid } from '../src/render/mermaid-validate.js';
import { renderSchemaPage } from '../src/render/pages/schema.js';
import type { SchemaRelationship, SchemaResult } from '../src/types/entries.js';

/**
 * One association is often declared several times: the foreign key, the ORM
 * property over it, and the property on the other model. These tests check that
 * it is reported once, and that what is said about it is what the source says.
 */

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function extract(files: Readonly<Record<string, string>>): Promise<SchemaResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-relationships-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  return (await schemaExtractor.run({ root, config: { effectiveExclude: [] }, logger } as never)) as SchemaResult;
}

/** The relation lines of the diagram, after checking that Mermaid itself accepts it. */
async function diagram(result: SchemaResult): Promise<readonly string[]> {
  const text = renderErd(result, 100);
  expect(validateMermaid(text)).toEqual([]);
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({ startOnLoad: false });
  await mermaid.parse(text);
  return text
    .split('\n')
    .filter((line) => /^ {2}t_\w+ \S+ t_\w+ : /.test(line))
    .map((line) => line.trim().replace(/\bt_/g, ''));
}

const summary = (relationship: SchemaRelationship): string => {
  const { from, to, cardinality, nullable, through } = relationship;
  const parent = nullable === undefined ? '' : nullable ? ' optional' : ' required';
  return `${from.table}(${from.columns.join(',')}) ${cardinality ?? '?'} ${to.table}${parent}${through === undefined ? '' : ` through ${through}`}`;
};
const summaries = (result: SchemaResult): readonly string[] => (result.relationships ?? []).map(summary);
const gapsOf = (result: SchemaResult, kind: string) => result.gaps.filter((gap) => gap.kind === kind);

const SQLALCHEMY = 'from sqlalchemy import Column, ForeignKey, ForeignKeyConstraint, Integer, Table, UniqueConstraint\nfrom sqlalchemy.orm import Mapped, mapped_column, relationship\n';

describe('SQLAlchemy relationships', () => {
  it('draws a key, its navigation and the inverse navigation once', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
class Team(Base):
    __tablename__ = "teams"
    id: Mapped[int] = mapped_column(primary_key=True)
    actions: Mapped[list["Action"]] = relationship("Action", back_populates="team")

class Action(Base):
    __tablename__ = "actions"
    id: Mapped[int] = mapped_column(primary_key=True)
    team_id: Mapped[int | None] = mapped_column(Integer, ForeignKey("teams.id"))
    team: Mapped["Team"] = relationship("Team", back_populates="actions")
`,
    });
    expect(summaries(result)).toEqual(['actions(team_id) many-to-one teams optional']);
    expect(result.relationships?.[0]?.declarations.map(({ table, field }) => `${table}.${field}`)).toEqual([
      'actions.team_id',
      'actions.team',
      'teams.actions',
    ]);
    expect(result.relationships?.[0]?.to.columns).toEqual(['id']);
    expect(await diagram(result)).toEqual(['actions }o--o| teams : "team_id"']);
  });

  it('keeps two foreign keys to one table apart, each with the navigations that name it', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    created = relationship("Order", foreign_keys="Order.created_by", back_populates="creator")

class Order(Base):
    __tablename__ = "orders"
    id = Column(Integer, primary_key=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=False)
    approved_by = Column(Integer, ForeignKey("users.id"))
    creator = relationship("User", foreign_keys=[created_by], back_populates="created")
    approver = relationship("User", primaryjoin="User.id == Order.approved_by")
`,
    });
    expect(summaries(result)).toEqual([
      'orders(approved_by) many-to-one users optional',
      'orders(created_by) many-to-one users required',
    ]);
    expect(result.relationships?.map(({ declarations }) => declarations.map(({ field }) => field))).toEqual([
      ['approved_by', 'approver'],
      ['created_by', 'creator', 'created'],
    ]);
    expect(await diagram(result)).toEqual([
      'orders }o--o| users : "approved_by"',
      'orders }o--|| users : "created_by"',
    ]);
  });

  it('leaves a navigation that could use either key ambiguous instead of picking one', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)

class Order(Base):
    __tablename__ = "orders"
    id = Column(Integer, primary_key=True)
    created_by = Column(Integer, ForeignKey("users.id"), nullable=False)
    approved_by = Column(Integer, ForeignKey("users.id"))
    person = relationship("User")
`,
    });
    const ambiguous = result.relationships?.filter((relationship) => relationship.ambiguous !== undefined) ?? [];
    expect(ambiguous).toHaveLength(1);
    expect(ambiguous[0]?.ambiguous).toEqual(['orders(approved_by)->users', 'orders(created_by)->users']);
    expect(ambiguous[0]?.nullable).toBeUndefined();
    expect(gapsOf(result, 'schema-relation-ambiguous')[0]?.affects).toEqual(['orders.person']);
    expect((await diagram(result)).filter((line) => line.includes('ambiguous'))).toEqual(['orders }o..o| users : "person - ambiguous"']);
  });

  it('reads composite, self-referencing and unique keys', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
class Invoice(Base):
    __tablename__ = "invoices"
    region = Column(Integer, primary_key=True)
    number = Column(Integer, primary_key=True)

class Payment(Base):
    __tablename__ = "payments"
    id = Column(Integer, primary_key=True)
    invoice_region = Column(Integer, nullable=False)
    invoice_number = Column(Integer)
    __table_args__ = (
        ForeignKeyConstraint(["invoice_region", "invoice_number"], ["invoices.region", "invoices.number"], name="fk_invoice"),
    )

class Node(Base):
    __tablename__ = "nodes"
    id = Column(Integer, primary_key=True)
    parent_id = Column(Integer, ForeignKey("nodes.id"))
    parent = relationship("Node", remote_side=[id], back_populates="children")
    children = relationship("Node", back_populates="parent")

class Profile(Base):
    __tablename__ = "profiles"
    id = Column(Integer, primary_key=True)
    node_id = Column(Integer, ForeignKey("nodes.id"), nullable=False)
    __table_args__ = (UniqueConstraint("node_id"),)
`,
    });
    expect(summaries(result)).toEqual([
      'nodes(parent_id) many-to-one nodes optional',
      'payments(invoice_region,invoice_number) many-to-one invoices optional',
      'profiles(node_id) one-to-one nodes required',
    ]);
    expect(result.relationships?.[1]).toMatchObject({ constraint: 'fk_invoice', to: { columns: ['region', 'number'] } });
    expect(await diagram(result)).toEqual([
      'nodes }o--o| nodes : "parent_id"',
      'payments }o--o| invoices : "invoice_region, invoice_number"',
      'profiles |o--|| nodes : "node_id"',
    ]);
  });

  it('draws a many-to-many as the two keys of its association table, and lists it once', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
membership = Table("user_groups", Base.metadata,
    Column("user_id", ForeignKey("users.id"), primary_key=True),
    Column("group_id", ForeignKey("groups.id"), primary_key=True),
)

class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    groups = relationship("Group", secondary=membership, back_populates="users")

class Group(Base):
    __tablename__ = "groups"
    id = Column(Integer, primary_key=True)
    users = relationship("User", secondary="user_groups", back_populates="groups")
`,
    });
    expect(summaries(result)).toEqual([
      'groups() many-to-many users through user_groups',
      'user_groups(group_id) many-to-one groups required',
      'user_groups(user_id) many-to-one users required',
    ]);
    expect(await diagram(result)).toEqual([
      'user_groups }o--|| groups : "group_id"',
      'user_groups }o--|| users : "user_id"',
    ]);
  });

  it('follows an alias of Mapped, and claims nothing for a wrapper it does not know', async () => {
    const result = await extract({
      'app/types.py': 'from typing import TYPE_CHECKING\nfrom sqlalchemy.orm import Mapped\nif TYPE_CHECKING:\n    Tracked = Mapped\n',
      'app/models.py': `${SQLALCHEMY}from .types import Tracked
from elsewhere import Audited

class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)

class Note(Base):
    __tablename__ = "notes"
    id = Column(Integer, primary_key=True)
    author_id: Tracked[int] = mapped_column(Integer, ForeignKey("users.id"))
    editor_id: Tracked[int | None] = mapped_column(Integer, ForeignKey("users.id"))
    owner_id: Audited[int] = mapped_column(Integer, ForeignKey("users.id"))
`,
    });
    expect(summaries(result)).toEqual([
      'notes(author_id) many-to-one users required',
      'notes(editor_id) many-to-one users optional',
      'notes(owner_id) many-to-one users',
    ]);
    expect(gapsOf(result, 'sqlalchemy-nullability-through-wrapper')[0]?.affects).toEqual(['notes.author_id', 'notes.owner_id']);
    expect(await diagram(result)).toContain('notes }o--o| users : "owner_id"');
  });
});

describe('conflicting declarations', () => {
  it('records a disagreement between the model and the migrations instead of choosing', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)

class Profile(Base):
    __tablename__ = "profiles"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False, unique=True)
`,
      'migrations/001_init.sql':
        'CREATE TABLE users (id int PRIMARY KEY);\nCREATE TABLE profiles (id int PRIMARY KEY, user_id int REFERENCES users(id));\n',
    });
    const [relationship] = result.relationships ?? [];
    expect(result.relationships).toHaveLength(1);
    expect(relationship?.nullable).toBeUndefined();
    expect(relationship?.cardinality).toBe('many-to-one');
    expect(relationship?.conflicts).toHaveLength(2);
    const [gap] = gapsOf(result, 'schema-relation-migration-conflict');
    expect(gap?.message).toContain('profiles.user_id is nullable in migrations/001_init.sql and NOT NULL in app/models.py');
    expect(gap?.affects).toEqual(['profiles.user_id']);
    expect(await diagram(result)).toEqual(['profiles }o--o| users : "user_id"']);
  });

  it('shows what the key allows when a navigation says otherwise', async () => {
    const result = await extract({
      'app/models.py': `${SQLALCHEMY}
class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    profile: Mapped["Profile"] = relationship("Profile", back_populates="user", uselist=False)

class Profile(Base):
    __tablename__ = "profiles"
    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    user: Mapped["User"] = relationship("User", back_populates="profile")
`,
    });
    expect(summaries(result)).toEqual(['profiles(user_id) many-to-one users optional']);
    expect(gapsOf(result, 'schema-relation-cardinality-conflict')).toHaveLength(1);
    expect(gapsOf(result, 'schema-relation-nullability-conflict')).toHaveLength(1);
  });
});

describe('other schema readers', () => {
  it('Prisma: pairs named relations and merges both ends into the key', async () => {
    const result = await extract({
      'prisma/schema.prisma': `
model User {
  id       Int     @id
  written  Post[]  @relation("author")
  reviewed Post[]  @relation("reviewer")
  profile  Profile?
}
model Post {
  id         Int   @id
  authorId   Int
  reviewerId Int?
  author     User  @relation("author", fields: [authorId], references: [id])
  reviewer   User? @relation("reviewer", fields: [reviewerId], references: [id])
}
model Profile {
  userId Int  @unique
  user   User @relation(fields: [userId], references: [id])
}
`,
    });
    expect(await diagram(result)).toEqual([
      'Post }o--o| User : "reviewerId"',
      'Post }o--|| User : "authorId"',
      'Profile |o--|| User : "userId"',
    ]);
    expect(result.gaps.filter((gap) => gap.kind.startsWith('schema-relation-'))).toEqual([]);
  });

  it('SQL: keeps composite and ALTER TABLE keys, and a partial unique index does not make a key unique', async () => {
    const result = await extract({
      'migrations/001_init.sql': `
CREATE TABLE orders (region int NOT NULL, number int NOT NULL, PRIMARY KEY (region, number));
CREATE TABLE users (id int PRIMARY KEY);
CREATE TABLE lines (
  id int PRIMARY KEY, order_region int NOT NULL, order_number int NOT NULL, created_by int NOT NULL, approved_by int,
  FOREIGN KEY (order_region, order_number) REFERENCES orders (region, number)
);
ALTER TABLE ONLY lines ADD CONSTRAINT fk_creator FOREIGN KEY (created_by) REFERENCES users (id);
ALTER TABLE ONLY lines ADD CONSTRAINT fk_approver FOREIGN KEY (approved_by) REFERENCES users (id);
CREATE UNIQUE INDEX one_open ON lines (approved_by) WHERE approved_by > 0;
CREATE UNIQUE INDEX one_each ON lines (created_by);
`,
    });
    expect(await diagram(result)).toEqual([
      'lines |o--|| users : "created_by"',
      'lines }o--o| users : "approved_by"',
      'lines }o--|| orders : "order_region, order_number"',
    ]);
    const edges = buildEvidenceGraph(new Map([['schema', result]]) as never).edges.filter((edge) => edge.kind === 'references');
    expect(edges.map((edge) => edge.properties?.relationship).sort()).toEqual([
      'lines(approved_by)->users',
      'lines(created_by)->users',
      'lines(order_region,order_number)->orders',
    ]);
  });

  it('JPA: joins mappedBy to its key, and keeps a one-to-many join table one-to-many', async () => {
    const entity = (name: string, body: string): string =>
      `package shop;\nimport jakarta.persistence.*;\nimport java.util.List;\n@Entity\n@Table(name = "${name.toLowerCase()}s")\npublic class ${name} {\n  @Id\n  private Long id;\n${body}\n}\n`;
    const result = await extract({
      'src/Customer.java': entity('Customer', '  @OneToMany(mappedBy = "customer")\n  private List<Order> orders;\n  @OneToMany\n  private List<Tag> tags;'),
      'src/Order.java': entity('Order', '  @ManyToOne(optional = false)\n  @JoinColumn(name = "customer_id")\n  private Customer customer;\n  @OneToOne\n  @JoinColumn(name = "tag_id")\n  private Tag tag;'),
      'src/Tag.java': entity('Tag', ''),
    });
    expect(summaries(result).filter((line) => !line.startsWith('customers_tags'))).toEqual([
      'tags() many-to-one customers through customers_tags',
      'orders(customer_id) many-to-one customers required',
      'orders(tag_id) one-to-one tags optional',
    ]);
  });

  it('Django: one line per key, with related_name and self-references', async () => {
    const result = await extract({
      'shop/models.py': `from django.db import models

class Category(models.Model):
    parent = models.ForeignKey("self", null=True, on_delete=models.CASCADE, related_name="children")

class Product(models.Model):
    category = models.ForeignKey(Category, on_delete=models.CASCADE, related_name="products")
    fallback = models.ForeignKey("shop.Category", null=True, on_delete=models.SET_NULL, related_name="+")
    detail = models.OneToOneField("Detail", on_delete=models.CASCADE)

class Detail(models.Model):
    text = models.TextField()
`,
    });
    const found = await diagram(result);
    expect(found).toHaveLength(4);
    expect(found.filter((line) => line.includes('|o--||'))).toHaveLength(1);
    expect(found.filter((line) => line.includes('}o--o|'))).toHaveLength(2);
    expect(result.relationships?.flatMap(({ declarations }) => declarations.map(({ field }) => field))).toEqual(
      expect.arrayContaining(['children', 'products']),
    );
  });

  it('EF Core: resolves two navigations to one entity through their keys', async () => {
    const result = await extract({
      'Models.cs': `using Microsoft.EntityFrameworkCore;
namespace Shop;
public class ShopContext : DbContext {
  public DbSet<User> Users { get; set; }
  public DbSet<Order> Orders { get; set; }
  protected override void OnModelCreating(ModelBuilder b) {
    b.Entity<Order>().HasOne(o => o.Approver).WithMany().HasForeignKey(o => o.ApprovedBy);
  }
}
public class User { public int Id { get; set; } public ICollection<Order> Placed { get; set; } }
public class Order {
  public int Id { get; set; }
  public int CreatorId { get; set; }
  public int? ApprovedBy { get; set; }
  public User Creator { get; set; }
  public User Approver { get; set; }
}
`,
    });
    const keys = (result.relationships ?? []).filter(({ from }) => from.columns.length > 0).map(summary);
    expect(keys).toEqual(['Orders(ApprovedBy) many-to-one Users optional', 'Orders(CreatorId) many-to-one Users required']);
    expect(result.relationships?.filter(({ ambiguous }) => ambiguous !== undefined)).toHaveLength(1);
    await diagram(result);
  });

  it('TypeORM: uses the join column and the inverse property', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"typeorm":"0.3.0"}}',
      'src/entities.ts': `import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, OneToMany, OneToOne, JoinColumn } from 'typeorm';
@Entity('users') export class User {
  @PrimaryGeneratedColumn() id: number;
  @OneToMany(() => Post, (post) => post.author) posts: Post[];
  @OneToMany(() => Post, (post) => post.editor) edited: Post[];
}
@Entity('posts') export class Post {
  @PrimaryGeneratedColumn() id: number;
  @Column({ name: 'author_id' }) authorId: number;
  @ManyToOne(() => User, (user) => user.posts) @JoinColumn({ name: 'author_id' }) author: User;
  @ManyToOne(() => User, (user) => user.edited, { nullable: false }) editor: User;
}
`,
    });
    expect(result.relationships).toHaveLength(2);
    expect(result.relationships?.every(({ declarations }) => declarations.length === 2)).toBe(true);
    expect((await diagram(result)).every((line) => line.startsWith('posts }o--|| users'))).toBe(true);
  });
});

describe('readers that name the key in their own way', () => {
  it('Drizzle: composite foreignKey(), relationName and a conditional unique index', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"drizzle-orm":"0.30.0"}}',
      'src/schema.ts': `import { pgTable, integer, foreignKey, uniqueIndex } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
export const users = pgTable('users', { id: integer('id').primaryKey() });
export const orders = pgTable('orders', { region: integer('region').notNull(), number: integer('number').notNull() });
export const lines = pgTable('lines', {
  id: integer('id').primaryKey(),
  orderRegion: integer('order_region').notNull(),
  orderNumber: integer('order_number').notNull(),
  createdBy: integer('created_by').notNull().references(() => users.id),
  approvedBy: integer('approved_by').references(() => users.id),
}, (t) => [
  foreignKey({ columns: [t.orderRegion, t.orderNumber], foreignColumns: [orders.region, orders.number] }),
  uniqueIndex('open_line').on(t.createdBy).where(sql\`true\`),
]);
export const usersRelations = relations(users, ({ many }) => ({
  created: many(lines, { relationName: 'creator' }),
  approved: many(lines, { relationName: 'approver' }),
}));
export const linesRelations = relations(lines, ({ one }) => ({
  creator: one(users, { fields: [lines.createdBy], references: [users.id], relationName: 'creator' }),
  approver: one(users, { fields: [lines.approvedBy], references: [users.id], relationName: 'approver' }),
}));
`,
    });
    expect(await diagram(result)).toEqual([
      'lines }o--o| users : "approved_by"',
      'lines }o--|| orders : "order_region, order_number"',
      'lines }o--|| users : "created_by"',
    ]);
    expect(result.relationships?.find(({ from }) => from.columns.includes('created_by'))?.declarations.map(({ field }) => field)).toEqual([
      'created_by',
      'creator',
      'created',
    ]);
  });

  it('GORM: belongs-to, has-many through foreignKey tags, and many2many', async () => {
    const result = await extract({
      'go.mod': 'module shop\n\nrequire gorm.io/gorm v1.25.0\n',
      'models.go': `package shop

import "gorm.io/gorm"

type User struct {
	gorm.Model
	Placed []Order \`gorm:"foreignKey:BuyerID"\`
	Groups []Group \`gorm:"many2many:user_groups"\`
}

type Group struct {
	gorm.Model
	Users []User \`gorm:"many2many:user_groups"\`
}

type Order struct {
	gorm.Model
	BuyerID    uint \`gorm:"not null"\`
	Buyer      User
	ApproverID *uint
	Approver   *User
}
`,
    });
    expect(summaries(result)).toEqual([
      'groups() many-to-many users through user_groups',
      'orders(approver_id) many-to-one users optional',
      'orders(buyer_id) many-to-one users required',
    ]);
    await diagram(result);
  });

  it('Doctrine: join columns, mappedBy and a join table', async () => {
    const php = (body: string): string => `<?php\nnamespace App\\Entity;\nuse Doctrine\\ORM\\Mapping as ORM;\n${body}\n`;
    const result = await extract({
      'composer.json': '{"require":{"doctrine/orm":"^3.0"}}',
      'src/Entity/User.php': php(`#[ORM\\Entity]\n#[ORM\\Table(name: 'users')]\nclass User {
  #[ORM\\Id] #[ORM\\Column] private int $id;
  #[ORM\\OneToMany(targetEntity: Post::class, mappedBy: 'author')] private $posts;
  #[ORM\\ManyToMany(targetEntity: Tag::class, inversedBy: 'followers')] #[ORM\\JoinTable(name: 'user_tags')] private $tags;
}`),
      'src/Entity/Post.php': php(`#[ORM\\Entity]\n#[ORM\\Table(name: 'posts')]\nclass Post {
  #[ORM\\Id] #[ORM\\Column] private int $id;
  #[ORM\\ManyToOne(targetEntity: User::class, inversedBy: 'posts')] #[ORM\\JoinColumn(nullable: false)] private User $author;
  #[ORM\\ManyToOne(targetEntity: User::class)] private ?User $editor;
}`),
      'src/Entity/Tag.php': php(`#[ORM\\Entity]\n#[ORM\\Table(name: 'tags')]\nclass Tag {
  #[ORM\\Id] #[ORM\\Column] private int $id;
  #[ORM\\ManyToMany(targetEntity: User::class, mappedBy: 'tags')] private $followers;
}`),
    });
    expect(summaries(result).filter((line) => !line.startsWith('user_tags'))).toEqual([
      'posts(author_id) many-to-one users required',
      'posts(editor_id) many-to-one users optional',
      'tags() many-to-many users through user_tags',
    ]);
    expect(await diagram(result)).toHaveLength(4);
  });

  it('MikroORM: a column named at runtime is still one association', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@mikro-orm/core":"6.0.0"}}',
      'src/entities.ts': `import { Entity, PrimaryKey, ManyToOne, OneToMany, Collection } from '@mikro-orm/core';
@Entity() export class Author {
  @PrimaryKey() id!: number;
  @OneToMany(() => Book, (book) => book.author) books = new Collection<Book>(this);
}
@Entity() export class Book {
  @PrimaryKey() id!: number;
  @ManyToOne(() => Author) author!: Author;
  @ManyToOne(() => Author, { nullable: true, fieldName: 'editor_id' }) editor?: Author;
}
`,
    });
    expect(await diagram(result)).toEqual(['book }o--o| author : "editor_id"', 'book }o--|| author : "author / books"']);
  });

  it('ent: an edge and its Ref are one association', async () => {
    const schema = (name: string, edges: string): string =>
      `package schema\n\nimport (\n\t"entgo.io/ent"\n\t"entgo.io/ent/schema/edge"\n)\n\ntype ${name} struct{ ent.Schema }\n\nfunc (${name}) Edges() []ent.Edge {\n\treturn []ent.Edge{\n${edges}\n\t}\n}\n\nfunc (${name}) Fields() []ent.Field { return nil }\n`;
    const result = await extract({
      'ent/schema/user.go': schema('User', '\t\tedge.To("cars", Car.Type),'),
      'ent/schema/car.go': schema('Car', '\t\tedge.From("owner", User.Type).Ref("cars").Unique(),'),
    });
    expect(await diagram(result)).toEqual(['cars }o--o| users : "owner / cars"']);
  });

  it('Laravel, Knex and Rails: composite keys and conditional unique indexes', async () => {
    const laravel = await extract({
      'composer.json': '{"require":{"laravel/framework":"^11.0"}}',
      'database/migrations/2024_01_01_000000_create.php': `<?php
use Illuminate\\Database\\Migrations\\Migration;
use Illuminate\\Database\\Schema\\Blueprint;
use Illuminate\\Support\\Facades\\Schema;
return new class extends Migration {
  public function up(): void {
    Schema::create('orders', function (Blueprint $table) { $table->integer('region'); $table->integer('number'); $table->primary(['region', 'number']); });
    Schema::create('lines', function (Blueprint $table) {
      $table->id();
      $table->integer('order_region');
      $table->integer('order_number')->nullable();
      $table->foreign(['order_region', 'order_number'])->references(['region', 'number'])->on('orders');
    });
  }
};
`,
    });
    expect(await diagram(laravel)).toEqual(['lines }o--o| orders : "order_region, order_number"']);

    const knex = await extract({
      'package.json': '{"dependencies":{"knex":"3.0.0"}}',
      'migrations/001_init.js': `exports.up = async (knex) => {
  await knex.schema.createTable('orders', (t) => { t.integer('region').notNullable(); t.integer('number').notNullable(); });
  await knex.schema.createTable('lines', (t) => {
    t.integer('order_region').notNullable();
    t.integer('order_number').notNullable();
    t.foreign(['order_region', 'order_number']).references(['region', 'number']).inTable('orders');
  });
};
`,
    });
    expect(await diagram(knex)).toEqual(['lines }o--|| orders : "order_region, order_number"']);

    const rails = await extract({
      Gemfile: "gem 'rails'\n",
      'db/schema.rb': `ActiveRecord::Schema[7.1].define(version: 1) do
  create_table "users", force: :cascade do |t|
  end
  create_table "tokens", force: :cascade do |t|
    t.bigint "user_id", null: false
    t.bigint "owner_id"
    t.index ["user_id"], name: "one_live", unique: true, where: "(revoked_at IS NULL)"
    t.index ["owner_id"], name: "one_owner", unique: true
  end
  add_foreign_key "tokens", "users"
  add_foreign_key "tokens", "users", column: "owner_id"
end
`,
    });
    expect(await diagram(rails)).toEqual(['tokens |o--o| users : "owner_id"', 'tokens }o--|| users : "user_id"']);
  });

  it('Mongoose: a list of references is many-to-many and a single one is many-to-one', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"mongoose":"8.0.0"}}',
      'src/models.js': `const mongoose = require('mongoose');
const Tag = mongoose.model('Tag', new mongoose.Schema({ name: String }));
const Post = mongoose.model('Post', new mongoose.Schema({
  author: { type: mongoose.Schema.Types.ObjectId, ref: 'Tag', required: true },
  tags: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Tag' }],
}));
`,
    });
    const lines = await diagram(result);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('}o--o{');
    expect(lines[1]).toContain('}o--||');
  });
});

describe('what reaches the committed files', () => {
  const files = {
    'app/models.py': `${SQLALCHEMY}
class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    orders = relationship("Order", back_populates="user")

class Order(Base):
    __tablename__ = "orders"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"))
    user = relationship("User", back_populates="orders")
`,
  };

  it('leaves the snapshot of tables as it was, so an upgrade reports no schema change', async () => {
    const result = await extract(files);
    // As an earlier version extracted it: the same relations, nothing else.
    const earlier = {
      ...result,
      relationships: undefined,
      entries: result.entries.map(({ references: _references, uniqueKeys: _uniqueKeys, ...entry }) => entry),
    };
    const snapshotOf = (schema: unknown) => buildSnapshot(new Map([['schema', schema]]) as never);
    expect(snapshotOf(result)).toEqual(snapshotOf(earlier));
    expect(snapshotOf(result).tables?.[Object.keys(snapshotOf(result).tables ?? {})[0] as string]?.relations.length).toBeGreaterThan(0);
    expect(diffSnapshots(snapshotOf(earlier), snapshotOf(result)).changes).toEqual([]);
  });

  it('lists the relation once per table in schema.md, seen from that table', async () => {
    const result = await extract(files);
    const page = renderSchemaPage({ result, stack: { technologies: [], workspaces: [], unsupported: [] }, context: { engineVersion: 'test' }, outDir: 'docs/generated' } as never);
    expect(page).toContain('| `user_id` | `users` | many-to-one | optional | `orders.user_id` → `users.id` |');
    expect(page).toContain('| `orders` | `orders` | one-to-many | — | `orders.user_id` → `users.id` |');
  });

  it('is identical from one run to the next', async () => {
    const [first, second] = [await extract(files), await extract(files)];
    expect(JSON.stringify(first.relationships)).toBe(JSON.stringify(second.relationships));
  });
});
