import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  PHP_IGNORE_GLOBS,
  phpClosureBody,
  phpLineOf,
  phpMatching,
  phpString,
  readPhpChain,
  readPhpSource,
  splitPhpArgs,
} from '../php-source.js';
import type { PhpSource, PhpSpan } from '../php-source.js';
import { applyBlueprintStatement } from './laravel-blueprint.js';
import type { TableState } from './laravel-blueprint.js';
import { chooseBranch, describeBranch, findConditionals, readConditional } from './laravel-conditionals.js';
import type { BranchChoice, PhpConditional } from './laravel-conditionals.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';

/**
 * The schema a Laravel application's migrations add up to.
 *
 * Laravel keeps no schema file by default; the migrations are the declaration.
 * They are applied here in filename order, which is the order Laravel runs
 * them: `Schema::create` starts a table, `Schema::table` alters it, and drops
 * and renames are followed. Only `up()` is read. Anything that is not a plain
 * Blueprint statement — raw SQL, a loop, a package macro — is reported with its
 * file and line, because from that point the folded schema may be incomplete.
 */
export const laravelMigrationsProvider: SchemaProvider = {
  id: 'laravel-migrations',
  name: 'Laravel migrations',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const ignore = [...context.exclude, ...PHP_IGNORE_GLOBS];
    const files = [
      ...new Set(
        (
          await fg(['database/migrations/**/*.php', '**/database/migrations/**/*.php'], {
            cwd: context.root,
            ignore,
            onlyFiles: true,
          })
        ).map(toPosix),
      ),
    ];
    if (files.length === 0) return EMPTY_RESULT;

    // One application per `database/migrations` directory; each folds on its own.
    const byApp = new Map<string, string[]>();
    for (const file of files) {
      const app = file.slice(0, file.indexOf('database/migrations/'));
      byApp.set(app, [...(byApp.get(app) ?? []), file]);
    }

    const entries: SchemaEntry[] = [];
    const gaps: Gap[] = [];
    for (const app of [...byApp.keys()].sort(compareStrings)) {
      const ordered = (byApp.get(app) as string[]).sort(
        (a, b) => compareStrings(path.posix.basename(a), path.posix.basename(b)) || compareStrings(a, b),
      );
      const loaded: { file: string; contents: string }[] = [];
      for (const file of ordered) {
        try {
          loaded.push({ file, contents: await fs.readFile(path.join(context.root, file), 'utf8') });
        } catch {
          // Unreadable migrations are skipped.
        }
      }
      const folded = foldLaravelMigrations(loaded);
      entries.push(...folded.entries);
      gaps.push(...folded.gaps);

      const dumps = (
        await fg([`${app}database/schema/*.{sql,dump}`], { cwd: context.root, ignore, onlyFiles: true })
      )
        .map(toPosix)
        .sort(compareStrings);
      if (dumps.length > 0) {
        gaps.push({
          extractor: 'schema',
          kind: 'laravel-schema-dump-present',
          message:
            `${dumps[0] as string} is a squashed schema dump. Migrations run before it was taken are no longer ` +
            'in the repository, so tables created by them are missing from the schema folded here.',
          source: { file: dumps[0] as string },
        });
      }
    }

    if (entries.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'php-parsed-heuristically',
        message:
          `${entries.length} table(s) were folded from Laravel migrations by pattern matching rather than a PHP ` +
          'parser. Column types and constraints should be verified before being relied on.',
      });
    }
    return entries.length === 0 && gaps.length === 0 ? EMPTY_RESULT : { entries, gaps };
  },
};

