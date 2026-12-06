import type { Gap, SourceRef } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ancestor, descendants, field, lineOf, namedChildren } from '../../parse/tree-sitter.js';
import { stringValue } from '../jvm-tree.js';
import type { JvmClass, JvmLanguage } from '../jvm-tree.js';

/**
 * Quartz jobs in Java and Kotlin: classes implementing `org.quartz.Job` (or
 * extending Spring's `QuartzJobBean`), and the `JobBuilder` / `TriggerBuilder`
 * chains that give them an identity and a schedule.
 *
 * A trigger is bound to its job the ways the code states it: `forJob("name")`
 * with the job's identity, `forJob(job)` with a variable, a `@Bean` method or
 * an injected `JobDetail`, or `scheduler.scheduleJob(job, trigger)`. A trigger
 * that cannot be bound, a schedule that is not a literal, and a job class with
 * no trigger in the code (its triggers may live in a JDBC job store) are each
 * reported, never guessed.
 */

export const QUARTZ_HINT = /\borg\.quartz\b|QuartzJobBean|\bJobBuilder\b|\bTriggerBuilder\b/;

type JobRef = { readonly kind: 'name'; readonly value: string } | { readonly kind: 'ref'; readonly name: string };

interface Context {
  /** The variable the chain is assigned to. */
  readonly variable?: string;
  /** The enclosing method; `returned` when the chain is its result (a `@Bean` method). */
  readonly method?: string;
  readonly returned: boolean;
  readonly params: readonly { readonly name: string; readonly type: string }[];
}

interface JobBuild extends Context {
  readonly line: number;
  readonly jobClass?: string;
  readonly identity?: string;
}

interface TriggerBuild extends Context {
  readonly line: number;
  readonly identity?: string;
  readonly schedule?: string;
  readonly isCron: boolean;
  /** The schedule expression as written when it is not a literal. */
  readonly unresolved?: string;
  readonly forJob?: JobRef;
}

interface Pair {
  readonly method?: string;
  readonly job: string;
  readonly trigger: string;
}

export interface QuartzTreeFacts {
  readonly jobs: readonly JobBuild[];
  readonly triggers: readonly TriggerBuild[];
  readonly pairs: readonly Pair[];
  /** Lines using Spring's `CronTriggerFactoryBean` / `SimpleTriggerFactoryBean`, which are not read. */
  readonly factoryBeans: readonly number[];
}

export interface QuartzFacts extends QuartzTreeFacts {
  readonly file: string;
  readonly classes: readonly JvmClass[];
  readonly imports: readonly string[];
}

const CALL_TYPES = new Set(['method_invocation', 'call_expression']);
const CHAIN_TYPES = new Set(['method_invocation', 'call_expression', 'navigation_expression', 'field_access']);

interface Call {
  readonly name: string;
  readonly args: readonly SyntaxNode[];
}

function callOf(node: SyntaxNode, language: JvmLanguage): Call | undefined {
  if (language === 'java') {
    if (node.type !== 'method_invocation') return undefined;
    const args = field(node, 'arguments');
    return { name: field(node, 'name')?.text ?? '', args: args === undefined ? [] : namedChildren(args) };
  }
  if (node.type !== 'call_expression') return undefined;
  const [callee, ...rest] = namedChildren(node);
  const valueArguments = rest.find((child) => child.type === 'value_arguments');
  const name = callee === undefined ? '' : (callee.type === 'navigation_expression' ? namedChildren(callee).pop()?.text : callee.text) ?? '';
  const args = valueArguments === undefined ? [] : namedChildren(valueArguments).map((arg) => namedChildren(arg).pop() ?? arg);
  return { name, args };
}

/** Every call in a chain, the chain's own links first, by method name. */
function callsIn(node: SyntaxNode, language: JvmLanguage): Call[] {
  return [node, ...descendants(node, [...CALL_TYPES])].flatMap((candidate) => {
    const call = callOf(candidate, language);
    return call === undefined ? [] : [call];
  });
}

