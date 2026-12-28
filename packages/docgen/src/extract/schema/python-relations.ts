import type { KeyedRelation } from './types.js';

/**
 * What a `relationship()` call and a `__table_args__` tuple say about foreign
 * keys, read from their argument text.
 *
 * The arguments name attributes, classes and tables that are usually declared
 * in other files, so names are returned as written; python-models.ts resolves
 * them once every class has been read.
 */

/** `Order.created_by_id`, `created_by_id` or `orders.c.created_by_id`, as named in the source. */
export interface NameRef {
  readonly owner?: string;
  readonly name: string;
}

/** The parts of a `relationship()` that need other classes to resolve. */
export interface RelationshipLinks {
  readonly foreignKeys: readonly NameRef[];
  readonly primaryJoin: readonly NameRef[];
  /** The `secondary=` / `link_model=` value: a variable, a class or a table name. */
  readonly secondary?: string;
}

/**
 * Split call arguments on their top-level commas, up to the parenthesis that
 * closes the call when the text runs past it.
 */
export function splitArguments(text: string): readonly string[] {
  return scanArguments(text, 0).args;
}

function scanArguments(text: string, from: number): { readonly args: readonly string[]; readonly end: number } {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = from;
  let index = from;
  for (; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote !== undefined) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) break;
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start, index).trim());
  return { args: parts.filter((part) => part.length > 0), end: index };
}

export function keywordArgument(args: readonly string[], name: string): string | undefined {
  for (const arg of args) {
    const match = /^([A-Za-z_]\w*)\s*=(?!=)\s*/.exec(arg);
    if (match?.[1] === name) return arg.slice(match[0].length).trim();
  }
  return undefined;
}

