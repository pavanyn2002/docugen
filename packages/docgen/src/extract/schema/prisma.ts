import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

/**
 * Prisma schema files.
 *
 * The `.prisma` schema is the ORM's own declaration of the database, which
 * SPEC 6.1 names as the right source to read. It is a structured DSL rather
 * than arbitrary code, so a line parser reads it exactly — this is not a regex
 * fallback over source code.
 */
export const prismaProvider: SchemaProvider = {
  id: 'prisma',
  name: 'Prisma',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/*.prisma'], { cwd: context.root, ignore: [...context.exclude], onlyFiles: true })
    )
      .map(toPosix)
      .sort();

    if (files.length === 0) return EMPTY_RESULT;

    const entries: SchemaEntry[] = [];
    const gaps: Gap[] = [];

    const contents = new Map<string, string>();
    for (const relative of files) {
      contents.set(relative, await fs.readFile(path.join(context.root, relative), 'utf8'));
    }

    // A multi-file schema (`prismaSchemaFolder`, GA in Prisma 6.6) splits one
    // schema across many files, and a field routinely names a model declared
    // in a sibling file. Collecting names per file read dub's
    // `project Project` (link.prisma -> workspace.prisma) as a column typed
    // `Project` and lost 84 of its 110 relations, so the names are pooled per
    // schema before any file is parsed.
    const groups = schemaGroups(files, contents);
    const namesByGroup = new Map<string, Set<string>>();
    for (const relative of files) {
      const group = groups.get(relative) as string;
      const names = namesByGroup.get(group) ?? new Set<string>();
      for (const name of declaredModelNames(contents.get(relative) as string)) names.add(name);
      namesByGroup.set(group, names);
    }

    for (const relative of files) {
      const parsed = parsePrismaSchema(
        relative,
        contents.get(relative) as string,
        namesByGroup.get(groups.get(relative) as string),
      );
      entries.push(...parsed.entries);
      gaps.push(...parsed.gaps);
    }

    return { entries, gaps };
  },
};

const DATASOURCE_START = /^\s*datasource\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/m;

/**
 * Assign each file to the schema it belongs to.
 *
 * A multi-file schema has one `datasource` block, and every other file of it
 * lives in that file's directory or below. So a file belongs to the deepest
 * directory at or above it that holds a datasource file; a file with none
 * above it (a fragment, or a schema checked in without its datasource) is
 * grouped with the other files in its own directory. Grouping by schema, not
 * by repo, keeps two unrelated schemas in one monorepo from lending each other
 * model names.
 */
function schemaGroups(
  files: readonly string[],
  contents: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const roots = new Set(
    files
      .filter((file) => DATASOURCE_START.test(contents.get(file) as string))
      .map((file) => path.posix.dirname(file)),
  );

  const groups = new Map<string, string>();
  for (const file of files) {
    let dir = path.posix.dirname(file);
    let root: string | undefined;
    for (;;) {
      if (roots.has(dir)) {
        root = dir;
        break;
      }
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    groups.set(file, root ?? path.posix.dirname(file));
  }
  return groups;
}

function declaredModelNames(contents: string): readonly string[] {
  const names: string[] = [];
  for (const line of contents.split(/\r?\n/)) {
    const match = MODEL_START.exec(line);
    if (match?.[2] !== undefined) names.push(match[2]);
  }
  return names;
}

// `view` blocks (Prisma's views preview feature) share the model grammar and are
// read the same way, recorded with kind 'view' so they are not mistaken for tables.
const MODEL_START = /^\s*(model|view)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/;
const ENUM_START = /^\s*enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/;
const FIELD_LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\])?(\?)?\s*(.*)$/;
const BLOCK_ATTRIBUTE = /^\s*@@([a-zA-Z]+)\s*\((.*)\)\s*$/;

/**
 * Parse one `.prisma` file.
 *
 * `schemaModelNames` carries the model and view names declared elsewhere in the
 * same multi-file schema; a single-file caller can omit it.
 */
