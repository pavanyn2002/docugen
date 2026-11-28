import { phpMatching, phpString, splitPhpArgs } from '../php-source.js';
import type { PhpSource, PhpSpan } from '../php-source.js';
import type { TableState } from './laravel-blueprint.js';

/**
 * `if` / `elseif` / `else` around schema changes in a Laravel migration.
 *
 * Only one branch of a conditional runs, but a reader that scans every
 * `Schema::` call in order applies all of them. koel's
 * `promote_public_ids` migration rebuilds `albums` and `artists` one way on
 * SQLite and another way everywhere else; applying both dropped their `id`
 * and `artist_id` columns from the folded schema without a word. So one
 * branch is chosen, and the choice is always reported:
 *
 * - a guard on the schema itself (`Schema::hasTable('x')`,
 *   `Schema::hasColumn('t', 'c')`) is evaluated against the schema folded so
 *   far, which is the state a fresh `migrate` sees;
 * - a database-driver check keeps the generic branch: the final `else`, or the
 *   body of an `if (driver !== 'sqlite')` with no else;
 * - any other condition is unknowable, and no branch is applied.
 */

export interface PhpBranch extends PhpSpan {
  /** The condition's source text; undefined for the final `else`. */
  readonly condition?: string;
}

export interface PhpConditional {
  /** Offset of the opening `if`. */
  readonly at: number;
  /** Offset just past the last branch. */
  readonly end: number;
  readonly branches: readonly PhpBranch[];
}

export interface BranchChoice {
  /** Index into `branches`, or -1 when none is applied. */
  readonly selected: number;
  readonly reason: string;
}

/** Every conditional chain that starts inside `span`, nested ones included. */
export function findConditionals(source: PhpSource, span: PhpSpan): readonly PhpConditional[] {
  const conditionals: PhpConditional[] = [];
  const consumed = new Set<number>();
  const keyword = /(?<![\w$>:\\])if\s*\(/g;
  keyword.lastIndex = span.start;
  let match: RegExpExecArray | null;
  while ((match = keyword.exec(source.masked)) !== null && match.index < span.end) {
    if (consumed.has(match.index)) continue;
    const conditional = readConditional(source, match.index, consumed);
    if (conditional !== undefined) conditionals.push(conditional);
  }
  return conditionals;
}

/** The chain starting at the `if` at `at`, or undefined when it cannot be read. */
export function readConditional(source: PhpSource, at: number, consumed = new Set<number>()): PhpConditional | undefined {
  const { masked, code } = source;
  const branches: PhpBranch[] = [];
  let cursor = at;
  for (;;) {
    consumed.add(cursor);
    const open = masked.indexOf('(', cursor);
    const close = open === -1 ? -1 : phpMatching(masked, open);
    if (close === -1) return undefined;
    const body = readBody(masked, close + 1);
    if (body === undefined) return undefined;
    branches.push({ ...body.span, condition: code.slice(open + 1, close) });
    const rest = masked.slice(body.next, body.next + 40);
    const elseIf = /^\s*(?:else\s+if|elseif)\s*\(/.exec(rest);
    if (elseIf !== null) {
      cursor = body.next + elseIf[0].lastIndexOf('if');
      continue;
    }
    const otherwise = /^\s*else\b/.exec(rest);
    if (otherwise === null) return { at, end: body.next, branches };
    const last = readBody(masked, body.next + otherwise[0].length);
    if (last === undefined) return undefined;
    branches.push(last.span);
    return { at, end: last.next, branches };
  }
}

/** A braced block, or a single statement up to its semicolon. Alternative syntax (`if (): endif;`) is not read. */
function readBody(masked: string, from: number): { span: PhpSpan; next: number } | undefined {
  let start = from;
  while (start < masked.length && /\s/.test(masked[start] as string)) start += 1;
  if (masked[start] === '{') {
    const close = phpMatching(masked, start);
    return close === -1 ? undefined : { span: { start: start + 1, end: close }, next: close + 1 };
  }
  if (masked[start] === ':') return undefined;
  let depth = 0;
  for (let index = start; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ';' && depth === 0) return { span: { start, end: index + 1 }, next: index + 1 };
  }
  return undefined;
}

/** Decide which branch of a chain a fresh migration run takes. */
export function chooseBranch(conditional: PhpConditional, tables: ReadonlyMap<string, TableState>): BranchChoice {
  const guards = conditional.branches.map((branch) =>
    branch.condition === undefined ? undefined : evaluateGuard(branch.condition, tables),
  );
  if (conditional.branches.every((branch, index) => branch.condition === undefined || guards[index] !== undefined)) {
    return {
      selected: conditional.branches.findIndex((branch, index) => branch.condition === undefined || guards[index] === true),
      reason: 'its condition was evaluated against the schema folded from the earlier migrations',
    };
  }
  const conditions = conditional.branches.flatMap((branch) => (branch.condition === undefined ? [] : [branch.condition]));
  if (conditions.every(isDriverCheck)) {
    const otherwise = conditional.branches.findIndex((branch) => branch.condition === undefined);
    if (otherwise !== -1) {
      return { selected: otherwise, reason: 'it checks the database driver, and the final else branch is the generic one' };
    }
    if (conditions.length === 1 && isNegatedDriverCheck(conditions[0] as string)) {
      return { selected: 0, reason: 'it excludes a database driver, so its branch is the one every other driver runs' };
    }
    return { selected: -1, reason: 'it runs only on a specific database driver' };
  }
  return { selected: -1, reason: 'which branch runs cannot be known without running it' };
}

/** How a branch is named in a gap message. */
export function describeBranch(branch: PhpBranch): string {
  return branch.condition === undefined ? 'else' : `if (${compact(branch.condition)})`;
}

export function compact(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}

/** `Schema::hasTable('x')` or `Schema::hasColumn('t', 'c')`, optionally negated; undefined for anything else. */
function evaluateGuard(condition: string, tables: ReadonlyMap<string, TableState>): boolean | undefined {
  let text = condition.trim();
  let negated = false;
  while (text.startsWith('!')) {
    negated = !negated;
    text = text.slice(1).trim();
  }
  const call = /^Schema\s*::\s*(hasTable|hasColumn)\s*\(([\s\S]*)\)$/.exec(text);
  if (call === null) return undefined;
  const inner = call[2] as string;
  const args = splitPhpArgs(inner, { start: 0, end: inner.length }).map((span) => phpString(inner.slice(span.start, span.end)));
  let value: boolean;
  if (call[1] === 'hasTable') {
    if (args.length !== 1 || args[0] === undefined) return undefined;
    value = tables.has(args[0]);
  } else {
    const [tableName, column] = args;
    if (args.length !== 2 || tableName === undefined || column === undefined) return undefined;
    const table = tables.get(tableName);
    // A table this reader never saw created proves nothing about its columns.
    if (table === undefined) return undefined;
    value = table.fields.has(column);
  }
  return negated ? !value : value;
}

const DRIVER = /getDriverName\s*\(|config\s*\(\s*['"]database\.default['"]/;

function isDriverCheck(condition: string): boolean {
  return DRIVER.test(condition) && !/Schema\s*::|\$/.test(condition);
}

/** `DB::getDriverName() !== 'sqlite'` or `!in_array(DB::getDriverName(), [...])`. */
function isNegatedDriverCheck(condition: string): boolean {
  const operators = condition.match(/[!=]==?/g) ?? [];
  if (operators.length > 0) return operators.every((operator) => operator.startsWith('!'));
  return condition.trim().startsWith('!');
}
