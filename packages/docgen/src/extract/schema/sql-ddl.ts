import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaReference, SchemaRelation } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { compareStrings } from '../../util/sort.js';
import { parseSourceFile, ts, walk } from '../../util/ts-ast.js';
import { JS_TEST_SOURCE_GLOBS } from '../test-sources.js';

/**
 * SQL DDL in migration files.
 *
 * For projects whose schema lives in raw SQL (Supabase and similar), the
 * migrations are the schema. Statements are applied in filename order so a
 * later ALTER or DROP overrides an earlier CREATE, which is what the database
 * actually ends up with — reading only CREATE TABLE would document columns that
 * were removed three migrations ago.
 */
/**
 * Rollback halves of paired migrations (golang-migrate `.down.sql`, Postgrator
 * `.undo.sql`, Flyway undo `U1__x.sql`).
 *
 * They sort right after the migration they reverse, so replaying them dropped
 * every table as soon as it was created and the schema came out empty.
 */
const ROLLBACK_GLOBS: readonly string[] = Object.freeze([
  '**/*.down.sql',
  '**/*_down.sql',
  '**/down.sql',
  '**/*.undo.sql',
  '**/*.undo.*.sql',
  '**/*.rollback.sql',
  '**/U[0-9]*__*.sql',
  '**/down/**',
  '**/rollback/**',
  '**/rollbacks/**',
]);

export const sqlDdlProvider: SchemaProvider = {
  id: 'sql-ddl',
  name: 'SQL migrations',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/migrations/**/*.sql', '**/migration/**/*.sql', '**/db/**/*.sql', '**/sql/**/*.sql'], {
        cwd: context.root,
        ignore: [...context.exclude, ...ROLLBACK_GLOBS],
        onlyFiles: true,
      })
    )
      .map(toPosix)
      // Migrations are conventionally ordered by filename; that ordering is the
      // schema's history, so it must be respected.
      .sort();

    // Raw SQL in TypeScript and JavaScript migrations: Kysely's
    // `sql\`CREATE TABLE ...\`.execute(db)`, postgres.js and Slonik read the
    // same way. immich keeps its whole schema there; read only as .sql files,
    // it had no tables at all and no gap saying why.
    const codeMigrations = (
      await fg(['**/migrations/**/*.{ts,mts,cts,js,mjs,cjs}', '**/migration/**/*.{ts,mts,cts,js,mjs,cjs}'], {
        cwd: context.root,
        ignore: [...context.exclude, ...JS_TEST_SOURCE_GLOBS, '**/*.d.ts'],
        onlyFiles: true,
      })
    ).map(toPosix);

    if (files.length === 0 && codeMigrations.length === 0) return EMPTY_RESULT;

    const tables = new Map<string, MutableTable>();
    const gaps: Gap[] = [];

    // One history, in filename order across both kinds of file.
    for (const relative of [...files, ...codeMigrations].sort()) {
      const contents = await fs.readFile(path.join(context.root, relative), 'utf8');
      if (relative.endsWith('.sql')) {
        applyStatements(relative, contents, tables, gaps);
        continue;
      }
      if (!/\bsql(?:\s*`|\.(?:raw|unsafe)\s*\()/.test(contents) || !/\b(?:create|alter|drop)\s+table\b/i.test(contents)) continue;
      const { blocks, interpolated } = upMigrationSql(relative, contents);
      for (const block of blocks) {
        // Padded so the parser's line numbers are the file's.
        applyStatements(relative, `${'\n'.repeat(block.line - 1)}${block.text}`, tables, gaps);
      }
      if (interpolated > 0) {
        gaps.push({
          extractor: 'schema',
          kind: 'sql-migration-template-interpolated',
          message:
            `${interpolated} SQL template(s) in this migration build their text with \${...} substitutions, ` +
            'so the statements in them are not read.',
          source: { file: relative },
        });
      }
    }

    const entries: SchemaEntry[] = [...tables.values()]
      .map((table) => ({
        id: `schema:table:${table.name}`,
        source: table.source,
        extractionMethod: 'schema' as const,
        certainty: 'high' as const,
        name: table.name,
        kind: 'table' as const,
        fields: [...table.columns.values()],
        indexes: table.indexes,
        relations: table.relations,
        ...keysOf(table),
      }))
      .sort((a, b) =>compareStrings(a.name, b.name));

    return { entries, gaps };
  },
};

/**
 * The SQL of each `sql\`...\`` template in a migration's `up` step (or, in a
 * file with no `up`, everywhere but `down`), with the line it starts on.
 * Templates with substitutions are counted, not guessed at.
 */
export function upMigrationSql(
  file: string,
  contents: string,
): { blocks: readonly { text: string; line: number }[]; interpolated: number } {
  const source = parseSourceFile(file, contents);
  const functionName = (node: ts.Node): string | undefined => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.name?.getText(source);
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent)) {
      return node.parent.name.getText(source);
    }
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isPropertyAssignment(node.parent)) {
      return node.parent.name.getText(source);
    }
    return undefined;
  };
  let hasUp = false;
  walk(source, (node) => {
    if (functionName(node) === 'up') hasUp = true;
  });
  const blocks: { text: string; line: number }[] = [];
  let interpolated = 0;
  const visit = (node: ts.Node, inside: string | undefined): void => {
    const name = functionName(node);
    const scope = name === 'up' || name === 'down' ? name : inside;
    // `sql\`...\`` tagged templates, and `sql.raw(\`...\`)` / `sql.unsafe('...')` calls.
    let template: ts.TemplateLiteral | ts.StringLiteral | undefined;
    if (ts.isTaggedTemplateExpression(node) && /^sql(?:\.\w+)?$/.test(node.tag.getText(source))) template = node.template;
    if (ts.isCallExpression(node) && /^sql\.(?:raw|unsafe)$/.test(node.expression.getText(source))) {
      const first = node.arguments[0];
      if (first !== undefined && (ts.isTemplateLiteral(first) || ts.isStringLiteral(first))) template = first;
    }
    const wanted = hasUp ? scope === 'up' : scope !== 'down';
    if (template !== undefined && wanted) {
      const line = source.getLineAndCharacterOfPosition(template.getStart(source) + 1).line + 1;
      if (ts.isNoSubstitutionTemplateLiteral(template) || ts.isStringLiteral(template)) {
        blocks.push({ text: template.text, line });
      } else if (/\b(?:create|alter|drop)\s+table\b/i.test(template.getText(source))) {
        const expanded = expandLoopTemplate(template, source);
        if (expanded === undefined) interpolated += 1;
        else for (const text of expanded) blocks.push({ text, line });
      }
    }
    node.forEachChild((child) => visit(child, scope));
  };
  visit(source, undefined);
  return { blocks, interpolated };
}

