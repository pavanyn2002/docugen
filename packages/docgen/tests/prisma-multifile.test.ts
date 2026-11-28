import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePrismaSchema, prismaProvider } from '../src/extract/schema/prisma.js';
import type { SchemaEntry } from '../src/types/entries.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-prisma-multifile-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

function byName(entries: readonly SchemaEntry[], name: string): SchemaEntry {
  const entry = entries.find((candidate) => candidate.name === name);
  if (entry === undefined) throw new Error(`no entry ${name}`);
  return entry;
}

// Shaped after dub's apps/web/prisma/schema/, a prismaSchemaFolder of 18 files.
const DATASOURCE = 'datasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}\n';

describe('Prisma multi-file schemas', () => {
  it('classifies a field typed as a model from a sibling file as a relation', async () => {
    const root = await repository({
      'prisma/schema/schema.prisma': DATASOURCE,
      'prisma/schema/workspace.prisma': 'model Project {\n  id String @id\n  links Link[]\n}\n',
      'prisma/schema/link.prisma': [
        'model Link {',
        '  id        String  @id',
        '  projectId String?',
        '  project   Project? @relation(fields: [projectId], references: [id])',
        '}',
        'view LinkStats {',
        '  id   String @unique',
        '  link Link',
        '}',
        '',
      ].join('\n'),
      'prisma/schema/nested/tag.prisma': 'model Tag {\n  id String @id\n  project Project\n}\n',
    });

    const result = await prismaProvider.run({ root, exclude: [] });
    const link = byName(result.entries, 'Link');
    expect(link.fields.map((field) => field.name)).toEqual(['id', 'projectId']);
    expect(link.relations).toEqual([{ field: 'project', targetModel: 'Project', cardinality: 'many-to-one' }]);
    expect(byName(result.entries, 'Project').relations).toEqual([
      { field: 'links', targetModel: 'Link', cardinality: 'one-to-many' },
    ]);
    // Files in a subdirectory of the schema folder belong to the same schema.
    expect(byName(result.entries, 'Tag').relations).toEqual([
      { field: 'project', targetModel: 'Project', cardinality: 'many-to-one' },
    ]);
    // Views keep their kind and take part in the shared name pool.
    expect(byName(result.entries, 'LinkStats')).toMatchObject({
      kind: 'view',
      relations: [{ field: 'link', targetModel: 'Link' }],
    });
  });

  it('does not lend model names between unrelated schemas in one repo', async () => {
    const root = await repository({
      'apps/a/prisma/schema.prisma': `${DATASOURCE}model User {\n  id Int @id\n}\n`,
      'apps/b/prisma/schema.prisma': `${DATASOURCE}model Audit {\n  id Int @id\n  user User\n}\n`,
    });

    const result = await prismaProvider.run({ root, exclude: [] });
    const audit = byName(result.entries, 'Audit');
    expect(audit.relations).toEqual([]);
    expect(audit.fields.map((field) => `${field.name}: ${field.type}`)).toEqual(['id: Int', 'user: User']);
  });

  it('accepts schema-wide model names in parsePrismaSchema and still works without them', () => {
    const contents = 'model Link {\n  id Int @id\n  project Project\n}\n';
    expect(parsePrismaSchema('link.prisma', contents).entries[0]?.relations).toEqual([]);
    expect(parsePrismaSchema('link.prisma', contents, new Set(['Project'])).entries[0]?.relations).toEqual([
      { field: 'project', targetModel: 'Project', cardinality: 'many-to-one' },
    ]);
  });
});

describe('Prisma attribute arguments', () => {
  it('keeps nested parentheses in @default values', () => {
    const parsed = parsePrismaSchema('s.prisma', [
      'model Link {',
      '  id        String   @id @default(cuid())',
      '  createdAt DateTime @default(now())',
      '  uuid      String   @default(dbgenerated("uuid_generate_v4()")) @db.Uuid',
      '  url       String   @default("https://dub.co/(x)") // a comment with @default(nope)',
      '  clicks    Int      @default(0)',
      '}',
      '',
    ].join('\n'));
    const defaults = Object.fromEntries(
      (parsed.entries[0]?.fields ?? []).map((field) => [field.name, field.defaultValue]),
    );
    expect(defaults).toEqual({
      id: 'cuid()',
      createdAt: 'now()',
      uuid: 'dbgenerated("uuid_generate_v4()")',
      url: '"https://dub.co/(x)"',
      clicks: '0',
    });
  });

  it('reads bare, bracketed, sorted and commented block indexes', () => {
    const parsed = parsePrismaSchema('s.prisma', [
      'model Link {',
      '  id         String @id',
      '  projectId  String',
      '  folderId   String',
      '  createdAt  DateTime',
      '  url        String',
      '  key        String',
      '  @@index(projectId)',
      '  @@unique(key)',
      '  @@index(createdAt(sort: Asc))',
      '  @@index([projectId, folderId], name: "x")',
      '  @@index([projectId, url(length: 500)]) // for upserting a link by URL',
      '  @@index([projectId, createdAt(sort: Desc)])',
      '  @@unique(fields: [projectId, key], map: "unique_key")',
      '}',
      '',
    ].join('\n'));
    expect(parsed.entries[0]?.indexes).toEqual([
      { fields: ['projectId'] },
      { fields: ['key'], unique: true },
      { fields: ['createdAt'] },
      { fields: ['projectId', 'folderId'] },
      { fields: ['projectId', 'url'] },
      { fields: ['projectId', 'createdAt'] },
      { fields: ['projectId', 'key'], unique: true },
    ]);
  });
});
