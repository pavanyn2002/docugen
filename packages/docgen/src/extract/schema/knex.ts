import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { isFunctionLike, JS_SOURCE_GLOB, JS_TEST_GLOBS, propertyKey, stripWrappers, unwindChain } from './js-schema-sources.js';
import { readTableBuilder } from './knex-table.js';
import type { TableOp } from './knex-table.js';
import { EMPTY_RESULT, relationsOf, renameRelationColumn } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Knex migrations.
 *
 * A Knex project has no schema file: the migrations are the schema. They are
 * applied here in filename order, the order Knex itself runs them, so a later
 * `alterTable`, `dropTable` or `renameTable` overrides an earlier `createTable`
 * and the page describes the database as it ends up — not every table that was
 * ever created.
 *
 * Only the exported `up` function is read. Anything in it that cannot be
 * folded into the result (raw SQL, a loop, a computed name) is reported with
 * the file it is in, because from that point on the page may be behind the
 * real database.
 */
export const knexProvider: SchemaProvider = {
  id: 'knex',
  name: 'Knex migrations',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg([JS_SOURCE_GLOB], {
        cwd: context.root,
        ignore: [...context.exclude, ...JS_TEST_GLOBS],
        onlyFiles: true,
      })
    ).map(toPosix);

    // One schema per migration directory: two services in a monorepo each
    // have their own database, and their migrations must not be interleaved.
    const byDirectory = new Map<string, { file: string; steps: readonly Step[]; gaps: readonly Gap[] }[]>();
    const strayGaps: Gap[] = [];
    const kysely: string[] = [];

    for (const relative of files) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      if (!/\.schema\b/.test(contents)) continue;
      // Kysely migrations also export `up` and call `db.schema.createTable`,
      // through a different builder that this reader would misread.
      if (/['"]kysely['"]/.test(contents)) {
        if (/\.(?:createTable|alterTable)\s*\(/.test(contents)) kysely.push(relative);
        continue;
      }

      const migration = /\bup\b/.test(contents) ? readMigration(relative, contents) : undefined;
      if (migration === undefined) {
        // A table created by a setup script is real, but it is not part of the
        // ordered migration history this reader folds.
        const stray = strayCreateTable(relative, contents);
        if (stray !== undefined) strayGaps.push(stray);
        continue;
      }
      const directory = path.posix.dirname(relative);
      byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), { file: relative, ...migration }]);
    }

    if (kysely.length > 0) {
      strayGaps.push({
        extractor: 'schema',
        kind: 'kysely-migrations-not-read',
        message:
          `${kysely.length} file(s) create or change tables with Kysely, which docgen does not read. ` +
          'Those tables are not listed.',
        source: { file: kysely.sort(compareStrings)[0] as string },
      });
    }

    const entries: SchemaEntry[] = [];
    const gaps: Gap[] = [...strayGaps];

    for (const directory of [...byDirectory.keys()].sort(compareStrings)) {
      const migrations = (byDirectory.get(directory) ?? []).sort((a, b) =>
        compareStrings(path.posix.basename(a.file), path.posix.basename(b.file)),
      );
      const tables = new Map<string, MutableTable>();
      const unknownTables = new Set<string>();
      for (const migration of migrations) {
        gaps.push(...migration.gaps);
        for (const step of migration.steps) applyStep(step, tables, gaps, unknownTables);
      }
      entries.push(...[...tables.values()].map(toEntry));
    }

    if (entries.length === 0 && gaps.length === 0) return EMPTY_RESULT;
    return {
      entries: entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file)),
      gaps: gaps.sort(
        (a, b) =>
          compareStrings(a.kind, b.kind) ||
          compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
          (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
          compareStrings(a.message, b.message),
      ),
    };
  },
};

/** The receiver of a stray `createTable`: `<x>.schema` or `<x>.schema.withSchema(...)`. */
const SCHEMA_RECEIVER = /[.]\s*schema\s*(?:[.]\s*withSchema\s*[(][^)]*[)]\s*)?$/;