export function parsePrismaSchema(
  file: string,
  contents: string,
  schemaModelNames: ReadonlySet<string> = new Set(),
): { entries: readonly SchemaEntry[]; gaps: readonly Gap[] } {
  const lines = contents.split(/\r?\n/);
  const entries: SchemaEntry[] = [];
  const gaps: Gap[] = [];

  // Enums and models are both block types; knowing the model names lets a
  // field's type be classified as a relation rather than a scalar.
  const modelNames = new Set<string>([...schemaModelNames, ...declaredModelNames(contents)]);

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] as string;

    if (ENUM_START.test(line)) {
      index = skipBlock(lines, index);
      continue;
    }

    const modelMatch = MODEL_START.exec(line);
    if (modelMatch === null) {
      index += 1;
      continue;
    }

    const blockKind = modelMatch[1] === 'view' ? 'view' : 'table';
    const modelName = modelMatch[2] as string;
    const startLine = index + 1;
    const fields: SchemaField[] = [];
    const relations: KeyedRelation[] = [];
    const indexes: SchemaIndex[] = [];
    const uniqueKeys: (readonly string[])[] = [];
    let tableName = modelName;

    index += 1;
    while (index < lines.length && !/^\s*\}/.test(lines[index] as string)) {
      // A trailing `// note` would otherwise defeat the anchored attribute
      // match: dub's `@@index([projectId, ..., createdAt(sort: Desc)]) // most
      // getLinksForWorkspace queries` was dropped whole.
      const body = stripLineComment(lines[index] as string);
      const trimmed = body.trim();
      index += 1;

      if (trimmed.length === 0 || trimmed.startsWith('//')) continue;

      const blockAttribute = BLOCK_ATTRIBUTE.exec(body);
      if (blockAttribute !== null) {
        const kind = blockAttribute[1] as string;
        const argument = blockAttribute[2] as string;

        if (kind === 'map') {
          tableName = stripQuotes(argument) ?? modelName;
        } else if (kind === 'index' || kind === 'unique' || kind === 'id') {
          const columns = parseBracketList(argument);
          if (columns.length > 0) {
            indexes.push({ fields: columns, ...(kind === 'unique' ? { unique: true } : {}) });
            if (kind === 'id') uniqueKeys.push(columns);
          }
        }
        continue;
      }

      const fieldMatch = FIELD_LINE.exec(body);
      if (fieldMatch === null) continue;

      const name = fieldMatch[1] as string;
      const baseType = fieldMatch[2] as string;
      const isList = fieldMatch[3] !== undefined;
      const isOptional = fieldMatch[4] !== undefined;
      const attributes = fieldMatch[5] ?? '';

      // A field typed as another model is a relation, not a stored column.
      if (modelNames.has(baseType)) {
        relations.push({
          field: name,
          targetModel: baseType,
          cardinality: isList ? 'one-to-many' : 'many-to-one',
          key: relationKey(attributes, { isList, isOptional, source: { file, line: index } }),
        });
        continue;
      }

      const defaultValue = attributeArgument(attributes, 'default');
      fields.push({
        name,
        type: `${baseType}${isList ? '[]' : ''}`,
        nullable: isOptional,
        ...(attributes.includes('@id') ? { isPrimaryKey: true } : {}),
        ...(attributes.includes('@unique') ? { isUnique: true } : {}),
        ...(defaultValue === undefined ? {} : { defaultValue }),
      });
    }
    index += 1; // consume the closing brace

    if (fields.length === 0 && relations.length === 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'empty-model',
        message: `Prisma ${blockKind === 'view' ? 'view' : 'model'} '${modelName}' declares no readable fields.`,
        source: { file, line: startLine },
      });
    }

    entries.push({
      id: `schema:table:${tableName}`,
      source: { file, line: startLine },
      extractionMethod: 'schema',
      certainty: 'high',
      name: tableName,
      kind: blockKind,
      ...(tableName === modelName ? {} : { modelName }),
      fields: sortFields(fields),
      indexes,
      ...relationsOf(relations),
      ...(uniqueKeys.length === 0 ? {} : { uniqueKeys }),
    });
  }

  return { entries, gaps };
}

/**
 * `@relation("Name", fields: [authorId], references: [id])`.
 *
 * Only the end with `fields` stores the key. The two ends share the relation's
 * name, or are the only unnamed relation between their models: Prisma rejects
 * a schema where the pairing is unclear.
 */
