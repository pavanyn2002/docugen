import { workspaceLabel } from '../../detect/ownership.js';
import { toPosix } from '../../util/paths.js';
import { isPlainlyBenignDefault } from '../../privacy/benign.js';
import type { ConfigEntry, JobEntry, SchemaEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import type { PlanContext, SectionSpec, UnitSpec } from '../types.js';
import { EvidenceSet } from './items-evidence.js';
import type { RelatedSources } from './items-evidence.js';
import { batches, codeSpan, guideLink, plainText, sectionId, unitSlug } from './shared.js';

/**
 * Units for tables, background jobs and settings.
 *
 * Every heading and fact line here is printed from extraction, so the model is
 * only ever asked to explain a thing the static lane has already shown exists.
 */

const TABLES_PER_UNIT = 6;
const JOBS_PER_UNIT = 8;
const SETTINGS_PER_UNIT = 12;
const MAX_FILES = 10;

const FRAME =
  'The facts block and the fact line under each heading were read from the code by a parser and are ' +
  'verified; do not restate or contradict them. The headings are fixed. Write only what the numbered ' +
  'excerpts show, and leave a section out when they show nothing for it.';

/**
 * Drop a section whose id has already been used in the unit.
 *
 * Section ids are derived from the entry's own unique id, so a repeat is the
 * same entry listed twice. Numbering repeats by position, as this once did,
 * made an id depend on what happened to sort before it.
 */
export function uniqueSections(sections: readonly SectionSpec[]): readonly SectionSpec[] {
  const seen = new Set<string>();
  return sections.filter((section) => {
    if (seen.has(section.id)) return false;
    seen.add(section.id);
    return true;
  });
}

// ── data model ───────────────────────────────────────────────────────────────

export async function planDataModelUnits(context: PlanContext, related: RelatedSources): Promise<readonly UnitSpec[]> {
  const tables = context.bundle.schema?.entries ?? [];
  const byFile = new Map<string, SchemaEntry[]>();
  for (const table of tables) byFile.set(table.source.file, [...(byFile.get(table.source.file) ?? []), table]);

  const units: UnitSpec[] = [];
  let order = 0;
  for (const file of [...byFile.keys()].sort(compareStrings)) {
    const inFile = [...(byFile.get(file) ?? [])].sort(
      (a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id),
    );
    for (const [index, batch] of batches(inFile, TABLES_PER_UNIT).entries()) {
      const evidence = new EvidenceSet(MAX_FILES);
      for (const table of batch) evidence.add(table.source);
      for (const table of batch) evidence.addAll(related.touching(table.source, 3));
      const requests = await evidence.requests(context.root);
      if (requests.length === 0) continue;

      const workspace = batch[0]?.workspace;
      units.push({
        id: `data-model:${file}${index === 0 ? '' : `#${index + 1}`}`,
        slug: unitSlug('data-model', file, index === 0 ? '' : String(index + 1)),
        page: 'data-model',
        title: `${workspace === undefined || workspace === '' ? '' : `${workspaceLabel(workspace)}: `}${plainText(file)}${index === 0 ? '' : ` (part ${index + 1})`}`,
        order: order++,
        task:
          `Describe the database tables declared in \`${file}\`: what a row of each represents, what its ` +
          `key fields hold, and how the tables relate. ${FRAME}`,
        sections: uniqueSections(batch.map((table) => tableSection(context, table))),
        facts: batch.map(tableFacts).join('\n'),
        evidence: requests,
      });
    }
  }
  return units;
}

function tableSection(context: PlanContext, table: SchemaEntry): SectionSpec {
  const keys = table.fields.filter((field) => field.isPrimaryKey === true).map((field) => codeSpan(field.name));
  const relations = table.relations.map(
    (relation) =>
      `${codeSpan(relation.field)} → ${codeSpan(relation.targetModel)}${relation.cardinality === undefined ? '' : ` (${plainText(relation.cardinality)})`}`,
  );
  const fact = [
    `Declared at ${guideLink(context, table.source)}.`,
    `${table.fields.length} field${table.fields.length === 1 ? '' : 's'}.`,
    keys.length === 0 ? 'No primary key was read from the declaration.' : `Primary key: ${keys.join(', ')}.`,
    relations.length === 0 ? '' : `Relations: ${relations.join('; ')}.`,
  ]
    .filter((part) => part !== '')
    .join(' ');

  return {
    id: sectionId('table', table.name, table.id),
    heading:
      codeSpan(table.name) +
      (table.modelName === undefined || table.modelName === table.name ? '' : ` (model ${codeSpan(table.modelName)})`),
    about:
      'What a row of this table represents, what its key fields hold, and how it relates to other tables — ' +
      'from the model definition and the code shown that reads or writes it. Do not infer meaning from the ' +
      'table name alone.',
    fact,
  };
}

function tableFacts(table: SchemaEntry): string {
  const fields = table.fields
    .slice(0, 40)
    .map((field) => `${field.name}: ${field.type}${field.isPrimaryKey === true ? ' (PK)' : ''}${field.nullable === true ? '?' : ''}`)
    .join(', ');
  const relations =
    table.relations.length === 0
      ? ''
      : ` — relations: ${table.relations
          .map((relation) => `${relation.field} → ${relation.targetModel}${relation.cardinality === undefined ? '' : ` [${relation.cardinality}]`}`)
          .join(', ')}`;
  return `- ${table.kind} \`${table.name}\` — ${table.source.file} — fields: ${fields}${table.fields.length > 40 ? ', …' : ''}${relations}`;
}

// ── background jobs ──────────────────────────────────────────────────────────

export async function planJobUnits(context: PlanContext): Promise<readonly UnitSpec[]> {
  const jobs = context.bundle.jobs?.entries ?? [];
  if (jobs.length === 0) return [];
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const surfaces = context.surfaces.filter((surface) => surface.kind === 'job');

  const groups: { id: string; title: string; jobs: readonly JobEntry[]; files: readonly string[] }[] = [];
  const placed = new Set<string>();
  for (const surface of surfaces) {
    const members = surface.jobs.map((id) => byId.get(id)).filter((job): job is JobEntry => job !== undefined);
    if (members.length === 0) continue;
    for (const job of members) placed.add(job.id);
    groups.push({ id: `jobs:${surface.id}`, title: surface.title, jobs: sortJobs(members), files: surface.sourceFiles });
  }
  // Jobs the chunker did not place in a surface are still documented, in batches.
  const loose = sortJobs(jobs.filter((job) => !placed.has(job.id)));
  for (const [index, batch] of batches(loose, JOBS_PER_UNIT).entries()) {
    groups.push({ id: `jobs:other:${index + 1}`, title: `Other background jobs (${index + 1})`, jobs: batch, files: [] });
  }

  const units: UnitSpec[] = [];
  for (const [order, group] of groups.entries()) {
    const evidence = new EvidenceSet(MAX_FILES);
    for (const job of group.jobs) evidence.addAll([job.handler, job.source]);
    for (const file of [...group.files].sort(compareStrings)) evidence.add({ file });
    const requests = await evidence.requests(context.root);
    if (requests.length === 0) continue;

    units.push({
      id: group.id,
      slug: unitSlug(group.id),
      page: 'jobs',
      title: plainText(group.title),
      order,
      task:
        'Describe each background job below: what it does when it runs, what it reads and writes, and what ' +
        `triggers or enqueues it. ${FRAME}`,
      sections: uniqueSections(group.jobs.map((job) => jobSection(context, job))),
      facts: group.jobs
        .map((job) => `- job \`${job.name}\` (${job.kind}) — ${triggerOf(job)} — ${job.source.file}`)
        .join('\n'),
      evidence: requests,
    });
  }
  return units;
}

function sortJobs(jobs: readonly JobEntry[]): readonly JobEntry[] {
  return [...jobs].sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id));
}

