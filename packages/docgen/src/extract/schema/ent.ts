import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { baseTypeName, stringValue, typeText } from '../endpoints/go-syntax.js';
import { pluralize } from '../inflect.js';
import { GO_SCHEMA_IGNORE, goSnakeCase } from './gorm-parse.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

/**
 * ent (entgo.io) schemas, read from the Go syntax tree.
 *
 * An ent schema is a struct embedding `ent.Schema` whose methods return its
 * columns, edges and indexes as builder chains:
 *
 *     func (User) Fields() []ent.Field {
 *         return []ent.Field{ field.String("name").Optional().Unique() }
 *     }
 *
 * Every field is NOT NULL unless `Optional()`, an `id` int key is implied
 * unless a field named `id` is declared, the column is the field name unless
 * `StorageKey(...)`, and the table is the snake-cased, pluralised type name
 * unless an `entsql.Annotation{Table: ...}` says otherwise. Mixins defined in
 * the repository are expanded; the library's own (`mixin.Time`) are gaps.
 * Foreign-key columns and join tables that ent derives from edges are not
 * listed (one gap says so); the edges themselves are relations.
 */

interface EntField {
  readonly name: string;
  readonly column: string;
  readonly type: string;
  readonly optional: boolean;
  readonly unique: boolean;
  readonly defaultValue?: string;
}

interface EntEdge {
  readonly name: string;
  readonly direction: 'to' | 'from';
  readonly target: string;
  readonly unique: boolean;
  /** `Ref("pets")` on a `From` edge: the `To` edge it inverts. */
  readonly ref?: string;
}

interface EntIndex {
  readonly fields: readonly string[];
  readonly unique: boolean;
}

interface EntType {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly isSchema: boolean;
  readonly fields: readonly EntField[];
  readonly edges: readonly EntEdge[];
  readonly indexes: readonly EntIndex[];
  /** Mixin type names as written: `TimeMixin`, `mixin.Time`. */
  readonly mixins: readonly string[];
  readonly table?: string;
}

interface EntFileParse {
  readonly types: readonly EntType[];
  readonly gaps: readonly Gap[];
}

