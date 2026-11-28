import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { lineOf } from '../endpoints/python.js';
import {
  callBody,
  cronField,
  decoratedFunction,
  findCalls,
  intervalFromKeywords,
  modulePath,
  parseCallArguments,
  stringLiteral,
} from './python-call-args.js';
import type { CallArguments, PythonJobFile, PythonJobsResult } from './python-call-args.js';

/** RQ and APScheduler. Celery lives in python-jobs.ts. */

// ── RQ ───────────────────────────────────────────────────────────────────────

/**
 * Queue name by the last segment of the variable holding it.
 *
 * `app.task_queue = rq.Queue('microblog-tasks')` in one module is used as
 * `current_app.task_queue.enqueue(...)` in another, so the attribute name is
 * the only link between them. `null` marks a name bound to two different
 * queues, which is then treated as unknown rather than picked arbitrarily.
 */
export type RqQueues = ReadonlyMap<string, string | null>;

const RQ_QUEUE = /([A-Za-z_][\w.]*)[ \t]*=[ \t]*(?:[\w.]+\.)?Queue\s*\(/;
const RQ_HINT = /\b(?:import\s+rq|from\s+rq\b|django_rq|flask_rq)/;

export function readRqQueues(sources: readonly PythonJobFile[]): RqQueues {
  const queues = new Map<string, string | null>();
  for (const source of sources) {
    if (!RQ_HINT.test(source.code)) continue;
    for (const call of findCalls(source.code, RQ_QUEUE)) {
      const key = lastSegment(call.match[1] as string);
      const first = call.args.positional[0];
      // `Queue(connection=...)` is RQ's queue named 'default'.
      const name =
        stringLiteral(first) ?? stringLiteral(call.args.named.get('name')) ?? (first === undefined ? 'default' : null);
      const known = queues.get(key);
      queues.set(key, known === undefined || known === name ? name : null);
    }
  }
  return queues;
}

export function parseRqJobs(source: PythonJobFile, queues: RqQueues): PythonJobsResult {
  const { file, code } = source;
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const usesRq = RQ_HINT.test(code);

  const job = (name: string, queue: string | undefined, line: number, isHandler: boolean): JobEntry => ({
    id: `job:rq:${name}`,
    source: { file, line },
    extractionMethod: 'regex',
    certainty: 'low',
    name,
    kind: 'queue-consumer',
    ...(queue === undefined ? {} : { channel: queue }),
    ...(isHandler ? { handler: { file, line } } : {}),
    runtime: 'rq',
  });

  for (const call of findCalls(code, /([A-Za-z_][\w.]*)\.enqueue(?:_call)?\s*\(/)) {
    const queue = queues.get(lastSegment(call.match[1] as string));
    // `.enqueue(` is not unique to RQ; require either the import or a receiver
    // known to be an RQ queue before claiming the call.
    if (!usesRq && (queue === undefined || queue === null)) continue;

    const line = lineOf(code, call.match.index);
    const target = call.args.positional[0] ?? call.args.named.get('func') ?? call.args.named.get('f');
    const literal = stringLiteral(target);
    const reference = target !== undefined && /^[A-Za-z_][\w.]*$/.test(target) ? target : undefined;
    const name = literal ?? reference;
    const channel = queue === null ? undefined : queue;

    if (name === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'rq-enqueue-target-unresolved',
        message:
          `A job is enqueued${channel === undefined ? '' : ` on the RQ queue '${channel}'`} with the computed ` +
          `target '${(target ?? '').slice(0, 60)}', so which function the worker runs is not known statically.`,
        source: { file, line },
      });
      continue;
    }
    entries.push(job(name, channel, line, false));
  }

  if (/from\s+(?:rq\.decorators|django_rq)\s+import\s+[^\n]*\bjob\b/.test(code)) {
    for (const call of findCalls(code, /^[ \t]*@job\s*\(/m)) {
      const functionName = decoratedFunction(code, call.end);
      if (functionName === undefined) continue;
      const first = call.args.positional[0];
      const viaVariable = first === undefined ? undefined : queues.get(lastSegment(first));
      const queue = stringLiteral(first) ?? (viaVariable === null ? undefined : viaVariable);
      const line = lineOf(code, call.match.index + call.match[0].indexOf('@'));
      entries.push(job(`${modulePath(file)}.${functionName}`, queue, line, true));
    }
  }

  return { entries, gaps };
}

function lastSegment(dotted: string): string {
  return dotted.split('.').pop() ?? dotted;
}

// ── APScheduler ──────────────────────────────────────────────────────────────

const APS_CRON_FIELDS = ['minute', 'hour', 'day', 'month', 'day_of_week'] as const;
/** Keyword arguments of add_job / scheduled_job that say nothing about when it runs. */
const APS_NON_SCHEDULE: ReadonlySet<string> = new Set([
  'id',
  'name',
  'func',
  'trigger',
  'args',
  'kwargs',
  'replace_existing',
  'max_instances',
  'misfire_grace_time',
  'coalesce',
  'jobstore',
  'executor',
  'next_run_time',
]);

type Trigger =
  | { readonly kind: 'cron' | 'scheduled-task'; readonly schedule?: string }
  | { readonly unresolved: string };

export function parseApschedulerJobs(source: PythonJobFile): PythonJobsResult {
  const { file, code } = source;
  if (!/apscheduler/i.test(code)) return { entries: [], gaps: [] };

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const module = modulePath(file);

  const record = (name: string, trigger: Trigger, line: number, isHandler: boolean): void => {
    if ('unresolved' in trigger) {
      gaps.push({
        extractor: 'jobs',
        kind: 'apscheduler-schedule-unresolved',
        message:
          `The scheduled job '${name}' has a trigger docgen cannot state as a literal schedule ` +
          `('${trigger.unresolved.slice(0, 60)}'). The job exists but when it runs is unknown.`,
        source: { file, line },
      });
      return;
    }
    entries.push({
      id: `job:apscheduler:${name}:${line}`,
      source: { file, line },
      extractionMethod: 'regex',
      certainty: 'low',
      name,
      kind: trigger.kind,
      ...(trigger.schedule === undefined ? {} : { schedule: trigger.schedule }),
      ...(isHandler ? { handler: { file, line } } : {}),
      runtime: 'apscheduler',
    });
  };

  for (const call of findCalls(code, /^[ \t]*@[\w.]+\.scheduled_job\s*\(/m)) {
    const functionName = decoratedFunction(code, call.end);
    if (functionName === undefined) continue;
    const line = lineOf(code, call.match.index + call.match[0].indexOf('@'));
    const name = stringLiteral(call.args.named.get('id')) ?? `${module}.${functionName}`;
    record(name, readTrigger(call.args, 0), line, true);
  }

  for (const call of findCalls(code, /[A-Za-z_][\w.]*\.add_job\s*\(/)) {
    const target = call.args.positional[0] ?? call.args.named.get('func');
    if (target === undefined) continue;
    const reference = /^[A-Za-z_][\w.]*$/.test(target) ? `${module}.${target}` : stringLiteral(target);
    const name = stringLiteral(call.args.named.get('id')) ?? reference;
    if (name === undefined) continue;
    const offset = call.args.positional.length > 0 ? 1 : 0;
    record(name, readTrigger(call.args, offset), lineOf(code, call.match.index), false);
  }

  return { entries, gaps };
}

function readTrigger(args: CallArguments, positionalIndex: number): Trigger {
  const expression = args.positional[positionalIndex] ?? args.named.get('trigger');
  if (expression === undefined) return { unresolved: '(no trigger argument)' };

  const kind = stringLiteral(expression);
  if (kind === 'cron') return cronTrigger(args.named, expression);
  if (kind === 'interval') return intervalTrigger(args.named, expression);
  // A one-off run has no recurring schedule to state.
  if (kind === 'date') return { kind: 'scheduled-task' };

  const fromCrontab = callBody(expression, /CronTrigger\.from_crontab/);
  if (fromCrontab !== undefined) {
    const literal = stringLiteral(parseCallArguments(fromCrontab).positional[0]);
    return literal === undefined ? { unresolved: expression } : { kind: 'cron', schedule: literal };
  }
  const cron = callBody(expression, /CronTrigger/);
  if (cron !== undefined) return cronTrigger(parseCallArguments(cron).named, expression);
  const interval = callBody(expression, /IntervalTrigger/);
  if (interval !== undefined) return intervalTrigger(parseCallArguments(interval).named, expression);

  return { unresolved: expression };
}

function describe(named: ReadonlyMap<string, string>, fallback: string): string {
  const parts = [...named].filter(([key]) => !APS_NON_SCHEDULE.has(key)).map(([key, value]) => `${key}=${value}`);
  return parts.length === 0 ? fallback : parts.join(', ');
}

function cronTrigger(named: ReadonlyMap<string, string>, expression: string): Trigger {
  const schedule = apschedulerCron(named);
  return schedule === undefined ? { unresolved: describe(named, expression) } : { kind: 'cron', schedule };
}

/** APScheduler's five cron-expressible fields, most significant first, with its defaults. */
const APS_SIGNIFICANCE: readonly { readonly name: string; readonly minimum: string }[] = [
  { name: 'month', minimum: '1' },
  { name: 'day', minimum: '1' },
  { name: 'day_of_week', minimum: '*' },
  { name: 'hour', minimum: '0' },
  { name: 'minute', minimum: '0' },
];

/**
 * A `CronTrigger`'s keyword arguments as five-field cron.
 *
 * APScheduler does not treat an omitted field as `*` the way Celery's
 * `crontab()` does. A field more significant than any given one is `*`, but
 * every field *less* significant than the last one given takes its minimum:
 * `hour=5` fires once at 05:00, not every minute of that hour. Its weekdays
 * also count from Monday = 0, where cron counts from Sunday = 0.
 *
 * Returns undefined, for the caller to report, when the trigger uses a field
 * five-field cron has no place for, names no field at all, or gives a value
 * that cannot be carried over with certainty.
 */
function apschedulerCron(named: ReadonlyMap<string, string>): string | undefined {
  for (const key of named.keys()) {
    if (!APS_CRON_FIELDS.includes(key as (typeof APS_CRON_FIELDS)[number]) && !APS_NON_SCHEDULE.has(key)) {
      return undefined;
    }
  }
  const given = APS_SIGNIFICANCE.map((field) => named.has(field.name));
  const last = given.lastIndexOf(true);
  if (last === -1) return undefined;

  const values = new Map<string, string>();
  for (const [index, field] of APS_SIGNIFICANCE.entries()) {
    if (!given[index]) {
      values.set(field.name, index > last ? field.minimum : '*');
      continue;
    }
    const raw = cronField(named.get(field.name));
    const value = raw === undefined ? undefined : field.name === 'day_of_week' ? cronWeekday(raw) : plainCronValue(raw);
    if (value === undefined) return undefined;
    values.set(field.name, value);
  }
  return APS_CRON_FIELDS.map((name) => values.get(name) as string).join(' ');
}

/** Digits, `*`, lists, ranges and steps — and month names — mean the same in cron. */
function plainCronValue(value: string): string | undefined {
  return /^(?:[\d*,/-]|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)+$/i.test(value) ? value : undefined;
}

/**
 * An APScheduler weekday as a cron weekday.
 *
 * Names mean the same in both. A single number is shifted from Monday = 0 to
 * Sunday = 0. A numeric range, list or step is refused: shifting `5-6` gives
 * `6-0`, which cron does not read as a range, so there is no faithful rewrite.
 */
function cronWeekday(value: string): string | undefined {
  if (/^\d+$/.test(value)) {
    const day = Number(value);
    return day > 6 ? undefined : String((day + 1) % 7);
  }
  return /^(?:\*|(?:mon|tue|wed|thu|fri|sat|sun)(?:[-,](?:mon|tue|wed|thu|fri|sat|sun))*)$/i.test(value)
    ? value
    : undefined;
}

function intervalTrigger(named: ReadonlyMap<string, string>, expression: string): Trigger {
  const schedule = intervalFromKeywords(named, APS_NON_SCHEDULE);
  return schedule === undefined
    ? { unresolved: describe(named, expression) }
    : { kind: 'scheduled-task', schedule };
}
