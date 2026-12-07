import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, namedChildren } from '../../parse/tree-sitter.js';
import { argumentsOf, staticCallChain, stringOf, evaluate } from '../php-tree.js';
import type { PhpEvalContext } from '../php-tree.js';
import type { TableState } from './laravel-blueprint.js';

/**
 * `if` / `elseif` / `else` around schema changes in a Laravel migration.
 *
 * Only one branch of a conditional runs, but a reader that applies every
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
 *
 * Conditionals are read from the PHP syntax tree, so they hold nodes: they are
 * valid only inside the `withTree` callback that read the file.
 */

export interface PhpBranch {
  /** The condition's expression; undefined for the final `else`. */
  readonly condition?: SyntaxNode;
  /** The branch body: a block, a single statement, or an alternative-syntax block. */
  readonly body: SyntaxNode;
}

export interface PhpConditional {
  /** The `if_statement`, for the line a report points at. */
  readonly node: SyntaxNode;
  readonly branches: readonly PhpBranch[];
}

export interface BranchChoice {
  /** Index into `branches`, or -1 when none is applied. */
  readonly selected: number;
  readonly reason: string;
}

/**
 * The chain of an `if_statement`: its body, each `elseif` (also spelled
 * `else if`), and the final `else`.
 */
export function readConditional(node: SyntaxNode): PhpConditional | undefined {
  const branches: PhpBranch[] = [];
  let current: SyntaxNode | undefined = node;
  while (current !== undefined) {
    const condition = innerCondition(field(current, 'condition'));
    const body = field(current, 'body');
    if (condition === undefined || body === undefined) return undefined;
    branches.push({ condition, body });
    let next: SyntaxNode | undefined;
    for (const alternative of namedChildren(current).filter((child) => child.type === 'else_if_clause' || child.type === 'else_clause')) {
      const altBody = field(alternative, 'body');
      if (altBody === undefined) return undefined;
      if (alternative.type === 'else_if_clause') {
        const altCondition = innerCondition(field(alternative, 'condition'));
        if (altCondition === undefined) return undefined;
        branches.push({ condition: altCondition, body: altBody });
      } else if (altBody.type === 'if_statement') {
        // `else if (...)`: the same chain, written in two words.
        next = altBody;
      } else {
        branches.push({ body: altBody });
      }
    }
    current = next;
  }
  return { node, branches };
}

function innerCondition(node: SyntaxNode | undefined): SyntaxNode | undefined {
  if (node === undefined) return undefined;
  return node.type === 'parenthesized_expression' ? (namedChildren(node)[0] ?? undefined) : node;
}

/** Decide which branch of a chain a fresh migration run takes. */
export function chooseBranch(
  conditional: PhpConditional,
  tables: ReadonlyMap<string, TableState>,
  context: PhpEvalContext,
): BranchChoice {
  const guards = conditional.branches.map((branch) =>
    branch.condition === undefined ? undefined : evaluateGuard(branch.condition, tables, context),
  );
  if (conditional.branches.every((branch, index) => branch.condition === undefined || guards[index] !== undefined)) {
    return {
      selected: conditional.branches.findIndex((branch, index) => branch.condition === undefined || guards[index] === true),
      reason: 'its condition was evaluated against the schema folded from the earlier migrations',
    };
  }
  const conditions = conditional.branches.flatMap((branch) => (branch.condition === undefined ? [] : [branch.condition.text]));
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
  return branch.condition === undefined ? 'else' : `if (${compact(branch.condition.text)})`;
}

export function compact(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
}

/** `Schema::hasTable('x')` or `Schema::hasColumn('t', 'c')`, optionally negated; undefined for anything else. */
function evaluateGuard(
  condition: SyntaxNode,
  tables: ReadonlyMap<string, TableState>,
  context: PhpEvalContext,
): boolean | undefined {
  let node: SyntaxNode | undefined = condition;
  let negated = false;
  for (;;) {
    if (node?.type === 'parenthesized_expression') {
      node = namedChildren(node)[0];
      continue;
    }
    if (node?.type === 'unary_op_expression' && node.text.trimStart().startsWith('!')) {
      negated = !negated;
      node = namedChildren(node)[0];
      continue;
    }
    break;
  }
  if (node === undefined) return undefined;
  const chain = staticCallChain(node);
  if (chain === undefined || !isSchemaFacade(chain.scope) || chain.links.length !== 1) return undefined;
  const call = chain.links[0];
  if (call === undefined) return undefined;
  const args = argumentsOf(call.node).map((arg) => (arg.name === undefined && !arg.spread ? stringOf(evaluate(arg.value, context)) : undefined));
  let value: boolean;
  if (call.name === 'hasTable') {
    if (args.length !== 1 || args[0] === undefined) return undefined;
    value = tables.has(args[0]);
  } else if (call.name === 'hasColumn') {
    const [tableName, column] = args;
    if (args.length !== 2 || tableName === undefined || column === undefined) return undefined;
    const table = tables.get(tableName);
    // A table this reader never saw created proves nothing about its columns.
    if (table === undefined) return undefined;
    value = table.fields.has(column);
  } else {
    return undefined;
  }
  return negated ? !value : value;
}

/** `Schema`, `\Schema` or the facade's full name. */
export function isSchemaFacade(scope: string): boolean {
  return /^\\?(?:Illuminate\\Support\\Facades\\)?Schema$/.test(scope);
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