/**
 * A real `….schema.createTable(…)` call outside a migration. Only call
 * expressions in the syntax tree count, so the same words in a comment or a
 * string (documentation, examples, this reader's own source) are not reported.
 */
function strayCreateTable(file: string, contents: string): Gap | undefined {
  if (!/\bknex\b/i.test(contents) || !contents.includes('createTable')) return undefined;
  const source = parseSourceFile(file, contents);
  let found: ts.CallExpression | undefined;
  walk(source, (node) => {
    if (found !== undefined || !ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
    if (!CREATE.has(node.expression.name.text)) return;
    if (SCHEMA_RECEIVER.test(node.expression.expression.getText(source))) found = node;
  });
  if (found === undefined) return undefined;
  return {
    extractor: 'schema',
    kind: 'knex-schema-outside-migration',
    message:
      `${file} creates a table with knex.schema outside an exported migration \`up\`. It is not part of the ` +
      'migration history docgen replays, so the table is not listed.',
    source: { file, line: positionOf(source, found, file).line },
  };
}

type Step =
  | { readonly kind: 'create'; readonly name: string; readonly ifNotExists: boolean; readonly ops: readonly TableOp[]; readonly source: SourceRef }
  | { readonly kind: 'alter'; readonly name: string; readonly ops: readonly TableOp[]; readonly source: SourceRef }
  | { readonly kind: 'drop'; readonly name: string }
  | { readonly kind: 'rename'; readonly from: string; readonly to: string };

const CREATE = new Set(['createTable', 'createTableIfNotExists']);
const ALTER = new Set(['alterTable', 'table']);
const DROP = new Set(['dropTable', 'dropTableIfExists']);
/** Schema-builder methods that change the schema in ways this reader does not follow. */
const UNREAD = new Set(['raw', 'createTableLike', 'createView', 'createViewOrReplace', 'createMaterializedView', 'dropView', 'dropViewIfExists', 'renameView', 'alterView']);
const ITERATING_CALLS = new Set(['forEach', 'map', 'flatMap', 'reduce', 'each', 'mapSeries', 'filter']);

export function readMigration(
  file: string,
  contents: string,
): { steps: readonly Step[]; gaps: readonly Gap[] } | undefined {
  const source = parseSourceFile(file, contents);
  const up = findUp(source);
  if (up === undefined) return undefined;
  const parameter = up.parameters[0]?.name;
  if (parameter === undefined || !ts.isIdentifier(parameter)) return undefined;

  const gaps: Gap[] = [];
  const reasons = new Set<string>();
  const note = (reason: string, node: ts.Node): void => {
    const position = positionOf(source, node, file);
    const identity = `${reason}\u0000${position.line}`;
    if (reasons.has(identity)) return;
    reasons.add(identity);
    gaps.push({
      extractor: 'schema',
      kind: 'knex-migration-not-fully-read',
      message:
        `${file} contains ${reason}. docgen could not fold it into the schema, so the tables this ` +
        'migration touches may differ from what is listed.',
      source: position,
    });
  };

  // `knex` itself, plus the transaction handle in `knex.transaction(async (trx) => ...)`.
  const owners = new Set([parameter.text]);
  walk(up, (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'transaction'
    ) {
      const callback = node.arguments[0] === undefined ? undefined : stripWrappers(node.arguments[0]);
      const handle = callback !== undefined && isFunctionLike(callback) ? callback.parameters[0]?.name : undefined;
      if (handle !== undefined && ts.isIdentifier(handle)) owners.add(handle.text);
    }
  });

  const found: { position: number; step: Step }[] = [];
  let sawKnexShape = false;

  walk(up, (node) => {
    if (!ts.isCallExpression(node)) return;

    // `knex.raw(...)` run directly: arbitrary SQL the reader cannot see into.
    if (
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'raw' &&
      ts.isIdentifier(node.expression.expression) &&
      owners.has(node.expression.expression.text) &&
      !isArgumentOfBuilderCall(node)
    ) {
      note('raw SQL (knex.raw)', node);
      return;
    }

    // Only the outermost call of a chain; inner links are reached through it.
    if (
      ts.isPropertyAccessExpression(node.parent) &&
      ts.isCallExpression(node.parent.parent) &&
      node.parent.parent.expression === node.parent
    ) {
      return;
    }
    const chain = unwindChain(node);
    if (chain === undefined) return;
    const rootCallee = chain.root.expression;
    if (
      !ts.isPropertyAccessExpression(rootCallee) ||
      !ts.isPropertyAccessExpression(rootCallee.expression) ||
      rootCallee.expression.name.text !== 'schema' ||
      !ts.isIdentifier(rootCallee.expression.expression) ||
      !owners.has(rootCallee.expression.expression.text)
    ) {
      return;
    }

    const links = [
      { name: rootCallee.name.text, args: [...chain.root.arguments], node: chain.root, at: rootCallee.name.getStart(source) },
      ...chain.calls.map((call) => ({
        ...call,
        at: (call.node.expression as ts.PropertyAccessExpression).name.getStart(source),
      })),
    ];

    let schemaPrefix = '';
    for (const link of links) {
      if (link.name === 'withSchema') {
        const schema = literalString(link.args[0]);
        if (schema === undefined) note('a computed schema name in withSchema()', link.node);
        schemaPrefix = schema === undefined ? '\u0000' : `${schema}.`;
        continue;
      }
      const isTableStep = CREATE.has(link.name) || ALTER.has(link.name) || DROP.has(link.name) || link.name === 'renameTable';
      if (UNREAD.has(link.name)) {
        note(link.name === 'raw' ? 'raw SQL (knex.schema.raw)' : `a ${link.name}() call, which docgen does not read`, link.node);
        continue;
      }
      if (!isTableStep) continue;
      // Kysely-style `createTable('x')` with no callback is not Knex's builder.
      if ((CREATE.has(link.name) || ALTER.has(link.name)) && link.args.length < 2) continue;
      sawKnexShape = true;

      if (insideLoop(link.node, up)) {
        note(`a ${link.name}() call inside a loop`, link.node);
        continue;
      }
      const name = literalString(link.args[0]);
      if (name === undefined || schemaPrefix === '\u0000') {
        note(`a computed table name in ${link.name}()`, link.node);
        continue;
      }
      const qualified = `${schemaPrefix}${name}`;
      const position = positionOf(source, link.node, file);

      if (DROP.has(link.name)) {
        found.push({ position: link.at, step: { kind: 'drop', name: qualified } });
      } else if (link.name === 'renameTable') {
        const to = literalString(link.args[1]);
        if (to === undefined) note('a computed table name in renameTable()', link.node);
        else found.push({ position: link.at, step: { kind: 'rename', from: qualified, to: `${schemaPrefix}${to}` } });
      } else {
        const ops = readTableBuilder(link.args[1], note);
        if (ops === undefined) {
          note(`a ${link.name}() call whose table definition is not an inline function`, link.node);
        } else if (CREATE.has(link.name)) {
          found.push({
            position: link.at,
            step: { kind: 'create', name: qualified, ifNotExists: link.name === 'createTableIfNotExists', ops, source: position },
          });
        } else {
          found.push({ position: link.at, step: { kind: 'alter', name: qualified, ops, source: position } });
        }
      }
    }
  });

  if (!sawKnexShape && gaps.length === 0) return undefined;
  return { steps: found.sort((a, b) => a.position - b.position).map((item) => item.step), gaps };
}