function triggerOf(job: JobEntry): string {
  if (job.schedule !== undefined) return `schedule \`${job.schedule}\``;
  if (job.channel !== undefined) return `messages on \`${job.channel}\``;
  return 'trigger not determined';
}

function jobSection(context: PlanContext, job: JobEntry): SectionSpec {
  const fact = [
    `Kind: ${plainText(job.kind)}.`,
    job.schedule === undefined ? '' : `Schedule: ${codeSpan(job.schedule)}.`,
    job.channel === undefined ? '' : `Queue or channel: ${codeSpan(job.channel)}.`,
    job.schedule === undefined && job.channel === undefined ? 'Its trigger was not determined.' : '',
    job.runtime === undefined ? '' : `Runtime: ${plainText(job.runtime)}.`,
    `Declared at ${guideLink(context, job.source)}.`,
  ]
    .filter((part) => part !== '')
    .join(' ');

  return {
    id: sectionId('job', job.name, job.id),
    heading: codeSpan(job.name),
    about:
      'What this job does when it runs, what it reads and writes, and what triggers or enqueues it, as far ' +
      'as the excerpts show.',
    fact,
  };
}

// ── configuration ────────────────────────────────────────────────────────────

export async function planConfigurationUnits(context: PlanContext): Promise<readonly UnitSpec[]> {
  const settings = [...(context.bundle.config?.entries ?? [])]
    // A setting nothing reads has no code to explain it from.
    .filter((entry) => entry.reads.length > 0)
    .sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id));

  // Grouped by the file that first reads them, like tables by the file that
  // declares them. Numbering batches across the whole list made every later
  // unit change identity when a setting was added early in the alphabet, which
  // rewrote them all and detached their recorded answers.
  const byFile = new Map<string, ConfigEntry[]>();
  for (const entry of settings) {
    const file = toPosix(entry.reads[0]?.file ?? '');
    byFile.set(file, [...(byFile.get(file) ?? []), entry]);
  }

  const units: UnitSpec[] = [];
  let order = 0;
  for (const file of [...byFile.keys()].sort(compareStrings)) {
    for (const [index, batch] of batches(byFile.get(file) ?? [], SETTINGS_PER_UNIT).entries()) {
      const evidence = new EvidenceSet(MAX_FILES + 4);
      // One read site per setting first, so every setting has evidence before any gets a second.
      for (const entry of batch) evidence.add(entry.reads[0]);
      for (const entry of batch) evidence.addAll(entry.reads.slice(1, 3));
      const requests = await evidence.requests(context.root);
      if (requests.length === 0) continue;

      const part = index === 0 ? '' : `#${index + 1}`;
      units.push({
        id: `configuration:${file}${part}`,
        slug: unitSlug('configuration', file, part),
        page: 'configuration',
        title: `Settings read in ${plainText(file)}${index === 0 ? '' : ` (part ${index + 1})`}`,
        order: order++,
        task:
          'Explain what each setting below controls, based only on how its value is used in the code shown. ' +
          `Never state or guess a value. ${FRAME}`,
        sections: uniqueSections(batch.map((entry) => settingSection(context, entry))),
        facts: batch.map(settingFacts).join('\n'),
        evidence: requests,
      });
    }
  }
  return units;
}

