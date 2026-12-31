import { createHash } from 'node:crypto';
import type { SourceRef } from '../types/core.js';
import type { EndpointsResult, JobsResult } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';
import type { FileLogic, LogicPart, LogicStatement, LogicUnit } from './read.js';
import { LogicProject, unitKey } from './project.js';
import type { NameContext, UnitKey, UnitRef } from './project.js';
import type { RunResult } from '../pipeline.js';
import { collectRules } from './rulebook.js';
import type { RuleBook, StatedRules } from './rulebook.js';

/**
 * Behavioural evidence: the normalised logic behind each endpoint and job,
 * and behind the helpers, constants, models and dependencies it reaches.
 *
 * `snapshot.json` records the shape of the API. This records what the handlers
 * do, so a changed threshold, status code, comparison or validation rule is
 * reported even though no route, column or guard changed. It says that the
 * code changed and where. It never says what the change means.
 */

/** How far calls are followed from a handler. */
export const MAX_DEPENDENCY_DEPTH = 3;
/** Backstop for a repository whose handlers reach most of its code. */
const MAX_UNITS = 40_000;

export interface EvidenceUnit {
  /** Digest of the normalised statements, including nesting and order. */
  readonly hash: string;
  /** Units this one uses directly. */
  readonly deps: readonly UnitKey[];
  /** Normalised statements, indented by nesting. */
  readonly logic: readonly string[];
  /** Calls between the nearest handler and this unit; 0 for the handler itself. */
  readonly depth: number;
}

export interface BehaviourEvidence {
  /** `POST /refund` or `job cron cleanup` to the units that serve it. */
  readonly entries: Readonly<Record<string, readonly UnitKey[]>>;
  readonly units: Readonly<Record<UnitKey, EvidenceUnit>>;
  /** Entries whose handler could not be read, with the reason. */
  readonly unread: Readonly<Record<string, string>>;
}

export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function logicLines(statements: readonly Pick<LogicStatement, 'depth' | 'text'>[]): readonly string[] {
  return statements.map((statement) => `${'  '.repeat(statement.depth)}${statement.text}`);
}

export function unitHash(statements: readonly Pick<LogicStatement, 'depth' | 'text'>[]): string {
  return digest(logicLines(statements).join('\n'));
}

const VALIDATOR = /^@(?:\w+\.)*\w*(?:validator|validates|computed_field|pre_load|post_load)\b/i;
const CONSTRUCTORS = /\.(?:constructor|__init__|__post_init__|__construct|initialize)$/;

/** Units a reference to a whole class stands for: its fields, constructor and validators. */
function classParts(file: FileLogic, unit: LogicUnit): readonly LogicUnit[] {
  return file.units.filter((candidate) => candidate.owner === unit.name &&
    (candidate.kind === 'field' || CONSTRUCTORS.test(candidate.name) || candidate.name === `${unit.name}.${unit.name.split('.').at(-1) as string}` ||
      candidate.kind === 'function' && VALIDATOR.test(candidate.statements[0]?.text ?? '')));
}

/** The units `unit` uses directly. */
export async function dependenciesOf(
  project: LogicProject,
  file: FileLogic,
  unit: Pick<LogicUnit, 'name' | 'kind' | 'owner'>,
  statements: readonly Pick<LogicStatement, 'text' | 'refs'>[],
  /** Statements in scope besides the ones read, for the types of parameters. */
  surroundings: readonly string[] = [],
): Promise<readonly UnitRef[]> {
  const context: NameContext = {
    file,
    ...(unit.owner === undefined ? {} : { owner: unit.owner }),
    texts: [...statements.map((statement) => statement.text), ...surroundings],
  };
  const found = new Map<UnitKey, UnitRef>();
  const chains = new Map<string, readonly string[]>();
  for (const statement of statements) for (const chain of statement.refs) chains.set(chain.join('.'), chain);
  for (const chain of chains.values()) {
    for (const ref of await project.resolve(context, chain)) {
      // A field's own type is part of its text. Following it into that class,
      // and its fields, would tie a handler to most of a repository's models.
      if (unit.kind === 'field' && ref.unit.kind === 'class') continue;
      const key = unitKey(ref.file, ref.unit.name);
      if (ref.file !== file.file || ref.unit.name !== unit.name) found.set(key, ref);
    }
  }
  if (unit.kind === 'class') {
    const whole = file.byName.get(unit.name);
    if (whole !== undefined) for (const part of classParts(file, whole)) found.set(unitKey(file.file, part.name), { file: file.file, unit: part });
  }
  return [...found].sort(([a], [b]) => compareStrings(a, b)).map(([, ref]) => ref);
}

