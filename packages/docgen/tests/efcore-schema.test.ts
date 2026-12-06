import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseEfCoreSources, efCoreProvider } from '../src/extract/schema/efcore.js';
import type { SchemaEntry } from '../src/types/entries.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'aspnet-app');

const run = (): Promise<SchemaProviderResult> => efCoreProvider.run({ root: FIXTURE, exclude: [] });
beforeAll(() => loadGrammar('c_sharp'));

const analyse = (files: Record<string, string>): SchemaProviderResult =>
  analyseEfCoreSources(new Map(Object.entries(files)));
const table = (result: SchemaProviderResult, name: string): SchemaEntry | undefined =>
  result.entries.find((entry) => entry.name === name);
const fieldNames = (entry: SchemaEntry | undefined): readonly string[] => (entry?.fields ?? []).map((field) => field.name);

describe('ASP.NET Core Identity contexts', () => {
  const IDENTITY = {
    'Data/Db.cs':
      'using Microsoft.AspNetCore.Identity.EntityFrameworkCore;\n' +
      'public class Db : IdentityDbContext<AppUser>\n{\n' +
      '    public Db(DbContextOptions<Db> options) : base(options) { }\n}\n',
    'Data/AppUser.cs':
      'public class AppUser : IdentityUser\n{\n' +
      '    public string DisplayName { get; set; } = "";\n' +
      '    public DateTime? LastSeen { get; set; }\n' +
      '    [NotMapped] public string Initials => DisplayName[..1];\n}\n',
  };

  // The Identity tables are declared by the framework, not this repository.
  // Saying nothing made a database with seven tables look like it had none.
  it('names the framework tables in a gap without inventing their columns', () => {
    const result = analyse(IDENTITY);
    const gap = result.gaps.find((candidate) => candidate.kind === 'efcore-identity-tables-not-listed');

    expect(result.entries).toEqual([]);
    expect(gap?.source).toEqual({ file: 'Data/Db.cs', line: 2 });
    for (const name of ['AspNetUsers', 'AspNetRoles', 'AspNetUserRoles', 'AspNetUserClaims', 'AspNetUserLogins', 'AspNetUserTokens', 'AspNetRoleClaims']) {
      expect(gap?.message).toContain(name);
    }
  });

  it('says which columns the application adds to AspNetUsers', () => {
    const gap = analyse(IDENTITY).gaps.find((candidate) => candidate.kind === 'efcore-identity-tables-not-listed');

    expect(gap?.message).toContain('DisplayName');
    expect(gap?.message).toContain('LastSeen');
    expect(gap?.message).not.toContain('Initials');
  });

  it('still lists the tables the context declares itself', () => {
    const result = analyse({
      ...IDENTITY,
      'Data/Db.cs':
        'public class Db : IdentityDbContext<AppUser, AppRole, Guid>\n{\n' +
        '    public DbSet<Invoice> Invoices { get; set; }\n}\n',
      'Data/Invoice.cs': 'public class Invoice\n{\n    public int Id { get; set; }\n}\n',
    });

    expect(result.entries.map((entry) => entry.name)).toEqual(['Invoices']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('efcore-identity-tables-not-listed');
  });

  it('raises no Identity gap for a plain DbContext', () => {
    const result = analyse({
      'Data/Db.cs': 'public class Db : DbContext\n{\n    public DbSet<Invoice> Invoices { get; set; }\n}\n',
      'Data/Invoice.cs': 'public class Invoice\n{\n    public int Id { get; set; }\n}\n',
    });
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('efcore-identity-tables-not-listed');
  });
});

describe('partial entity classes', () => {
  it('reads the columns of every part of a partial entity', () => {
    const result = analyse({
      'Data/Db.cs': 'public class Db : DbContext\n{\n    public DbSet<Order> Orders { get; set; }\n}\n',
      'Model/Order.cs': 'namespace Shop;\npublic partial class Order\n{\n    public int Id { get; set; }\n}\n',
      'Model/Order.Audit.cs':
        'namespace Shop;\n[Table("orders")]\npublic partial class Order\n{\n    public DateTime CreatedAt { get; set; }\n}\n',
    });

    expect(result.entries.map((entry) => entry.name)).toEqual(['orders']);
    expect(fieldNames(table(result, 'orders'))).toEqual(expect.arrayContaining(['Id', 'CreatedAt']));
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('efcore-entity-class-ambiguous');
  });
});

describe('EF Core schema', () => {
  it('lists one table per mapped entity, named as the source says', async () => {
    const result = await run();

    expect(result.entries.map((entry) => entry.name)).toEqual(['Orders', 'customers', 'order_lines']);
    expect(table(result, 'customers')?.modelName).toBe('Customer');
    expect(table(result, 'Orders')?.modelName).toBe('Order');
  });

  it('says so when a table name is the DbSet convention rather than a declaration', async () => {
    const gap = (await run()).gaps.find((candidate) => candidate.kind === 'efcore-table-name-derived');

    expect(gap?.message).toContain('Orders');
    expect(gap?.message).not.toContain('customers');
  });

  it('reads columns with inherited, renamed, required and unmapped properties', async () => {
    const customers = table(await run(), 'customers');

    expect(customers?.fields).toEqual([
      { name: 'CreatedAt', type: 'DateTime', nullable: false },
      { name: 'Id', type: 'int', nullable: false, isPrimaryKey: true },
      { name: 'Name', type: 'string', nullable: false },
      { name: 'email_address', type: 'string?', nullable: true },
    ]);
  });

  it('applies fluent configuration from an IEntityTypeConfiguration class', async () => {
    const orders = table(await run(), 'Orders');

    expect(fieldNames(orders)).toEqual(['CreatedAt', 'CustomerId', 'Id', 'ShippedAt', 'Status', 'Total', 'ref']);
    expect(orders?.fields.find((field) => field.name === 'ref')).toEqual({ name: 'ref', type: 'string', nullable: false });
    expect(orders?.fields.find((field) => field.name === 'ShippedAt')?.nullable).toBe(true);
    expect(orders?.fields.find((field) => field.name === 'Status')).toEqual({
      name: 'Status',
      type: 'OrderStatus',
      nullable: false,
    });
  });

  it('applies fluent configuration from an inline Entity<T>() lambda', async () => {
    const lines = table(await run(), 'order_lines');

    expect(lines?.fields).toEqual([
      { name: 'OrderId', type: 'int', nullable: false },
      { name: 'OrderLineId', type: 'Guid', nullable: false, isPrimaryKey: true },
      { name: 'qty', type: 'int', nullable: false },
    ]);
  });

  it('records navigations as relations, never as columns', async () => {
    const result = await run();

    expect(table(result, 'customers')?.relations).toEqual([
      { field: 'Orders', targetModel: 'Order', cardinality: 'one-to-many' },
    ]);
    expect(table(result, 'Orders')?.relations).toEqual([
      { field: 'Customer', targetModel: 'Customer', cardinality: 'many-to-one' },
      { field: 'Lines', targetModel: 'OrderLine', cardinality: 'one-to-many' },
    ]);
    expect(table(result, 'order_lines')?.relations).toEqual([
      { field: 'Order', targetModel: 'Order', cardinality: 'many-to-one' },
    ]);
  });

  it('reads a unique index', async () => {
    expect(table(await run(), 'customers')?.indexes).toEqual([{ fields: ['email_address'], unique: true }]);
  });

  it('reports owned types and inheritance instead of inventing tables or columns', async () => {
    const result = await run();
    const kinds = result.gaps.map((gap) => gap.kind);

    expect(kinds).toEqual(
      expect.arrayContaining([
        'efcore-owned-type-not-expanded',
        'efcore-inheritance-not-expanded',
      ]),
    );
    expect(kinds).not.toContain('csharp-parsed-heuristically');
    expect(result.entries.some((entry) => entry.modelName === 'ExpressOrder' || entry.name === 'ExpressOrders')).toBe(
      false,
    );
    expect(fieldNames(table(result, 'customers'))).not.toContain('ShippingAddress');
  });

  it('skips test projects and marks every entry as read from the syntax tree', async () => {
    const result = await run();

    expect(result.entries.some((entry) => entry.name === 'TestOnlyThings')).toBe(false);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
    expect(table(result, 'customers')?.source).toEqual({ file: 'Models/Customer.cs', line: 7 });
  });

  const context = (body: string, extra = ''): string =>
    `public class Db : DbContext {\n${body}\n  protected override void OnModelCreating(ModelBuilder modelBuilder) {\n${extra}\n  }\n}\n`;

  it('applies the snake_case naming convention when it is configured', () => {
    const result = analyse({
      'Db.cs': context('  public DbSet<BlogPost> BlogPosts { get; set; }'),
      'Startup.cs': 'services.AddDbContext<Db>(o => o.UseNpgsql(cs).UseSnakeCaseNamingConvention());',
      'BlogPost.cs': 'public class BlogPost { public int Id { get; set; } public string AuthorName { get; set; } }',
    });

    expect(result.entries.map((entry) => entry.name)).toEqual(['blog_posts']);
    expect(fieldNames(result.entries[0])).toEqual(['author_name', 'id']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('efcore-naming-convention-applied');
  });

  it('reads composite keys, HasNoKey, and fluent relationship shapes', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<Tag> Tags { get; set; }\n  public DbSet<Post> Posts { get; set; }\n  public DbSet<PostTag> PostTags { get; set; }\n  public DbSet<Profile> Profiles { get; set; }\n  public DbSet<Report> Reports { get; set; }',
        '    modelBuilder.Entity<PostTag>().HasKey(pt => new { pt.PostId, pt.TagId });\n' +
          '    modelBuilder.Entity<Post>().HasMany(p => p.Tags).WithMany(t => t.Posts);\n' +
          '    modelBuilder.Entity<Post>().HasOne(p => p.Profile).WithOne(p => p.Post);\n' +
          '    modelBuilder.Entity<Report>().HasNoKey().ToView("v_reports");',
      ),
      'Models.cs':
        'public class Tag { public int Id { get; set; } public List<Post> Posts { get; set; } }\n' +
        'public class Post { public int Id { get; set; } public List<Tag> Tags { get; set; } public Profile Profile { get; set; } }\n' +
        'public class PostTag { public int PostId { get; set; } public int TagId { get; set; } }\n' +
        'public class Profile { public int Id { get; set; } public Post Post { get; set; } }\n' +
        'public class Report { public int Id { get; set; } public int Total { get; set; } }',
    });

    expect(table(result, 'PostTags')?.fields.filter((field) => field.isPrimaryKey).map((field) => field.name)).toEqual([
      'PostId',
      'TagId',
    ]);
    expect(table(result, 'Posts')?.relations).toEqual([
      { field: 'Profile', targetModel: 'Profile', cardinality: 'one-to-one' },
      { field: 'Tags', targetModel: 'Tag', cardinality: 'many-to-many' },
    ]);
    const view = table(result, 'v_reports');
    expect(view?.kind).toBe('view');
    expect(view?.fields.some((field) => field.isPrimaryKey)).toBe(false);
  });

  it('infers many-to-many and one-to-one from the two navigation ends when nothing is configured', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<A> As { get; set; }\n  public DbSet<B> Bs { get; set; }\n  public DbSet<C> Cs { get; set; }',
      ),
      'Models.cs':
        'public class A { public int Id { get; set; } public ICollection<B> Bs { get; set; } public C C { get; set; } }\n' +
        'public class B { public int Id { get; set; } public ICollection<A> As { get; set; } }\n' +
        'public class C { public int Id { get; set; } public int AId { get; set; } public A A { get; set; } }',
    });

    expect(table(result, 'As')?.relations).toEqual([
      { field: 'Bs', targetModel: 'B', cardinality: 'many-to-many' },
      { field: 'C', targetModel: 'C', cardinality: 'one-to-one' },
    ]);
  });

  it('reports a computed table name and an entity whose class is not in the repository', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<Known> Knowns { get; set; }\n  public DbSet<External> Externals { get; set; }',
        '    modelBuilder.Entity<Known>().ToTable(TableNames.Known);',
      ),
      'Known.cs': 'public class Known { public int Id { get; set; } }',
    });

    const kinds = result.gaps.map((gap) => gap.kind);
    expect(kinds).toEqual(expect.arrayContaining(['efcore-name-unresolved', 'efcore-entity-class-not-found']));
    expect(result.entries.map((entry) => entry.name)).toEqual(['Knowns']);
    expect(result.gaps.find((gap) => gap.kind === 'efcore-table-name-derived')).toBeUndefined();
  });

  // Domain-driven models keep state in private fields and map them by name.
  it('lists columns the fluent API maps by string name', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<Payment> Payments { get; set; }',
        '    modelBuilder.Entity<Payment>(b => {\n' +
          '      b.ToTable("payments");\n' +
          '      b.Property<int>("BuyerId");\n' +
          '      b.Property("_token").HasColumnName("Token").IsRequired();\n' +
          '      b.OwnsOne(p => p.Card, c => { c.Property("_secret").HasColumnName("Leaked"); });\n' +
          '    });',
      ),
      'Payment.cs': 'public class Payment { public int Id { get; set; } private string _token; public Card Card { get; set; } }\npublic class Card { }',
    });

    expect(table(result, 'payments')?.fields).toEqual([
      { name: 'BuyerId', type: 'int' },
      { name: 'Id', type: 'int', nullable: false, isPrimaryKey: true },
      { name: 'Token', type: 'unknown', nullable: false },
    ]);
  });

  // `Order` the entity and `Order` the API view model routinely coexist.
  it('picks the class whose namespace the context can see, including global usings', () => {
    const result = analyse({
      'Infra/GlobalUsings.cs': 'global using Shop.Domain;\n',
      'Infra/Db.cs': 'namespace Shop.Infra;\n' + context('  public DbSet<Order> Orders { get; set; }'),
      'Domain/Order.cs': 'namespace Shop.Domain;\npublic class Order { public int Id { get; set; } public decimal Total { get; set; } }',
      'Api/Queries/Order.cs': 'namespace Shop.Api.Queries;\npublic record Order { public string Number { get; set; } }',
    });

    expect(fieldNames(table(result, 'Orders'))).toEqual(['Id', 'Total']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('efcore-entity-class-ambiguous');
  });

  it('refuses to choose between same-named classes it cannot tell apart', () => {
    const result = analyse({
      'Db.cs': context('  public DbSet<Order> Orders { get; set; }'),
      'A/Order.cs': 'namespace A;\npublic class Order { public int Id { get; set; } }',
      'B/Order.cs': 'namespace B;\npublic class Order { public int Id { get; set; } }',
    });

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('efcore-entity-class-ambiguous');
  });

  it('ignores a DbSet-looking declaration inside a comment or a string', () => {
    const result = analyse({
      'Db.cs': context('  // public DbSet<Ghost> Ghosts { get; set; }\n  string s = "public DbSet<Ghost2> G { get; set; }";'),
      'Ghost.cs': 'public class Ghost { public int Id { get; set; } }\npublic class Ghost2 { public int Id { get; set; } }',
    });
    expect(result.entries).toEqual([]);
  });

  it('finds nothing in a repository without a DbContext', () => {
    expect(analyse({ 'A.cs': 'public class A { public int Id { get; set; } }' })).toEqual({ entries: [], gaps: [] });
  });
});
