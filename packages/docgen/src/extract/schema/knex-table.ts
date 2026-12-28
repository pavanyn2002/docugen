import type { SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import { literalString, ts } from '../../util/ts-ast.js';
import { isFunctionLike, literalText, stripWrappers, unwindChain } from './js-schema-sources.js';
import type { ChainCall } from './js-schema-sources.js';
import type { KeyedRelation } from './types.js';

/**
 * The body of a Knex table-builder callback:
 *
 *   knex.schema.createTable('users', (t) => { t.increments('id'); ... })
 *
 * Each statement is turned into an operation on the table; knex.ts applies the
 * operations in migration order. A statement that cannot be read is reported
 * through `note` rather than approximated.
 */

export type TableOp =
  | {
      readonly op: 'column';
      readonly field: SchemaField;
      /** `.alter()`: redefine an existing column instead of adding one. */
      readonly alter: boolean;
      readonly relation?: SchemaRelation;
      readonly index?: SchemaIndex;
    }
  | { readonly op: 'primary'; readonly columns: readonly string[] }
  | { readonly op: 'index'; readonly index: SchemaIndex }
  | { readonly op: 'foreign'; readonly relation: KeyedRelation }
  | { readonly op: 'dropColumns'; readonly names: readonly string[] }
  | { readonly op: 'renameColumn'; readonly from: string; readonly to: string }
  | { readonly op: 'dropPrimary' }
  | { readonly op: 'dropIndex'; readonly columns: readonly string[]; readonly unique: boolean }
  | { readonly op: 'dropForeign'; readonly columns: readonly string[] }
  | { readonly op: 'setNullable'; readonly name: string; readonly nullable: boolean };

/** Reports something that could not be read: a short reason and where. */
export type Note = (reason: string, node: ts.Node) => void;

/** Table-builder methods that create a column, as Knex documents them. */
const COLUMN_METHODS: ReadonlySet<string> = new Set([
  'increments',
  'bigIncrements',
  'integer',
  'tinyint',
  'smallint',
  'mediumint',
  'bigint',
  'bigInteger',
  'text',
  'string',
  'float',
  'double',
  'decimal',
  'boolean',
  'date',
  'datetime',
  'dateTime',
  'time',
  'timestamp',
  'binary',
  'enum',
  'enu',
  'json',
  'jsonb',
  'uuid',
  'geometry',
  'geography',
  'point',
  'specificType',
]);

const AUTO_INCREMENT: ReadonlySet<string> = new Set(['increments', 'bigIncrements']);

/** Methods that set table options or constraints docgen does not list. */
const IGNORED_METHODS: ReadonlySet<string> = new Set([
  'comment',
  'engine',
  'charset',
  'collate',
  'inherits',
  'queryContext',
  'check',
  'dropChecks',
]);

export function readTableBuilder(callback: ts.Expression | undefined, note: Note): readonly TableOp[] | undefined {
  const fn = callback === undefined ? undefined : stripWrappers(callback);
  if (fn === undefined || !isFunctionLike(fn)) return undefined;
  const parameter = fn.parameters[0]?.name;
  if (parameter === undefined || !ts.isIdentifier(parameter)) return undefined;

  const ops: TableOp[] = [];
  const builder = parameter.text;

  const visit = (statement: ts.Node): void => {
    if (ts.isBlock(statement)) {
      statement.statements.forEach(visit);
    } else if (ts.isExpressionStatement(statement)) {
      readStatement(statement.expression, builder, ops, note);
    } else if (ts.isIfStatement(statement)) {
      // Both branches are applied; which one runs depends on the environment.
      note('a conditional inside a table definition (both branches were applied)', statement);
      visit(statement.thenStatement);
      if (statement.elseStatement !== undefined) visit(statement.elseStatement);
    } else if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
      readStatement(statement.expression, builder, ops, note);
    } else if (ts.isIterationStatement(statement, false)) {
      note('a loop inside a table definition', statement);
    } else if (!ts.isEmptyStatement(statement)) {
      note('a statement inside a table definition that is not a builder call', statement);
    }
  };

  if (ts.isBlock(fn.body)) visit(fn.body);
  else readStatement(fn.body, builder, ops, note);
  return ops;
}

