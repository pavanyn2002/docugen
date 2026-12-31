import type { Gap, SourceRef } from '../../types/core.js';
import { literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import {
  isFunctionLike,
  literalText,
  propertyKey,
  returnedExpression,
  stripWrappers,
  unwindChain,
} from './js-schema-sources.js';
import type { Chain } from './js-schema-sources.js';

/**
 * The per-file pass over Drizzle schema source.
 *
 * Nothing here decides what a reference points at: `references(() => orgs.id)`
 * names a variable that usually lives in another file. This pass records what
 * each file declares, and drizzle.ts resolves the references once every file
 * has been read.
 *
 * A call is only treated as Drizzle's when its callee is provably imported
 * from a `drizzle-orm/*-core` module. A project helper that happens to be
 * called `pgTable`, or wraps it, is not read — and is not guessed at.
 */

/** A table variable as written: `orgs` or `schema.orgs`. */
export interface VariableRef {
  readonly namespace?: string;
  readonly variable: string;
}

export interface ColumnRef extends VariableRef {
  /** Property key of the column on the target table. */
  readonly column: string;
}

export interface RawColumn {
  /** Property key in the columns object. */
  readonly key: string;
  /** Database name passed as the builder's first argument, when there is one. */
  readonly dbName?: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly defaultValue?: string;
  readonly reference?: ColumnRef;
  /**
   * Set when the builder is imported from another project file (typically a
   * shared enum). The column only counts once that import is proven to be one.
   */
  readonly builderImport?: ImportBinding;
  readonly source: SourceRef;
}

export interface RawIndex {
  readonly name?: string;
  readonly keys: readonly string[];
  readonly unique: boolean;
  /** `.where(...)`: unique over some rows only. */
  readonly partial?: boolean;
}

export interface RawTable {
  readonly file: string;
  readonly variable: string;
  /** Final database name, schema-qualified when declared on a schema. */
  readonly name: string;
  readonly kind: 'table' | 'view';
  readonly columns: readonly RawColumn[];
  readonly indexes: readonly RawIndex[];
  readonly compositeKeys: readonly (readonly string[])[];
  readonly foreignKeys: readonly { readonly keys: readonly string[]; readonly target: VariableRef }[];
  /** `...timestamps` where the object is imported from another project file. */
  readonly spreads: readonly ImportBinding[];
  readonly source: SourceRef;
}

export interface RawRelation {
  readonly field: string;
  readonly kind: 'one' | 'many';
  readonly target: VariableRef;
  /** Keys of the owning table's columns named in `fields: [...]`. */
  readonly fieldKeys: readonly string[];
  /** Keys of the other table's columns named in `references: [...]`. */
  readonly referenceKeys: readonly string[];
  /** `relationName`, which pairs two relations between the same tables. */
  readonly name?: string;
  readonly source: SourceRef;
}

export interface RawRelations {
  readonly owner: VariableRef;
  readonly relations: readonly RawRelation[];
  readonly source: SourceRef;
}

export interface ImportBinding {
  readonly specifier: string;
  readonly imported: string;
}

export interface DrizzleFileScan {
  readonly file: string;
  readonly tables: readonly RawTable[];
  readonly relations: readonly RawRelations[];
  readonly gaps: readonly Gap[];
  /** Local name -> where it was imported from, for non-Drizzle modules. */
  readonly imports: ReadonlyMap<string, ImportBinding>;
  /** `import * as schema from './schema'`. */
  readonly namespaces: ReadonlyMap<string, string>;
  /** Enum and custom-type builders declared here: variable -> column type. */
  readonly builders: ReadonlyMap<string, string>;
  /** Top-level objects made only of columns, reusable through a spread. */
  readonly sharedColumns: ReadonlyMap<string, readonly RawColumn[]>;
}

const CORE_MODULE = /^drizzle-orm\/[a-z]+-core$/;
const TABLE_FACTORY = /^[a-z]+Table$/;
const TABLE_CREATOR = /^[a-z]+TableCreator$/;
const SCHEMA_FACTORY = /^[a-z]+Schema$/;
const VIEW_FACTORY = /^[a-z]+(?:Materialized)?View$/;
/** Serial types are NOT NULL in the database whether or not the source says so. */
const IMPLICIT_NOT_NULL = new Set(['serial', 'smallserial', 'bigserial']);

/** How a table creator turns the name it is given into the database name. */
type NameTransform = (name: string) => string;

interface FileContext {
  readonly file: string;
  readonly source: ts.SourceFile;
  readonly gaps: Gap[];
  /** Local name -> exported name, for named imports from a core module. */
  readonly core: Map<string, string>;
  readonly coreNamespaces: Set<string>;
  /** Local names bound to `relations` from `drizzle-orm`. */
  readonly relationsFns: Set<string>;
  readonly enums: Map<string, string>;
  readonly customBuilders: Set<string>;
  readonly schemas: Map<string, string | undefined>;
  readonly creators: Map<string, NameTransform | undefined>;
  readonly columnObjects: Map<string, ts.ObjectLiteralExpression>;
  readonly imports: Map<string, ImportBinding>;
}

interface ColumnSink {
  readonly columns: RawColumn[];
  readonly unresolved: string[];
  readonly spreads: ImportBinding[];
}

const newSink = (): ColumnSink => ({ columns: [], unresolved: [], spreads: [] });

export function scanDrizzleFile(file: string, contents: string): DrizzleFileScan {
  const source = parseSourceFile(file, contents);
  const context: FileContext = {
    file,
    source,
    gaps: [],
    core: new Map(),
    coreNamespaces: new Set(),
    relationsFns: new Set(),
    enums: new Map(),
    customBuilders: new Set(),
    schemas: new Map(),
    creators: new Map(),
    columnObjects: new Map(),
    imports: new Map(),
  };
  const imports = context.imports;
  const namespaces = new Map<string, string>();
  readImports(context, imports, namespaces);

  const declarations: { name: string; chain: Chain; node: ts.VariableDeclaration }[] = [];
  walk(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.initializer === undefined) return;
    const initializer = stripWrappers(node.initializer);
    if (ts.isObjectLiteralExpression(initializer)) {
      context.columnObjects.set(node.name.text, initializer);
      return;
    }
    const chain = unwindChain(initializer);
    if (chain !== undefined) declarations.push({ name: node.name.text, chain, node });
  });

  // Declarations that tables depend on first: an enum, schema or table creator
  // may be declared below the table that uses it.
  for (const { name, chain } of declarations) readSupportingDeclaration(context, name, chain);

  const tables: RawTable[] = [];
  const relations: RawRelations[] = [];
  for (const { name, chain, node } of declarations) {
    const table = readTable(context, name, chain, node);
    if (table !== undefined) tables.push(table);
    const declared = readRelations(context, chain, node);
    if (declared !== undefined) relations.push(declared);
  }

  const builders = new Map<string, string>(context.enums);
  for (const name of context.customBuilders) builders.set(name, name);

  const sharedColumns = new Map<string, readonly RawColumn[]>();
  for (const [name, object] of context.columnObjects) {
    const sink = newSink();
    const probe: FileContext = { ...context, gaps: [] };
    readColumns(probe, object, undefined, sink);
    if (sink.columns.length > 0 && sink.unresolved.length === 0 && sink.spreads.length === 0) {
      sharedColumns.set(name, sink.columns);
    }
  }

  return { file, tables, relations, gaps: context.gaps, imports, namespaces, builders, sharedColumns };
}