/** Climb from a call to the outermost link of its chain (not out of an argument list). */
function chainRoot(node: SyntaxNode): SyntaxNode {
  let current = node;
  for (let parent = current.parent; parent !== null && CHAIN_TYPES.has(parent.type); parent = parent.parent) {
    if (namedChildren(parent)[0]?.id !== current.id) break;
    current = parent;
  }
  return current;
}

function contextOf(node: SyntaxNode, language: JvmLanguage): Context {
  const method = ancestor(node, ['method_declaration', 'function_declaration']);
  const methodName = method === undefined ? undefined : (field(method, 'name') ?? namedChildren(method).find((child) => child.type === 'identifier' || child.type === 'simple_identifier'))?.text;
  const params: { name: string; type: string }[] = [];
  const list = method === undefined ? undefined : (field(method, 'parameters') ?? namedChildren(method).find((child) => child.type === 'function_value_parameters'));
  for (const parameter of list === undefined ? [] : namedChildren(list)) {
    if (language === 'java') params.push({ name: field(parameter, 'name')?.text ?? '', type: field(parameter, 'type')?.text ?? '' });
    else {
      const parts = namedChildren(parameter);
      params.push({ name: parts.find((child) => child.type === 'identifier' || child.type === 'simple_identifier')?.text ?? '', type: parts.find((child) => /type$/.test(child.type))?.text ?? '' });
    }
  }
  let variable: string | undefined;
  const declarator = node.parent;
  if (declarator?.type === 'variable_declarator') variable = field(declarator, 'name')?.text;
  if (declarator?.type === 'property_declaration') {
    const declaration = namedChildren(declarator).find((child) => child.type === 'variable_declaration');
    variable = declaration === undefined ? undefined : namedChildren(declaration)[0]?.text;
  }
  const returned =
    declarator?.type === 'return_statement' ||
    declarator?.type === 'jump_expression' ||
    declarator?.type === 'function_body' ||
    declarator?.type === 'lambda_expression';
  return { ...(variable === undefined ? {} : { variable }), ...(methodName === undefined ? {} : { method: methodName }), returned, params };
}

const CLASS_LITERAL = /^([\w.]+?)(?:\.class|::class(?:\.java)?)$/;
const INTERVALS: ReadonlyMap<string, string> = new Map([
  ['withIntervalInMilliseconds', 'ms'],
  ['withIntervalInSeconds', 's'],
  ['withIntervalInMinutes', 'm'],
  ['withIntervalInHours', 'h'],
  ['repeatSecondlyForever', 's'],
  ['repeatMinutelyForever', 'm'],
  ['repeatHourlyForever', 'h'],
]);

function jobRefOf(node: SyntaxNode | undefined, language: JvmLanguage): JobRef | undefined {
  if (node === undefined) return undefined;
  const literal = stringValue(node, language);
  if (literal !== undefined) return { kind: 'name', value: literal };
  const text = node.text.replace(/\s+/g, '');
  const keyCall = /^(?:JobKey\.)?jobKey\("([^"\\]*)"/.exec(text);
  if (keyCall !== null) return { kind: 'name', value: keyCall[1] as string };
  const reference = /^([A-Za-z_]\w*)(?:\(\)|\.getKey\(\)|\.key|\.getObject\(\))?$/.exec(text);
  return reference === null ? undefined : { kind: 'ref', name: reference[1] as string };
}