/**
 * A template whose substitutions are all variables of an enclosing
 * `for (const x of LIST)` / `for (const { a, b } of LIST)` over an array
 * literal of strings or objects of strings, expanded once per element. immich
 * renames 35 tables this way in one migration; skipped, they kept the names
 * they were created with.
 */
function expandLoopTemplate(template: ts.TemplateExpression, source: ts.SourceFile): readonly string[] | undefined {
  let loop: ts.ForOfStatement | undefined;
  for (let current: ts.Node | undefined = template.parent; current !== undefined; current = current.parent) {
    if (ts.isForOfStatement(current)) {
      loop = current;
      break;
    }
  }
  if (loop === undefined || !ts.isVariableDeclarationList(loop.initializer)) return undefined;
  const declaration = loop.initializer.declarations[0];
  if (declaration === undefined) return undefined;

  let list: ts.Expression | undefined = loop.expression;
  if (ts.isIdentifier(list)) {
    const name = list.text;
    list = undefined;
    walk(source, (node) => {
      if (list === undefined && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
        list = node.initializer;
      }
    });
  }
  while (list !== undefined && (ts.isAsExpression(list) || ts.isSatisfiesExpression(list) || ts.isParenthesizedExpression(list))) {
    list = list.expression;
  }
  if (list === undefined || !ts.isArrayLiteralExpression(list) || list.elements.length > 1000) return undefined;

  const bindingsOf = (element: ts.Expression): Map<string, string> | undefined => {
    const values = new Map<string, string>();
    if (ts.isIdentifier(declaration.name)) {
      if (!ts.isStringLiteralLike(element)) return undefined;
      values.set(declaration.name.text, element.text);
      return values;
    }
    if (!ts.isObjectBindingPattern(declaration.name) || !ts.isObjectLiteralExpression(element)) return undefined;
    for (const binding of declaration.name.elements) {
      if (!ts.isIdentifier(binding.name)) return undefined;
      const key = binding.propertyName?.getText(source) ?? binding.name.text;
      const property = element.properties.find(
        (candidate) => ts.isPropertyAssignment(candidate) && candidate.name.getText(source).replace(/['"]/g, '') === key,
      );
      if (property === undefined || !ts.isPropertyAssignment(property) || !ts.isStringLiteralLike(property.initializer)) return undefined;
      values.set(binding.name.text, property.initializer.text);
    }
    return values;
  };

  const texts: string[] = [];
  for (const element of list.elements) {
    const values = bindingsOf(element);
    if (values === undefined) return undefined;
    let text = template.head.text;
    for (const span of template.templateSpans) {
      if (!ts.isIdentifier(span.expression)) return undefined;
      const value = values.get(span.expression.text);
      if (value === undefined) return undefined;
      text += value + span.literal.text;
    }
    texts.push(text);
  }
  return texts;
}

interface MutableTable {
  name: string;
  source: { file: string; line: number };
  columns: Map<string, SchemaField>;
  indexes: SchemaIndex[];
  relations: SchemaRelation[];
  /** Every foreign key with all its columns, wherever the migrations declare it. */
  keys: SqlKey[];
  /** Unique and primary keys added by ALTER TABLE. */
  uniqueKeys: { readonly name?: string; readonly columns: readonly string[]; readonly primary: boolean }[];
  /** Columns whose NOT NULL a later ALTER TABLE set or dropped, which `columns` does not show. */
  notNull: Map<string, boolean>;
}

interface SqlKey {
  readonly field: string;
  readonly target: string;
  readonly columns: readonly string[];
  readonly targetColumns: readonly string[];
  readonly name?: string;
  readonly source: { readonly file: string; readonly line: number };
}

/**
 * The entry's `references` and `uniqueKeys`.
 *
 * `relations` keeps one row per key as written in CREATE TABLE, named after
 * its first column. A key can have several columns, and a dump adds its keys
 * with ALTER TABLE at the end of the file; both are complete only here.
 */
function keysOf(table: MutableTable): Pick<SchemaEntry, 'references' | 'uniqueKeys'> {
  const primary = new Set(table.uniqueKeys.filter((key) => key.primary).flatMap((key) => key.columns));
  const notNull = (column: string): boolean | undefined => {
    if (primary.has(column)) return true;
    return table.notNull.get(column) ?? (table.columns.get(column)?.nullable === undefined ? undefined : table.columns.get(column)?.nullable === false);
  };
  const references = table.keys
    .filter((key) => key.columns.every((column) => table.columns.has(column)))
    .map((key): SchemaReference => {
      const changed = key.columns.some((column) => primary.has(column) || table.notNull.has(column));
      return {
        field: key.field,
        target: key.target,
        kind: 'foreign-key',
        columns: key.columns,
        ...(key.targetColumns.length === 0 ? {} : { targetColumns: key.targetColumns }),
        ...(changed ? { nullable: !key.columns.every((column) => notNull(column) === true) } : {}),
        ...(key.name === undefined ? {} : { constraint: key.name }),
        source: key.source,
      };
    });
  return {
    ...(references.length === 0 ? {} : { references }),
    ...(table.uniqueKeys.length === 0 ? {} : { uniqueKeys: table.uniqueKeys.map((key) => key.columns) }),
  };
}

/** `[CONSTRAINT name] FOREIGN KEY (a, b) REFERENCES t (x, y)`, as a whole key. */
function readForeignKey(text: string, source: SqlKey['source']): SqlKey | undefined {
  const constraint = text.replace(CONSTRAINT_NAME, '');
  const foreign = FOREIGN_KEY.exec(constraint);
  if (foreign === null) return undefined;
  const list = (written: string | undefined): readonly string[] =>
    (written ?? '').split(',').map((part) => normaliseIdentifier(part)).filter((part) => part !== '');
  const columns = list(foreign[1]);
  if (columns.length === 0) return undefined;
  const rest = constraint.slice(foreign.index + foreign[0].length);
  const name = constraintName(text);
  return {
    field: columns[0] as string,
    target: normaliseIdentifier(foreign[2] as string),
    columns,
    targetColumns: list(/^\s*\(([^)]*)\)/.exec(rest)?.[1]),
    ...(name === undefined ? {} : { name }),
    source,
  };
}

/** `author_id int REFERENCES users (id)`, on the column itself. */
function inlineForeignKey(text: string, column: string, source: SqlKey['source']): SqlKey | undefined {
  const references = INLINE_REFERENCES.exec(text);
  if (references === null) return undefined;
  const referenced = /^\s*\(\s*([^),]+?)\s*\)/.exec(text.slice(references.index + references[0].length))?.[1];
  return {
    field: column,
    target: normaliseIdentifier(references[1] as string),
    columns: [column],
    targetColumns: referenced === undefined ? [] : [normaliseIdentifier(referenced)],
    source,
  };
}