export const entProvider: SchemaProvider = {
  id: 'ent',
  name: 'ent schemas',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/*.go'], { cwd: context.root, ignore: [...context.exclude, ...GO_SCHEMA_IGNORE], onlyFiles: true })
    )
      .map(toPosix)
      .sort(compareStrings);
    const parses: EntFileParse[] = [];
    let loaded = false;
    for (const file of files) {
      let contents: string;
      try {
        contents = await fs.readFile(path.join(context.root, file), 'utf8');
      } catch {
        continue;
      }
      if (!contents.includes('entgo.io/ent') || !/\bent\.(?:Field|Mixin)\b/.test(contents)) continue;
      if (!loaded) {
        await loadGrammar('go');
        loaded = true;
      }
      parses.push(parseEntSchemas(file, contents));
    }
    const result = buildEntSchema(parses);
    return result.entries.length === 0 && result.gaps.length === 0 ? EMPTY_RESULT : result;
  },
};

/** One file's ent schema and mixin types. Synchronous: `loadGrammar('go')` first. */
export function parseEntSchemas(file: string, contents: string): EntFileParse {
  return withTreeSync('go', contents, (root) => {
    const gaps: Gap[] = [];
    const schemaStructs = new Set<string>();
    const lines = new Map<string, number>();
    for (const spec of descendants(root, 'type_spec')) {
      const name = field(spec, 'name')?.text;
      const type = field(spec, 'type');
      if (name === undefined || type?.type !== 'struct_type') continue;
      lines.set(name, lineOf(spec));
      const embedsSchema = descendants(type, 'field_declaration').some(
        (declaration) => declaration.childrenForFieldName('name').length === 0 && field(declaration, 'type')?.text === 'ent.Schema',
      );
      if (embedsSchema) schemaStructs.add(name);
    }

    const drafts = new Map<string, { fields: EntField[]; edges: EntEdge[]; indexes: EntIndex[]; mixins: string[]; table?: string; line: number }>();
    const draftOf = (name: string, line: number) => {
      let draft = drafts.get(name);
      if (draft === undefined) {
        draft = { fields: [], edges: [], indexes: [], mixins: [], line: lines.get(name) ?? line };
        drafts.set(name, draft);
      }
      return draft;
    };

    for (const method of descendants(root, 'method_declaration')) {
      const methodName = field(method, 'name')?.text;
      const receiver = namedChildren(field(method, 'receiver') ?? method).find((item) => item.type === 'parameter_declaration');
      const receiverType = receiver === undefined ? undefined : field(receiver, 'type');
      if (methodName === undefined || receiverType === undefined) continue;
      if (!['Fields', 'Edges', 'Indexes', 'Mixin', 'Annotations'].includes(methodName)) continue;
      const owner = baseTypeName(typeText(receiverType));
      const elements = returnedElements(field(method, 'body'));
      const where = { file, line: lineOf(method) };
      if (elements === undefined) {
        gaps.push({
          extractor: 'schema',
          kind: 'ent-schema-method-not-read',
          message: `${owner}.${methodName}() does not return a literal slice, so what it declares is not listed.`,
          source: where,
        });
        continue;
      }
      const draft = draftOf(owner, lineOf(method));
      for (const element of elements) {
        const unread = (what: string): void => {
          gaps.push({
            extractor: 'schema',
            kind: 'ent-schema-element-unresolved',
            message: `${owner}.${methodName}() holds '${compact(element.text)}', which is not a ${what} docgen can read, so it is not listed.`,
            source: { file, line: lineOf(element) },
          });
        };
        if (methodName === 'Fields') {
          const read = readField(element);
          if (read === undefined) unread('field builder with a literal name');
          else draft.fields.push(read);
        } else if (methodName === 'Edges') {
          const read = readEdge(element);
          if (read === undefined) unread('edge builder with a literal name and target');
          else draft.edges.push(read);
        } else if (methodName === 'Indexes') {
          const read = readIndex(element);
          if (read === undefined) unread('field index');
          else draft.indexes.push(read);
        } else if (methodName === 'Mixin') {
          if (element.type === 'composite_literal') draft.mixins.push(baseTypeName(typeText(field(element, 'type') ?? element)));
          else unread('mixin value');
        } else {
          const table = tableAnnotation(element);
          if (table !== undefined) draft.table = table;
        }
      }
    }

    const types: EntType[] = [...drafts].map(([name, draft]) => ({
      file,
      name,
      line: draft.line,
      isSchema: schemaStructs.has(name),
      fields: draft.fields,
      edges: draft.edges,
      indexes: draft.indexes,
      mixins: draft.mixins,
      ...(draft.table === undefined ? {} : { table: draft.table }),
    }));
    const syntax = syntaxErrorGap('schema', file, root, 'ent schemas');
    if (syntax !== undefined) gaps.push(syntax);
    return { types, gaps };
  });
}

/** The elements of `return []ent.Field{...}` when that is the method's only statement. */
function returnedElements(body: SyntaxNode | undefined): SyntaxNode[] | undefined {
  if (body === undefined) return undefined;
  const statements = namedChildren(namedChildren(body).find((item) => item.type === 'statement_list') ?? body).filter(
    (item) => item.type !== 'comment',
  );
  const only = statements.length === 1 ? statements[0] : undefined;
  if (only?.type !== 'return_statement') return undefined;
  const value = namedChildren(namedChildren(only)[0] ?? only)[0];
  if (value?.type === 'nil') return [];
  if (value?.type !== 'composite_literal') return undefined;
  const literal = field(value, 'body');
  return namedChildren(literal ?? value)
    .filter((item) => item.type === 'literal_element')
    .map((item) => namedChildren(item)[0])
    .filter((item): item is SyntaxNode => item !== undefined);
}

/** A builder chain flattened: `field.String("a").Optional()` -> base `field.String`, links in order. */
function chainOf(node: SyntaxNode): { base: string; args: SyntaxNode[]; links: { name: string; args: SyntaxNode[] }[] } | undefined {
  const links: { name: string; args: SyntaxNode[] }[] = [];
  let current: SyntaxNode | undefined = node;
  while (current?.type === 'call_expression') {
    const callee = field(current, 'function');
    const args = namedChildren(field(current, 'arguments') ?? current).filter((item) => item.type !== 'comment');
    if (callee?.type !== 'selector_expression') return undefined;
    const operand = field(callee, 'operand');
    const name = field(callee, 'field')?.text ?? '';
    if (operand?.type === 'identifier') return { base: `${operand.text}.${name}`, args, links: links.reverse() };
    links.push({ name, args });
    current = operand;
  }
  return undefined;
}

function readField(node: SyntaxNode): EntField | undefined {
  const chain = chainOf(node);
  if (chain === undefined || !chain.base.startsWith('field.')) return undefined;
  const nameNode = chain.args[0];
  const name = nameNode === undefined ? undefined : stringValue(nameNode);
  if (name === undefined) return undefined;
  const link = (wanted: string) => chain.links.find((item) => item.name === wanted);
  const storageKey = link('StorageKey')?.args[0];
  const defaultValue = link('Default')?.args[0]?.text;
  return {
    name,
    column: (storageKey === undefined ? undefined : stringValue(storageKey)) ?? name,
    type: chain.base.slice('field.'.length),
    optional: link('Optional') !== undefined,
    unique: link('Unique') !== undefined,
    ...(defaultValue === undefined ? {} : { defaultValue }),
  };
}

function readEdge(node: SyntaxNode): EntEdge | undefined {
  const chain = chainOf(node);
  if (chain === undefined || (chain.base !== 'edge.To' && chain.base !== 'edge.From')) return undefined;
  const [nameNode, targetNode] = chain.args;
  const name = nameNode === undefined ? undefined : stringValue(nameNode);
  const target = targetNode?.type === 'selector_expression' && field(targetNode, 'field')?.text === 'Type' ? field(targetNode, 'operand')?.text : undefined;
  if (name === undefined || target === undefined) return undefined;
  const refNode = chain.links.find((item) => item.name === 'Ref')?.args[0];
  const ref = refNode === undefined ? undefined : stringValue(refNode);
  return {
    name,
    direction: chain.base === 'edge.To' ? 'to' : 'from',
    target,
    unique: chain.links.some((item) => item.name === 'Unique'),
    ...(ref === undefined ? {} : { ref }),
  };
}

function readIndex(node: SyntaxNode): EntIndex | undefined {
  const chain = chainOf(node);
  if (chain?.base !== 'index.Fields' || chain.links.some((item) => item.name === 'Edges')) return undefined;
  const fields = chain.args.map((arg) => stringValue(arg));
  if (fields.length === 0 || fields.some((item) => item === undefined)) return undefined;
  return { fields: fields as string[], unique: chain.links.some((item) => item.name === 'Unique') };
}

/** `entsql.Annotation{Table: "users"}`. */
function tableAnnotation(node: SyntaxNode): string | undefined {
  const literal = node.type === 'unary_expression' ? field(node, 'operand') : node;
  if (literal?.type !== 'composite_literal' || !/(?:^|\.)Annotation$/.test(field(literal, 'type')?.text ?? '')) return undefined;
  for (const element of descendants(literal, 'keyed_element')) {
    const [key, value] = namedChildren(element);
    if (key?.text === 'Table' && value !== undefined) {
      const inner = namedChildren(value)[0] ?? value;
      return stringValue(inner);
    }
  }
  return undefined;
}

/** Turn every file's ent types into tables. Pure. */
export function buildEntSchema(parses: readonly EntFileParse[]): SchemaProviderResult {
  const gaps: Gap[] = parses.flatMap((parse) => parse.gaps);
  const types = parses.flatMap((parse) => parse.types);
  const byName = new Map<string, EntType>();
  for (const type of types) if (!byName.has(type.name)) byName.set(type.name, type);
  const schemas = types.filter((type) => type.isSchema);
  if (schemas.length === 0) return { entries: [], gaps };

  const tableOf = (type: EntType): string => type.table ?? pluralize(goSnakeCase(type.name));
  const derived: string[] = [];
  let hasEdges = false;

  const entries: SchemaEntry[] = schemas.map((schema) => {
    const own: EntField[] = [];
    const indexes: EntIndex[] = [...schema.indexes];
    for (const mixin of schema.mixins) {
      const local = byName.get(mixin);
      if (local === undefined || local.isSchema) {
        gaps.push({
          extractor: 'schema',
          kind: 'ent-mixin-not-expanded',
          message: `ent schema '${schema.name}' uses the mixin ${mixin}, which is not defined in this repository, so the columns it adds are not listed.`,
          source: { file: schema.file, line: schema.line },
        });
        continue;
      }
      own.push(...local.fields);
      indexes.push(...local.indexes);
    }
    own.push(...schema.fields);

    const columns = new Map(own.map((item) => [item.name, item.column]));
    const fields: SchemaField[] = own.map((item) => ({
      name: item.column,
      type: item.type,
      nullable: item.optional,
      ...(item.name === 'id' ? { isPrimaryKey: true } : {}),
      ...(item.unique ? { isUnique: true } : {}),
      ...(item.defaultValue === undefined ? {} : { defaultValue: item.defaultValue }),
    }));
    if (!own.some((item) => item.name === 'id')) fields.push({ name: 'id', type: 'Int', nullable: false, isPrimaryKey: true });

    const relations: KeyedRelation[] = schema.edges.map((edge) => {
      hasEdges = true;
      const target = byName.get(edge.target);
      const base = { field: edge.name, targetModel: target === undefined ? edge.target : tableOf(target) };
      const cardinality = edgeCardinality(schema, edge, target);
      const key = edgeKey(schema, edge, target, cardinality);
      return { ...base, ...(cardinality === undefined ? {} : { cardinality }), key };
    });

    const name = tableOf(schema);
    if (schema.table === undefined) derived.push(name);
    const schemaIndexes: SchemaIndex[] = indexes.map((index) => ({
      fields: index.fields.map((item) => columns.get(item) ?? item),
      ...(index.unique ? { unique: true } : {}),
    }));
    return {
      id: `schema:table:${name}`,
      source: { file: schema.file, line: schema.line },
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: 'table',
      ...(name === schema.name ? {} : { modelName: schema.name }),
      fields: fields.sort((a, b) => compareStrings(a.name, b.name)),
      indexes: schemaIndexes.sort((a, b) => compareStrings(a.fields.join(','), b.fields.join(','))),
      ...relationsOf(relations),
    };
  });

  if (derived.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'ent-table-name-derived',
      message:
        `${derived.length} ent schema(s) declare no entsql.Annotation table, so the table name is ent's default of the ` +
        `snake-cased, pluralised type name: ${[...derived].sort(compareStrings).join(', ')}. Irregular plurals may differ.`,
    });
  }
  if (hasEdges) {
    gaps.push({
      extractor: 'schema',
      kind: 'ent-edge-columns-not-listed',
      message:
        'ent derives foreign-key columns and join tables from schema edges. The edges are listed as relations; the ' +
        'columns and join tables they create are not.',
    });
  }
  return {
    entries: entries.sort((a, b) => compareStrings(a.name, b.name)),
    gaps: gaps.sort((a, b) => compareStrings(a.kind, b.kind) || compareStrings(a.source?.file ?? '', b.source?.file ?? '') || compareStrings(a.message, b.message)),
  };
}