/** `knex.raw('now()')` passed to `defaultTo(...)` is a value, not a statement. */
function isArgumentOfBuilderCall(node: ts.CallExpression): boolean {
  const parent = node.parent;
  return ts.isCallExpression(parent) && parent.arguments.includes(node) && ts.isPropertyAccessExpression(parent.expression);
}

/** The exported `up` function, in any of the forms migrations are written in. */
function findUp(source: ts.SourceFile): ts.FunctionLikeDeclaration | undefined {
  const asFunction = (node: ts.Node | undefined): ts.FunctionLikeDeclaration | undefined => {
    if (node === undefined) return undefined;
    const value = ts.isExpression(node) ? stripWrappers(node) : node;
    return isFunctionLike(value) ? value : undefined;
  };
  const fromObject = (object: ts.Expression): ts.FunctionLikeDeclaration | undefined => {
    const value = stripWrappers(object);
    if (!ts.isObjectLiteralExpression(value)) return undefined;
    for (const property of value.properties) {
      if (property.name === undefined || propertyKey(property.name) !== 'up') continue;
      if (ts.isMethodDeclaration(property)) return property;
      if (ts.isPropertyAssignment(property)) return asFunction(property.initializer);
    }
    return undefined;
  };
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'up' && isExported(statement)) return statement;

    if (ts.isVariableStatement(statement) && isExported(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === 'up') {
          const fn = asFunction(declaration.initializer);
          if (fn !== undefined) return fn;
        }
      }
    }

    if (ts.isExportAssignment(statement)) {
      const fn = fromObject(statement.expression);
      if (fn !== undefined) return fn;
    }

    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) continue;
    const { left, right, operatorToken } = statement.expression;
    if (operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(left)) continue;
    const target = left.getText(source);
    // exports.up = ... / module.exports.up = ...
    if (target === 'exports.up' || target === 'module.exports.up') {
      const fn = asFunction(right);
      if (fn !== undefined) return fn;
    }
    // module.exports = { up, down }
    if (target === 'module.exports') {
      const fn = fromObject(right);
      if (fn !== undefined) return fn;
    }
  }
  return undefined;
}