function readImports(
  context: FileContext,
  imports: Map<string, ImportBinding>,
  namespaces: Map<string, string>,
): void {
  for (const statement of context.source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = literalString(statement.moduleSpecifier);
    const clause = statement.importClause;
    if (specifier === undefined || clause === undefined) continue;
    const bindings = clause.namedBindings;

    if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
      if (CORE_MODULE.test(specifier)) context.coreNamespaces.add(bindings.name.text);
      else namespaces.set(bindings.name.text, specifier);
      continue;
    }
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;

    for (const element of bindings.elements) {
      const local = element.name.text;
      const imported = (element.propertyName ?? element.name).text;
      if (CORE_MODULE.test(specifier)) context.core.set(local, imported);
      else if (specifier === 'drizzle-orm' && imported === 'relations') context.relationsFns.add(local);
      else if (!specifier.startsWith('drizzle-orm')) imports.set(local, { specifier, imported });
    }
  }
}

/** The Drizzle core export a callee names, or undefined when it is not provably one. */
function coreName(context: FileContext, callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return context.core.get(callee.text);
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    context.coreNamespaces.has(callee.expression.text)
  ) {
    return callee.name.text;
  }
  return undefined;
}

function readSupportingDeclaration(context: FileContext, name: string, chain: Chain): void {
  const callee = chain.root.expression;
  const core = coreName(context, callee);
  const first = chain.root.arguments[0];

  if (core === 'pgEnum') {
    context.enums.set(name, literalString(first) ?? name);
  } else if (core === 'customType') {
    context.customBuilders.add(name);
  } else if (core !== undefined && SCHEMA_FACTORY.test(core)) {
    context.schemas.set(name, literalString(first));
  } else if (core !== undefined && TABLE_CREATOR.test(core)) {
    context.creators.set(name, first === undefined ? undefined : nameTransform(first));
  } else if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    context.schemas.has(callee.expression.text) &&
    callee.name.text === 'enum'
  ) {
    context.enums.set(name, literalString(first) ?? name);
  }
}