/** Cardinality is proven only by an edge and its inverse together; a lone edge leaves it out. */
function edgeCardinality(owner: EntType, edge: EntEdge, target: EntType | undefined): SchemaRelation['cardinality'] {
  if (target === undefined) return undefined;
  const inverse = inverseEdge(owner, edge, target);
  if (inverse === undefined) return undefined;
  if (edge.unique && inverse.unique) return 'one-to-one';
  if (edge.unique) return 'many-to-one';
  if (inverse.unique) return 'one-to-many';
  return 'many-to-many';
}

function inverseEdge(owner: EntType, edge: EntEdge, target: EntType): EntEdge | undefined {
  return edge.direction === 'to'
    ? target.edges.find((item) => item.direction === 'from' && item.ref === edge.name && item.target === owner.name)
    : target.edges.find((item) => item.direction === 'to' && item.name === edge.ref && item.target === owner.name);
}

/**
 * Where ent puts an edge's column. It generates the column's name, so the key
 * is known without one. An edge pair is stored on the side that is unique, and
 * on the `edge.From` side when both are.
 */
function edgeKey(
  owner: EntType,
  edge: EntEdge,
  target: EntType | undefined,
  cardinality: SchemaRelation['cardinality'],
): NonNullable<KeyedRelation['key']> {
  const inverse = target === undefined ? undefined : inverseEdge(owner, edge, target);
  const base = {
    kind: 'navigation' as const,
    collection: !edge.unique,
    source: { file: owner.file, line: owner.line },
    ...(inverse === undefined ? {} : { inverse: inverse.name }),
  };
  if (cardinality === undefined) return base;
  if (cardinality === 'many-to-many') return { ...base, keySide: 'join-table' };
  const holds = cardinality === 'many-to-one' || (cardinality === 'one-to-one' && edge.direction === 'from');
  return holds
    ? { ...base, keySide: 'source', ownsUnnamedKey: true, ...(cardinality === 'one-to-one' ? { unique: true } : {}) }
    : { ...base, keySide: 'target' };
}

function compact(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}