export function foldLaravelMigrations(
  files: readonly { readonly file: string; readonly contents: string }[],
): { readonly entries: readonly SchemaEntry[]; readonly gaps: readonly Gap[] } {
  const tables = new Map<string, TableState>();
  const gaps: Gap[] = [];

  for (const { file, contents } of files) {
    const source = readPhpSource(contents);
    const gap = (kind: string, message: string, offset: number): void => {
      gaps.push({ extractor: 'schema', kind, message, source: { file, line: phpLineOf(source.code, offset) } });
    };

    const pattern = /(?<![\w$>\\])(Schema\s*::|DB\s*::\s*(?:statement|unprepared)\s*\()/g;
    for (const span of upSpans(source)) {
      const conditionals = findConditionals(source, span);
      const choices = new Map<PhpConditional, BranchChoice>();
      pattern.lastIndex = span.start;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(source.masked)) !== null && match.index < span.end) {
        if (/^DB/.test(match[1] as string)) {
          gap(
            'laravel-migration-raw-sql',
            'This migration runs raw SQL, which is not interpreted; any change it makes is missing from the schema.',
            match.index,
          );
          continue;
        }

        const chain = readPhpChain(source.masked, match.index + 'Schema'.length);
        const operation = chain.calls.find((call) =>
          ['create', 'table', 'drop', 'dropIfExists', 'rename', 'dropColumns'].includes(call.name),
        );
        if (operation === undefined) continue;
        pattern.lastIndex = chain.end;
        if (!runsUnconditionally(match.index, conditionals, choices, tables, gap)) continue;

        const args = splitPhpArgs(source.masked, operation.args);
        const name = args[0] === undefined ? undefined : phpString(source.code.slice(args[0].start, args[0].end));
        if (name === undefined) {
          gap(
            'laravel-migration-table-unresolved',
            `Schema::${operation.name}(...) names its table with a value that is not a literal, so the change is not applied.`,
            operation.at,
          );
          continue;
        }

        if (operation.name === 'drop' || operation.name === 'dropIfExists') {
          tables.delete(name);
          continue;
        }
        if (operation.name === 'rename') {
          const to = args[1] === undefined ? undefined : phpString(source.code.slice(args[1].start, args[1].end));
          renameTable(tables, name, to, (kind, message) => gap(kind, message, operation.at));
          continue;
        }
        if (operation.name === 'dropColumns') {
          gap(
            'laravel-migration-statement-not-folded',
            'Schema::dropColumns(...) is not applied; the dropped columns are still listed.',
            operation.at,
          );
          continue;
        }

        let table = tables.get(name);
        if (operation.name === 'create') {
          table = {
            name,
            file,
            line: phpLineOf(source.code, operation.at),
            fields: new Map(),
            indexes: [],
            relations: [],
          };
          tables.set(name, table);
        } else if (table === undefined) {
          gap(
            'laravel-migration-table-unknown',
            `Schema::table('${name}', ...) alters a table no migration in this repository creates, so the change is not documented.`,
            operation.at,
          );
          continue;
        }

        const body = args[1] === undefined ? undefined : phpClosureBody(source.masked, args[1]);
        if (body === undefined) {
          gap(
            'laravel-migration-statement-not-folded',
            `Schema::${operation.name}('${name}', ...) is not given an inline closure, so its columns are not read.`,
            operation.at,
          );
          continue;
        }
        applyBlueprint(table, tables, source, body, gap);
      }
    }
  }

  const entries: SchemaEntry[] = [...tables.values()].map((table) => ({
    id: `schema:table:${table.name}`,
    source: { file: table.file, line: table.line },
    extractionMethod: 'regex' as const,
    certainty: 'low' as const,
    name: table.name,
    kind: 'table' as const,
    fields: [...table.fields.values()].sort((a, b) => compareStrings(a.name, b.name)),
    indexes: table.indexes,
    relations: [...table.relations].sort((a, b) => compareStrings(a.field, b.field)),
  }));

  return { entries: entries.sort((a, b) => compareStrings(a.name, b.name)), gaps };
}

/** The body of `up()`; without one, the file minus the body of `down()`. */
function upSpans(source: PhpSource): readonly PhpSpan[] {
  const bodyOf = (name: string): PhpSpan | undefined => {
    const declaration = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source.masked);
    if (declaration === null) return undefined;
    const params = phpMatching(source.masked, declaration.index + declaration[0].length - 1);
    const open = params === -1 ? -1 : source.masked.indexOf('{', params);
    const close = open === -1 ? -1 : phpMatching(source.masked, open);
    return close === -1 ? undefined : { start: open + 1, end: close };
  };

  const up = bodyOf('up');
  if (up !== undefined) return [up];
  const down = bodyOf('down');
  if (down === undefined) return [{ start: 0, end: source.masked.length }];
  return [
    { start: 0, end: down.start },
    { start: down.end, end: source.masked.length },
  ];
}

/**
 * Whether the `Schema::` call at `offset` runs, given the conditionals around
 * it. Each conditional is decided once, when its first schema change is
 * reached, and reported with the branch it was resolved to.
 */
function runsUnconditionally(
  offset: number,
  conditionals: readonly PhpConditional[],
  choices: Map<PhpConditional, BranchChoice>,
  tables: ReadonlyMap<string, TableState>,
  gap: (kind: string, message: string, offset: number) => void,
): boolean {
  // Outermost first: a branch that does not run hides whatever is nested in it.
  for (const conditional of conditionals) {
    const branch = conditional.branches.findIndex((candidate) => offset >= candidate.start && offset < candidate.end);
    if (branch === -1) continue;
    if (decide(conditional, choices, tables, gap).selected !== branch) return false;
  }
  return true;
}