/** Read the builder chains of one file. Runs on the file's syntax tree, returns plain data. */
export function readQuartzFacts(root: SyntaxNode, language: JvmLanguage): QuartzTreeFacts {
  const jobs: JobBuild[] = [];
  const triggers: TriggerBuild[] = [];
  const pairs: Pair[] = [];
  const factoryBeans: number[] = [];
  const seen = new Set<number>();

  for (const node of descendants(root, [...CALL_TYPES])) {
    const call = callOf(node, language);
    if (call === undefined) continue;
    if (call.name === 'scheduleJob' && call.args.length === 2) {
      const [job, trigger] = call.args.map((arg) => jobRefOf(arg, language));
      const method = contextOf(node, language).method;
      if (job?.kind === 'ref' && trigger?.kind === 'ref') pairs.push({ ...(method === undefined ? {} : { method }), job: job.name, trigger: trigger.name });
      continue;
    }
    if (call.name !== 'newJob' && call.name !== 'newTrigger') continue;
    const chain = chainRoot(node);
    if (seen.has(chain.id)) continue;
    seen.add(chain.id);
    const calls = callsIn(chain, language);
    const context = contextOf(chain, language);
    const identityArg = calls.find((candidate) => candidate.name === 'withIdentity')?.args[0];
    const identity = identityArg === undefined ? undefined : stringValue(identityArg, language);

    if (call.name === 'newJob') {
      const classArg = call.args[0]?.text.replace(/\s+/g, '');
      const jobClass = classArg === undefined ? undefined : CLASS_LITERAL.exec(classArg)?.[1]?.split('.').pop();
      jobs.push({ line: lineOf(node), ...context, ...(jobClass === undefined ? {} : { jobClass }), ...(identity === undefined ? {} : { identity }) });
      continue;
    }

    const forJob = jobRefOf(calls.find((candidate) => candidate.name === 'forJob')?.args[0], language);
    const cron = calls.find((candidate) => candidate.name === 'cronSchedule' || candidate.name === 'withCronSchedule');
    const interval = calls.find((candidate) => INTERVALS.has(candidate.name));
    let schedule: { schedule?: string; isCron: boolean; unresolved?: string } = { isCron: false };
    if (cron !== undefined) {
      const expression = cron.args[0];
      const value = expression === undefined ? undefined : stringValue(expression, language);
      schedule = value === undefined ? { isCron: true, unresolved: expression?.text ?? '' } : { schedule: value, isCron: true };
    } else if (interval !== undefined) {
      const unit = INTERVALS.get(interval.name) as string;
      const amount = interval.args[0]?.text.replace(/_/g, '').replace(/[lL]$/, '') ?? '1';
      schedule = /^\d+$/.test(amount) ? { schedule: `every ${amount}${unit}`, isCron: false } : { isCron: false, unresolved: interval.args[0]?.text ?? '' };
    }
    triggers.push({
      line: lineOf(node),
      ...context,
      ...(identity === undefined ? {} : { identity }),
      ...schedule,
      ...(forJob === undefined ? {} : { forJob }),
    });
  }

  for (const node of descendants(root, ['type_identifier', 'identifier', 'simple_identifier'])) {
    if (/^(?:CronTriggerFactoryBean|SimpleTriggerFactoryBean)$/.test(node.text) && !factoryBeans.includes(lineOf(node))) factoryBeans.push(lineOf(node));
  }
  return { jobs, triggers, pairs, factoryBeans };
}

interface LocatedJob {
  readonly facts: QuartzFacts;
  readonly build: JobBuild;
}