function constraintName(text: string): string | undefined {
  const name = /^constraint\s+("[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)\s/i.exec(text)?.[1];
  return name === undefined ? undefined : normaliseIdentifier(name);
}

/** Split SQL into statements, respecting quotes, comments, and dollar-quoted bodies. */
export function splitStatements(sql: string): readonly { text: string; line: number }[] {
  const statements: { text: string; line: number }[] = [];
  let buffer = '';
  let line = 1;
  let startLine = 1;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag: string | undefined;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index] as string;
    const next = sql[index + 1];

    if (char === '\n') {
      line += 1;
      inLineComment = false;
    }

    if (inLineComment) continue;
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    // Inside a $$...$$ body, semicolons are not statement terminators. The
    // text is still kept: dropping it would leave an empty statement that
    // vanishes from the output entirely.
    if (dollarTag !== undefined) {
      if (sql.startsWith(dollarTag, index)) {
        buffer += dollarTag;
        index += dollarTag.length - 1;
        dollarTag = undefined;
      } else {
        buffer += char;
      }
      continue;
    }

    if (!inSingle && !inDouble) {
      if (char === '-' && next === '-') {
        inLineComment = true;
        continue;
      }
      if (char === '/' && next === '*') {
        inBlockComment = true;
        index += 1;
        continue;
      }
      const dollar = /^\$[A-Za-z_]*\$/.exec(sql.slice(index));
      if (dollar !== null) {
        dollarTag = dollar[0];
        if (buffer.length === 0) startLine = line;
        buffer += dollarTag;
        index += dollarTag.length - 1;
        continue;
      }
    }

    if (char === "'" && !inDouble) inSingle = !inSingle;
    else if (char === '"' && !inSingle) inDouble = !inDouble;

    if (char === ';' && !inSingle && !inDouble) {
      if (buffer.trim().length > 0) statements.push({ text: buffer.trim(), line: startLine });
      buffer = '';
      startLine = line;
      continue;
    }

    if (buffer.length === 0) {
      if (/\s/.test(char)) continue;
      startLine = line;
    }
    buffer += char;
  }

  if (buffer.trim().length > 0) statements.push({ text: buffer.trim(), line: startLine });
  return statements;
}