/**
 * Evaluate `(name) => `app_${name}`` without running it.
 *
 * Only a function whose body is built from literals and its own parameter is
 * evaluated; anything else (an environment variable, a helper call) leaves the
 * table name unknown.
 */
function nameTransform(argument: ts.Expression): NameTransform | undefined {
  const fn = stripWrappers(argument);
  if (!isFunctionLike(fn) || fn.parameters.length !== 1) return undefined;
  const parameter = fn.parameters[0]?.name;
  if (parameter === undefined || !ts.isIdentifier(parameter)) return undefined;
  const body = returnedExpression(fn);
  if (body === undefined) return undefined;

  const parts = templateParts(body, parameter.text);
  if (parts === undefined) return undefined;
  return (name) => parts.map((part) => (part === PARAMETER ? name : part)).join('');
}

const PARAMETER = Symbol('parameter');

function templateParts(expression: ts.Expression, parameter: string): (string | typeof PARAMETER)[] | undefined {
  const node = stripWrappers(expression);
  if (ts.isIdentifier(node)) return node.text === parameter ? [PARAMETER] : undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    const parts: (string | typeof PARAMETER)[] = [node.head.text];
    for (const span of node.templateSpans) {
      const inner = templateParts(span.expression, parameter);
      if (inner === undefined) return undefined;
      parts.push(...inner, span.literal.text);
    }
    return parts;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = templateParts(node.left, parameter);
    const right = templateParts(node.right, parameter);
    return left === undefined || right === undefined ? undefined : [...left, ...right];
  }
  return undefined;
}

interface TableHead {
  readonly kind: 'table' | 'view';
  /** Undefined when the name is computed. */
  readonly name: string | undefined;
}

/** Is this call a Drizzle table or view declaration, and what does it name? */
function tableHead(context: FileContext, root: ts.CallExpression): TableHead | undefined {
  const callee = root.expression;
  const literal = literalString(root.arguments[0]);
  const core = coreName(context, callee);

  if (core !== undefined && TABLE_FACTORY.test(core)) return { kind: 'table', name: literal };
  if (core !== undefined && VIEW_FACTORY.test(core)) return { kind: 'view', name: literal };

  if (ts.isIdentifier(callee) && context.creators.has(callee.text)) {
    const transform = context.creators.get(callee.text);
    return { kind: 'table', name: literal === undefined || transform === undefined ? undefined : transform(literal) };
  }

  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    context.schemas.has(callee.expression.text)
  ) {
    const method = callee.name.text;
    if (method !== 'table' && method !== 'view' && method !== 'materializedView') return undefined;
    const schema = context.schemas.get(callee.expression.text);
    return {
      kind: method === 'table' ? 'table' : 'view',
      name: literal === undefined || schema === undefined ? undefined : `${schema}.${literal}`,
    };
  }
  return undefined;
}