/** Is `node` inside a loop, or inside a callback handed to an iterating method? */
function insideLoop(node: ts.Node, boundary: ts.Node): boolean {
  for (let current = node.parent; current !== undefined && current !== boundary; current = current.parent) {
    if (ts.isIterationStatement(current, false)) return true;
    if (
      isFunctionLike(current) &&
      ts.isCallExpression(current.parent) &&
      ts.isPropertyAccessExpression(current.parent.expression) &&
      ITERATING_CALLS.has(current.parent.expression.name.text)
    ) {
      return true;
    }
  }
  return false;
}

interface MutableTable {
  name: string;
  source: SourceRef;
  readonly columns: Map<string, SchemaField>;
  indexes: SchemaIndex[];
  relations: KeyedRelation[];
}

function applyStep(
  step: Step,
  tables: Map<string, MutableTable>,
  gaps: Gap[],
  /** Tables already reported as defined elsewhere; one finding each, not one per migration. */
  unknownTables: Set<string>,
): void {
  if (step.kind === 'drop') {
    tables.delete(step.name);
    return;
  }
  if (step.kind === 'rename') {
    const table = tables.get(step.from);
    if (table === undefined) return;
    tables.delete(step.from);
    table.name = step.to;
    tables.set(step.to, table);
    // Foreign keys elsewhere follow the table to its new name.
    for (const other of tables.values()) {
      other.relations = other.relations.map((relation) =>
        relation.targetModel === step.from ? { ...relation, targetModel: step.to } : relation,
      );
    }
    return;
  }

  let table = tables.get(step.name);
  if (step.kind === 'create') {
    if (table !== undefined && step.ifNotExists) return;
    table = { name: step.name, source: step.source, columns: new Map(), indexes: [], relations: [] };
    tables.set(step.name, table);
  } else if (table === undefined) {
    if (unknownTables.has(step.name)) return;
    unknownTables.add(step.name);
    gaps.push({
      extractor: 'schema',
      kind: 'knex-table-not-created-here',
      message:
        `Migrations alter '${step.name}', which no earlier migration in ${path.posix.dirname(step.source.file)} ` +
        'creates. The table is defined somewhere docgen did not read, so it is not listed.',
      source: step.source,
    });
    return;
  }
  for (const op of step.ops) applyTableOp(op, table);
}

