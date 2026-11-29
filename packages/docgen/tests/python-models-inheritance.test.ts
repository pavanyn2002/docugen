import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parsePythonModels, pythonModelsProvider } from '../src/extract/schema/python-models.js';
import type { SchemaEntry } from '../src/types/entries.js';

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-pymodels-'));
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

function table(entries: readonly SchemaEntry[], name: string): SchemaEntry | undefined {
  return entries.find((entry) => entry.name === name);
}

function fieldNames(entry: SchemaEntry | undefined): readonly string[] {
  return (entry?.fields ?? []).map((item) => item.name);
}

describe('Django models that inherit from an abstract base', () => {
  const files = {
    'conduit/apps/core/models.py':
      'from django.db import models\n\n\n' +
      'class TimestampedModel(models.Model):\n' +
      '    created_at = models.DateTimeField(auto_now_add=True)\n' +
      '    updated_at = models.DateTimeField(auto_now=True)\n\n' +
      '    class Meta:\n' +
      '        abstract = True\n' +
      "        ordering = ['-created_at']\n",
    'conduit/apps/articles/models.py':
      'from django.db import models\n\n' +
      'from conduit.apps.core.models import TimestampedModel\n\n\n' +
      'class Article(TimestampedModel):\n' +
      '    slug = models.SlugField(db_index=True, max_length=255, unique=True)\n' +
      "    author = models.ForeignKey('profiles.Profile', on_delete=models.CASCADE)\n\n\n" +
      'class Featured(Article):\n' +
      '    rank = models.IntegerField()\n',
  };

  it('documents the concrete model defined in another file', async () => {
    const result = await pythonModelsProvider.run({ root: await makeRepo(files), exclude: [] });
    expect(table(result.entries, 'articles_article')?.modelName).toBe('Article');
  });

  it('gives the concrete model the columns it inherits', async () => {
    const result = await pythonModelsProvider.run({ root: await makeRepo(files), exclude: [] });
    expect(fieldNames(table(result.entries, 'articles_article'))).toEqual(
      expect.arrayContaining(['created_at', 'updated_at', 'slug', 'author', 'id']),
    );
  });

  it('never lists the abstract base as a table', async () => {
    const result = await pythonModelsProvider.run({ root: await makeRepo(files), exclude: [] });
    expect(result.entries.map((entry) => entry.name)).not.toContain('core_timestampedmodel');
  });

  it('stops reporting the abstract base as unexpanded once a model inherits it', async () => {
    const result = await pythonModelsProvider.run({ root: await makeRepo(files), exclude: [] });
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('python-abstract-model-not-expanded');
  });

  // Multi-table inheritance: the child table holds only its own columns and a
  // pointer to the parent row. Copying the parent's columns would be wrong.
  it('does not copy columns from a concrete parent', async () => {
    const result = await pythonModelsProvider.run({ root: await makeRepo(files), exclude: [] });
    const featured = table(result.entries, 'articles_featured');
    expect(fieldNames(featured)).toContain('rank');
    expect(fieldNames(featured)).not.toContain('slug');
    expect(result.gaps.some((gap) => gap.kind === 'django-multi-table-inheritance')).toBe(true);
  });

  it('says so when a base class comes from outside the repository', () => {
    const parsed = parsePythonModels(
      'accounts/models.py',
      'from django.contrib.auth.models import AbstractBaseUser\nfrom django.db import models\n\n\n' +
        'class User(AbstractBaseUser, models.Model):\n' +
        '    email = models.EmailField(unique=True)\n',
    );
    const gap = parsed.gaps.find((entry) => entry.kind === 'python-external-base-not-expanded');
    expect(gap?.message).toContain('AbstractBaseUser');
    expect(parsed.entries[0]?.name).toBe('accounts_user');
  });
});

