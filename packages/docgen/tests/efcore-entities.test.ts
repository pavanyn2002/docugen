import { beforeAll, describe, expect, it } from 'vitest';
import { analyseEfCoreSources } from '../src/extract/schema/efcore.js';
import type { SchemaEntry } from '../src/types/entries.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import type { SchemaProviderResult } from '../src/extract/schema/types.js';

beforeAll(() => loadGrammar('c_sharp'));

const analyse = (files: Record<string, string>): SchemaProviderResult =>
  analyseEfCoreSources(new Map(Object.entries(files)));
const table = (result: SchemaProviderResult, name: string): SchemaEntry | undefined =>
  result.entries.find((entry) => entry.name === name);
const fieldNames = (entry: SchemaEntry | undefined): readonly string[] =>
  (entry?.fields ?? []).map((field) => field.name);

// bitwarden/server: the EF model in Infrastructure.EntityFramework inherits the
// domain entity of the same simple name. Comparing names alone read this as an
// inheritance cycle, so 54 of 60 tables were listed with no columns.
const BITWARDEN = {
  'src/Core/Vault/Entities/Cipher.cs':
    'namespace Bit.Core.Vault.Entities;\n\n' +
    'public class Cipher : ITableObject<Guid>\n{\n' +
    '    public Guid Id { get; set; }\n' +
    '    public string Data { get; set; }\n}\n',
  'src/Infrastructure.EntityFramework/Vault/Models/Cipher.cs':
    'namespace Bit.Infrastructure.EntityFramework.Vault.Models;\n\n' +
    'public class Cipher : Core.Vault.Entities.Cipher\n{\n' +
    '    public virtual Folder Folder { get; set; }\n}\n',
  'src/Infrastructure.EntityFramework/Vault/Models/Folder.cs':
    'namespace Bit.Infrastructure.EntityFramework.Vault.Models;\n\n' +
    'public class Folder : Core.Vault.Entities.Folder { }\n',
  'src/Core/Vault/Entities/Folder.cs':
    'namespace Bit.Core.Vault.Entities;\n\n' +
    'public class Folder\n{\n    public Guid Id { get; set; }\n    public string Name { get; set; }\n}\n',
  'src/Infrastructure.EntityFramework/Repositories/DatabaseContext.cs':
    'using Bit.Infrastructure.EntityFramework.Vault.Models;\n' +
    'namespace Bit.Infrastructure.EntityFramework.Repositories;\n\n' +
    'public class DatabaseContext : DbContext\n{\n' +
    '    public DbSet<Cipher> Ciphers { get; set; }\n' +
    '    public DbSet<Folder> Folders { get; set; }\n}\n',
};

