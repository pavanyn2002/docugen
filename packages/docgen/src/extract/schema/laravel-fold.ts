import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, namedChildren } from '../../parse/tree-sitter.js';
import { argumentsOf, evaluate, importsOf, namespaceOf, staticCallChain, stringOf, variableCallChain } from '../php-tree.js';
import type { PhpArgument, PhpCallLink, PhpEvalContext } from '../php-tree.js';
import { applyBlueprintStatement } from './laravel-blueprint.js';
import type { TableState } from './laravel-blueprint.js';
import { chooseBranch, describeBranch, isSchemaFacade, readConditional } from './laravel-conditionals.js';
import type { BranchChoice, PhpConditional } from './laravel-conditionals.js';

/**
 * One migration file's syntax tree, applied to the tables folded so far.
 *
 * Only `up()` is read; a file without one is read whole, minus `down()`. The
 * statements are visited in order: a `Schema::` operation changes the tables,
 * `DB::statement` / `DB::unprepared` is raw SQL and reported, and an `if`
 * around schema changes has one branch chosen (laravel-conditionals.ts).
 */

export type MigrationGap = (kind: string, message: string, node: SyntaxNode) => void;

const OPERATIONS: ReadonlySet<string> = new Set(['create', 'table', 'drop', 'dropIfExists', 'rename', 'dropColumns']);
const RAW_SQL: ReadonlySet<string> = new Set(['statement', 'unprepared']);

export function foldMigrationTree(file: string, root: SyntaxNode, tables: Map<string, TableState>, gap: MigrationGap): void {
  const context: PhpEvalContext = { file, appDir: '', namespace: namespaceOf(root), imports: importsOf(root), env: new Map() };
  const folder = new Folder(file, tables, context, gap);
  const methods = descendants(root, ['method_declaration', 'function_definition']);
  const up = methods.find((method) => field(method, 'name')?.text === 'up');
  if (up !== undefined) {
    const body = field(up, 'body');
    if (body !== undefined) folder.visit(body);
    return;
  }
  const down = methods.find((method) => field(method, 'name')?.text === 'down');
  folder.visit(root, down);
}

class Folder {
  constructor(
    private readonly file: string,
    private readonly tables: Map<string, TableState>,
    private readonly context: PhpEvalContext,
    private readonly gap: MigrationGap,
  ) {}

  /** Visit `node` in document order, skipping `skip` (the `down()` method). */
  visit(node: SyntaxNode, skip?: SyntaxNode): void {
    if (skip !== undefined && node.id === skip.id) return;
    if (node.type === 'if_statement') {
      this.visitConditional(node, skip);
      return;
    }
    if (node.type === 'member_call_expression' || node.type === 'scoped_call_expression') {
      const chain = staticCallChain(node);
      if (chain !== undefined && this.visitChain(chain.scope, chain.links)) return;
    }
    for (const child of namedChildren(node)) this.visit(child, skip);
  }

  /**
   * An `if` whose branches change the schema has one branch chosen; one whose
   * branches change nothing (`if (Schema::hasTable(...)) { return; }`) is
   * read through, so raw SQL inside it is still reported.
   */
  private visitConditional(node: SyntaxNode, skip: SyntaxNode | undefined): void {
    const conditional = readConditional(node);
    if (conditional === undefined || !conditional.branches.some((branch) => containsSchemaOperation(branch.body))) {
      for (const branch of conditional?.branches ?? []) this.visit(branch.body, skip);
      if (conditional === undefined) for (const child of namedChildren(node)) this.visit(child, skip);
      return;
    }
    const choice = this.decide(conditional);
    const chosen = conditional.branches[choice.selected];
    if (chosen !== undefined) this.visit(chosen.body, skip);
  }

  /** Report and decide a conditional. */
  decide(conditional: PhpConditional): BranchChoice {
    const choice = chooseBranch(conditional, this.tables, this.context);
    const head = describeBranch(conditional.branches[0] as PhpConditional['branches'][number]);
    const chosen = conditional.branches[choice.selected];
    this.gap(
      'laravel-migration-conditional',
      `Schema changes inside \`${head}\` depend on which branch runs. ` +
        (chosen === undefined
          ? `None of them is applied, because ${choice.reason}.`
          : `Only the \`${describeBranch(chosen)}\` branch is applied, because ${choice.reason}.`),
      conditional.node,
    );
    return choice;
  }

  /** True when the chain was a schema operation or raw SQL (handled, do not descend). */
  private visitChain(scope: string, links: readonly PhpCallLink[]): boolean {
    if (/^\\?(?:Illuminate\\Support\\Facades\\)?DB$/.test(scope)) {
      const raw = links.find((link) => RAW_SQL.has(link.name));
      if (raw === undefined) return false;
      this.gap(
        'laravel-migration-raw-sql',
        'This migration runs raw SQL, which is not interpreted; any change it makes is missing from the schema.',
        links[0]?.node ?? raw.node,
      );
      return true;
    }
    if (!isSchemaFacade(scope)) return false;
    const operation = links.find((link) => OPERATIONS.has(link.name));
    if (operation === undefined) return false;
    this.applyOperation(operation);
    return true;
  }

