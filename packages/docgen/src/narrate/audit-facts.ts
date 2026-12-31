import { openAccess } from '../analysis/access.js';
import type { RunResult } from '../pipeline.js';
import type { ConfigResult, EndpointsResult, JobsResult, SchemaResult } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';
import type { DocReference, RepoReferences } from './audit-mechanical.js';
import type { AuditFact } from './audit-types.js';

/**
 * The facts a document is checked against.
 *
 * Built only from static extraction and from the filesystem. Each fact has a
 * short id, and a model finding must name one: a finding that cannot say which
 * recorded fact a sentence conflicts with is an opinion, and is discarded.
 */

const LIMITS = Object.freeze({ endpoints: 300, tables: 120, fieldsPerTable: 30, jobs: 120, env: 200, scripts: 120 });

export interface FactsBlock {
  readonly facts: readonly AuditFact[];
  /** Kinds whose list was cut short; absence from such a list proves nothing. */
  readonly truncated: readonly AuditFact['kind'][];
}

/** Repository-wide facts, identical for every document in a run. */
export function buildRepoFacts(run: RunResult, repo: RepoReferences): FactsBlock {
  const facts: AuditFact[] = [];
  const truncated: AuditFact['kind'][] = [];
  const take = <T>(kind: AuditFact['kind'], items: readonly T[], limit: number): readonly T[] => {
    if (items.length > limit) truncated.push(kind);
    return items.slice(0, limit);
  };

  const endpoints = (run.results.get('endpoints') as EndpointsResult | undefined)?.entries ?? [];
  for (const [index, entry] of take('endpoint', endpoints, LIMITS.endpoints).entries()) {
    const guards = entry.middleware.length === 0 ? openAccess(entry) ?? 'no guard declared on the route' : `guards: ${entry.middleware.join(', ')}`;
    facts.push({
      id: `E${index + 1}`,
      kind: 'endpoint',
      text: `${entry.method} ${entry.path} (${guards})`,
      source: entry.source,
    });
  }

  const tables = (run.results.get('schema') as SchemaResult | undefined)?.entries ?? [];
  for (const [index, entry] of take('table', tables, LIMITS.tables).entries()) {
    const fields = entry.fields.slice(0, LIMITS.fieldsPerTable).map((field) => field.name);
    const more = entry.fields.length > fields.length ? `, and ${entry.fields.length - fields.length} more` : '';
    facts.push({
      id: `T${index + 1}`,
      kind: 'table',
      text: `${entry.kind} \`${entry.name}\`${entry.modelName === undefined ? '' : ` (model ${entry.modelName})`}; fields: ${fields.join(', ') || 'none read'}${more}`,
      source: entry.source,
    });
  }

  const jobs = (run.results.get('jobs') as JobsResult | undefined)?.entries ?? [];
  for (const [index, entry] of take('job', jobs, LIMITS.jobs).entries()) {
    const detail = [
      entry.kind,
      entry.schedule === undefined ? undefined : `schedule ${entry.schedule}`,
      entry.channel === undefined ? undefined : `channel ${entry.channel}`,
      entry.runtime === undefined ? undefined : entry.runtime,
    ].filter((part): part is string => part !== undefined);
    facts.push({ id: `J${index + 1}`, kind: 'job', text: `job \`${entry.name}\` (${detail.join(', ')})`, source: entry.source });
  }

  const config = (run.results.get('config') as ConfigResult | undefined)?.entries ?? [];
  for (const [index, entry] of take('env', config, LIMITS.env).entries()) {
    const usage = entry.reads.length === 0 ? 'declared, not read by scanned code' : `read in ${entry.reads.length} place(s)`;
    const source = entry.reads[0] ?? entry.declarations[0];
    facts.push({
      id: `V${index + 1}`,
      kind: 'env',
      text: `${entry.kind === 'flag' ? 'flag' : 'environment variable'} \`${entry.name}\` (${usage})`,
      ...(source === undefined ? {} : { source }),
    });
  }

  const technologies = [...run.stack.technologies].sort(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a.workspace, b.workspace),
  );
  const seenTech = new Set<string>();
  for (const tech of technologies) {
    if (seenTech.has(tech.name)) continue;
    seenTech.add(tech.name);
    facts.push({
      id: `K${seenTech.size}`,
      kind: 'stack',
      text: `uses ${tech.name} (${tech.category}), proven by ${tech.evidence.file}`,
      source: tech.evidence,
    });
  }

  const scripts = [...repo.scripts.entries()].sort((a, b) => compareStrings(a[0], b[0]));
  for (const [index, [name, file]] of take('script', scripts, LIMITS.scripts).entries()) {
    facts.push({ id: `S${index + 1}`, kind: 'script', text: `script \`${name}\` is defined in ${file}`, source: { file } });
  }
  if (repo.makeTargets !== undefined) {
    const targets = [...repo.makeTargets].sort(compareStrings).slice(0, 60);
    facts.push({
      id: `S${scripts.length + 1}`,
      kind: 'script',
      text: `Makefile targets: ${targets.join(', ') || 'none'}`,
      source: { file: 'Makefile' },
    });
  }

  return { facts, truncated: [...new Set(truncated)].sort(compareStrings) };
}

/** Facts about the paths one document mentions: whether each exists. */
export function buildPathFacts(references: readonly DocReference[]): readonly AuditFact[] {
  const subjects = new Map<string, boolean>();
  for (const reference of references) {
    if (reference.kind === 'path' && !subjects.has(reference.subject)) subjects.set(reference.subject, reference.present);
  }
  return [...subjects.entries()]
    .sort((a, b) => compareStrings(a[0], b[0]))
    .slice(0, 80)
    .map(([subject, present], index) => ({
      id: `P${index + 1}`,
      kind: 'path' as const,
      text: `\`${subject}\` ${present ? 'exists' : 'does not exist'} in this repository`,
      ...(present ? { source: { file: subject } } : {}),
    }));
}

/** The facts as shown to the model, one per line, id first. */
export function renderFactsBlock(block: FactsBlock, pathFacts: readonly AuditFact[]): string {
  const all = [...block.facts, ...pathFacts];
  if (all.length === 0) return '_No facts were extracted from this repository._';
  const lines = all.map((fact) => `- ${fact.id}: ${fact.text}`);
  if (block.truncated.length > 0) {
    lines.push(
      '',
      `Note: the ${block.truncated.join(', ')} list was cut short. Something missing from a cut list ` +
        'may still exist; do not report it as a contradiction.',
    );
  }
  return lines.join('\n');
}
