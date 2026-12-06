import { beforeAll, describe, expect, it } from 'vitest';
import { analyseEfCoreSources } from '../src/extract/schema/efcore.js';
import type { SchemaEntry } from '../src/types/entries.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

beforeAll(() => loadGrammar('c_sharp'));

const analyse = (files: Record<string, string>): SchemaProviderResult =>
  analyseEfCoreSources(new Map(Object.entries(files)));
const table = (result: SchemaProviderResult, name: string): SchemaEntry | undefined =>
  result.entries.find((entry) => entry.name === name);
const fieldNames = (entry: SchemaEntry | undefined): readonly string[] => (entry?.fields ?? []).map((field) => field.name);
const context = (body: string, model = ''): string =>
  `public class Db : DbContext {\n${body}\n  protected override void OnModelCreating(ModelBuilder modelBuilder) {\n${model}\n  }\n}\n`;

describe('EF Core on the syntax tree', () => {
  it('marks entries as read from the syntax tree and drops the heuristic gap', () => {
    const result = analyse({
      'Db.cs': context('  public DbSet<Invoice> Invoices { get; set; }'),
      'Invoice.cs': 'public class Invoice { public int Id { get; set; } }',
    });
    expect(result.entries.map((entry) => `${entry.name} ${entry.extractionMethod} ${entry.certainty}`)).toEqual([
      'Invoices ast high',
    ]);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('csharp-parsed-heuristically');
  });

  it('reads the positional parameters of a record entity as columns', () => {
    const result = analyse({
      'Db.cs': context('  public DbSet<Tag> Tags { get; set; }'),
      'Tag.cs': 'public record Tag(int Id, string? Label) { public int Uses { get; init; } }',
    });
    expect(table(result, 'Tags')?.fields).toEqual([
      { name: 'Id', type: 'int', nullable: false, isPrimaryKey: true },
      { name: 'Label', type: 'string?', nullable: true },
      { name: 'Uses', type: 'int', nullable: false },
    ]);
  });

  it('reads block-scoped namespaces, DbSet fields and nested entity classes', () => {
    const result = analyse({
      'Data/Db.cs':
        'namespace Shop.Data {\n  public class Db : DbContext {\n    public DbSet<Outer.Line> Lines;\n  }\n}\n',
      'Model/Outer.cs':
        'namespace Shop.Model {\n  public class Outer {\n    public class Line { public int Id { get; set; } public int Qty { get; set; } }\n  }\n}\n',
    });
    expect(fieldNames(table(result, 'Lines'))).toEqual(['Id', 'Qty']);
  });

  it('never reads a declaration that sits in a comment or a string', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<Item> Items { get; set; }',
        '    // modelBuilder.Entity<Item>().ToTable("commented");\n' +
          '    var sql = "modelBuilder.Entity<Item>().ToTable(\\"in_string\\")";\n' +
          '    /* modelBuilder.Entity<Item>().ToTable("block"); */',
      ),
      'Item.cs': 'public class Item { public int Id { get; set; } }',
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['Items']);
  });

  it('resolves table names given as constants, in attributes and fluent calls', () => {
    const result = analyse({
      'Tables.cs':
        'public static class Tables {\n  public const string Prefix = "app_";\n  public const string Orders = Prefix + "orders";\n}\n',
      'Db.cs': context(
        '  public DbSet<Order> Orders { get; set; }\n  public DbSet<Line> Lines { get; set; }',
        '    modelBuilder.Entity<Line>().ToTable(Tables.Prefix + "lines");',
      ),
      'Order.cs':
        'public static class Tables {\n  public const string Prefix = "app_";\n  public const string Orders = Prefix + "orders";\n}\n' +
        '[Table(Tables.Orders)]\npublic class Order { public int Id { get; set; } }',
      'Line.cs': 'public class Line { public int Id { get; set; } }',
    });
    expect(result.entries.map((entry) => entry.name).sort()).toEqual(['Lines', 'app_orders']);
    // The fluent name is a constant declared in another file: reported, not guessed.
    expect(result.gaps.find((gap) => gap.kind === 'efcore-name-unresolved')?.message).toContain('Tables.Prefix + "lines"');
  });

  it('keeps a nested owned-type builder from configuring the entity', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<Customer> Customers { get; set; }',
        '    modelBuilder.Entity<Customer>(b => {\n' +
          '      b.OwnsOne(c => c.Address, a => { a.ToTable("addresses"); a.Property(x => x.Street).HasColumnName("street"); });\n' +
          '      b.Property(c => c.Name).IsRequired(false);\n' +
          '    });',
      ),
      'Customer.cs':
        'public class Customer { public int Id { get; set; } public string Name { get; set; } public Address Address { get; set; } }\n' +
        'public class Address { public string Street { get; set; } }',
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['Customers']);
    expect(table(result, 'Customers')?.fields.find((field) => field.name === 'Name')?.nullable).toBe(true);
    expect(result.gaps.map((gap) => gap.kind)).toContain('efcore-owned-type-not-expanded');
  });

  it('reads index and key members given as strings or nameof', () => {
    const result = analyse({
      'Db.cs': context(
        '  public DbSet<Seat> Seats { get; set; }',
        '    modelBuilder.Entity<Seat>().HasKey(nameof(Seat.Row), "Number");\n' +
          '    modelBuilder.Entity<Seat>().HasIndex("Row", "Section").IsUnique(true);',
      ),
      'Seat.cs':
        'public class Seat { public int Row { get; set; } public int Number { get; set; } public string Section { get; set; } }',
    });
    const seats = table(result, 'Seats');
    expect(seats?.fields.filter((field) => field.isPrimaryKey).map((field) => field.name)).toEqual(['Number', 'Row']);
    expect(seats?.indexes).toEqual([{ fields: ['Row', 'Section'], unique: true }]);
  });

  describe('nullable reference types', () => {
    const files = {
      'src/App/Db.cs': context('  public DbSet<Note> Notes { get; set; }'),
      'src/App/Note.cs':
        'public class Note {\n  public int Id { get; set; }\n  public string Title { get; set; }\n  public string? Body { get; set; }\n' +
        '#nullable disable\n  public string Legacy { get; set; }\n#nullable restore\n  public byte[] Blob { get; set; }\n}\n',
    };
    const nullability = (result: SchemaProviderResult): Record<string, boolean | undefined> =>
      Object.fromEntries((table(result, 'Notes')?.fields ?? []).map((field) => [field.name, field.nullable]));

    it('takes a string without ? as required when the project enables them', () => {
      const result = analyseEfCoreSources(
        new Map(Object.entries(files)),
        new Map([['src/App/App.csproj', '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>']]),
      );
      expect(nullability(result)).toEqual({ Blob: false, Body: true, Id: false, Legacy: undefined, Title: false });
    });

    it('reads the setting from Directory.Build.props when the project does not set it', () => {
      const result = analyseEfCoreSources(
        new Map(Object.entries(files)),
        new Map([
          ['src/App/App.csproj', '<Project></Project>'],
          ['Directory.Build.props', '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>'],
        ]),
      );
      expect(nullability(result).Title).toBe(false);
    });

    // jellyfin: src/Directory.Build.props sets no <Nullable> but imports the root one, which does.
    it('follows a Directory.Build.props that imports the one above it, and stops at one that does not', () => {
      const projects = (nearest: string): Map<string, string> =>
        new Map([
          ['src/App/App.csproj', '<Project></Project>'],
          ['src/Directory.Build.props', nearest],
          ['Directory.Build.props', '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>'],
        ]);
      const importing = analyseEfCoreSources(
        new Map(Object.entries(files)),
        projects(`<Project><Import Project="$([MSBuild]::GetPathOfFileAbove('Directory.Build.props', '$(MSBuildThisFileDirectory)../'))" /></Project>`),
      );
      const standalone = analyseEfCoreSources(new Map(Object.entries(files)), projects('<Project></Project>'));
      expect(nullability(importing).Title).toBe(false);
      expect(nullability(standalone).Title).toBeUndefined();
    });

    it('states nothing about a bare string when nullable reference types are off', () => {
      const result = analyse(files);
      expect(nullability(result)).toEqual({ Blob: undefined, Body: true, Id: false, Legacy: undefined, Title: undefined });
    });
  });

  it('reports a model file that does not parse completely, and reads what did', () => {
    const result = analyse({
      'Db.cs':
        'public class Db : DbContext {\n  public DbSet<Thing> Things { get; set; }\n  public void Broken( { }\n}\n',
      'Thing.cs': 'public class Thing { public int Id { get; set; } }',
    });
    const gap = result.gaps.find((candidate) => candidate.kind === 'source-syntax-error');
    expect(gap?.source?.file).toBe('Db.cs');
    expect(gap?.extractor).toBe('schema');
    expect(result.entries.map((entry) => entry.name)).toEqual(['Things']);
  });
});