describe('EF entities inheriting a same-named class', () => {
  it('inherits the columns of the qualified base, not itself', () => {
    const result = analyse(BITWARDEN);

    expect(fieldNames(table(result, 'Ciphers'))).toEqual(['Data', 'Id']);
    expect(table(result, 'Ciphers')?.relations.map((relation) => relation.field)).toEqual(['Folder']);
  });

  it('keeps an entity whose only columns are inherited', () => {
    const result = analyse(BITWARDEN);

    expect(fieldNames(table(result, 'Folders'))).toEqual(['Id', 'Name']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('efcore-inheritance-not-expanded');
  });

  // bitwarden also declares `OrganizationConnection<T> : OrganizationConnection`
  // beside the base, in the same namespace.
  it('tells a generic class from the non-generic one of the same name', () => {
    const result = analyse({
      'src/Core/Entities/OrganizationConnection.cs':
        'namespace Bit.Core.Entities;\n\n' +
        'public class OrganizationConnection<T> : OrganizationConnection where T : IConnectionConfig\n{\n' +
        '    public T Config { get; set; }\n}\n\n' +
        'public class OrganizationConnection : ITableObject<Guid>\n{\n' +
        '    public Guid Id { get; set; }\n    public bool Enabled { get; set; }\n}\n',
      'src/Infrastructure.EntityFramework/Models/OrganizationConnection.cs':
        'namespace Bit.Infrastructure.EntityFramework.Models;\n\n' +
        'public class OrganizationConnection : Core.Entities.OrganizationConnection { }\n',
      'src/Infrastructure.EntityFramework/Repositories/DatabaseContext.cs':
        'using Bit.Infrastructure.EntityFramework.Models;\n' +
        'namespace Bit.Infrastructure.EntityFramework.Repositories;\n\n' +
        'public class DatabaseContext : DbContext\n{\n' +
        '    public DbSet<OrganizationConnection> OrganizationConnections { get; set; }\n}\n',
    });

    expect(fieldNames(table(result, 'OrganizationConnections'))).toEqual(['Enabled', 'Id']);
  });

  it('still reports a derived entity of a mapped base (table-per-hierarchy)', () => {
    const result = analyse({
      'Data/Db.cs':
        'public class Db : DbContext\n{\n' +
        '    public DbSet<Payment> Payments { get; set; }\n' +
        '    public DbSet<CardPayment> CardPayments { get; set; }\n}\n',
      'Data/Payment.cs':
        'public class Payment\n{\n    public int Id { get; set; }\n}\n\n' +
        'public class CardPayment : Payment\n{\n    public string Last4 { get; set; }\n}\n',
    });

    expect(result.gaps.map((gap) => gap.kind)).toContain('efcore-inheritance-not-expanded');
    expect(table(result, 'CardPayments')).toBeUndefined();
  });

  it('reports a mapped entity that yields no columns instead of dropping it silently', () => {
    const result = analyse({
      'Data/Db.cs': 'public class Db : DbContext\n{\n    public DbSet<Marker> Markers { get; set; }\n}\n',
      'Data/Marker.cs': 'public class Marker\n{\n    public string Computed => "x";\n}\n',
    });
    const gap = result.gaps.find((candidate) => candidate.kind === 'efcore-entity-no-columns');

    expect(table(result, 'Markers')).toBeUndefined();
    expect(gap?.message).toContain("'Marker'");
    expect(gap?.source).toEqual({ file: 'Data/Db.cs', line: 3 });
  });
});

describe('EF ToTable names', () => {
  // bitwarden writes `builder.ToTable(nameof(Organization))` throughout. The
  // name was captured as `nameof(Organization`, never resolved, and the table
  // was listed under the pluralised DbSet name instead.
  it.each([
    ['ToTable(nameof(Organization))', 'Organization'],
    ['ToTable(nameof(Organization), "dbo")', 'Organization'],
    ['ToTable(nameof(Models.Organization))', 'Organization'],
    ['ToView(nameof(Organization))', 'Organization'],
  ])('resolves %s', (call, expected) => {
    const result = analyse({
      'Data/Db.cs': 'public class Db : DbContext\n{\n    public DbSet<Organization> Organizations { get; set; }\n}\n',
      'Data/Organization.cs': 'public class Organization\n{\n    public Guid Id { get; set; }\n}\n',
      'Data/OrganizationConfiguration.cs':
        'public class OrganizationConfiguration : IEntityTypeConfiguration<Organization>\n{\n' +
        '    public void Configure(EntityTypeBuilder<Organization> builder)\n    {\n' +
        `        builder.${call};\n    }\n}\n`,
    });

    expect(result.entries.map((entry) => entry.name)).toEqual([expected]);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('efcore-name-unresolved');
  });
});

describe('EF entity builders held in a variable', () => {
  it('reads statements made on the variable an Entity<T>() call is assigned to', () => {
    // bitwarden's DatabaseContext: `var eCipher = builder.Entity<Cipher>();` and,
    // statements later, `eCipher.ToTable(nameof(Cipher));`. Only the declaration
    // was read, so these tables kept their plural DbSet names.
    const result = analyse({
      'Models.cs':
        'public class Cipher\n{\n    public Guid Id { get; set; }\n    public string Data { get; set; }\n}\n' +
        'public class Folder\n{\n    public Guid Id { get; set; }\n}\n',
      'DatabaseContext.cs':
        'public class DatabaseContext : DbContext\n{\n' +
        '    public DbSet<Cipher> Ciphers { get; set; }\n' +
        '    public DbSet<Folder> Folders { get; set; }\n' +
        '    protected override void OnModelCreating(ModelBuilder builder)\n    {\n' +
        '        var eCipher = builder.Entity<Cipher>();\n' +
        '        var eFolder = builder.Entity<Folder>();\n' +
        '        eCipher.Property(c => c.Id).ValueGeneratedNever();\n' +
        '        eCipher.HasIndex(c => c.Data).IsUnique();\n' +
        '        eCipher.ToTable(nameof(Cipher));\n' +
        '        eFolder.ToTable("Folder");\n' +
        '        eFolder = null;\n' +
        '    }\n}\n',
    });
    expect(result.entries.map((entry) => entry.name).sort()).toEqual(['Cipher', 'Folder']);
    expect(table(result, 'Cipher')?.indexes).toEqual([{ fields: ['Data'], unique: true }]);
  });
});