const CREATE_TABLE = /^create\s+table\s+(?:if\s+not\s+exists\s+)?([^\s(]+)\s*\(([\s\S]*)\)[^)]*$/i;
/** `ALTER TABLE [IF EXISTS] [ONLY] name <one or more comma-separated actions>`. */
const ALTER_TABLE = /^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([^\s]+)\s+([\s\S]+)$/i;
const ADD_COLUMN = /^add\s+(?:column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]+)$/i;
/** `ADD` followed by something that is not a column. */
const ADD_NON_COLUMN = /^add\s+(?:constraint|primary\s+key|foreign\s+key|unique|check|index|key|fulltext|spatial|exclude|generated|partition)\b/i;
const DROP_COLUMN = /^drop\s+(?:column\s+)?(?:if\s+exists\s+)?([^\s,;]+)/i;
const DROP_NON_COLUMN = /^drop\s+(?:constraint|primary\s+key|foreign\s+key|index|key|default|not\s+null|identity|expression|partition)\b/i;
const RENAME_COLUMN = /^rename\s+(?:column\s+)?([^\s]+)\s+to\s+([^\s,;]+)/i;
const RENAME_TABLE = /^rename\s+to\s+([^\s,;]+)/i;

/**
 * Apply every action of one ALTER TABLE.
 *
 * A single statement routinely carries several: `ADD COLUMN a int, ADD COLUMN
 * b text`. Reading only the first, or none when the keyword order differed,
 * left real columns out of the schema, and a comparison against an ORM model
 * then reported them as missing from the migrations.
 */