/** The text of a plain string literal; undefined for anything else, f-strings included. */
export function stringLiteral(text: string | undefined): string | undefined {
  return text === undefined ? undefined : /^(["'])([^"'\\]*)\1$/.exec(text)?.[2];
}

/** Names that appear in join expressions without being columns. */
const NOT_NAMES: ReadonlySet<string> = new Set(['lambda', 'and_', 'or_', 'not_', 'foreign', 'remote', 'True', 'False', 'None', 'and', 'or', 'not', 'is']);

function nameRefs(text: string | undefined): readonly NameRef[] {
  if (text === undefined) return [];
  const refs = new Map<string, NameRef>();
  for (const [dotted] of text.matchAll(/[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g)) {
    const segments = dotted.split('.').filter((segment) => segment !== 'c');
    const name = segments.pop() as string;
    if (NOT_NAMES.has(name)) continue;
    const owner = segments.pop();
    refs.set(`${owner ?? ''}.${name}`, { ...(owner === undefined ? {} : { owner }), name });
  }
  return [...refs.values()];
}

/** The arguments of a `relationship()`, or of SQLModel's `Relationship()` with its passed-on keywords. */
export function readRelationshipArguments(text: string): {
  readonly key: Pick<NonNullable<KeyedRelation['key']>, 'inverse' | 'impliedInverse' | 'keySide'>;
  readonly uselist?: boolean;
  readonly links: RelationshipLinks;
} {
  const own = splitArguments(text);
  const passed = keywordArgument(own, 'sa_relationship_kwargs');
  // `{"foreign_keys": "Order.created_by"}` and `dict(foreign_keys=...)` both hold keywords.
  const inner = passed === undefined ? [] : splitArguments(passed.replace(/^(?:dict\s*\(|\{)/, ''))
    .map((part) => part.replace(/^["']([A-Za-z_]\w*)["']\s*:\s*/, '$1='));
  const args = [...own, ...inner];

  const inverse = stringLiteral(keywordArgument(args, 'back_populates'));
  const backref = keywordArgument(args, 'backref');
  const implied = stringLiteral(backref) ?? /^(?:[A-Za-z_]\w*\.)*backref\s*\(\s*["']([A-Za-z_]\w*)["']/.exec(backref ?? '')?.[1];
  const uselist = keywordArgument(args, 'uselist');
  const secondary = keywordArgument(args, 'secondary') ?? keywordArgument(args, 'link_model');
  return {
    key: {
      ...(inverse === undefined ? {} : { inverse }),
      ...(implied === undefined ? {} : { impliedInverse: implied }),
      // `remote_side` marks the far end of a self-reference, so the key is on this one.
      ...(keywordArgument(args, 'remote_side') === undefined ? {} : { keySide: 'source' as const }),
    },
    ...(uselist === 'False' ? { uselist: false } : uselist === 'True' ? { uselist: true } : {}),
    links: {
      foreignKeys: nameRefs(keywordArgument(args, 'foreign_keys')),
      primaryJoin: nameRefs(keywordArgument(args, 'primaryjoin')),
      ...(secondary === undefined ? {} : { secondary: secondary.replace(/^lambda\s*:\s*/, '') }),
    },
  };
}

/** `users.id`, `auth.users.id` → the table and the column. */
export function foreignKeyTarget(text: string): { readonly table: string; readonly column?: string } | undefined {
  const segments = text.split('.').filter((segment) => segment.length > 0 && segment !== 'c');
  const column = segments.length > 1 ? segments.pop() : undefined;
  const table = segments.pop();
  return table === undefined ? undefined : { table, ...(column === undefined ? {} : { column }) };
}

export interface TableConstraints {
  readonly foreignKeys: readonly {
    readonly columns: readonly string[];
    readonly table: string;
    readonly targetColumns: readonly string[];
    readonly name?: string;
  }[];
  readonly uniqueKeys: readonly (readonly string[])[];
  readonly primaryKey: readonly string[];
}

const CONSTRAINT = /\b(ForeignKeyConstraint|UniqueConstraint|PrimaryKeyConstraint|Index)\s*\(/g;

/** The keys declared in `__table_args__`, or among the arguments of a Core `Table(...)`. */
export function readTableConstraints(text: string): TableConstraints {
  const foreignKeys: TableConstraints['foreignKeys'][number][] = [];
  const uniqueKeys: (readonly string[])[] = [];
  let primaryKey: readonly string[] = [];
  /** A column given as a string, or as the attribute itself. */
  const columnsOf = (parts: readonly string[]): readonly string[] | undefined => {
    const names = parts.map((part) => stringLiteral(part) ?? /^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)$/.exec(part)?.[1]);
    return names.every((name) => name !== undefined) && names.length > 0 ? (names as string[]) : undefined;
  };
  const listOf = (part: string | undefined): readonly string[] =>
    part === undefined || !/^[[(]/.test(part) ? [] : splitArguments(part.slice(1));

  let read = 0;
  for (const match of text.matchAll(CONSTRAINT)) {
    // Constraints do not nest, and rereading an unclosed one from every point inside it is quadratic.
    if (match.index < read) continue;
    const { args, end } = scanArguments(text, match.index + match[0].length);
    read = end;
    const positional = args.filter((arg) => !/^[A-Za-z_]\w*\s*=(?!=)/.test(arg));
    if (match[1] === 'ForeignKeyConstraint') {
      const columns = columnsOf(listOf(positional[0] ?? keywordArgument(args, 'columns')));
      const targets = listOf(positional[1] ?? keywordArgument(args, 'refcolumns')).map((part) =>
        foreignKeyTarget(stringLiteral(part) ?? part),
      );
      const table = targets[0]?.table;
      if (columns === undefined || table === undefined || targets.length !== columns.length || targets.some((target) => target?.table !== table)) continue;
      const targetColumns = targets.flatMap((target) => (target?.column === undefined ? [] : [target.column]));
      const name = stringLiteral(keywordArgument(args, 'name'));
      foreignKeys.push({ columns, table, targetColumns, ...(name === undefined ? {} : { name }) });
      continue;
    }
    // An index is named by its first argument, and only counts when unique over every row.
    const index = match[1] === 'Index';
    if (index && (keywordArgument(args, 'unique') !== 'True' || args.some((arg) => /^\w+_where\s*=/.test(arg)))) continue;
    const columns = columnsOf(index ? positional.slice(1) : positional);
    if (columns === undefined) continue;
    if (match[1] === 'PrimaryKeyConstraint') primaryKey = columns;
    uniqueKeys.push(columns);
  }
  return { foreignKeys, uniqueKeys, primaryKey };
}
