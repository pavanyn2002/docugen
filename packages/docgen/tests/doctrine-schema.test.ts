import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { buildDoctrineSchema, doctrineNaming, doctrineProvider, readNamingConfig, scanDoctrineFile } from '../src/extract/schema/doctrine.js';
import type { SchemaEntry } from '../src/types/entries.js';

beforeAll(() => loadGrammar('php'));

const HEADER = '<?php\nnamespace App\\Entity;\nuse Doctrine\\ORM\\Mapping as ORM;\nuse Doctrine\\DBAL\\Types\\Types;\n';

function build(files: Record<string, string>, naming: Parameters<typeof doctrineNaming>[0] = 'underscore_number_aware') {
  const scanned = Object.entries(files).map(([file, body]) => scanDoctrineFile(file, HEADER + body));
  const enums = new Map(scanned.flatMap((item) => [...item.enums]));
  return buildDoctrineSchema(
    scanned.flatMap((item) => item.classes),
    doctrineNaming(naming),
    enums,
  );
}

const table = (result: { entries: readonly SchemaEntry[] }, name: string) => result.entries.find((entry) => entry.name === name);
const columns = (result: { entries: readonly SchemaEntry[] }, name: string) => table(result, name)?.fields.map((field) => field.name);

describe('Doctrine entities: columns', () => {
  it('reads #[ORM\\Entity], #[ORM\\Table] and #[ORM\\Column] with names, types and constraints', () => {
    const result = build({
      'src/Entity/Post.php': `#[ORM\\Entity]
#[ORM\\Table(name: 'blog_post')]
class Post {
    #[ORM\\Id, ORM\\GeneratedValue, ORM\\Column(type: Types::INTEGER)]
    private ?int $id = null;
    #[ORM\\Column(name: 'headline', type: Types::STRING, length: 255, unique: true)]
    private string $title;
    #[ORM\\Column(type: Types::DATETIME_MUTABLE, nullable: true)]
    private ?\\DateTime $publishedAt = null;
    #[ORM\\Column(options: ['default' => 0])]
    private int $viewCount = 0;
    #[ORM\\Column]
    private ?\\DateTimeImmutable $createdAt = null;
    private string $notMapped = '';
}`,
    });
    expect(table(result, 'blog_post')).toMatchObject({ modelName: 'Post', extractionMethod: 'ast', certainty: 'high' });
    expect(table(result, 'blog_post')?.fields).toEqual([
      { name: 'created_at', type: 'datetime_immutable', nullable: false },
      { name: 'headline', type: 'string', nullable: false, isUnique: true },
      { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
      { name: 'published_at', type: 'datetime', nullable: true },
      { name: 'view_count', type: 'integer', nullable: false, defaultValue: '0' },
    ]);
  });

  it('reads legacy @ORM docblock annotations the same way', () => {
    const result = build({
      'src/Entity/Tag.php': `/**
 * @ORM\\Entity
 * @ORM\\Table(name="tags", indexes={@ORM\\Index(name="tag_name_idx", columns={"name"})})
 */
class Tag {
    /**
     * @ORM\\Id
     * @ORM\\GeneratedValue
     * @ORM\\Column(type="integer")
     */
    private $id;
    /** @ORM\\Column(type="string", length=64, nullable=true) */
    private $name;
}`,
    });
    expect(table(result, 'tags')?.fields).toEqual([
      { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
      { name: 'name', type: 'string', nullable: true },
    ]);
    expect(table(result, 'tags')?.indexes).toEqual([{ name: 'tag_name_idx', fields: ['name'] }]);
  });

  it('derives the table name with the naming strategy and types enum-typed columns by their backing type', () => {
    const result = build({
      'src/Entity/Status.php': 'enum Status: string { case Open = "open"; }',
      'src/Entity/OrderLine2.php': `#[ORM\\Entity]
class OrderLine2 { #[ORM\\Id, ORM\\Column] private int $id; #[ORM\\Column] private Status $status; #[ORM\\Column] private string $line2Text; }`,
    });
    expect(table(result, 'order_line2')?.fields).toContainEqual({ name: 'status', type: 'string', nullable: false });
    expect(columns(result, 'order_line2')).toContain('line2_text');
    // Without number awareness, a digit does not end a word: line2Text is line2text.
    const underscore = build(
      { 'src/Entity/OrderLine2.php': '#[ORM\\Entity]\nclass OrderLine2 { #[ORM\\Id, ORM\\Column] private int $id; #[ORM\\Column] private string $line2Text; }' },
      'underscore',
    );
    expect(columns(underscore, 'order_line2')).toContain('line2text');
    const plain = build({ 'src/Entity/OrderLine2.php': '#[ORM\\Entity]\nclass OrderLine2 { #[ORM\\Id, ORM\\Column] private int $id; }' }, 'default');
    expect(plain.entries.map((entry) => entry.name)).toEqual(['OrderLine2']);
  });
});

describe('Doctrine entities: associations', () => {
  const user = `#[ORM\\Entity]
class User { #[ORM\\Id, ORM\\Column(type: 'guid')] private string $id; }`;

  it('gives a to-one association its join column, typed like the target key', () => {
    const result = build({
      'src/Entity/User.php': user,
      'src/Entity/Comment.php': `#[ORM\\Entity]
class Comment {
    #[ORM\\Id, ORM\\Column] private int $id;
    #[ORM\\ManyToOne(targetEntity: User::class)]
    #[ORM\\JoinColumn(nullable: false)]
    private User $author;
    #[ORM\\ManyToOne]
    #[ORM\\JoinColumn(name: '\`editor\`')]
    private ?User $lastEditor = null;
    #[ORM\\OneToOne(targetEntity: User::class)]
    private ?User $reviewer = null;
    #[ORM\\OneToMany(mappedBy: 'comment', targetEntity: Reply::class)]
    private iterable $replies;
}`,
    });
    expect(table(result, 'comment')?.fields).toEqual([
      { name: 'author_id', type: 'guid', nullable: false },
      { name: 'editor', type: 'guid', nullable: true },
      { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
      { name: 'reviewer_id', type: 'guid', nullable: true, isUnique: true },
    ]);
    expect(table(result, 'comment')?.relations).toEqual([
      { field: 'author', targetModel: 'User', cardinality: 'many-to-one' },
      { field: 'lastEditor', targetModel: 'User', cardinality: 'many-to-one' },
      { field: 'replies', targetModel: 'Reply', cardinality: 'one-to-many' },
      { field: 'reviewer', targetModel: 'User', cardinality: 'one-to-one' },
    ]);
  });

  it('lists the join table of a ManyToMany owning side, named or derived', () => {
    const result = build({
      'src/Entity/User.php': user,
      'src/Entity/Group.php': `#[ORM\\Entity]
class Group {
    #[ORM\\Id, ORM\\Column] private int $id;
    #[ORM\\ManyToMany(targetEntity: User::class)]
    #[ORM\\JoinTable(name: 'group_members')]
    #[ORM\\JoinColumn(name: 'gid')]
    #[ORM\\InverseJoinColumn(name: 'uid')]
    private iterable $members;
    #[ORM\\ManyToMany(targetEntity: User::class)]
    private iterable $admins;
    #[ORM\\ManyToMany(targetEntity: User::class, mappedBy: 'groups')]
    private iterable $inverse;
}`,
    });
    expect(table(result, 'group_members')?.fields).toEqual([
      { name: 'gid', type: 'integer', nullable: false, isPrimaryKey: true },
      { name: 'uid', type: 'guid', nullable: false, isPrimaryKey: true },
    ]);
    expect(table(result, 'group_members')?.relations).toEqual([
      { field: 'gid', targetModel: 'Group', cardinality: 'many-to-one' },
      { field: 'uid', targetModel: 'User', cardinality: 'many-to-one' },
    ]);
    expect(columns(result, 'group_user')).toEqual(['group_id', 'user_id']);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['doctrine-join-table-name-derived']);
  });

  it('names a self-referencing join table key source and target, as Doctrine does', () => {
    const result = build({
      'src/Entity/Person.php': `#[ORM\\Entity]
class Person { #[ORM\\Id, ORM\\Column] private int $id; #[ORM\\ManyToMany(targetEntity: Person::class)] private iterable $friends; }`,
    });
    expect(columns(result, 'person_person')).toEqual(['person_source', 'person_target']);
  });
});

describe('Doctrine entities: inheritance, traits and embeddables', () => {
  it('adds the columns of traits and mapped superclasses', () => {
    const result = build({
      'src/Entity/Timestamps.php': 'trait Timestamps { #[ORM\\Column] private ?\\DateTimeImmutable $createdAt = null; }',
      'src/Entity/Base.php': '#[ORM\\MappedSuperclass]\nabstract class Base { #[ORM\\Id, ORM\\Column] protected int $id; }',
      'src/Entity/Invoice.php': '#[ORM\\Entity]\nclass Invoice extends Base { use Timestamps; #[ORM\\Column] private float $total; }',
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['invoice']);
    expect(columns(result, 'invoice')).toEqual(['created_at', 'id', 'total']);
  });

  it('stores single-table subclasses in the root table, nullable, with a discriminator column', () => {
    const result = build({
      'src/Entity/Vehicle.php': `#[ORM\\Entity]
#[ORM\\InheritanceType('SINGLE_TABLE')]
#[ORM\\DiscriminatorColumn(name: 'kind', type: 'string')]
class Vehicle { #[ORM\\Id, ORM\\Column] private int $id; }`,
      'src/Entity/Car.php': '#[ORM\\Entity]\nclass Car extends Vehicle { #[ORM\\Column] private int $doors; }',
    });
    expect(result.entries.map((entry) => entry.name)).toEqual(['vehicle']);
    expect(table(result, 'vehicle')?.fields).toEqual([
      { name: 'doors', type: 'integer', nullable: true },
      { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
      { name: 'kind', type: 'string', nullable: false },
    ]);
  });

  it('gives a joined subclass its own table keyed by the root id', () => {
    const result = build({
      'src/Entity/Payment.php': "#[ORM\\Entity]\n#[ORM\\InheritanceType('JOINED')]\nclass Payment { #[ORM\\Id, ORM\\Column] private int $id; #[ORM\\Column] private float $amount; }",
      'src/Entity/CardPayment.php': '#[ORM\\Entity]\nclass CardPayment extends Payment { #[ORM\\Column] private string $last4; }',
    });
    expect(columns(result, 'payment')).toEqual(['amount', 'dtype', 'id']);
    expect(columns(result, 'card_payment')).toEqual(['id', 'last4']);
    expect(table(result, 'card_payment')?.relations).toEqual([{ field: 'id', targetModel: 'Payment', cardinality: 'one-to-one' }]);
  });

  it('flattens an embeddable with the default prefix, an explicit prefix, or none', () => {
    const result = build({
      'src/Entity/Address.php': '#[ORM\\Embeddable]\nclass Address { #[ORM\\Column] private string $street; #[ORM\\Column(nullable: true)] private ?string $postCode; }',
      'src/Entity/Customer.php': `#[ORM\\Entity]
class Customer {
    #[ORM\\Id, ORM\\Column] private int $id;
    #[ORM\\Embedded(class: Address::class)] private Address $billingAddress;
    #[ORM\\Embedded(class: Address::class, columnPrefix: 'ship_')] private Address $shipping;
    #[ORM\\Embedded(class: Address::class, columnPrefix: false)] private Address $home;
}`,
    });
    expect(columns(result, 'customer')).toEqual([
      'billing_address_post_code',
      'billing_address_street',
      'id',
      'post_code',
      'ship_post_code',
      'ship_street',
      'street',
    ]);
    expect(table(result, 'customer')?.fields.find((field) => field.name === 'ship_post_code')?.nullable).toBe(true);
  });

  it('reports what it cannot resolve instead of listing it', () => {
    const result = build({
      'src/Entity/Thing.php': `#[ORM\\Entity]
#[ORM\\Table(name: self::TABLE)]
class Thing extends \\Vendor\\BaseEntity {
    use \\Vendor\\SoftDeletes;
    #[ORM\\Id, ORM\\Column] private int $id;
    #[ORM\\ManyToOne(targetEntity: $target)] private $owner;
    #[ORM\\Embedded(class: Missing::class)] private $missing;
}`,
    });
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual([
      'doctrine-embeddable-unresolved',
      'doctrine-name-unresolved',
      'doctrine-relation-target-unresolved',
      'doctrine-superclass-unresolved',
      'doctrine-trait-unresolved',
    ]);
    expect(columns(result, 'thing')).toEqual(['id']);
  });
});

describe('Doctrine naming configuration', () => {
  it('reads naming_strategy from doctrine.yaml, the bundle default, or a custom service', () => {
    expect(readNamingConfig([{ file: 'd.yaml', text: 'doctrine:\n  orm:\n    naming_strategy: doctrine.orm.naming_strategy.underscore\n' }])).toEqual({
      kind: 'configured',
      id: 'underscore',
      file: 'd.yaml',
    });
    expect(readNamingConfig([{ file: 'd.yaml', text: 'doctrine:\n  orm:\n    # naming_strategy: x\n    auto_mapping: true\n' }])).toEqual({ kind: 'bundle-default', file: 'd.yaml' });
    expect(readNamingConfig([{ file: 'd.yaml', text: 'doctrine:\n  orm:\n    naming_strategy: app.naming\n' }])).toMatchObject({ kind: 'custom', service: 'app.naming' });
    expect(readNamingConfig([])).toEqual({ kind: 'not-found' });
  });
});

describe('Doctrine provider', () => {
  const created: string[] = [];
  afterAll(async () => {
    await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function repo(files: Record<string, string>): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-doctrine-'));
    created.push(root);
    for (const [relative, contents] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await fs.writeFile(path.join(root, relative), contents, 'utf8');
    }
    return root;
  }

  it('assumes the Symfony recipe naming without configuration, says so, and reports mapping files and test entities', async () => {
    const root = await repo({
      'composer.json': '{"require": {"doctrine/orm": "^3.0"}}',
      'src/Entity/BlogPost.php': `${HEADER}#[ORM\\Entity]\nclass BlogPost { #[ORM\\Id, ORM\\Column] private int $id; #[ORM\\Column] private string $title2Line; }`,
      'tests/Entity/Fake.php': `${HEADER}#[ORM\\Entity]\nclass Fake { #[ORM\\Id, ORM\\Column] private int $id; }`,
      'config/doctrine/Legacy.orm.xml': '<doctrine-mapping/>',
      'src/Entity/Broken.php': `${HEADER}#[ORM\\Entity]\nclass Broken { #[ORM\\Id, ORM\\Column] private int $id;`,
    });
    const result = await doctrineProvider.run({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['blog_post', 'broken']);
    expect(columns(result, 'blog_post')).toEqual(['id', 'title2_line']);
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual([
      'doctrine-mapping-file-not-read',
      'doctrine-naming-strategy-assumed',
      'source-syntax-error',
    ]);
  });

  it('finds nothing in a repository without Doctrine', async () => {
    const root = await repo({ 'src/A.php': '<?php\nclass A {}\n' });
    expect(await doctrineProvider.run({ root, exclude: [] })).toEqual({ entries: [], gaps: [] });
  });
});