function applyAlter(
  tables: Map<string, MutableTable>,
  tableName: string,
  actions: string,
  source: { readonly file: string; readonly line: number },
): void {
  const table = tables.get(tableName);
  if (table === undefined) return;

  for (const raw of splitTopLevel(actions)) {
    const action = raw.trim();
    if (action === '') continue;

    if (alterKey(table, action, source)) continue;

    const renamedTable = RENAME_TABLE.exec(action);
    if (renamedTable !== null) {
      const next = normaliseIdentifier(renamedTable[1] as string);
      tables.delete(tableName);
      table.name = next;
      tables.set(next, table);
      continue;
    }

    const renamed = RENAME_COLUMN.exec(action);
    if (renamed !== null) {
      const from = normaliseIdentifier(renamed[1] as string);
      const to = normaliseIdentifier(renamed[2] as string);
      const column = table.columns.get(from);
      if (column !== undefined) {
        table.columns.delete(from);
        table.columns.set(to, { ...column, name: to });
        const rename = (names: readonly string[]): string[] => names.map((name) => (name === from ? to : name));
        table.keys = table.keys.map((key) => ({ ...key, columns: rename(key.columns) }));
        table.uniqueKeys = table.uniqueKeys.map((key) => ({ ...key, columns: rename(key.columns) }));
        const notNull = table.notNull.get(from);
        table.notNull.delete(from);
        if (notNull !== undefined) table.notNull.set(to, notNull);
      }
      continue;
    }

    if (!ADD_NON_COLUMN.test(action)) {
      const added = ADD_COLUMN.exec(action);
      if (added !== null) {
        const column = parseColumn(added[1] as string);
        if (column !== undefined) {
          table.columns.set(column.name, column);
          const key = inlineForeignKey(added[1] as string, column.name, source);
          if (key !== undefined) table.keys.push(key);
        }
        continue;
      }
    }

    if (!DROP_NON_COLUMN.test(action)) {
      const dropped = DROP_COLUMN.exec(action);
      if (dropped !== null) table.columns.delete(normaliseIdentifier(dropped[1] as string));
    }
  }
}