function readTable(
  context: FileContext,
  variable: string,
  chain: Chain,
  node: ts.VariableDeclaration,
): RawTable | undefined {
  const head = tableHead(context, chain.root);
  if (head === undefined) return undefined;
  const position = positionOf(context.source, node, context.file);

  if (head.name === undefined) {
    context.gaps.push({
      extractor: 'schema',
      kind: 'drizzle-table-name-computed',
      message:
        `The Drizzle ${head.kind} assigned to '${variable}' takes its name from an expression rather than a ` +
        'literal, so its database name is not known and it is not listed.',
      source: position,
    });
    return undefined;
  }

  const sink = newSink();
  const { columns, unresolved } = sink;
  const columnsArgument = chain.root.arguments[1];
  if (columnsArgument !== undefined) readColumns(context, stripWrappers(columnsArgument), undefined, sink);

  if (unresolved.length > 0) {
    context.gaps.push({
      extractor: 'schema',
      kind: 'drizzle-column-unresolved',
      message:
        `Column(s) ${unresolved.map((key) => `'${key}'`).join(', ')} of '${head.name}' are built by something ` +
        'that is not provably a Drizzle column builder, so they are not listed.',
      source: position,
    });
  }

  const extras = readExtras(context, chain.root.arguments[2], head.name);
  if (head.kind === 'view' && columns.length === 0) {
    context.gaps.push({
      extractor: 'schema',
      kind: 'drizzle-view-columns-not-read',
      message: `The view '${head.name}' takes its columns from a query, which is not read; it is listed without columns.`,
      source: position,
    });
  }

  return {
    file: context.file,
    variable,
    name: head.name,
    kind: head.kind,
    columns,
    indexes: extras.indexes,
    compositeKeys: extras.compositeKeys,
    foreignKeys: extras.foreignKeys,
    spreads: sink.spreads,
    source: position,
  };
}

function readColumns(
  context: FileContext,
  argument: ts.Expression,
  builderParameter: string | undefined,
  sink: ColumnSink,
): void {
  const { columns: into, unresolved } = sink;
  // `pgTable('post', (t) => ({ ... }))`: the builders hang off the parameter.
  if (isFunctionLike(argument)) {
    const parameter = argument.parameters[0]?.name;
    const body = returnedExpression(argument);
    if (body === undefined || parameter === undefined || !ts.isIdentifier(parameter)) {
      unresolved.push('(all columns)');
      return;
    }
    readColumns(context, body, parameter.text, sink);
    return;
  }
  if (!ts.isObjectLiteralExpression(argument)) {
    if (ts.isIdentifier(argument) && context.columnObjects.has(argument.text)) {
      const shared = context.columnObjects.get(argument.text) as ts.ObjectLiteralExpression;
      readColumns(context, shared, builderParameter, sink);
    } else {
      unresolved.push('(all columns)');
    }
    return;
  }

  for (const property of argument.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = stripWrappers(property.expression);
      const shared = ts.isIdentifier(spread) ? context.columnObjects.get(spread.text) : undefined;
      const imported = ts.isIdentifier(spread) ? context.imports.get(spread.text) : undefined;
      if (shared !== undefined) readColumns(context, shared, undefined, sink);
      else if (imported !== undefined) sink.spreads.push(imported);
      else unresolved.push(`...${property.expression.getText(context.source)}`);
      continue;
    }
    const key = property.name === undefined ? undefined : propertyKey(property.name);
    if (key === undefined) continue;
    if (!ts.isPropertyAssignment(property)) {
      unresolved.push(key);
      continue;
    }
    const column = readColumn(context, key, property, builderParameter);
    if (column === undefined) unresolved.push(key);
    else into.push(column);
  }
}