/** Turn every file's Quartz facts into job entries, binding triggers to jobs. */
export function buildQuartzJobs(all: readonly QuartzFacts[]): { entries: JobEntry[]; gaps: Gap[] } {
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const jobs: LocatedJob[] = all.flatMap((facts) => facts.jobs.map((build) => ({ facts, build })));
  const jobClasses = new Map<string, SourceRef>();
  for (const facts of all) {
    const isQuartzFile = facts.imports.some((name) => name.startsWith('org.quartz') || name.startsWith('org.springframework.scheduling.quartz'));
    if (!isQuartzFile) continue;
    for (const type of facts.classes) {
      if (type.kind !== 'class' || type.isAbstract === true) continue;
      const implementsJob = type.interfaces.some((name) => name === 'Job' || name === 'InterruptableJob') || type.superclass === 'QuartzJobBean';
      if (implementsJob && !jobClasses.has(type.name)) jobClasses.set(type.name, { file: facts.file, line: type.line });
    }
  }

  const byMethod = (name: string): LocatedJob[] => jobs.filter((job) => job.build.method === name && job.build.returned);
  const bind = (facts: QuartzFacts, trigger: TriggerBuild): LocatedJob | undefined => {
    const ref = trigger.forJob;
    if (ref?.kind === 'name') return jobs.find((job) => job.build.identity === ref.value);
    const local = (name: string): LocatedJob | undefined =>
      jobs.find((job) => job.facts === facts && job.build.variable === name && job.build.method === trigger.method);
    if (ref?.kind === 'ref') {
      const found = local(ref.name) ?? byMethod(ref.name).find((job) => job.facts === facts) ?? (byMethod(ref.name).length === 1 ? byMethod(ref.name)[0] : undefined);
      if (found !== undefined) return found;
      // An injected `JobDetail` parameter: the only job this file builds.
      const param = trigger.params.find((candidate) => candidate.name === ref.name);
      const fileJobs = jobs.filter((job) => job.facts === facts);
      if (param !== undefined && /JobDetail/.test(param.type) && fileJobs.length === 1) return fileJobs[0];
      return undefined;
    }
    if (trigger.variable === undefined) return undefined;
    const pair = facts.pairs.find((candidate) => candidate.trigger === trigger.variable && candidate.method === trigger.method);
    return pair === undefined ? undefined : local(pair.job);
  };

  const scheduled = new Set<string>();
  for (const facts of all) {
    for (const trigger of facts.triggers) {
      const position = { file: facts.file, line: trigger.line };
      const job = bind(facts, trigger);
      if (job === undefined) {
        gaps.push({
          extractor: 'jobs',
          kind: 'quartz-trigger-unbound',
          message:
            `A Quartz trigger${trigger.identity === undefined ? '' : ` '${trigger.identity}'`} is built here` +
            `${trigger.schedule === undefined ? '' : ` with schedule '${trigger.schedule}'`}, but the job it fires could not ` +
            'be determined from the code, so it is not listed.',
          source: position,
        });
        continue;
      }
      if (trigger.unresolved !== undefined) {
        gaps.push({
          extractor: 'jobs',
          kind: 'quartz-schedule-unresolved',
          message: `A Quartz trigger is scheduled with '${trigger.unresolved.slice(0, 60)}', which is not a literal. The job exists but its trigger is unknown.`,
          source: position,
        });
      }
      const jobClass = job.build.jobClass;
      if (jobClass !== undefined) scheduled.add(jobClass);
      const name = job.build.identity ?? jobClass ?? 'quartz-job';
      entries.push({
        id: `job:quartz:${name}${trigger.identity === undefined ? '' : `:${trigger.identity}`}`,
        source: position,
        extractionMethod: 'ast',
        certainty: 'high',
        name,
        kind: trigger.isCron ? 'cron' : 'scheduled-task',
        ...(trigger.schedule === undefined ? {} : { schedule: trigger.schedule }),
        handler: (jobClass === undefined ? undefined : jobClasses.get(jobClass)) ?? { file: job.facts.file, line: job.build.line },
        runtime: 'quartz',
      });
    }
    for (const line of facts.factoryBeans.slice(0, 1)) {
      gaps.push({
        extractor: 'jobs',
        kind: 'quartz-factory-bean-not-read',
        message:
          `${facts.file} configures Quartz triggers with Spring's CronTriggerFactoryBean / SimpleTriggerFactoryBean, ` +
          'which are not read; the schedules set there are not documented.',
        source: { file: facts.file, line },
      });
    }
  }

  for (const [name, source] of [...jobClasses].sort(([a], [b]) => compareStrings(a, b))) {
    if (scheduled.has(name)) continue;
    entries.push({
      id: `job:quartz:${name}`,
      source,
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: 'scheduled-task',
      handler: source,
      runtime: 'quartz',
    });
    gaps.push({
      extractor: 'jobs',
      kind: 'quartz-trigger-not-found',
      message:
        `'${name}' is a Quartz job, but no trigger built in the code fires it (triggers may be configured at runtime or ` +
        'kept in a JDBC job store), so its schedule is not documented.',
      source,
    });
  }
  return { entries, gaps };
}
