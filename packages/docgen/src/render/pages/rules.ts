import type { GenerationContext } from '../../types/core.js';
import type { RunResult } from '../../pipeline.js';
import type { RenderedFile } from '../index.js';
import { logicOf } from '../../logic/evidence.js';
import type { RunLogic } from '../../logic/evidence.js';
import { splitKey } from '../../logic/record.js';
import { rulesOf } from '../../logic/rules.js';
import type { Rule, UnitRules } from '../../logic/rules.js';
import type { UnitKey } from '../../logic/project.js';
import { compareStrings } from '../../util/sort.js';
import { code, note, renderFrontMatter, scopePageFingerprint, section, sourceLink } from '../markdown.js';

export const RULES_FILE = 'rules.md';
/** Beyond this the page stops listing and says how much it left out. */
const MAX_PAGE_BYTES = 900_000;

/** Decision rules of every handler, and of the functions handlers call. */
export interface RuleBook {
  /** Entry (`POST /refund`) to the units with rules that it uses, its handler first. */
  readonly entries: readonly { readonly entry: string; readonly units: readonly UnitKey[] }[];
  readonly units: ReadonlyMap<UnitKey, UnitRules>;
  /** Entries whose handler was read and makes no decision of its own or in what it calls directly. */
  readonly without: number;
  /** Entries whose handler could not be read. */
  readonly unread: number;
}

export async function collectRules(logic: RunLogic): Promise<RuleBook> {
  const { project, evidence } = logic;
  const read = new Map<UnitKey, UnitRules>();
  const rulesAt = async (key: UnitKey): Promise<UnitRules | undefined> => {
    const known = read.get(key);
    if (known !== undefined) return known;
    const found = await project.unit(key);
    if (found === undefined || found.unit.kind === 'class' || found.unit.kind === 'field' || found.unit.kind === 'constant') return undefined;
    const file = await project.file(found.file);
    if (file === undefined) return undefined;
    const rules = await rulesOf(project, file, found.unit);
    read.set(key, rules);
    return rules;
  };

  const entries: { entry: string; units: UnitKey[] }[] = [];
  let without = 0;
  for (const [entry, roots] of Object.entries(evidence.entries)) {
    const units: UnitKey[] = [];
    // The handler, what it calls, and what that calls: `refund` behind a service method.
    let frontier: readonly UnitKey[] = roots;
    const seen = new Set<UnitKey>(roots);
    for (let depth = 0; depth < 3; depth += 1) {
      const next: UnitKey[] = [];
      for (const key of frontier) {
        const rules = await rulesAt(key);
        if (rules !== undefined && rules.rules.length > 0) units.push(key);
        for (const dep of evidence.units[key]?.deps ?? []) if (!seen.has(dep)) { seen.add(dep); next.push(dep); }
      }
      frontier = next;
    }
    if (units.length === 0) without += 1;
    else entries.push({ entry, units });
  }
  return {
    entries: entries.sort((a, b) => compareStrings(a.entry, b.entry)),
    units: new Map([...read].filter(([, rules]) => rules.rules.length > 0).sort(([a], [b]) => compareStrings(a, b))),
    without,
    unread: Object.keys(evidence.unread).length,
  };
}

const memo = new WeakMap<RunResult, Promise<RuleBook>>();

export function rulesOfRun(run: RunResult): Promise<RuleBook> {
  const existing = memo.get(run);
  if (existing !== undefined) return existing;
  const reading = logicOf(run).then(collectRules);
  memo.set(run, reading);
  return reading;
}

/** One rule as a sentence, without its source link. */
export function sayRule(rule: Rule, first: boolean): string {
  const when = rule.when.map((condition, index) => {
    const otherwise = condition.startsWith('otherwise, ');
    const text = otherwise ? condition.slice('otherwise, '.length) : condition;
    const word = index === 0 ? (otherwise ? 'Otherwise, when ' : 'When ') : otherwise ? 'otherwise, when ' : /^(?:inside|none|no case) ?/.test(text) ? '' : 'when ';
    return `${word}${text}`;
  }).join(', and ');
  const lead = when === '' ? (first ? '' : 'Otherwise ') : `${when}: `;
  const outcome = lead === '' ? `${rule.outcome.charAt(0).toUpperCase()}${rule.outcome.slice(1)}` : rule.outcome;
  const edges = rule.edges.length === 0 ? '' : ` ${rule.edges.join('; ')} does not meet this condition.`;
  return `${lead}${outcome}.${edges}`;
}

const linkTarget = (link: string): string => /\]\(([^)]*)\)$/.exec(link)?.[1] ?? '';

export async function rulesPage(run: RunResult, outDir: string): Promise<RenderedFile | undefined> {
  if (!run.config.evidence.enabled) return undefined;
  const { evidence } = await logicOf(run);
  if (Object.keys(evidence.entries).length === 0) return undefined;
  const contents = scopePageFingerprint(renderRulesPage(await rulesOfRun(run), run.context, outDir));
  return { path: `${outDir}/${RULES_FILE}`, contents };
}

export function renderRulesPage(book: RuleBook, context: GenerationContext, outDir: string): string {
  const parts = [
    renderFrontMatter({ title: 'Decision rules', confidence: 'verified', context }),
    '# Decision rules\n\n',
    note([
      'What each handler, and the functions it calls, decides, in the order the code decides it. Read from the code',
      'without a model. A rule that returns, responds or raises ends the function, so a later rule applies only when no earlier one did.',
      'A condition too involved to put into words is shown as code. These are the rules the code applies; whether they are the intended ones is for a reader to say.',
      'Middleware, database constraints and code in other services are not covered here.',
    ]),
    `${book.entries.length} entry point(s) make decisions, using ${book.units.size} function(s). ${book.without} make none that could be read.${book.unread === 0 ? '' : ` ${book.unread} have a handler that could not be read.`}\n\n`,
  ];
  if (book.entries.length === 0) return parts.join('');

  const label = (key: UnitKey): string => code(splitKey(key).symbol);
  const usedBy = new Map<UnitKey, string[]>();
  for (const { entry, units } of book.entries) for (const unit of units) usedBy.set(unit, [...(usedBy.get(unit) ?? []), entry]);

  let size = 0;
  let left = 0;
  const functions: string[] = [];
  for (const [key, unit] of book.units) {
    const users = usedBy.get(key) ?? [];
    if (users.length === 0) continue;
    const first = unit.rules[0] as Rule;
    const body = [
      `### ${code(unit.symbol)}\n\n${sourceLink({ file: unit.file, line: first.line }, outDir)} · used by ${users.slice(0, 5).map(code).join(', ')}${users.length > 5 ? ` and ${users.length - 5} more` : ''}\n\n`,
      ...unit.rules.map((rule, index) => `${index + 1}. ${sayRule(rule, index === 0)} [L${rule.line}](${linkTarget(sourceLink({ file: unit.file, line: rule.line }, outDir))})\n`),
      unit.omitted === 0 ? '' : `\n_${unit.omitted} more not shown._\n`,
      '\n',
    ].join('');
    if (size + body.length > MAX_PAGE_BYTES) { left += 1; continue; }
    size += body.length;
    functions.push(body);
  }

  parts.push(section('By entry point', book.entries.map(({ entry, units }) => `- ${code(entry)}: ${units.map(label).join(', ')}\n`).join('')));
  parts.push(section('Rules', `${functions.join('')}${left === 0 ? '' : `_${left} more function(s) are not shown because the page would be too large._\n`}`));
  return parts.join('');
}