function readColumn(
  context: FileContext,
  key: string,
  property: ts.PropertyAssignment,
  builderParameter: string | undefined,
): RawColumn | undefined {
  const chain = unwindChain(property.initializer);
  if (chain === undefined) return undefined;
  const callee = chain.root.expression;
  const builderImport = ts.isIdentifier(callee) ? context.imports.get(callee.text) : undefined;
  const builder =
    builderType(context, callee, builderParameter) ??
    (builderImport === undefined ? undefined : (callee as ts.Identifier).text);
  if (builder === undefined) return undefined;

  const has = (name: string): boolean => chain.calls.some((call) => call.name === name);
  const dbName = literalString(chain.root.arguments[0]);
  const defaultCall = chain.calls.find((call) => call.name === 'default');
  const defaultValue = has('defaultNow')
    ? 'now()'
    : has('defaultRandom')
      ? 'gen_random_uuid()'
      : defaultCall === undefined
        ? undefined
        : (literalText(defaultCall.args[0], context.source) ?? sqlText(defaultCall.args[0]));

  const referenceCall = chain.calls.find((call) => call.name === 'references');
  const reference = referenceCall === undefined ? undefined : readColumnRef(referenceCall.args[0]);
  if (referenceCall !== undefined && reference === undefined) {
    context.gaps.push({
      extractor: 'schema',
      kind: 'drizzle-reference-unresolved',
      message: `Column '${key}' references a column through an expression docgen could not read, so the relation is not listed.`,
      source: positionOf(context.source, referenceCall.node, context.file),
    });
  }

  return {
    key,
    ...(dbName === undefined ? {} : { dbName }),
    type: has('array') ? `${builder}[]` : builder,
    notNull: has('notNull') || IMPLICIT_NOT_NULL.has(builder),
    primaryKey: has('primaryKey'),
    unique: has('unique'),
    ...(defaultValue === undefined ? {} : { defaultValue }),
    ...(reference === undefined ? {} : { reference }),
    ...(builderImport === undefined || builderType(context, callee, builderParameter) !== undefined
      ? {}
      : { builderImport }),
    source: positionOf(context.source, property, context.file),
  };
}

/** The column type a builder call produces, when the callee is provably a builder. */
function builderType(
  context: FileContext,
  callee: ts.Expression,
  builderParameter: string | undefined,
): string | undefined {
  if (ts.isIdentifier(callee)) {
    if (context.enums.has(callee.text)) return context.enums.get(callee.text);
    if (context.customBuilders.has(callee.text)) return callee.text;
    const core = context.core.get(callee.text);
    // A table or schema factory in a column position is not a column builder.
    if (core === undefined || TABLE_FACTORY.test(core) || SCHEMA_FACTORY.test(core) || VIEW_FACTORY.test(core)) {
      return undefined;
    }
    return core;
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const receiver = callee.expression.text;
    if (receiver === builderParameter || context.coreNamespaces.has(receiver)) return callee.name.text;
  }
  return undefined;
}

/** The text of a `sql`...`` default with no interpolation. */
function sqlText(argument: ts.Expression | undefined): string | undefined {
  if (argument === undefined) return undefined;
  const node = stripWrappers(argument);
  if (
    ts.isTaggedTemplateExpression(node) &&
    ts.isIdentifier(node.tag) &&
    node.tag.text === 'sql' &&
    ts.isNoSubstitutionTemplateLiteral(node.template)
  ) {
    return node.template.text;
  }
  return undefined;
}

/** `() => orgs.id`, `(): AnyPgColumn => schema.orgs.id`. */
function readColumnRef(argument: ts.Expression | undefined): ColumnRef | undefined {
  if (argument === undefined) return undefined;
  const fn = stripWrappers(argument);
  if (!isFunctionLike(fn)) return undefined;
  const body = returnedExpression(fn);
  return body === undefined ? undefined : columnRefOf(body);
}