function decide(
  conditional: PhpConditional,
  choices: Map<PhpConditional, BranchChoice>,
  tables: ReadonlyMap<string, TableState>,
  gap: (kind: string, message: string, offset: number) => void,
): BranchChoice {
  const known = choices.get(conditional);
  if (known !== undefined) return known;
  const choice = chooseBranch(conditional, tables);
  choices.set(conditional, choice);
  const head = describeBranch(conditional.branches[0] as { condition?: string; start: number; end: number });
  const chosen = conditional.branches[choice.selected];
  gap(
    'laravel-migration-conditional',
    `Schema changes inside \`${head}\` depend on which branch runs. ` +
      (chosen === undefined
        ? `None of them is applied, because ${choice.reason}.`
        : `Only the \`${describeBranch(chosen)}\` branch is applied, because ${choice.reason}.`),
    conditional.at,
  );
  return choice;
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

function applyBlueprint(
  table: TableState,
  tables: Map<string, TableState>,
  source: PhpSource,
  body: PhpSpan,
  gap: (kind: string, message: string, offset: number) => void,
): void {
  for (const statement of statementsOf(source.masked, body)) {
    const text = source.masked.slice(statement.start, statement.end);
    // A conditional inside the closure gets the same treatment as one around
    // `Schema::` calls: one branch, chosen and reported.
    if (/^if\s*\(/.test(text)) {
      const conditional = readConditional(source, statement.start);
      if (conditional !== undefined && conditional.end >= statement.end) {
        // `if (!$row) { return; }` changes no column and needs no report.
        if (!conditional.branches.some((branch) => /\$\w+\s*->/.test(source.masked.slice(branch.start, branch.end)))) continue;
        const choice = decide(conditional, new Map(), tables, gap);
        const chosen = conditional.branches[choice.selected];
        if (chosen !== undefined) applyBlueprint(table, tables, source, chosen, gap);
        continue;
      }
    }
    const receiver = /^\$[A-Za-z_]\w*/.exec(text);
    // `$table->engine = 'InnoDB';` sets a storage option, not a column.
    if (receiver !== null && /^\$[A-Za-z_]\w*\s*->\s*\w+\s*=[^=>]/.test(text)) continue;

    const chain = receiver === null ? undefined : readPhpChain(source.masked, statement.start + receiver[0].length);
    const complete = chain !== undefined && source.masked.slice(chain.end, statement.end).trim().length === 0;
    const report = (kind: string, message: string): void => gap(kind, message, statement.start);
    const head = chain?.calls[0];
    if (complete && chain.calls.length === 1 && head?.name === 'rename') {
      const [target] = splitPhpArgs(source.masked, head.args);
      renameTable(tables, table.name, target === undefined ? undefined : phpString(source.code.slice(target.start, target.end)), report);
      continue;
    }
    if (chain === undefined || chain.calls.length === 0 || !complete || !applyBlueprintStatement(table, source, chain.calls, report)) {
      gap(
        'laravel-migration-statement-not-folded',
        `\`${source.code.slice(statement.start, statement.end).replace(/\s+/g, ' ').slice(0, 80)}\` in the migration of ` +
          `'${table.name}' is not a Blueprint call this reader knows, so whatever it changes is missing from the schema.`,
        statement.start,
      );
    }
  }
}

/** Top-level statements of a block: split on `;`, with a brace block ending a statement too. */
function statementsOf(masked: string, body: PhpSpan): readonly PhpSpan[] {
  const statements: PhpSpan[] = [];
  let depth = 0;
  let start = body.start;
  const push = (end: number): void => {
    let from = start;
    let to = end;
    while (from < to && /\s/.test(masked[from] as string)) from += 1;
    while (to > from && /\s/.test(masked[to - 1] as string)) to -= 1;
    if (to > from) statements.push({ start: from, end: to });
  };
  for (let index = body.start; index < body.end; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    else if (char === '}') {
      depth -= 1;
      // `if (...) { ... }` has no semicolon of its own; its `else` belongs to it.
      if (depth === 0 && !/^\s*[;,)\]]|^\s*->|^\s*else(?:if)?\b/.test(masked.slice(index + 1, index + 20))) {
        push(index + 1);
        start = index + 1;
      }
    } else if (char === ';' && depth === 0) {
      push(index);
      start = index + 1;
    }
  }
  push(body.end);
  return statements;
}