  private applyOperation(operation: PhpCallLink): void {
    const args = operation.args.filter((arg) => arg.name === undefined);
    const name = this.stringArg(args[0]);
    const report = (kind: string, message: string): void => this.gap(kind, message, operation.node);
    if (name === undefined) {
      report(
        'laravel-migration-table-unresolved',
        `Schema::${operation.name}(...) names its table with a value that is not a literal, so the change is not applied.`,
      );
      return;
    }
    if (operation.name === 'drop' || operation.name === 'dropIfExists') {
      this.tables.delete(name);
      return;
    }
    if (operation.name === 'rename') {
      renameTable(this.tables, name, this.stringArg(args[1]), report);
      return;
    }
    if (operation.name === 'dropColumns') {
      report('laravel-migration-statement-not-folded', 'Schema::dropColumns(...) is not applied; the dropped columns are still listed.');
      return;
    }

    let table = this.tables.get(name);
    if (operation.name === 'create') {
      table = { name, file: this.file, line: lineOf(operation.node), fields: new Map(), indexes: [], relations: [] };
      this.tables.set(name, table);
    } else if (table === undefined) {
      report(
        'laravel-migration-table-unknown',
        `Schema::table('${name}', ...) alters a table no migration in this repository creates, so the change is not documented.`,
      );
      return;
    }

    const closure = args[1]?.value;
    const body = closure !== undefined && (closure.type === 'anonymous_function' || closure.type === 'arrow_function') ? field(closure, 'body') : undefined;
    if (body === undefined) {
      report(
        'laravel-migration-statement-not-folded',
        `Schema::${operation.name}('${name}', ...) is not given an inline closure, so its columns are not read.`,
      );
      return;
    }
    // An arrow function's body is one expression: one statement.
    this.applyBlueprint(table, body.type === 'compound_statement' ? statementsOf(body) : [body]);
  }

  private stringArg(arg: PhpArgument | undefined): string | undefined {
    return arg === undefined || arg.spread ? undefined : stringOf(evaluate(arg.value, this.context));
  }

  private applyBlueprint(table: TableState, statements: readonly SyntaxNode[]): void {
    for (const statement of statements) {
      // A conditional inside the closure gets the same treatment as one around
      // `Schema::` calls: one branch, chosen and reported.
      if (statement.type === 'if_statement') {
        const conditional = readConditional(statement);
        if (conditional !== undefined) {
          // `if (!$row) { return; }` changes no column and needs no report.
          if (!conditional.branches.some((branch) => descendants(branch.body, 'member_call_expression').length > 0 || branch.body.type === 'member_call_expression')) continue;
          const choice = this.decide(conditional);
          const chosen = conditional.branches[choice.selected];
          if (chosen !== undefined) this.applyBlueprint(table, blockStatements(chosen.body));
          continue;
        }
      }
      const expression = statement.type === 'expression_statement' ? namedChildren(statement)[0] : statement;
      // `$table->engine = 'InnoDB';` sets a storage option, not a column.
      if (expression?.type === 'assignment_expression' && field(expression, 'left')?.type === 'member_access_expression') continue;

      const chain = expression === undefined ? undefined : variableCallChain(expression);
      const report = (kind: string, message: string): void => this.gap(kind, message, statement);
      const head = chain?.links[0];
      if (chain !== undefined && chain.links.length === 1 && head?.name === 'rename') {
        renameTable(this.tables, table.name, this.stringArg(argumentsOf(head.node).filter((arg) => arg.name === undefined)[0]), report);
        continue;
      }
      if (chain === undefined || !applyBlueprintStatement(table, this.context, chain.links, report)) {
        this.gap(
          'laravel-migration-statement-not-folded',
          `\`${statement.text.replace(/;\s*$/, '').replace(/\s+/g, ' ').slice(0, 80)}\` in the migration of ` +
            `'${table.name}' is not a Blueprint call this reader knows, so whatever it changes is missing from the schema.`,
          statement,
        );
      }
    }
  }
}

/** Statements of a block, without comments. */
function statementsOf(block: SyntaxNode): readonly SyntaxNode[] {
  return namedChildren(block).filter((child) => child.type !== 'comment');
}

/** A branch body: a block, an alternative-syntax block, or one statement. */
function blockStatements(body: SyntaxNode): readonly SyntaxNode[] {
  return body.type === 'compound_statement' || body.type === 'colon_block' ? statementsOf(body) : [body];
}

/** Whether a `Schema::<operation>(...)` call appears anywhere under `node`. */
function containsSchemaOperation(node: SyntaxNode): boolean {
  const calls = [node, ...descendants(node, 'scoped_call_expression')].filter((call) => call.type === 'scoped_call_expression');
  return calls.some((call) => isSchemaFacade(field(call, 'scope')?.text ?? '') && OPERATIONS.has(field(call, 'name')?.text ?? ''));
}

/**
 * Rename a table and repoint foreign keys at it. Shared by `Schema::rename()`
 * and the Blueprint's `$table->rename()`, which koel uses to turn
 * `playlist_collaborators` into `playlist_user`.
 */
function renameTable(
  tables: Map<string, TableState>,
  from: string,
  to: string | undefined,
  report: (kind: string, message: string) => void,
): void {
  const table = tables.get(from);
  if (to === undefined) {
    report('laravel-migration-table-unresolved', `The new name given to '${from}' is not a literal, so the rename is not applied.`);
    return;
  }
  if (table === undefined) {
    report(
      'laravel-migration-table-unknown',
      `'${from}' is renamed to '${to}', but no migration in this repository creates '${from}', so the rename is not documented.`,
    );
    return;
  }
  tables.delete(from);
  table.name = to;
  tables.set(to, table);
  // Foreign keys that pointed at the old name now point at the new one.
  for (const other of tables.values()) {
    other.relations = other.relations.map((relation) =>
      relation.targetModel === from ? { ...relation, targetModel: to } : relation,
    );
  }
}