function readStatement(expression: ts.Expression, builder: string, ops: TableOp[], note: Note): void {
  const chain = unwindChain(expression);
  if (chain === undefined) return;
  const callee = chain.root.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression) ||
    callee.expression.text !== builder
  ) {
    note('a statement inside a table definition that is not a builder call', expression);
    return;
  }

  const method = callee.name.text;
  const args = chain.root.arguments;
  const columns = (index = 0): readonly string[] | undefined => stringList(args[index]);
  const needColumns = (what: string): readonly string[] | undefined => {
    const list = columns();
    if (list === undefined) note(`a computed column name in ${what}()`, expression);
    return list;
  };

  if (COLUMN_METHODS.has(method)) {
    const op = readColumn(method, args, chain.calls, expression, note);
    if (op !== undefined) ops.push(op);
    return;
  }

  switch (method) {
    case 'timestamps':
      ops.push(...readTimestamps(args, expression, note));
      return;
    case 'dropTimestamps': {
      const camel = booleanArgument(args[0]);
      if (camel === undefined) note('a computed argument to dropTimestamps()', expression);
      else ops.push({ op: 'dropColumns', names: camel ? ['createdAt', 'updatedAt'] : ['created_at', 'updated_at'] });
      return;
    }
    case 'primary': {
      const list = needColumns(method);
      if (list !== undefined) ops.push({ op: 'primary', columns: list });
      return;
    }
    case 'unique':
    case 'index': {
      const list = needColumns(method);
      if (list === undefined) return;
      const name = indexName(args[1]);
      ops.push({
        op: 'index',
        index: { ...(name === undefined ? {} : { name }), fields: list, ...(method === 'unique' ? { unique: true } : {}) },
      });
      return;
    }
    case 'foreign': {
      const list = needColumns(method);
      const target = referenceTarget(chain.calls);
      if (list === undefined || list[0] === undefined) return;
      if (target === undefined) note('a foreign key whose target table is not a literal', expression);
      else {
        ops.push({
          op: 'foreign',
          relation: { field: list[0], targetModel: target, cardinality: 'many-to-one', key: { kind: 'foreign-key', columns: list } },
        });
      }
      return;
    }
    case 'dropColumn':
    case 'dropColumns': {
      const names = args.length === 1 ? columns() : literalArguments(args);
      if (names === undefined) note('a computed column name in dropColumn()', expression);
      else ops.push({ op: 'dropColumns', names });
      return;
    }
    case 'renameColumn': {
      const from = literalString(args[0]);
      const to = literalString(args[1]);
      if (from === undefined || to === undefined) note('a computed column name in renameColumn()', expression);
      else ops.push({ op: 'renameColumn', from, to });
      return;
    }
    case 'dropPrimary':
    case 'dropPrimaryIfExists':
      ops.push({ op: 'dropPrimary' });
      return;
    case 'dropUnique':
    case 'dropUniqueIfExists':
    case 'dropIndex':
    case 'dropIndexIfExists': {
      const list = needColumns(method);
      if (list !== undefined) ops.push({ op: 'dropIndex', columns: list, unique: method.startsWith('dropUnique') });
      return;
    }
    case 'dropForeign':
    case 'dropForeignIfExists': {
      const list = needColumns(method);
      if (list !== undefined) ops.push({ op: 'dropForeign', columns: list });
      return;
    }
    case 'setNullable':
    case 'dropNullable': {
      const name = literalString(args[0]);
      if (name === undefined) note(`a computed column name in ${method}()`, expression);
      else ops.push({ op: 'setNullable', name, nullable: method === 'setNullable' });
      return;
    }
    default:
      if (!IGNORED_METHODS.has(method)) note(`the table builder method ${method}(), which docgen does not read`, expression);
  }
}

function readColumn(
  method: string,
  args: readonly ts.Expression[],
  calls: readonly ChainCall[],
  node: ts.Node,
  note: Note,
): TableOp | undefined {
  // `increments()` with no argument creates a column called `id`.
  const name = args[0] === undefined && AUTO_INCREMENT.has(method) ? 'id' : literalString(args[0]);
  if (name === undefined) {
    note(`a computed column name in ${method}()`, node);
    return undefined;
  }

  const has = (called: string): boolean => calls.some((call) => call.name === called);
  const autoIncrement = AUTO_INCREMENT.has(method) && !declaresNoPrimaryKey(args[1]);
  const isPrimaryKey = autoIncrement || has('primary');
  // Knex columns are nullable unless told otherwise.
  const nullable = isPrimaryKey || has('notNullable') || has('notNull') ? false : true;

  const type = method === 'specificType' ? (literalString(args[1]) ?? 'specificType') : method;
  const defaultCall = calls.find((call) => call.name === 'defaultTo');
  const defaultValue = defaultCall === undefined ? undefined : defaultText(defaultCall.args[0]);

  const target = referenceTarget(calls);
  if (has('references') && target === undefined) {
    note(`a foreign key on '${name}' whose target table is not a literal`, node);
  }
  const indexCall = calls.find((call) => call.name === 'index');
  const indexLabel = indexCall === undefined ? undefined : literalString(indexCall.args[0]);

  return {
    op: 'column',
    alter: has('alter'),
    field: {
      name,
      type,
      nullable,
      ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
      ...(has('unique') ? { isUnique: true } : {}),
      ...(defaultValue === undefined ? {} : { defaultValue }),
    },
    ...(target === undefined ? {} : { relation: { field: name, targetModel: target, cardinality: 'many-to-one' } }),
    ...(indexCall === undefined
      ? {}
      : { index: { ...(indexLabel === undefined ? {} : { name: indexLabel }), fields: [name] } }),
  };
}

