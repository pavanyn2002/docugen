import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import {
  CSHARP_TREE_IGNORE_GLOBS,
  argumentValue,
  baseTextsOf,
  compact,
  literalOf,
  modifiersOf,
  readPendingConstants,
  resolveConstants,
  simpleTypeName,
  stringExpr,
  typeText,
} from '../csharp-tree.js';
import { readQuartz } from './dotnet-quartz.js';
import type { QuartzFacts, QuartzTrigger } from './dotnet-quartz.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Background work in .NET services: hosted services, Hangfire recurring jobs
 * and Quartz.NET jobs with their triggers, read from the C# syntax tree.
 *
 * A schedule is recorded exactly as written — `Cron.Daily` stays `Cron.Daily`
 * — because translating Hangfire's helpers to a cron string would state a time
 * of day the source does not.
 */

export interface DotnetJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

const HINT = /\bBackgroundService\b|\bIHostedService\b|\bAddOrUpdate\b|\bIJob\b|\bWith(?:Cron|Simple)?Schedule\b|\bJobBuilder\b|\bAddJob\b/;
/** Files that may hold a Quartz trigger, job registration or `(typeof(T), trigger)` pair. */
const QUARTZ_HINT = /Schedule|AddJob|JobBuilder|\btypeof\s*\(/;
const HOSTED_ROOTS: readonly string[] = Object.freeze(['BackgroundService', 'IHostedService']);
const MANAGER_TYPE = /^I?RecurringJobManager(?:V2)?$/;

/** A class as far as jobs are concerned. */
interface JobClass {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly bases: readonly string[];
  readonly isAbstract: boolean;
  /** Implements `IJob`, and the file or the class shows it is Quartz's `IJob`. */
  readonly isQuartzJob: boolean;
}

/** What one file says about jobs, read from its tree once. */
interface FileJobs {
  readonly classes: readonly JobClass[];
  readonly hangfire: readonly JobEntry[];
  readonly gaps: readonly Gap[];
  readonly quartz: QuartzFacts;
  readonly syntaxGap?: Gap;
}

export async function extractDotnetJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<DotnetJobsResult> {
  const files = (
    await fg(['**/*.cs'], {
      cwd: args.root,
      ignore: [...args.exclude, ...CSHARP_TREE_IGNORE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const sources = new Map<string, string>();
  for (const file of files) {
    try {
      sources.set(file, await readRepoText(path.join(args.root, file)));
    } catch {
      continue;
    }
  }
  if (![...sources.values()].some((text) => HINT.test(text))) return { entries: [], gaps: [] };
  await loadGrammar('c_sharp');

  const read = new Map<string, FileJobs>();
  const factsOf = (file: string): FileJobs => {
    let facts = read.get(file);
    if (facts === undefined) {
      facts = readFileJobs(file, sources.get(file) ?? '');
      read.set(file, facts);
    }
    return facts;
  };

  // A worker usually derives from a project base class, declared in another
  // file, rather than from BackgroundService itself. Collect every class that
  // reaches a hosted-service base, to a fixed point, before listing anything.
  // Quartz jobs the same way: bitwarden's jobs derive from an abstract
  // `BaseJob : IJob` in another project.
  const hostedBases = new Set<string>(HOSTED_ROOTS);
  const quartzBases = new Set<string>();
  for (let pass = 0; pass <= sources.size; pass += 1) {
    const names = wordPattern(new Set([...hostedBases, ...quartzBases, 'IJob']));
    let grew = false;
    for (const [file, contents] of sources) {
      if (!names.test(contents)) continue;
      for (const cls of factsOf(file).classes) {
        if (!hostedBases.has(cls.name) && cls.bases.some((base) => hostedBases.has(base))) {
          hostedBases.add(cls.name);
          grew = true;
        }
        if (!quartzBases.has(cls.name) && (cls.isQuartzJob || cls.bases.some((base) => quartzBases.has(base)))) {
          quartzBases.add(cls.name);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  for (const [file, contents] of sources) if (HINT.test(contents)) factsOf(file);

  return combine([...read.values()], hostedBases);
}

/** Matches any of `names` as a whole word. Names are C# identifiers, so need no escaping. */
function wordPattern(names: ReadonlySet<string>): RegExp {
  return new RegExp(`\\b(?:${[...names].sort(compareStrings).join('|')})\\b`);
}

/**
 * Read the jobs one file declares. Synchronous: the `c_sharp` grammar must
 * have been loaded with `loadGrammar`.
 *
 * `hostedBases` names classes known, from other files, to be hosted services;
 * a class deriving from one is a hosted service too.
 */
export function parseDotnetJobs(
  file: string,
  contents: string,
  hostedBases: ReadonlySet<string> = new Set(HOSTED_ROOTS),
): DotnetJobsResult {
  return combine([readFileJobs(file, contents)], hostedBases);
}

function readFileJobs(file: string, contents: string): FileJobs {
  return withTreeSync('c_sharp', contents, (root) => {
    const constants = resolveConstants(readPendingConstants(root));
    const mentionsQuartz = descendants(root, 'identifier').some((identifier) => identifier.text === 'Quartz');
    const classes = descendants(root, 'class_declaration').flatMap((decl): JobClass[] => {
      const name = field(decl, 'name');
      if (name === undefined) return [];
      const bases = baseTextsOf(decl).map(simpleTypeName);
      return [
        {
          file,
          name: name.text,
          line: lineOf(name),
          bases,
          isAbstract: modifiersOf(decl).includes('abstract'),
          isQuartzJob: bases.includes('IJob') && (mentionsQuartz || executesJobContext(decl)),
        },
      ];
    });
    const hangfire = readHangfire(file, root);
    const syntaxGap = HINT.test(contents) ? syntaxErrorGap('jobs', file, root, 'Jobs') : undefined;
    return {
      classes,
      hangfire: hangfire.entries,
      gaps: hangfire.gaps,
      quartz: QUARTZ_HINT.test(contents)
        ? readQuartz(file, root, constants)
        : { triggers: [], registrations: [], pairs: [] },
      ...(syntaxGap === undefined ? {} : { syntaxGap }),
    };
  });
}

/**
 * `IJob` is a common name for a project's own interface. The class is Quartz's
 * when the file names Quartz (`using Quartz;`), or when it implements Quartz's
 * own signature, `Execute(IJobExecutionContext)`.
 */
function executesJobContext(decl: SyntaxNode): boolean {
  return descendants(decl, 'method_declaration').some((method) => {
    if (field(method, 'name')?.text !== 'Execute') return false;
    const parameters = field(method, 'parameters');
    const first = parameters === undefined ? undefined : namedChildren(parameters).find((child) => child.type === 'parameter');
    return first !== undefined && simpleTypeName(typeText(field(first, 'type'))) === 'IJobExecutionContext';
  });
}

/**
 * `RecurringJob.AddOrUpdate("id", () => ..., schedule)`.
 *
 * `AddOrUpdate` is also a method of every concurrent dictionary, so the
 * receiver has to be Hangfire's: the static `RecurringJob`, or a variable,
 * parameter, field or property declared as an `IRecurringJobManager`. No
 * `using Hangfire` is required: a project-wide `global using` removes it from
 * every file, and the receiver is the real proof.
 */
function readHangfire(file: string, root: SyntaxNode): { entries: JobEntry[]; gaps: Gap[] } {
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const managers = new Set<string>();
  for (const parameter of descendants(root, 'parameter')) {
    const name = field(parameter, 'name')?.text;
    if (name !== undefined && MANAGER_TYPE.test(simpleTypeName(typeText(field(parameter, 'type'))))) managers.add(name);
  }
  for (const declaration of descendants(root, 'variable_declaration')) {
    if (!MANAGER_TYPE.test(simpleTypeName(typeText(field(declaration, 'type'))))) continue;
    for (const declarator of namedChildren(declaration).filter((child) => child.type === 'variable_declarator')) {
      const name = field(declarator, 'name')?.text;
      if (name !== undefined) managers.add(name);
    }
  }
  for (const property of descendants(root, 'property_declaration')) {
    const name = field(property, 'name')?.text;
    if (name !== undefined && MANAGER_TYPE.test(simpleTypeName(typeText(field(property, 'type'))))) managers.add(name);
  }

  for (const call of descendants(root, 'invocation_expression')) {
    const fn = field(call, 'function');
    if (fn?.type !== 'member_access_expression') continue;
    const method = field(fn, 'name');
    const methodName = method?.type === 'generic_name' ? namedChildren(method)[0]?.text : method?.text;
    if (methodName !== 'AddOrUpdate') continue;
    const receiverNode = field(fn, 'expression');
    const receiver = receiverNode?.type === 'member_access_expression' ? field(receiverNode, 'name')?.text : receiverNode?.text;
    if (receiver === undefined || (receiver !== 'RecurringJob' && !managers.has(receiver))) continue;

    const where = { file, line: lineOf(call) };
    const args = namedChildren(field(call, 'arguments') ?? call).filter((child) => child.type === 'argument');
    const idArg = args[0];
    const idValue = idArg === undefined ? undefined : argumentValue(idArg);
    const id = idValue?.type === 'string_literal' || idValue?.type === 'verbatim_string_literal' ? literalOf(stringExpr(idValue)) : undefined;
    if (id === undefined || id === '') {
      gaps.push({
        extractor: 'jobs',
        kind: 'hangfire-job-id-unresolved',
        message: `A Hangfire recurring job is registered with the id ${compact(idArg?.text ?? '')}, which is not a string literal, so it is not listed.`,
        source: where,
      });
      continue;
    }

    const scheduleNode = scheduleArgument(args);
    const scheduleText = scheduleNode === undefined ? undefined : compact(argumentValue(scheduleNode)?.text ?? scheduleNode.text);
    const scheduleValue = scheduleNode === undefined ? undefined : argumentValue(scheduleNode);
    const literal =
      scheduleValue?.type === 'string_literal' || scheduleValue?.type === 'verbatim_string_literal'
        ? literalOf(stringExpr(scheduleValue))
        : undefined;
    const helper =
      scheduleText !== undefined && /^Cron\s*\.\s*[A-Za-z]+\s*(?:\([\d\s,]*\))?$/.test(scheduleText)
        ? scheduleText.replace(/\s*\.\s*/, '.').replace(/\(\)$/, '')
        : undefined;
    const schedule = literal !== undefined && literal !== '' ? literal : helper;
    if (schedule === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'hangfire-schedule-unresolved',
        message:
          `The schedule of the Hangfire job '${id}' is ${scheduleText ?? '(missing)'}, which is not a ` +
          'cron literal or a Cron helper, so it is listed without one.',
        source: where,
      });
    }
    entries.push({
      id: `job:hangfire:${id}`,
      source: where,
      extractionMethod: 'ast',
      certainty: 'high',
      name: id,
      kind: 'cron',
      ...(schedule === undefined ? {} : { schedule }),
      runtime: 'hangfire',
    });
  }
  return { entries, gaps };
}

/**
 * The cron argument of `AddOrUpdate`. Hangfire's overloads put it after the
 * job expression (`(id, () => Job(), cron)` and `(id, queue, () => Job(), cron)`),
 * or name it `cronExpression:`. Without a job expression in view, the first
 * positional argument after the id is taken, as before.
 */
function scheduleArgument(args: readonly SyntaxNode[]): SyntaxNode | undefined {
  const named = args.find((arg) => field(arg, 'name')?.text === 'cronExpression');
  if (named !== undefined) return named;
  const positional = args.slice(1).filter((arg) => field(arg, 'name') === undefined);
  const job = positional.findIndex((arg) => arg.text.includes('=>'));
  if (job !== -1) return positional[job + 1];
  return positional.find((arg) => !arg.text.includes('=>'));
}

/** Hosted services, Hangfire and Quartz from the files read, with Quartz triggers linked to their jobs. */
function combine(files: readonly FileJobs[], hostedBases: ReadonlySet<string>): DotnetJobsResult {
  const classes = files.flatMap((item) => item.classes);
  const entries: JobEntry[] = files.flatMap((item) => item.hangfire);
  const gaps: Gap[] = files.flatMap((item) => [...item.gaps, ...(item.syntaxGap === undefined ? [] : [item.syntaxGap])]);

  const hosted = closure(classes, new Set(hostedBases));
  const quartzRoots = new Set(classes.filter((cls) => cls.isQuartzJob).map((cls) => cls.name));
  const quartz = closure(classes, quartzRoots);

  const triggers = linkTriggers(files);
  const linked = new Set<string>();
  for (const trigger of triggers.unlinked) {
    gaps.push({
      extractor: 'jobs',
      kind: 'quartz-trigger-job-unresolved',
      message:
        `A Quartz trigger${trigger.identity === undefined ? '' : ` '${trigger.identity}'`} is configured here, but the job ` +
        'it runs could not be established from the code, so its schedule is not linked to a job.',
      source: { file: trigger.file, line: trigger.line },
    });
  }

  for (const cls of classes) {
    if (cls.isAbstract) continue;
    const where = { file: cls.file, line: cls.line };
    if (cls.bases.some((base) => hosted.has(base))) {
      entries.push({
        id: `job:dotnet-hosted-service:${cls.name}`,
        source: where,
        extractionMethod: 'ast',
        certainty: 'high',
        name: cls.name,
        kind: 'worker',
        handler: where,
        runtime: 'dotnet-hosted-service',
      });
    }
    if (!quartz.has(cls.name) || !(cls.isQuartzJob || cls.bases.some((base) => quartz.has(base)))) continue;
    // Job classes share simple names across projects (bitwarden has three
    // `AliveJob`s): a trigger belongs to the one nearest the code that ties them.
    const namesakes = classes.filter((other) => other.name === cls.name && !other.isAbstract);
    const own = (triggers.byClass.get(cls.name) ?? [])
      .filter((link) => nearest(namesakes, link.from).includes(cls))
      .map((link) => link.trigger);
    linked.add(cls.name);
    if (own.length === 0) {
      entries.push(quartzEntry(cls.name, where, where, undefined, own.length));
      gaps.push({
        extractor: 'jobs',
        kind: 'quartz-schedule-not-linked',
        message:
          `'${cls.name}' is a Quartz job, but no trigger in this repository could be tied to it (by ` +
          '`ScheduleJob<T>`, its job key, or `ScheduleJob(job, trigger)`), so no schedule is shown.',
        source: where,
      });
      continue;
    }
    for (const trigger of own) {
      entries.push(quartzEntry(cls.name, where, where, trigger, own.length));
      gaps.push(...scheduleGaps(cls.name, trigger));
    }
  }

  // A trigger for a class this repository does not declare as a Quartz job
  // (a base class from a package, or a job in another project) is still a job.
  for (const [name, links] of [...triggers.byClass].sort(([a], [b]) => compareStrings(a, b))) {
    if (linked.has(name)) continue;
    const own = links.map((link) => link.trigger);
    for (const trigger of own) {
      const where = { file: trigger.file, line: trigger.line };
      entries.push(quartzEntry(name, where, undefined, trigger, own.length));
      gaps.push(...scheduleGaps(name, trigger));
    }
  }
  return { entries: sortEntries(entries), gaps };
}

/** The candidates whose file shares the longest directory prefix with `from` (several on a tie). */
function nearest(candidates: readonly JobClass[], from: string): readonly JobClass[] {
  if (candidates.length < 2) return candidates;
  const anchor = from.split('/').slice(0, -1);
  const shared = (file: string): number => {
    const parts = file.split('/').slice(0, -1);
    let count = 0;
    while (count < anchor.length && count < parts.length && anchor[count] === parts[count]) count += 1;
    return count;
  };
  const best = Math.max(...candidates.map((candidate) => shared(candidate.file)));
  return candidates.filter((candidate) => shared(candidate.file) === best);
}

/** Class names that reach one of `roots` through their base lists. */
function closure(classes: readonly JobClass[], roots: Set<string>): ReadonlySet<string> {
  for (let pass = 0; pass <= classes.length; pass += 1) {
    const before = roots.size;
    for (const cls of classes) if (cls.bases.some((base) => roots.has(base))) roots.add(cls.name);
    if (roots.size === before) break;
  }
  return roots;
}

function quartzEntry(
  name: string,
  source: SourceRef,
  handler: SourceRef | undefined,
  trigger: QuartzTrigger | undefined,
  triggerCount: number,
): JobEntry {
  const suffix =
    trigger === undefined || triggerCount < 2 ? '' : `:${trigger.identity ?? `${trigger.file}:${trigger.line}`}`;
  return {
    id: `job:quartz:${name}${suffix}`,
    source,
    extractionMethod: 'ast',
    certainty: 'high',
    name,
    kind: trigger?.schedule !== undefined && trigger.isCron ? 'cron' : 'scheduled-task',
    ...(trigger?.schedule === undefined ? {} : { schedule: trigger.schedule }),
    ...(handler === undefined ? {} : { handler }),
    runtime: 'quartz',
  };
}

function scheduleGaps(name: string, trigger: QuartzTrigger): readonly Gap[] {
  if (trigger.unreadSchedule === undefined) return [];
  return [
    {
      extractor: 'jobs',
      kind: 'quartz-schedule-unresolved',
      message:
        `The Quartz job '${name}' is triggered with the schedule ${trigger.unreadSchedule}, which is not a cron ` +
        'literal, a constant or a schedule builder call docgen reads, so it is listed without one.',
      source: { file: trigger.file, line: trigger.line },
    },
  ];
}

/** A trigger tied to a job class, with the file the tie is written in. */
interface LinkedTrigger {
  readonly trigger: QuartzTrigger;
  readonly from: string;
}

/**
 * Each trigger tied to the class it runs: by class name, through a key
 * registered for a class, or through a `(typeof(T), trigger)` pair.
 */
function linkTriggers(files: readonly FileJobs[]): {
  byClass: ReadonlyMap<string, readonly LinkedTrigger[]>;
  unlinked: readonly QuartzTrigger[];
} {
  const keys = new Map<string, Set<string>>();
  for (const registration of files.flatMap((item) => item.quartz.registrations)) {
    keys.set(registration.jobKey, new Set([...(keys.get(registration.jobKey) ?? []), registration.jobClass]));
  }
  const pairs = files.flatMap((item) => item.quartz.pairs);
  const byClass = new Map<string, LinkedTrigger[]>();
  const unlinked: QuartzTrigger[] = [];
  const add = (jobClass: string, link: LinkedTrigger): void => {
    byClass.set(jobClass, [...(byClass.get(jobClass) ?? []), link]);
  };
  for (const trigger of files.flatMap((item) => item.quartz.triggers)) {
    const target = trigger.target;
    if (target !== undefined && 'jobClass' in target) {
      add(target.jobClass, { trigger, from: trigger.file });
      continue;
    }
    // A key registered for two classes does not say which one runs.
    const keyed = target === undefined ? undefined : keys.get(target.jobKey);
    if (keyed?.size === 1) {
      add([...keyed][0] as string, { trigger, from: trigger.file });
      continue;
    }
    const paired = pairs.filter(
      (pair) =>
        (pair.variable !== undefined && pair.variable === trigger.variable && pair.file === trigger.file) ||
        (pair.method !== undefined && pair.method === trigger.method),
    );
    if (paired.length === 0) unlinked.push(trigger);
    for (const pair of paired) add(pair.jobClass, { trigger, from: pair.file });
  }
  return { byClass, unlinked };
}

function sortEntries(entries: readonly JobEntry[]): readonly JobEntry[] {
  return [...entries].sort(
    (a, b) =>
      compareStrings(a.runtime ?? '', b.runtime ?? '') ||
      compareStrings(a.name, b.name) ||
      compareStrings(a.source.file, b.source.file) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      compareStrings(a.id, b.id),
  );
}