const ADD_CONSTRAINT = /^add\s+(constraint\s+\S+\s+)?(foreign\s+key|primary\s+key|unique)\b/i;
const DROP_CONSTRAINT = /^drop\s+(?:constraint|foreign\s+key)\s+(?:if\s+exists\s+)?([^\s,;]+)/i;
const ALTER_NOT_NULL = /^alter\s+(?:column\s+)?("[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s]+)\s+(set|drop)\s+not\s+null\b/i;

/** An action that changes keys or nullability. True when it needs no further reading. */
function alterKey(table: MutableTable, action: string, source: SqlKey['source']): boolean {
  const added = ADD_CONSTRAINT.exec(action);
  if (added !== null) {
    const text = action.replace(/^add\s+/i, '');
    const kind = (added[2] as string).toLowerCase();
    if (kind.startsWith('foreign')) {
      const key = readForeignKey(text, source);
      if (key !== undefined) table.keys.push(key);
      return true;
    }
    const columns = indexColumns(text.replace(CONSTRAINT_NAME, ''));
    const name = constraintName(text);
    if (columns.length > 0) table.uniqueKeys.push({ ...(name === undefined ? {} : { name }), columns, primary: kind.startsWith('primary') });
    return true;
  }
  if (/^drop\s+primary\s+key\b/i.test(action)) {
    table.uniqueKeys = table.uniqueKeys.filter((key) => !key.primary);
    return true;
  }
  const dropped = DROP_CONSTRAINT.exec(action);
  if (dropped !== null) {
    const name = normaliseIdentifier(dropped[1] as string);
    table.keys = table.keys.filter((key) => key.name !== name);
    table.uniqueKeys = table.uniqueKeys.filter((key) => key.name !== name);
    return true;
  }
  const nullability = ALTER_NOT_NULL.exec(action);
  if (nullability !== null) {
    table.notNull.set(normaliseIdentifier(nullability[1] as string), (nullability[2] as string).toLowerCase() === 'set');
    return true;
  }
  return false;
}
const DROP_TABLE = /^drop\s+table\s+(?:if\s+exists\s+)?([^\s;]+)/i;
const CREATE_INDEX = /^create\s+(unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?([^\s]+)\s+on\s+([^\s(]+)\s*\(([^)]*)\)/i;

function applyStatements(
  file: string,
  contents: string,
  tables: Map<string, MutableTable>,
  gaps: Gap[],
): void {
  for (const statement of splitStatements(contents)) {
    const text = statement.text;

    const created = CREATE_TABLE.exec(text);
    if (created !== null) {
      const name = normaliseIdentifier(created[1] as string);
      const table: MutableTable = tables.get(name) ?? {
        name,
        source: { file, line: statement.line },
        columns: new Map(),
        indexes: [],
        relations: [],
        keys: [],
        uniqueKeys: [],
        notNull: new Map(),
      };
      parseTableBody(created[2] as string, table, file, statement.line, gaps);
      tables.set(name, table);
      continue;
    }

    const dropped = DROP_TABLE.exec(text);
    if (dropped !== null) {
      tables.delete(normaliseIdentifier(dropped[1] as string));
      continue;
    }

    const altered = ALTER_TABLE.exec(text);
    if (altered !== null) {
      applyAlter(tables, normaliseIdentifier(altered[1] as string), altered[2] as string, { file, line: statement.line });
      continue;
    }

    const indexed = CREATE_INDEX.exec(text);
    if (indexed !== null) {
      const table = tables.get(normaliseIdentifier(indexed[3] as string));
      if (table !== undefined) {
        table.indexes.push({
          name: normaliseIdentifier(indexed[2] as string),
          fields: (indexed[4] as string)
            .split(',')
            .map((part) => normaliseIdentifier(part.trim().split(/\s+/)[0] ?? ''))
            .filter((part) => part.length > 0),
          ...(indexed[1] === undefined ? {} : { unique: true }),
          ...(/^\s*(?:include\s*\([^)]*\)\s*)?where\b/i.test(text.slice(indexed.index + indexed[0].length)) ? { partial: true } : {}),
        });
      }
    }
  }
}

/** Split a CREATE TABLE body on commas that are not inside parentheses. */
export function splitTopLevel(body: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let buffer = '';
  let inSingle = false;

  for (const char of body) {
    if (char === "'") inSingle = !inSingle;
    if (!inSingle) {
      if (char === '(') depth += 1;
      else if (char === ')') depth -= 1;
      else if (char === ',' && depth === 0) {
        parts.push(buffer.trim());
        buffer = '';
        continue;
      }
    }
    buffer += char;
  }
  if (buffer.trim().length > 0) parts.push(buffer.trim());
  return parts;
}

const TABLE_CONSTRAINT = /^(constraint\s+|primary\s+key|foreign\s+key|unique\s*\(|check\s*\(|exclude\s+)/i;
const FOREIGN_KEY = /foreign\s+key\s*\(([^)]*)\)\s*references\s+([^\s(]+)/i;
const INLINE_REFERENCES = /references\s+([^\s(]+)/i;
/** `CONSTRAINT name` prefix, so a named PRIMARY KEY / UNIQUE is read like an anonymous one. */
const CONSTRAINT_NAME = /^constraint\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[^\s(]+)\s+/i;
/**
 * MySQL's in-table index forms: `INDEX ix (a)`, `KEY ix (a) USING BTREE`,
 * `UNIQUE KEY uk (a)`, `UNIQUE INDEX uk(a)`, `FULLTEXT KEY ft (body)`,
 * `SPATIAL INDEX sp (geo)`. Navicat dumps such as macrozheng/mall write every
 * index this way; without this they were read as columns named `INDEX`/`KEY`.
 * The first list element must not be a digit so a Postgres column that happens
 * to be called `key` (`key varchar(255)`) is still read as a column.
 */
const TABLE_INDEX =
  /^(?:(unique|fulltext|spatial)\s+)?(?:index|key)\b\s*((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)\s*)?(?:using\s+\w+\s*)?\(\s*(?![\d)])/i;

/**
 * Read the column list of an index or key: `(\`name\`(10) ASC, b DESC)` gives
 * `name`, `b`. MySQL prefix lengths and sort directions are not part of the
 * column name.
 */
function indexColumns(part: string): readonly string[] {
  const open = part.indexOf('(');
  if (open < 0) return [];
  let depth = 0;
  let close = open;
  for (; close < part.length; close += 1) {
    if (part[close] === '(') depth += 1;
    else if (part[close] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return splitTopLevel(part.slice(open + 1, close))
    .map((raw) => normaliseIdentifier(raw.replace(/\(.*$/s, '').trim().split(/\s+/)[0] ?? ''))
    .filter((name) => name.length > 0);
}

function parseTableBody(
  body: string,
  table: MutableTable,
  file: string,
  line: number,
  gaps: Gap[],
): void {
  for (const part of splitTopLevel(body)) {
    if (part.length === 0) continue;

    const index = TABLE_INDEX.exec(part);
    if (index !== null) {
      const fields = indexColumns(part);
      if (fields.length > 0) {
        const name = index[2]?.trim();
        table.indexes.push({
          ...(name === undefined || name.length === 0 ? {} : { name: normaliseIdentifier(name) }),
          fields,
          ...(index[1]?.toLowerCase() === 'unique' ? { unique: true } : {}),
        });
        continue;
      }
    }

    if (TABLE_CONSTRAINT.test(part)) {
      const constraint = part.replace(CONSTRAINT_NAME, '');
      const foreign = FOREIGN_KEY.exec(constraint);
      if (foreign !== null) {
        table.relations.push({
          field: normaliseIdentifier((foreign[1] as string).split(',')[0]?.trim() ?? ''),
          targetModel: normaliseIdentifier(foreign[2] as string),
          cardinality: 'many-to-one',
        });
        const key = readForeignKey(part, { file, line });
        if (key !== undefined) table.keys.push(key);
        continue;
      }
      // `PRIMARY KEY (\`id\`) USING BTREE` (MySQL) and `CONSTRAINT pk PRIMARY
      // KEY (id)` both name the key columns in the first parenthesised list.
      if (/^primary\s+key\b/i.test(constraint)) {
        for (const key of indexColumns(constraint)) {
          const existing = table.columns.get(key);
          if (existing !== undefined) table.columns.set(key, { ...existing, isPrimaryKey: true, nullable: false });
        }
        continue;
      }
      if (/^unique\b/i.test(constraint)) {
        const fields = indexColumns(constraint);
        if (fields.length > 0) table.indexes.push({ fields, unique: true });
      }
      continue;
    }

    const column = parseColumn(part);
    if (column === undefined) {
      gaps.push({
        extractor: 'schema',
        kind: 'sql-column-unreadable',
        message: `A column definition in '${table.name}' could not be parsed: ${part.slice(0, 60)}`,
        source: { file, line },
      });
      continue;
    }
    table.columns.set(column.name, column);

    const references = INLINE_REFERENCES.exec(part);
    if (references !== null) {
      table.relations.push({
        field: column.name,
        targetModel: normaliseIdentifier(references[1] as string),
        cardinality: 'many-to-one',
      });
      const key = inlineForeignKey(part, column.name, { file, line });
      if (key !== undefined) table.keys.push(key);
    }
  }
}

/**
 * A column name in any dialect's quoting: `"name"` (standard/Postgres),
 * `` `name` `` (MySQL), `[name]` (SQL Server) or bare. Only double quotes were
 * accepted, so every column of a MySQL dump (macrozheng/mall: 669 columns over
 * 76 tables) was reported unreadable.
 */
const COLUMN_NAME = /^("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+(.+)$/s;

export function parseColumn(definition: string): SchemaField | undefined {
  const match = COLUMN_NAME.exec(definition.trim());
  if (match === null) return undefined;

  const name = (match[1] as string).replace(/^["`[]|["`\]]$/g, '');
  const rest = match[2] as string;
  const type = extractColumnType(rest);

  // Constraint keywords are looked for outside string literals: a MySQL
  // `COMMENT 'unique order number'` does not make the column unique.
  const clauses = rest.replace(/'(?:[^']|'')*'/g, "''");
  const notNull = /\bnot\s+null\b/i.test(clauses);
  const isPrimaryKey = /\bprimary\s+key\b/i.test(clauses);
  const isUnique = /\bunique\b/i.test(clauses);
  const defaultValue = /\bdefault\s+((?:'[^']*')|(?:[^\s,]+(?:\([^)]*\))?))/i.exec(rest)?.[1];

  return {
    name,
    type,
    nullable: !notNull && !isPrimaryKey,
    ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
    ...(isUnique ? { isUnique: true } : {}),
    ...(defaultValue === undefined ? {} : { defaultValue }),
  };
}

/** Words that end a type and begin a constraint clause. */
const TYPE_STOP_WORDS = new Set([
  'not',
  'null',
  'primary',
  'key',
  'unique',
  'default',
  'references',
  'check',
  'constraint',
  'generated',
  'collate',
  // MySQL column options. Without these a mall column read as
  // `varchar(500) CHARACTER SET utf8 COLLATE utf8_general_ci`. `character`
  // alone is not a stop word because `character varying` is a type; it stops
  // the type only when followed by `set` (see extractColumnType).
  'charset',
  'comment',
  'auto_increment',
]);

/**
 * Read a column's type from the text following its name.
 *
 * SQL types can be several words (`double precision`, `timestamp with time
 * zone`) and can carry parameters (`numeric(10,2)`) or an array suffix, so the
 * type runs until a constraint keyword appears. Matching greedily on "words and
 * spaces" instead swallowed `not null default` into the type.
 */
export function extractColumnType(rest: string): string {
  const tokens: string[] = [];
  let index = 0;

  while (index < rest.length) {
    while (index < rest.length && /\s/.test(rest[index] as string)) index += 1;
    if (index >= rest.length) break;

    const wordStart = index;
    while (index < rest.length && /[A-Za-z0-9_]/.test(rest[index] as string)) index += 1;
    let token = rest.slice(wordStart, index);
    if (token.length === 0) break;
    if (TYPE_STOP_WORDS.has(token.toLowerCase())) break;
    if (token.toLowerCase() === 'character' && /^\s+set\b/i.test(rest.slice(index))) break;

    if (rest[index] === '(') {
      const parenStart = index;
      let depth = 0;
      while (index < rest.length) {
        const char = rest[index] as string;
        if (char === '(') depth += 1;
        else if (char === ')') {
          depth -= 1;
          if (depth === 0) {
            index += 1;
            break;
          }
        }
        index += 1;
      }
      token += rest.slice(parenStart, index);
    }

    while (rest.slice(index, index + 2) === '[]') {
      token += '[]';
      index += 2;
    }

    tokens.push(token);
  }

  return tokens.join(' ');
}

/** Strip quoting and any schema qualifier: `public."Orders"` -> `Orders`. */
function normaliseIdentifier(raw: string): string {
  const last = raw.trim().split('.').pop() ?? raw;
  return last.replace(/^["`[]|["`\]]$/g, '');
}
