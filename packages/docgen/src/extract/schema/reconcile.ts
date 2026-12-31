import type { Gap } from '../../types/core.js';
import type { SchemaEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { workspaceLabel } from '../../detect/ownership.js';

/**
 * Reconcile a model declared in code with the same table in SQL migrations.
 *
 * Many repositories keep both on purpose: an ORM schema the application is
 * written against, and hand-written migrations that are what the database
 * actually runs. Listing every table twice and saying each pair "may have
 * drifted" turned a sixty-table schema into a hundred and forty entries and
 * sixty identical warnings, none of which said whether anything had drifted.
 *
 * Whether it has is checkable. So it is checked: when the two declarations
 * name the same columns the table is listed once, from the code, and the
 * migration is noted as agreeing. When they differ, both are kept and the
 * finding names the columns that are on one side only — which is the thing a
 * reader of the old warning actually needed to know.
 *
 * Only column names are compared. Types are written in different vocabularies
 * on each side (`varchar('x', { length: 255 })` against `character varying`),
 * and equating them would mean guessing.
 */

export interface Reconciliation {
  readonly entries: readonly SchemaEntry[];
  readonly gaps: readonly Gap[];
}

/** An entry read from SQL DDL rather than from a model in code. */
export function isMigrationEntry(entry: SchemaEntry): boolean {
  return entry.extractionMethod === 'schema' && /\.sql$/i.test(entry.source.file);
}

function columnNames(entry: SchemaEntry): ReadonlySet<string> {
  return new Set(entry.fields.map((field) => field.name.toLowerCase()));
}

export function reconcileWithMigrations(entries: readonly SchemaEntry[]): Reconciliation {
  const byTable = new Map<string, SchemaEntry[]>();
  for (const entry of entries) {
    const key = `${entry.workspace ?? ''}\u0000${entry.name.toLowerCase()}`;
    byTable.set(key, [...(byTable.get(key) ?? []), entry]);
  }

  const dropped = new Set<SchemaEntry>();
  const gaps: Gap[] = [];
  const agreeing = new Map<string, string[]>();

  for (const bucket of byTable.values()) {
    const migrations = bucket.filter(isMigrationEntry);
    const models = bucket.filter((entry) => !isMigrationEntry(entry));
    // Only the unambiguous case: one model, one migration result. Two models
    // for one table, or none, is a different question and is left as it was.
    if (migrations.length !== 1 || models.length !== 1) continue;

    const migration = migrations[0] as SchemaEntry;
    const model = models[0] as SchemaEntry;
    // A model the reader could not see into has nothing to compare.
    if (model.fields.length === 0 || migration.fields.length === 0) continue;

    const inModel = columnNames(model);
    const inMigration = columnNames(migration);
    const onlyModel = [...inModel].filter((name) => !inMigration.has(name)).sort(compareStrings);
    const onlyMigration = [...inMigration].filter((name) => !inModel.has(name)).sort(compareStrings);

    if (onlyModel.length === 0 && onlyMigration.length === 0) {
      dropped.add(migration);
      const scope = workspaceLabel(model.workspace ?? '');
      agreeing.set(scope, [...(agreeing.get(scope) ?? []), model.name]);
      continue;
    }

    // Kept as two entries by the duplicate pass that follows; this says how they differ.
    gaps.push({
      extractor: 'schema',
      kind: 'schema-migration-mismatch',
      message:
        `Table '${model.name}' is declared in code (${model.source.file}) and in SQL migrations ` +
        `(${migration.source.file}) with different columns. ` +
        (onlyModel.length === 0 ? '' : `Only in code: ${list(onlyModel)}. `) +
        (onlyMigration.length === 0 ? '' : `Only in migrations: ${list(onlyMigration)}. `) +
        'Both are listed. Which one the database matches cannot be told from the repository.',
      source: model.source,
    });
  }

  for (const [scope, names] of [...agreeing.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    const sorted = [...names].sort(compareStrings);
    gaps.push({
      extractor: 'schema',
      kind: 'schema-confirmed-by-migrations',
      message:
        `${sorted.length} table(s) in ${scope} are declared both in code and in SQL migrations with the ` +
        `same column names, and are listed once, from the code: ${list(sorted, 40)}. ` +
        'Column types and constraints were not compared.',
    });
  }

  return { entries: entries.filter((entry) => !dropped.has(entry)), gaps };
}

function list(names: readonly string[], limit = 20): string {
  const shown = names.slice(0, limit).join(', ');
  return names.length <= limit ? shown : `${shown}, and ${names.length - limit} more`;
}