/** The statement on a line and everything nested under it. */
export function regionAt(unit: LogicUnit, line: number): { readonly start: number; readonly end: number } | undefined {
  let best: number | undefined;
  for (const [index, statement] of unit.statements.entries()) {
    if (line < statement.startLine || line > statement.endLine) continue;
    const current = best === undefined ? undefined : unit.statements[best] as LogicStatement;
    // Prefer the narrowest; on a tie the first, which on a one-line file is the outermost.
    if (current === undefined || statement.endLine - statement.startLine < current.endLine - current.startLine) best = index;
  }
  if (best === undefined) return undefined;
  const depth = (unit.statements[best] as LogicStatement).depth;
  let end = best + 1;
  while (end < unit.statements.length && (unit.statements[end] as LogicStatement).depth > depth) end += 1;
  return { start: best, end };
}

/** The innermost unit covering a line. */
export function unitAt(file: FileLogic, line: number): LogicUnit | undefined {
  let best: LogicUnit | undefined;
  for (const unit of file.units) {
    if (line < unit.startLine || line > unit.endLine) continue;
    if (best === undefined || unit.endLine - unit.startLine < best.endLine - best.startLine ||
      unit.endLine - unit.startLine === best.endLine - best.startLine && best.kind === 'class' && unit.kind !== 'class') best = unit;
  }
  return best;
}

interface Root {
  readonly key: string;
  readonly refs: readonly SourceRef[];
}

interface SyntheticUnit {
  readonly statements: readonly Pick<LogicStatement, 'depth' | 'text' | 'refs'>[];
  readonly context: LogicUnit;
}

type EndpointLike = EndpointsResult['entries'][number];
type JobLike = JobsResult['entries'][number];

/** The name an endpoint or job has in the evidence. */
export const endpointEntryKey = (entry: Pick<EndpointLike, 'method' | 'path'>): string => `${entry.method} ${entry.path}`;
export const jobEntryKey = (entry: Pick<JobLike, 'kind' | 'name'>): string => `job ${entry.kind} ${entry.name}`;

function rootsOf(endpoints: EndpointsResult | undefined, jobs: JobsResult | undefined): readonly Root[] {
  const refs = (entry: { readonly handler?: SourceRef; readonly source: SourceRef }): readonly SourceRef[] =>
    entry.handler === undefined || entry.handler.file === entry.source.file && entry.handler.line === entry.source.line ? [entry.source] : [entry.handler, entry.source];
  return [
    ...(endpoints?.entries ?? []).map((entry) => ({ key: endpointEntryKey(entry), refs: refs(entry) })),
    ...(jobs?.entries ?? []).map((entry) => ({ key: jobEntryKey(entry), refs: refs(entry) })),
  ];
}