function relationKey(
  attributes: string,
  end: { readonly isList: boolean; readonly isOptional: boolean; readonly source: SourceRef },
): NonNullable<KeyedRelation['key']> {
  const args = attributeArgument(attributes, 'relation') ?? '';
  const listOf = (name: string): readonly string[] =>
    (new RegExp(`\\b${name}\\s*:\\s*\\[([^\\]]*)\\]`).exec(args)?.[1] ?? '').split(',').map(fieldName).filter((part) => part !== '');
  const columns = listOf('fields');
  const targetColumns = listOf('references');
  const name = /^\s*(?:name\s*:\s*)?"([^"]*)"/.exec(args)?.[1] ?? /,\s*name\s*:\s*"([^"]*)"/.exec(args)?.[1];
  const constraint = /\bmap\s*:\s*"([^"]*)"/.exec(args)?.[1];
  return {
    kind: 'navigation',
    collection: end.isList,
    pair: name ?? '',
    source: end.source,
    ...(columns.length === 0
      ? { ...(end.isList ? {} : { keySide: 'target' as const }) }
      : {
          columns,
          keySide: 'source' as const,
          optional: end.isOptional,
          ...(targetColumns.length === 0 ? {} : { targetColumns }),
          ...(constraint === undefined ? {} : { constraint }),
        }),
  };
}

/** Fields keep declaration order; only the primary key is hoisted for readability. */
function sortFields(fields: readonly SchemaField[]): readonly SchemaField[] {
  return [...fields].sort((a, b) => {
    if (a.isPrimaryKey === true && b.isPrimaryKey !== true) return -1;
    if (b.isPrimaryKey === true && a.isPrimaryKey !== true) return 1;
    return 0;
  });
}

/**
 * Skip a block by counting braces rather than looking for a closing line.
 *
 * A single-line block (`enum Role { ADMIN USER }`) closes on the line it opens,
 * and scanning forward for the next `}` swallows the block that follows it —
 * which silently dropped whole models.
 */
function skipBlock(lines: readonly string[], start: number): number {
  let depth = 0;
  let index = start;

  do {
    for (const char of lines[index] as string) {
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
    }
    index += 1;
  } while (index < lines.length && depth > 0);

  return index;
}

function stripQuotes(value: string): string | undefined {
  const match = /^\s*["']([^"']*)["']\s*$/.exec(value);
  return match?.[1];
}

/**
 * Drop a `//` comment, ignoring `//` inside a string such as
 * `@default("https://...")`.
 */
function stripLineComment(line: string): string {
  let quote: string | undefined;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] as string;
    if (quote !== undefined) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '/' && line[index + 1] === '/') {
      return line.slice(0, index);
    }
  }
  return line;
}

/**
 * The argument text of a field attribute, matched to its balanced closing
 * parenthesis. A `[^)]*` match stopped at the first `)`, so dub's 32
 * `@default(now())` columns were documented with a default of `now(`.
 */
function attributeArgument(attributes: string, name: string): string | undefined {
  const marker = `@${name}(`;
  const start = attributes.indexOf(marker);
  if (start < 0) return undefined;

  const open = start + marker.length;
  let depth = 1;
  let quote: string | undefined;
  for (let index = open; index < attributes.length; index += 1) {
    const char = attributes[index] as string;
    if (quote !== undefined) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return attributes.slice(open, index);
    }
  }
  // Unbalanced: keep what is there rather than dropping the default.
  return attributes.slice(open);
}

/**
 * `[email, name]`, `fields: [a, b]` or a bare `projectId` -> the field names.
 *
 * Prisma accepts a single field without brackets, and dub writes eleven of its
 * indexes that way (`@@index(projectId)`, `@@index(expiresAt(sort: Asc))`);
 * requiring brackets dropped every one. A field's own arguments
 * (`createdAt(sort: Desc)`) are not part of its name.
 */
function parseBracketList(argument: string): readonly string[] {
  const inner = /\[([^\]]*)\]/.exec(argument)?.[1];
  if (inner === undefined) {
    const bare = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:[(,]|$)/.exec(argument)?.[1];
    return bare === undefined ? [] : [bare];
  }
  return inner
    .split(',')
    .map(fieldName)
    .filter((part) => part.length > 0);
}

function fieldName(part: string): string {
  return part
    .trim()
    .replace(/\(.*$/, '')
    .trim()
    .replace(/^["']|["']$/g, '');
}
