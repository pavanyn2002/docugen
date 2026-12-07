import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { lineOf, loadGrammar, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { PHP_TREE_IGNORE_GLOBS } from '../php-tree.js';
import { foldMigrationTree } from './laravel-fold.js';
import type { TableState } from './laravel-blueprint.js';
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
 *
 * Migrations are read from the PHP syntax tree (tree-sitter). A file that does
 * not parse completely is reported, since a change inside the unparseable part
 * is missing from the fold.
 */
export const laravelMigrationsProvider: SchemaProvider = {
  id: 'laravel-migrations',
  name: 'Laravel migrations',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const ignore = [...context.exclude, ...PHP_TREE_IGNORE_GLOBS];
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
    await loadGrammar('php');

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

    return entries.length === 0 && gaps.length === 0 ? EMPTY_RESULT : { entries, gaps };
  },
};

/**
 * Fold migrations, given in the order Laravel runs them, into tables.
 * Synchronous: the PHP grammar must be loaded (`await loadGrammar('php')`).
 */
export function foldLaravelMigrations(
  files: readonly { readonly file: string; readonly contents: string }[],
): { readonly entries: readonly SchemaEntry[]; readonly gaps: readonly Gap[] } {
  const tables = new Map<string, TableState>();
  const gaps: Gap[] = [];

  for (const { file, contents } of files) {
    // A file with no schema change and no raw SQL changes nothing; skip the parse.
    if (!/Schema|DB\s*::/.test(contents)) continue;
    withTreeSync('php', contents, (root) => {
      const syntax = syntaxErrorGap('schema', file, root, 'Schema changes');
      if (syntax !== undefined) gaps.push(syntax);
      foldMigrationTree(file, root, tables, (kind, message, node) => {
        gaps.push({ extractor: 'schema', kind, message, source: { file, line: lineOf(node) } });
      });
    });
  }

  const entries: SchemaEntry[] = [...tables.values()].map((table) => ({
    id: `schema:table:${table.name}`,
    source: { file: table.file, line: table.line },
    extractionMethod: 'ast' as const,
    certainty: 'high' as const,
    name: table.name,
    kind: 'table' as const,
    fields: [...table.fields.values()].sort((a, b) => compareStrings(a.name, b.name)),
    indexes: table.indexes,
    relations: [...table.relations].sort((a, b) => compareStrings(a.field, b.field)),
  }));

  return { entries: entries.sort((a, b) => compareStrings(a.name, b.name)), gaps };
}