/** Read the evidence behind every endpoint and job of a run. */
export async function collectEvidence(args: {
  readonly project: LogicProject;
  readonly endpoints?: EndpointsResult;
  readonly jobs?: JobsResult;
}): Promise<BehaviourEvidence> {
  const { project } = args;
  const roots = rootsOf(args.endpoints, args.jobs);
  const entries = new Map<string, Set<UnitKey>>();
  const unread = new Map<string, string>();
  const synthetic = new Map<UnitKey, SyntheticUnit>();
  const queue: { readonly key: UnitKey; readonly depth: number }[] = [];
  const queued = new Set<UnitKey>();
  const enqueue = (key: UnitKey, depth: number): void => {
    if (queued.has(key) || queued.size >= MAX_UNITS) return;
    queued.add(key);
    queue.push({ key, depth });
  };

  // Lines registered per file, so one route of a multi-line table ends where the next begins.
  const registered = new Map<string, number[]>();
  for (const root of roots) for (const ref of root.refs) if (ref.line !== undefined) registered.set(ref.file, [...(registered.get(ref.file) ?? []), ref.line]);
  for (const [file, lines] of registered) registered.set(file, [...new Set(lines)].sort((a, b) => a - b));

  for (const root of roots) {
    const keys = entries.get(root.key) ?? new Set<UnitKey>();
    let reason: string | undefined;
    for (const ref of root.refs) {
      const file = await project.file(ref.file);
      if (file === undefined) { reason ??= `${ref.file} is not in a language whose logic is read`; continue; }
      const unit = ref.line === undefined ? undefined : unitAt(file, ref.line);
      if (unit === undefined || ref.line === undefined) { reason ??= `no code found at ${ref.file}${ref.line === undefined ? '' : `:${ref.line}`}`; continue; }
      const at = regionAt(unit, ref.line);
      const header = unit.statements[0] as LogicStatement;
      const nextLine = registered.get(ref.file)?.find((line) => line > (ref.line as number)) ?? Number.POSITIVE_INFINITY;
      const shared = nextLine <= (at === undefined ? unit.endLine : (unit.statements[at.end - 1] as LogicStatement).endLine);

      if (unit.kind === 'class') {
        // A class serves the route itself (a class-based view, a resource).
        keys.add(unitKey(file.file, unit.name));
        for (const member of file.units) if (member.owner === unit.name && member.kind === 'function') keys.add(unitKey(file.file, member.name));
      } else if (at === undefined || at.start === 0 && !(shared && header.parts !== undefined)) {
        keys.add(unitKey(file.file, unit.name));
        const owner = unit.owner === undefined ? undefined : file.byName.get(unit.owner);
        // Class-level guards, prefixes and filters apply to each of its handlers.
        if (owner?.kind === 'class') keys.add(unitKey(file.file, `${owner.name}`));
      } else {
        const region = unit.statements.slice(at.start, at.end);
        const first = region[0] as LogicStatement;
        const parts: readonly LogicPart[] | undefined = shared ? first.parts?.filter((part) => part.line >= (ref.line as number) && part.line < nextLine) : undefined;
        const statements = parts !== undefined && parts.length > 0
          ? parts.map((part) => ({ depth: 0, text: part.text, refs: part.refs }))
          : region.map((statement) => ({ depth: statement.depth - first.depth, text: statement.text, refs: statement.refs }));
        let key = unitKey(file.file, `@${root.key}`);
        for (let copy = 2; synthetic.has(key); copy += 1) key = unitKey(file.file, `@${root.key}~${copy}`);
        synthetic.set(key, { statements, context: unit });
        keys.add(key);
      }
    }
    if (keys.size === 0) unread.set(root.key, reason ?? 'its handler has no recorded location');
    else entries.set(root.key, keys);
  }
  for (const keys of entries.values()) for (const key of keys) enqueue(key, 0);

  const units = new Map<UnitKey, EvidenceUnit>();
  for (let index = 0; index < queue.length; index += 1) {
    const { key, depth } = queue[index] as { readonly key: UnitKey; readonly depth: number };
    const made = synthetic.get(key);
    const found = made === undefined ? await project.unit(key) : undefined;
    const file = await project.file(key.slice(0, key.indexOf('#')));
    const unit = made?.context ?? found?.unit;
    if (file === undefined || unit === undefined) continue;
    const statements = made?.statements ?? unit.statements;
    const deps = depth >= MAX_DEPENDENCY_DEPTH ? [] : await dependenciesOf(
      project, file, made === undefined ? unit : { ...unit, name: key.slice(key.indexOf('#') + 1), kind: 'statement' }, statements,
      made === undefined ? [] : [(unit.statements[0] as LogicStatement).text],
    );
    const depKeys = deps.map((dep) => unitKey(dep.file, dep.unit.name));
    units.set(key, { hash: unitHash(statements), deps: depKeys, logic: logicLines(statements), depth });
    for (const dep of depKeys) enqueue(dep, depth + 1);
  }

  const sorted = <T>(map: ReadonlyMap<string, T>): Record<string, T> => Object.fromEntries([...map].sort(([a], [b]) => compareStrings(a, b)));
  return {
    entries: sorted(new Map([...entries].map(([key, keys]) => [key, [...keys].sort(compareStrings)]))),
    units: sorted(new Map([...units].map(([key, unit]) => [key, { ...unit, deps: unit.deps.filter((dep) => units.has(dep)) }]))),
    unread: sorted(unread),
  };
}