function columnRefOf(expression: ts.Expression): ColumnRef | undefined {
  const node = stripWrappers(expression);
  if (!ts.isPropertyAccessExpression(node)) return undefined;
  const owner = variableRefOf(node.expression);
  return owner === undefined ? undefined : { ...owner, column: node.name.text };
}

export function variableRefOf(expression: ts.Expression): VariableRef | undefined {
  const node = stripWrappers(expression);
  if (ts.isIdentifier(node)) return { variable: node.text };
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    return { namespace: node.expression.text, variable: node.name.text };
  }
  return undefined;
}

interface Extras {
  readonly indexes: RawIndex[];
  readonly compositeKeys: (readonly string[])[];
  readonly foreignKeys: { keys: readonly string[]; target: VariableRef }[];
}

/** The third argument: `(t) => [index(...).on(t.a)]` or `(t) => ({ pk: primaryKey(...) })`. */
function readExtras(context: FileContext, argument: ts.Expression | undefined, tableName: string): Extras {
  const extras: Extras = { indexes: [], compositeKeys: [], foreignKeys: [] };
  if (argument === undefined) return extras;
  const fn = stripWrappers(argument);
  if (!isFunctionLike(fn)) return extras;
  const parameter = fn.parameters[0]?.name;
  const body = returnedExpression(fn);
  if (body === undefined || parameter === undefined || !ts.isIdentifier(parameter)) return extras;

  const members: ts.Expression[] = ts.isArrayLiteralExpression(body)
    ? [...body.elements]
    : ts.isObjectLiteralExpression(body)
      ? body.properties.filter(ts.isPropertyAssignment).map((property) => property.initializer)
      : [];

  /** Keys of this table's columns named by `t.a`, `t.a.desc()`; undefined if any is not one. */
  const ownKeys = (nodes: readonly ts.Expression[]): readonly string[] | undefined => {
    const keys: string[] = [];
    for (const raw of nodes) {
      let node = stripWrappers(raw);
      while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        node = stripWrappers(node.expression.expression);
      }
      if (
        !ts.isPropertyAccessExpression(node) ||
        !ts.isIdentifier(node.expression) ||
        node.expression.text !== parameter.text
      ) {
        return undefined;
      }
      keys.push(node.name.text);
    }
    return keys.length === 0 ? undefined : keys;
  };

  for (const member of members) {
    const chain = unwindChain(member);
    if (chain === undefined) continue;
    const core = coreName(context, chain.root.expression);
    const options = chain.root.arguments[0];

    if (core === 'index' || core === 'uniqueIndex' || core === 'unique') {
      const on = chain.calls.find((call) => call.name === 'on' || call.name === 'onOnly' || call.name === 'using');
      // `using('btree', t.a)` leads with the method, which is not a column.
      const columnArgs = on === undefined ? [] : on.name === 'using' ? on.args.slice(1) : on.args;
      const keys = ownKeys(columnArgs);
      const name = literalString(options);
      const partial = chain.calls.some((call) => call.name === 'where');
      if (keys === undefined) {
        context.gaps.push({
          extractor: 'schema',
          kind: 'drizzle-index-unresolved',
          message:
            `An index on '${tableName}'${name === undefined ? '' : ` ('${name}')`} is built over an expression ` +
            'rather than plain columns, so it is not listed.',
          source: positionOf(context.source, member, context.file),
        });
        continue;
      }
      extras.indexes.push({ ...(name === undefined ? {} : { name }), keys, unique: core !== 'index', ...(partial ? { partial } : {}) });
    } else if (core === 'primaryKey') {
      const keys =
        options !== undefined && ts.isObjectLiteralExpression(options)
          ? ownKeys(arrayElements(objectProperty(options, 'columns')))
          : ownKeys(chain.root.arguments);
      if (keys !== undefined) extras.compositeKeys.push(keys);
    } else if (core === 'foreignKey' && options !== undefined && ts.isObjectLiteralExpression(options)) {
      const keys = ownKeys(arrayElements(objectProperty(options, 'columns')));
      const foreign = arrayElements(objectProperty(options, 'foreignColumns'))[0];
      const target = foreign === undefined ? undefined : columnRefOf(foreign);
      if (keys !== undefined && target !== undefined) {
        extras.foreignKeys.push({
          keys,
          target: { variable: target.variable, ...(target.namespace === undefined ? {} : { namespace: target.namespace }) },
        });
      }
    }
  }
  return extras;
}