describe('Flask-SQLAlchemy and SQLAlchemy 2.0 typed models', () => {
  const source =
    'import sqlalchemy as sa\nimport sqlalchemy.orm as so\nfrom typing import Optional\nfrom app import db\n\n\n' +
    'class User(UserMixin, db.Model):\n' +
    '    id: so.Mapped[int] = so.mapped_column(primary_key=True)\n' +
    '    username: so.Mapped[str] = so.mapped_column(sa.String(64), index=True,\n' +
    '                                                unique=True)\n' +
    '    about_me: so.Mapped[Optional[str]] = so.mapped_column(sa.String(140))\n' +
    "    posts: so.WriteOnlyMapped['Post'] = so.relationship(\n" +
    "        back_populates='author')\n\n" +
    '    def set_password(self, password):\n' +
    '        self.password_hash = generate(password)\n\n\n' +
    'class BlogPost(db.Model):\n' +
    '    id: so.Mapped[int] = so.mapped_column(primary_key=True)\n' +
    '    user_id: so.Mapped[int] = so.mapped_column(sa.ForeignKey(User.id),\n' +
    '                                               index=True)\n' +
    "    author: so.Mapped[User] = so.relationship(back_populates='posts')\n\n\n" +
    'class Legacy(db.Model):\n' +
    "    __tablename__ = 'legacy_rows'\n" +
    '    id = db.Column(db.Integer, primary_key=True)\n' +
    "    owner_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)\n";

  const parsed = parsePythonModels('app/models.py', source);

  it('names the table the way Flask-SQLAlchemy does when none is declared', () => {
    expect(parsed.entries.map((entry) => entry.name)).toEqual(['user', 'blog_post', 'legacy_rows']);
    expect(parsed.gaps.some((gap) => gap.kind === 'flask-sqlalchemy-table-name-derived')).toBe(true);
  });

  it('reads prefixed mapped_column declarations', () => {
    const user = table(parsed.entries, 'user');
    expect(user?.fields).toContainEqual({ name: 'id', type: 'int', nullable: false, isPrimaryKey: true });
    expect(user?.fields).toContainEqual({ name: 'username', type: 'String', nullable: false, isUnique: true });
    expect(user?.fields).toContainEqual({ name: 'about_me', type: 'String', nullable: true });
  });

  it('does not read a method body as a column', () => {
    expect(fieldNames(table(parsed.entries, 'user'))).not.toContain('password_hash');
  });

  it('takes a relationship target and direction from its annotation', () => {
    expect(table(parsed.entries, 'user')?.relations).toContainEqual({
      field: 'posts',
      targetModel: 'Post',
      cardinality: 'one-to-many',
    });
    expect(table(parsed.entries, 'blog_post')?.relations).toContainEqual({
      field: 'author',
      targetModel: 'User',
      cardinality: 'many-to-one',
    });
  });

  it('reads a foreign key written as a class attribute', () => {
    expect(table(parsed.entries, 'blog_post')?.relations).toContainEqual({
      field: 'user_id',
      targetModel: 'User',
      cardinality: 'many-to-one',
    });
  });

  it('reads the classic db.Column form', () => {
    const legacy = table(parsed.entries, 'legacy_rows');
    expect(legacy?.fields).toContainEqual({ name: 'owner_id', type: 'Integer', nullable: false });
    expect(legacy?.relations).toContainEqual({
      field: 'owner_id',
      targetModel: 'user',
      cardinality: 'many-to-one',
    });
  });

  it('reads an association table declared with SQLAlchemy Core', () => {
    const core = parsePythonModels(
      'app/models.py',
      [
        "followers = sa.Table(",
        "    'followers',",
        "    db.metadata,",
        "    sa.Column('follower_id', sa.Integer, sa.ForeignKey('user.id'),",
        "              primary_key=True),",
        "    sa.Column('followed_id', sa.Integer, sa.ForeignKey('user.id'),",
        "              primary_key=True)",
        ")",
      ].join('\n'),
    );
    const followers = table(core.entries, 'followers');
    expect(followers?.fields).toEqual([
      { name: 'followed_id', type: 'Integer', nullable: false, isPrimaryKey: true },
      { name: 'follower_id', type: 'Integer', nullable: false, isPrimaryKey: true },
    ]);
    expect(followers?.relations).toContainEqual({
      field: 'follower_id',
      targetModel: 'user',
      cardinality: 'many-to-one',
    });
  });

  it('uses the explicit column name when one is given', () => {
    const named = parsePythonModels(
      'app/models.py',
      'class Person(Base):\n    __tablename__ = "people"\n    full = Column("full_name", String(50))\n',
    );
    expect(table(named.entries, 'people')?.fields).toEqual([{ name: 'full_name', type: 'String', nullable: true }]);
  });

  // Single-table inheritance: the subclass has no table of its own.
  it('does not invent a table for a subclass that shares its parent table', () => {
    const inherited = parsePythonModels(
      'app/models.py',
      'class Employee(Base):\n    __tablename__ = "employees"\n    id = Column(Integer, primary_key=True)\n\n\n' +
        'class Manager(Employee):\n    budget = Column(Integer)\n',
    );
    expect(inherited.entries.map((entry) => entry.name)).toEqual(['employees']);
    expect(inherited.gaps.map((gap) => gap.kind)).toContain('sqlalchemy-single-table-inheritance');
  });

  it('does not read a Django manager, choices class, or many-to-many as a column', () => {
    const django = parsePythonModels(
      'shop/models.py',
      'class Order(models.Model):\n' +
        '    objects = models.Manager()\n' +
        '    Status = models.TextChoices("Status", "NEW PAID")\n' +
        '    ref = models.CharField(max_length=20)\n' +
        '    tags = models.ManyToManyField("Tag")\n',
    );
    expect(fieldNames(table(django.entries, 'shop_order'))).toEqual(['id', 'ref']);
    expect(table(django.entries, 'shop_order')?.relations).toEqual([
      { field: 'tags', targetModel: 'Tag', cardinality: 'many-to-many' },
    ]);
  });

  it('skips models declared in test files', async () => {
    const root = await makeRepo({
      'blog/models.py': 'from django.db import models\n\n\nclass Post(models.Model):\n    title = models.CharField()\n',
      'blog/tests/test_models.py':
        'from django.db import models\n\n\nclass FakeForTest(models.Model):\n    name = models.CharField()\n',
    });
    const result = await pythonModelsProvider.run({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['blog_post']);
  });

  it('inherits columns from a plain mixin', () => {
    const mixed = parsePythonModels(
      'app/models.py',
      'class TimestampMixin:\n    created_at = Column(DateTime, nullable=False)\n\n\n' +
        'class Order(TimestampMixin, Base):\n' +
        '    __tablename__ = "orders"\n' +
        '    id = Column(Integer, primary_key=True)\n',
    );
    expect(fieldNames(table(mixed.entries, 'orders'))).toEqual(['created_at', 'id']);
  });
});

describe('SQLModel', () => {
  const source =
    'import uuid\nfrom sqlmodel import Field, Relationship, SQLModel\n\n\n' +
    'class UserBase(SQLModel):\n' +
    '    email: EmailStr = Field(unique=True, index=True, max_length=255)\n' +
    '    is_active: bool = True\n' +
    '    full_name: str | None = Field(default=None, max_length=255)\n\n\n' +
    'class UserCreate(UserBase):\n' +
    '    password: str = Field(min_length=8)\n\n\n' +
    'class User(UserBase, table=True):\n' +
    '    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)\n' +
    '    hashed_password: str\n' +
    '    items: list["Item"] = Relationship(back_populates="owner", cascade_delete=True)\n\n\n' +
    'class Item(SQLModel, table=True):\n' +
    '    id: uuid.UUID = Field(default_factory=uuid.uuid4, primary_key=True)\n' +
    '    owner_id: uuid.UUID = Field(\n' +
    '        foreign_key="user.id", nullable=False, ondelete="CASCADE"\n' +
    '    )\n' +
    '    owner: User | None = Relationship(back_populates="items")\n';

  const parsed = parsePythonModels('backend/app/models.py', source);

  it('lists only the classes declared with table=True', () => {
    expect(parsed.entries.map((entry) => entry.name)).toEqual(['user', 'item']);
  });

  it('includes annotated columns, inherited ones, and bare annotations', () => {
    const user = table(parsed.entries, 'user');
    expect(fieldNames(user)).toEqual(['email', 'full_name', 'hashed_password', 'id', 'is_active']);
    expect(user?.fields).toContainEqual({ name: 'email', type: 'EmailStr', nullable: false, isUnique: true });
    expect(user?.fields).toContainEqual({ name: 'full_name', type: 'str', nullable: true });
    expect(user?.fields).toContainEqual({ name: 'id', type: 'uuid.UUID', nullable: false, isPrimaryKey: true });
  });

  it('reads relationships and foreign keys', () => {
    expect(table(parsed.entries, 'user')?.relations).toContainEqual({
      field: 'items',
      targetModel: 'Item',
      cardinality: 'one-to-many',
    });
    expect(table(parsed.entries, 'item')?.relations).toEqual([
      { field: 'owner', targetModel: 'User', cardinality: 'many-to-one' },
      { field: 'owner_id', targetModel: 'user', cardinality: 'many-to-one' },
    ]);
  });
});

describe('a model base written with a type parameter', () => {
  it('inherits the columns of an abstract base named as Base[T]', async () => {
    const root = await makeRepo({
      'shop/models.py':
        'from django.db import models\n\n' +
        'class Owned(models.Model):\n' +
        '    owner = models.CharField(max_length=40)\n\n' +
        '    class Meta:\n' +
        '        abstract = True\n\n' +
        'class Tag(Owned[str]):\n' +
        '    name = models.CharField(max_length=40)\n',
    });
    const result = await pythonModelsProvider.run({ root, exclude: [] });

    expect(fieldNames(table(result.entries, 'shop_tag'))).toEqual(expect.arrayContaining(['owner', 'name']));
  });
});

describe('classes whose base merely has Base in its name', () => {
  it('does not read a django-tables2 table as a SQLAlchemy model', async () => {
    // NetBox: `BaseTable(tables.Table)` resolved in the repository and classified as
    // nothing, yet the name matched the declarative-base convention, so 135 UI table
    // classes were listed as database tables.
    const result = await pythonModelsProvider.run({
      root: await makeRepo({
        'netbox/netbox/tables/tables.py':
          'import django_tables2 as tables\nfrom django.db.models.fields.related import RelatedField\n' +
          'class BaseTable(tables.Table):\n    exempt_columns = ()\n' +
          'class NetBoxTable(BaseTable):\n    id = tables.Column(linkify=True)\n',
        'netbox/ipam/tables/asn.py':
          'import django_tables2 as tables\nfrom django.db.models import Q\nfrom netbox.tables import NetBoxTable\n' +
          'class ASNTable(NetBoxTable):\n    asn = tables.Column()\n' +
          'class ASNRangeTable(NetBoxTable):\n    name = tables.Column(linkify=True)\n',
        'netbox/ipam/models.py':
          'from django.db import models\nclass ASN(models.Model):\n    asn = models.BigIntegerField()\n',
        'app/db.py':
          'from sqlalchemy.orm import declarative_base\nfrom sqlalchemy import Column, Integer\nBase = declarative_base()\n' +
          'class Account(Base):\n    __tablename__ = "accounts"\n    id = Column(Integer, primary_key=True)\n',
      }),
      exclude: [],
    });
    expect(result.entries.map((entry) => entry.name).sort()).toEqual(['accounts', 'ipam_asn']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('sqlalchemy-single-table-inheritance');
  });

  it('does not lean on the Base convention in a file that never mentions SQLAlchemy', async () => {
    // Sentry: an API endpoint deriving from `OrganizationEventsEndpointBase`, defined in a
    // file the model scan skips, in a module that happens to use `.Model`.
    const result = await pythonModelsProvider.run({
      root: await makeRepo({
        'src/sentry/api/endpoints/profiles.py':
          'from sentry.api.bases import OrganizationEventsEndpointBase\nfrom sentry.models import Project\n' +
          'class ProfilingBaseEndpoint(OrganizationEventsEndpointBase):\n    owner = Project.Model\n' +
          'class FlamegraphEndpoint(ProfilingBaseEndpoint):\n    pass\n',
        'app/models.py':
          'from app.database import Base\nfrom sqlalchemy import Column, Integer\n' +
          'class Item(Base):\n    __tablename__ = "items"\n    id = Column(Integer, primary_key=True)\n',
      }),
      exclude: [],
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['items']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('sqlalchemy-single-table-inheritance');
  });
});

describe('Alembic revision files', () => {
  it('does not list the stand-in models a data migration declares as tables', async () => {
    // Mealie's revisions declare `class Category(SqlAlchemyBase)` with only an id
    // and `sa.Table("cookbooks_to_categories", ...)` to run data updates. They
    // were listed as 33 extra copies of real tables, some before the real model.
    const result = await pythonModelsProvider.run({
      root: await makeRepo({
        'app/db/models.py':
          'from sqlalchemy import Column, Integer, String\nfrom sqlalchemy.orm import declarative_base\nBase = declarative_base()\n' +
          'class Category(Base):\n    __tablename__ = "categories"\n    id = Column(Integer, primary_key=True)\n    name = Column(String)\n',
        'app/alembic/versions/2024_add_filter.py':
          '"""add filter"""\nimport sqlalchemy as sa\nfrom sqlalchemy import orm\n' +
          'revision = "86054b40fd06"\ndown_revision: str | None = "602927e1013e"\n' +
          'class SqlAlchemyBase(orm.DeclarativeBase):\n    pass\n' +
          'class Category(SqlAlchemyBase):\n    __tablename__ = "categories"\n    id = sa.Column(sa.Integer, primary_key=True)\n' +
          'links = sa.Table("cookbooks_to_categories", SqlAlchemyBase.metadata, sa.Column("cookbook_id", sa.Integer))\n',
      }),
      exclude: [],
    });
    expect(result.entries.map((entry) => `${entry.name}:${entry.source.file}`)).toEqual(['categories:app/db/models.py']);
    expect(result.entries[0]?.fields.map((field) => field.name)).toEqual(['id', 'name']);
  });
});