/** Units reachable from an entry, nearest first. */
export function reachable(evidence: Pick<BehaviourEvidence, 'units'>, from: readonly UnitKey[]): ReadonlySet<UnitKey> {
  const seen = new Set<UnitKey>(from.filter((key) => Object.hasOwn(evidence.units, key)));
  let frontier = [...seen];
  for (let depth = 0; depth < MAX_DEPENDENCY_DEPTH && frontier.length > 0; depth += 1) {
    const next: UnitKey[] = [];
    for (const key of frontier) {
      for (const dep of evidence.units[key]?.deps ?? []) if (!seen.has(dep)) { seen.add(dep); next.push(dep); }
    }
    frontier = next;
  }
  return seen;
}

export interface RunLogic {
  readonly project: LogicProject;
  readonly evidence: BehaviourEvidence;
  readonly rules: RuleBook;
}

const memo = new WeakMap<RunResult, Promise<RunLogic>>();

/** The evidence of a run and the rules read from it, made once and shared by everything that needs them. */
export function logicOf(run: RunResult): Promise<RunLogic> {
  const existing = memo.get(run);
  if (existing !== undefined) return existing;
  const reading = readLogic(run);
  memo.set(run, reading);
  return reading;
}

async function readLogic(run: RunResult): Promise<RunLogic> {
  const { root, effectiveExclude } = run.config;
  const endpoints = run.results.get('endpoints') as EndpointsResult | undefined;
  const jobs = run.results.get('jobs') as JobsResult | undefined;
  let opened: LogicProject | undefined;
  /*
   * Evidence and rules are stored together: the second is read from files the
   * first has already parsed, so alone it would look as if it read none.
   */
  const read = async (): Promise<{ readonly evidence: BehaviourEvidence; readonly rules: StoredRules }> => {
    opened = await LogicProject.open(root, effectiveExclude);
    const evidence = await collectEvidence({ project: opened, ...(endpoints === undefined ? {} : { endpoints }), ...(jobs === undefined ? {} : { jobs }) });
    const rules = await collectRules(opened, evidence);
    return { evidence, rules: { ...rules, units: [...rules.units] } };
  };
  const { evidence, rules } = run.derive === undefined ? await read()
    : await run.derive('logic', [endpoints?.entries ?? null, jobs?.entries ?? null], read);
  return { project: opened ?? await LogicProject.open(root, effectiveExclude), evidence, rules: { ...rules, units: new Map(rules.units) } };
}

type StoredRules = Omit<RuleBook, 'units'> & { readonly units: readonly (readonly [UnitKey, StatedRules])[] };

/**
 * How many entries reach each unit. A logger or response helper that most
 * handlers share says little about any one of them.
 */
export function sharedUnits(evidence: BehaviourEvidence): ReadonlySet<UnitKey> {
  const total = Object.keys(evidence.entries).length;
  if (total < 20) return new Set();
  const counts = new Map<UnitKey, number>();
  for (const roots of Object.values(evidence.entries)) for (const key of reachable(evidence, roots)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count > total / 2).map(([key]) => key));
}

/** Entries that reach any of the units, sorted. */
export function entriesReaching(evidence: BehaviourEvidence, keys: ReadonlySet<UnitKey>): ReadonlyMap<UnitKey, readonly string[]> {
  const found = new Map<UnitKey, string[]>();
  for (const [entry, roots] of Object.entries(evidence.entries)) {
    for (const key of reachable(evidence, roots)) {
      if (!keys.has(key)) continue;
      const entries = found.get(key);
      if (entries === undefined) found.set(key, [entry]);
      else entries.push(entry);
    }
  }
  return found;
}