/**
 * A literal default that is safe to print on a verified line.
 *
 * Not "does it look like a secret" but "is it plainly harmless": see
 * privacy/benign.ts. A connection string under `MSSQL_CONN` or a PIN under
 * `ADMIN_PIN` matches no secret pattern and was printed here.
 */
function printableDefault(entry: ConfigEntry): string | undefined {
  if (entry.defaultValue === undefined || entry.isSecretLike) return undefined;
  return isPlainlyBenignDefault(entry.name, entry.defaultValue) ? entry.defaultValue : undefined;
}

function settingSection(context: PlanContext, entry: ConfigEntry): SectionSpec {
  const reads = entry.reads.slice(0, 3).map((ref) => guideLink(context, ref));
  const fallback = printableDefault(entry);
  const fact = [
    `Read at ${reads.join(', ')}${entry.reads.length > 3 ? ` and ${entry.reads.length - 3} more place(s)` : ''}.`,
    entry.declarations.length === 0
      ? 'Not declared in an example or schema file.'
      : `Declared in ${[...new Set(entry.declarations.map((ref) => codeSpan(ref.file)))].sort(compareStrings).join(', ')}.`,
    fallback !== undefined
      ? `Default in code: ${codeSpan(fallback)}.`
      : entry.defaultValue !== undefined
        ? 'It has a default in code, not shown here.'
        : 'No default in code.',
    entry.isSecretLike ? 'Its name is secret-shaped; its value is not recorded.' : '',
  ]
    .filter((part) => part !== '')
    .join(' ');

  return {
    id: sectionId('setting', entry.name, entry.id),
    heading: codeSpan(entry.name),
    about: 'What this setting controls, based on how its value is used in the code shown.',
    fact,
  };
}

function settingFacts(entry: ConfigEntry): string {
  const fallback = printableDefault(entry);
  return (
    `- ${entry.kind} \`${entry.name}\` — read in ${[...new Set(entry.reads.map((ref) => ref.file))].sort(compareStrings).join(', ')}` +
    `${fallback === undefined ? '' : ` — default \`${fallback}\``}${entry.isSecretLike ? ' — secret-shaped' : ''}`
  );
}