function objectProperty(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && propertyKey(property.name) === name) return property.initializer;
  }
  return undefined;
}

function arrayElements(node: ts.Expression | undefined): readonly ts.Expression[] {
  if (node === undefined) return [];
  const value = stripWrappers(node);
  return ts.isArrayLiteralExpression(value) ? [...value.elements] : [];
}

/** `relations(users, ({ one, many }) => ({ posts: many(posts) }))`. */
function readRelations(
  context: FileContext,
  chain: Chain,
  node: ts.VariableDeclaration,
): RawRelations | undefined {
  const callee = chain.root.expression;
  if (!ts.isIdentifier(callee) || !context.relationsFns.has(callee.text)) return undefined;
  const [ownerArgument, builder] = chain.root.arguments;
  const owner = ownerArgument === undefined ? undefined : variableRefOf(ownerArgument);
  const fn = builder === undefined ? undefined : stripWrappers(builder);
  if (owner === undefined || fn === undefined || !isFunctionLike(fn)) return undefined;

  // `({ one, many })`, `({ one: hasOne })`, or a plain `helpers` parameter.
  const helperNames = new Map<string, 'one' | 'many'>();
  let helperObject: string | undefined;
  const parameter = fn.parameters[0]?.name;
  if (parameter !== undefined && ts.isObjectBindingPattern(parameter)) {
    for (const element of parameter.elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const imported = element.propertyName !== undefined && ts.isIdentifier(element.propertyName)
        ? element.propertyName.text
        : element.name.text;
      if (imported === 'one' || imported === 'many') helperNames.set(element.name.text, imported);
    }
  } else if (parameter !== undefined && ts.isIdentifier(parameter)) {
    helperObject = parameter.text;
  }

  const body = returnedExpression(fn);
  if (body === undefined || !ts.isObjectLiteralExpression(body)) return undefined;

  const relations: RawRelation[] = [];
  for (const property of body.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const field = propertyKey(property.name);
    const call = stripWrappers(property.initializer);
    if (field === undefined || !ts.isCallExpression(call)) continue;

    let kind: 'one' | 'many' | undefined;
    if (ts.isIdentifier(call.expression)) kind = helperNames.get(call.expression.text);
    else if (
      ts.isPropertyAccessExpression(call.expression) &&
      ts.isIdentifier(call.expression.expression) &&
      call.expression.expression.text === helperObject &&
      (call.expression.name.text === 'one' || call.expression.name.text === 'many')
    ) {
      kind = call.expression.name.text;
    }
    const target = call.arguments[0] === undefined ? undefined : variableRefOf(call.arguments[0]);
    if (kind === undefined || target === undefined) continue;

    const config = call.arguments[1];
    const options = config === undefined ? undefined : stripWrappers(config);
    const settings = options !== undefined && ts.isObjectLiteralExpression(options) ? options : undefined;
    const keysIn = (name: string): readonly string[] =>
      settings === undefined
        ? []
        : arrayElements(objectProperty(settings, name))
            .map((element) => columnRefOf(element)?.column)
            .filter((key): key is string => key !== undefined);
    const fieldKeys = keysIn('fields');
    const referenceKeys = keysIn('references');
    const name = settings === undefined ? undefined : literalString(objectProperty(settings, 'relationName'));

    relations.push({ field, kind, target, fieldKeys, referenceKeys, ...(name === undefined ? {} : { name }), source: positionOf(context.source, property, context.file) });
  }

  return { owner, relations, source: positionOf(context.source, node, context.file) };
}