function applyTableOp(op: TableOp, table: MutableTable): void {
  const sameColumns = (fields: readonly string[], columns: readonly string[]): boolean =>
    fields.length === columns.length && fields.every((field, index) => field === columns[index]);

  switch (op.op) {
    case 'column': {
      const previous = table.columns.get(op.field.name);
      // `.alter()` restates type, nullability and default; keys are kept.
      const field: SchemaField =
        op.alter && previous !== undefined
          ? {
              ...op.field,
              ...(previous.isPrimaryKey === true ? { isPrimaryKey: true, nullable: false } : {}),
              ...(previous.isUnique === true ? { isUnique: true } : {}),
            }
          : op.field;
      table.columns.set(field.name, field);
      if (op.relation !== undefined) {
        const relation = op.relation;
        table.relations = [...table.relations.filter((existing) => existing.field !== relation.field), relation];
      }
      if (op.index !== undefined) table.indexes.push(op.index);
      return;
    }
    case 'primary':
      for (const name of op.columns) {
        const field = table.columns.get(name);
        if (field !== undefined) table.columns.set(name, { ...field, nullable: false, isPrimaryKey: true });
      }
      return;
    case 'index':
      table.indexes.push(op.index);
      return;
    case 'foreign': {
      const relation = op.relation;
      table.relations = [...table.relations.filter((existing) => existing.field !== relation.field), relation];
      return;
    }
    case 'dropColumns':
      for (const name of op.names) {
        table.columns.delete(name);
        table.relations = table.relations.filter((relation) => relation.field !== name);
        table.indexes = table.indexes.filter((index) => !index.fields.includes(name));
      }
      return;
    case 'renameColumn': {
      const field = table.columns.get(op.from);
      if (field === undefined) return;
      // Rebuilt so the renamed column keeps its position.
      const renamed = [...table.columns.entries()].map(
        ([name, value]): [string, SchemaField] => (name === op.from ? [op.to, { ...field, name: op.to }] : [name, value]),
      );
      table.columns.clear();
      for (const [name, value] of renamed) table.columns.set(name, value);
      table.relations = table.relations.map((relation) => renameRelationColumn(relation, op.from, op.to));
      table.indexes = table.indexes.map((index) => ({
        ...index,
        fields: index.fields.map((name) => (name === op.from ? op.to : name)),
      }));
      return;
    }
    case 'dropPrimary':
      for (const [name, field] of table.columns) {
        if (field.isPrimaryKey !== true) continue;
        const { isPrimaryKey: _dropped, ...rest } = field;
        table.columns.set(name, rest);
      }
      return;
    case 'dropIndex':
      table.indexes = table.indexes.filter(
        (index) => !(sameColumns(index.fields, op.columns) && (index.unique === true) === op.unique),
      );
      if (op.unique && op.columns.length === 1) {
        const field = table.columns.get(op.columns[0] as string);
        if (field?.isUnique === true) {
          const { isUnique: _dropped, ...rest } = field;
          table.columns.set(field.name, rest);
        }
      }
      return;
    case 'dropForeign':
      table.relations = table.relations.filter((relation) => !op.columns.includes(relation.field));
      return;
    case 'setNullable': {
      const field = table.columns.get(op.name);
      if (field !== undefined) table.columns.set(op.name, { ...field, nullable: op.nullable });
      return;
    }
  }
}

function toEntry(table: MutableTable): SchemaEntry {
  return {
    id: `schema:table:${table.name}`,
    source: table.source,
    extractionMethod: 'ast',
    certainty: 'high',
    name: table.name,
    kind: 'table',
    fields: [...table.columns.values()].sort((a, b) => compareStrings(a.name, b.name)),
    indexes: [...table.indexes].sort(
      (a, b) => compareStrings(a.name ?? '', b.name ?? '') || compareStrings(a.fields.join(','), b.fields.join(',')),
    ),
    ...relationsOf(table.relations),
  };
}
