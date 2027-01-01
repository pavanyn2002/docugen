import type { GenerationContext } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaRelationship, SchemaResult } from '../../types/entries.js';
import { relationshipsOf } from '../../extract/schema/relationships.js';
import type { StackReport } from '../../detect/stack.js';
import { laneOf, renderGaps, renderInapplicable, renderProvenance, renderUnsupportedForPage } from '../common.js';
import { certaintyBadge, cell, code, renderFrontMatter, note, section, sourceLink, table } from '../markdown.js';
import { createHash } from 'node:crypto';
import { workspaceLabel } from '../../detect/ownership.js';

/** schema.md — every table and collection, with its columns and relations. */
export function renderSchemaPage(args: {
  result: SchemaResult;
  stack: StackReport;
  context: GenerationContext;
  outDir: string;
}): string {
  const { result, stack, context, outDir } = args;
  const head = renderFrontMatter({ title: 'Schema', confidence: laneOf(result), context });

  if (!result.applicable) {
    return `${head}# Database schema\n\n${renderInapplicable(result, stack, outDir)}`;
  }

  const relationRows = relationsByTable(result);

  let body = `${head}# Database schema\n\n`;
  body += renderProvenance(result);
  body += renderUnsupportedForPage(stack, 'schema', (id) =>
    ['mikro-orm', 'drizzle', 'knex', 'gorm', 'medusa', 'kysely', 'python-orm-other', 'rust-orm'].includes(id),
  );

  const anchorOf = anchorsOf(result.entries);
  if (result.entries.some((entry) => entry.certainty === 'low')) {
    body += note([
      'Entries marked `~heuristic` were read with pattern matching rather than a real parser.',
      'Their field types and constraints should be verified before being relied on.',
    ]);
  }

  body += section(
    `Tables and collections (${result.entries.length})`,
    table(
      [
        { header: 'Name', render: (entry: SchemaEntry) => `[${entry.name}](#${anchorOf(entry)})` },
        ...(result.entries.some((entry) => entry.workspace !== undefined)
          ? [{ header: 'Workspace', render: (entry: SchemaEntry) => code(workspaceLabel(entry.workspace ?? '')) }]
          : []),
        { header: 'Kind', render: (entry: SchemaEntry) => cell(entry.kind) },
        { header: 'Fields', render: (entry: SchemaEntry) => String(entry.fields.length) },
        { header: 'Relations', render: (entry: SchemaEntry) => String(relationRows(entry).length) },
        {
          header: 'Source',
          render: (entry: SchemaEntry) =>
            `${sourceLink(entry.source, outDir)}${certaintyBadge(entry.certainty)}`,
        },
      ],
      result.entries,
    ),
  );

  for (const entry of result.entries) {
    let detail = '';
    if (entry.modelName !== undefined) {
      detail += `Declared in code as \`${entry.modelName}\`.\n\n`;
    }
    detail += `Source: ${sourceLink(entry.source, outDir)}${certaintyBadge(entry.certainty)}\n\n`;

    detail += table(
      [
        { header: 'Field', render: (field: SchemaField) => code(field.name) },
        { header: 'Type', render: (field: SchemaField) => code(field.type) },
        {
          header: 'Nullable',
          // Omitted means the parser could not tell — which is not the same as "no".
          render: (field: SchemaField) =>
            field.nullable === undefined ? '_unknown_' : field.nullable ? 'yes' : 'no',
        },
        {
          header: 'Key',
          render: (field: SchemaField) =>
            [field.isPrimaryKey === true ? 'PK' : '', field.isUnique === true ? 'unique' : '']
              .filter((part) => part.length > 0)
              .join(', ') || '—',
        },
        { header: 'Default', render: (field: SchemaField) => (field.defaultValue === undefined ? '—' : code(field.defaultValue)) },
      ],
      entry.fields,
    );

    const relations = relationRows(entry);
    if (relations.length > 0) {
      detail += `\n**Relations**\n\n${table(
        [
          { header: 'Field', render: (row: RelationRow) => row.fields.map(code).join(', ') },
          { header: 'Targets', render: (row: RelationRow) => code(row.target) },
          { header: 'Cardinality', render: (row: RelationRow) => cell(row.cardinality) },
          { header: 'Related row', render: (row: RelationRow) => row.presence },
          { header: 'Key', render: (row: RelationRow) => row.key },
          { header: 'Declared by', render: (row: RelationRow) => row.declaredBy.map(code).join(', ') },
        ],
        relations,
      )}`;
    }

    if (entry.indexes.length > 0) {
      detail += `\n**Indexes**\n\n${table(
        [
          { header: 'Name', render: (index: { name?: string }) => cell(index.name) },
          {
            header: 'Fields',
            render: (index: { fields: readonly string[] }) =>
              index.fields.map((field) => `\`${field}\``).join(', '),
          },
          { header: 'Unique', render: (index: { unique?: boolean }) => (index.unique === true ? 'yes' : 'no') },
        ],
        entry.indexes,
      )}`;
    }

    body += `<a id="${anchorOf(entry)}"></a>\n\n`;
    body += section(entry.name, detail, 3);
  }

  body += renderGaps(result.gaps, outDir);
  return body;
}

/**
 * Anchors for a page. They do not contain the line, so a link to a table keeps
 * working when code above it changes; tables that share a file and a name are
 * numbered in page order.
 */
function anchorsOf(entries: readonly SchemaEntry[]): (entry: SchemaEntry) => string {
  const seen = new Map<string, number>();
  const anchors = new Map<SchemaEntry, string>();
  for (const entry of entries) {
    const anchor = anchorFor(entry);
    const count = (seen.get(anchor) ?? 0) + 1;
    seen.set(anchor, count);
    anchors.set(entry, count === 1 ? anchor : `${anchor}-${count}`);
  }
  return (entry) => anchors.get(entry) ?? anchorFor(entry);
}

/** GitHub's heading anchor rules, for the in-page links above. */
export function anchorFor(entry: SchemaEntry): string {
  const slug = entry.name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
  const discriminator = createHash('sha256')
    .update(`${entry.workspace ?? ''}\u0000${entry.source.file}\u0000${entry.name}`)
    .digest('hex')
    .slice(0, 10);
  return `schema-${slug || 'entry'}-${discriminator}`;
}

/** One relationship as seen from one of its tables. */
interface RelationRow {
  /** This table's key columns, or the properties on it when the key is elsewhere. */
  readonly fields: readonly string[];
  readonly target: string;
  readonly cardinality: string;
  readonly presence: string;
  readonly key: string;
  readonly declaredBy: readonly string[];
}

/**
 * The rows for each table: every relationship it holds the key of, or declares
 * a property for. A key other tables hold is listed there, not repeated here.
 */
function relationsByTable(result: SchemaResult): (entry: SchemaEntry) => readonly RelationRow[] {
  const keyOf = (workspace: string | undefined, name: string): string => `${workspace ?? ''}\u0000${name}`;
  const copies = new Map<string, number>();
  for (const entry of result.entries) {
    const key = keyOf(entry.workspace, entry.name);
    copies.set(key, (copies.get(key) ?? 0) + 1);
  }
  const relationships = relationshipsOf(result);
  const byId = new Map(relationships.map((relationship) => [relationship.id, relationship]));
  const rows = new Map<string, { relationship: SchemaRelationship; row: RelationRow }[]>();
  for (const relationship of relationships) {
    const { from, to } = relationship;
    const sides = new Set(relationship.declarations.map((item) => keyOf(item.workspace, item.table)));
    if (from.resolved) sides.add(keyOf(from.workspace, from.table));
    for (const side of [...sides].sort()) {
      const isFrom = side === keyOf(from.workspace, from.table);
      const own = [...new Set(relationship.declarations.filter((item) => keyOf(item.workspace, item.table) === side).map(({ field }) => field))];
      const bucket = rows.get(side) ?? [];
      bucket.push({
        relationship,
        row: {
          fields: isFrom && from.columns.length > 0 ? from.columns : own,
          target: isFrom ? to.table : from.table,
          cardinality: cardinalityFrom(relationship, isFrom),
          presence: isFrom ? presenceOf(relationship) : '—',
          key: describeKey(relationship, byId),
          declaredBy: [...new Set(relationship.declarations.map(({ table: name, field }) => `${name}.${field}`))],
        },
      });
      rows.set(side, bucket);
    }
  }

  return (entry) => {
    const key = keyOf(entry.workspace, entry.name);
    const all = rows.get(key) ?? [];
    // Two declarations of one table are listed apart; each shows what its own file states.
    const own = (copies.get(key) ?? 0) < 2
      ? all
      : all.filter(({ relationship }) => relationship.declarations.some(({ source }) => source.file === entry.source.file));
    return own.map(({ row }) => row);
  };
}

function cardinalityFrom({ cardinality, ambiguous }: SchemaRelationship, isFrom: boolean): string {
  const read = cardinality === undefined ? 'not read' : cardinality === 'many-to-one' && !isFrom ? 'one-to-many' : cardinality;
  return ambiguous === undefined ? read : `${read} (ambiguous)`;
}

/** Whether a row of the key's table must have a related row. Nothing is said for the other end. */
function presenceOf({ cardinality, nullable }: SchemaRelationship): string {
  if (cardinality === 'many-to-many') return '—';
  return nullable === undefined ? '_unknown_' : nullable ? 'optional' : 'required';
}

function describeKey(relationship: SchemaRelationship, byId: ReadonlyMap<string, SchemaRelationship>): string {
  const { from, to, through, ambiguous } = relationship;
  const named = ({ from: end }: SchemaRelationship): string =>
    end.columns.length === 0 ? `${code(end.table)} (column not read)` : code(`${end.table}.${end.columns.join(', ')}`);
  if (ambiguous !== undefined) {
    return `one of ${ambiguous.map((id) => byId.get(id)).filter((item) => item !== undefined).map(named).join(', ')}`;
  }
  if (through !== undefined) return `through ${code(through)}`;
  if (from.columns.length === 0) return '_not read_';
  return `${named(relationship)}${to.columns.length === 0 ? '' : ` → ${code(`${to.table}.${to.columns.join(', ')}`)}`}`;
}