/** `increments('id', { primaryKey: false })`. */
function declaresNoPrimaryKey(options: ts.Expression | undefined): boolean {
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return false;
  return options.properties.some(
    (property) =>
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === 'primaryKey' &&
      property.initializer.kind === ts.SyntaxKind.FalseKeyword,
  );
}

/** A literal default, or `knex.fn.now()` kept as written. Computed values are omitted. */
function defaultText(argument: ts.Expression | undefined): string | undefined {
  if (argument === undefined) return undefined;
  const source = argument.getSourceFile();
  const literal = literalText(argument, source);
  if (literal !== undefined) return literal;
  const text = argument.getText(source);
  return /^[A-Za-z_$][\w$]*\.fn\.now\(\s*\)$/.test(text) ? text : undefined;
}

/**
 * The table a `.references(...)` chain points at:
 * `.references('id').inTable('orgs')` or `.references('orgs.id')`.
 */
function referenceTarget(calls: readonly ChainCall[]): string | undefined {
  const inTable = calls.find((call) => call.name === 'inTable');
  if (inTable !== undefined) return literalString(inTable.args[0]);
  const references = calls.find((call) => call.name === 'references');
  const literal = references === undefined ? undefined : literalString(references.args[0]);
  if (literal === undefined || !literal.includes('.')) return undefined;
  return literal.slice(0, literal.lastIndexOf('.'));
}

/**
 * `timestamps(useTimestamps, defaultToNow, useCamelCase)`, or the same three as
 * an options object. Knex creates DATETIME columns unless `useTimestamps` is
 * true, and makes them NOT NULL only when `defaultToNow` is true.
 */
function readTimestamps(args: readonly ts.Expression[], node: ts.Node, note: Note): readonly TableOp[] {
  let flags: readonly (boolean | undefined)[];
  const first = args[0];
  if (first !== undefined && ts.isObjectLiteralExpression(first)) {
    const read = (key: string): boolean | undefined => {
      const property = first.properties.find(
        (candidate): candidate is ts.PropertyAssignment =>
          ts.isPropertyAssignment(candidate) && ts.isIdentifier(candidate.name) && candidate.name.text === key,
      );
      return property === undefined ? false : booleanArgument(property.initializer);
    };
    flags = [read('useTimestamps'), read('defaultToNow'), read('useCamelCase')];
  } else {
    flags = [booleanArgument(args[0]), booleanArgument(args[1]), booleanArgument(args[2])];
  }

  const [useTimestamps, defaultToNow, useCamelCase] = flags;
  if (useTimestamps === undefined || defaultToNow === undefined || useCamelCase === undefined) {
    note('a computed argument to timestamps()', node);
    return [];
  }

  const type = useTimestamps ? 'timestamp' : 'datetime';
  return (useCamelCase ? ['createdAt', 'updatedAt'] : ['created_at', 'updated_at']).map((name) => ({
    op: 'column' as const,
    alter: false,
    field: { name, type, nullable: !defaultToNow },
  }));
}

/** `true` / `false`, or `false` for an omitted argument. Undefined when computed. */
function booleanArgument(argument: ts.Expression | undefined): boolean | undefined {
  if (argument === undefined) return false;
  if (argument.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (argument.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

/** `'a'` or `['a', 'b']`, all literal. */
function stringList(argument: ts.Expression | undefined): readonly string[] | undefined {
  if (argument === undefined) return undefined;
  const single = literalString(argument);
  if (single !== undefined) return [single];
  if (!ts.isArrayLiteralExpression(argument)) return undefined;
  return literalArguments(argument.elements);
}

function literalArguments(nodes: readonly ts.Expression[]): readonly string[] | undefined {
  const values = nodes.map((node) => literalString(node));
  return values.length === 0 || values.some((value) => value === undefined) ? undefined : (values as string[]);
}

/** The index name: a string, or `{ indexName: '...' }`. */
function indexName(argument: ts.Expression | undefined): string | undefined {
  if (argument === undefined) return undefined;
  const literal = literalString(argument);
  if (literal !== undefined) return literal;
  if (!ts.isObjectLiteralExpression(argument)) return undefined;
  for (const property of argument.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'indexName') {
      return literalString(property.initializer);
    }
  }
  return undefined;
}
