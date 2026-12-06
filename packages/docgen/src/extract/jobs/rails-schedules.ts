import YAML from 'yaml';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';

/**
 * Recurring Rails jobs kept in YAML: Sidekiq cron schedules (sidekiq-cron's
 * schedule.yml, sidekiq-scheduler's `:schedule:` in sidekiq.yml) and Solid
 * Queue's `config/recurring.yml`. YAML is configuration, read as data, so these
 * entries are `config` / high certainty.
 */

export interface ScheduleFileResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: ScheduleFileResult = Object.freeze({ entries: [], gaps: [] });

/** Five or six whitespace-separated fields: a cron line rather than Fugit's natural language. */
const CRON_LINE = /^\S+(?:\s+\S+){4,5}$/;

/** ERB in the YAML means the schedule is assembled at boot. */
function templated(file: string, contents: string): ScheduleFileResult | undefined {
  if (!contents.includes('<%')) return undefined;
  return /schedule|cron/i.test(contents)
    ? {
        entries: [],
        gaps: [
          {
            extractor: 'jobs',
            kind: 'rails-schedule-file-templated',
            message: `${file} is an ERB template, so the schedules it defines are not read.`,
            source: { file },
          },
        ],
      }
    : EMPTY;
}

function parseYaml(contents: string): Record<string, unknown> | undefined {
  try {
    return asRecord(YAML.parse(contents, { merge: true }));
  } catch {
    return undefined;
  }
}

/** Sidekiq cron schedules: sidekiq-cron's schedule.yml, or `:schedule:` in sidekiq.yml. */
export function parseSidekiqSchedule(file: string, contents: string): ScheduleFileResult {
  const erb = templated(file, contents);
  if (erb !== undefined) return erb;
  const record = parseYaml(contents);
  if (record === undefined) return EMPTY;

  const isSidekiqConfig = /sidekiq\.yml$/.test(file);
  const scheduler = asRecord(record[':scheduler'] ?? record['scheduler']);
  const schedule = isSidekiqConfig
    ? asRecord(record[':schedule'] ?? record['schedule'] ?? scheduler?.[':schedule'] ?? scheduler?.['schedule'])
    : record;
  if (schedule === undefined) return EMPTY;

  const entries: JobEntry[] = [];
  for (const name of Object.keys(schedule).sort(compareStrings)) {
    const job = asRecord(schedule[name]);
    if (job === undefined) continue;
    const cron = scalar(job['cron']);
    const interval = scalar(job['every'] ?? job['interval'] ?? job['in'] ?? job['at']);
    if (cron === undefined && interval === undefined) continue;
    entries.push({
      id: `job:sidekiq-schedule:${name}`,
      source: { file },
      extractionMethod: 'config',
      certainty: 'high',
      name,
      kind: cron === undefined ? 'scheduled-task' : 'cron',
      schedule: cron ?? (interval as string),
      runtime: isSidekiqConfig ? 'sidekiq-scheduler' : 'sidekiq-cron',
    });
  }
  return { entries, gaps: [] };
}

/**
 * Solid Queue recurring tasks, `config/recurring.yml`:
 *
 *     production:
 *       cleanup:
 *         class: CleanupJob
 *         queue: background
 *         schedule: every hour
 *
 * Tasks are grouped by Rails environment. The `production` group is what runs
 * in production, so it is read when present; otherwise every group is read,
 * and a task defined in several groups is listed once per group. A file whose
 * top level is tasks rather than environments is read as one group. A task
 * without a literal `schedule`, or with neither `class` nor `command`, is a gap.
 */
export function parseSolidQueueRecurring(file: string, contents: string): ScheduleFileResult {
  const erb = templated(file, contents);
  if (erb !== undefined) return erb;
  const record = parseYaml(contents);
  if (record === undefined) return EMPTY;

  const isTask = (value: unknown): boolean => {
    const task = asRecord(value);
    return task !== undefined && ('schedule' in task || 'class' in task || 'command' in task);
  };
  const keys = Object.keys(record).sort(compareStrings);
  const flat = keys.length > 0 && keys.every((key) => isTask(record[key]));
  const groups: [string | undefined, Record<string, unknown>][] = flat
    ? [[undefined, record]]
    : keys.includes('production')
      ? [['production', asRecord(record['production']) ?? {}]]
      : keys.flatMap((key) => {
          const group = asRecord(record[key]);
          return group === undefined ? [] : [[key, group] as [string, Record<string, unknown>]];
        });

  const counts = new Map<string, number>();
  for (const [, group] of groups) for (const name of Object.keys(group)) counts.set(name, (counts.get(name) ?? 0) + 1);

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  for (const [environment, group] of groups) {
    for (const name of Object.keys(group).sort(compareStrings)) {
      const task = asRecord(group[name]);
      if (task === undefined) continue;
      const schedule = scalar(task['schedule']);
      const target = scalar(task['class']) ?? scalar(task['command']);
      if (schedule === undefined || target === undefined) {
        gaps.push({
          extractor: 'jobs',
          kind: 'solid-queue-task-unread',
          message:
            `Solid Queue recurring task '${name}' in ${file} has no literal ${schedule === undefined ? 'schedule' : 'class or command'}, ` +
            'so it is not listed.',
          source: { file },
        });
        continue;
      }
      const shown = environment !== undefined && (counts.get(name) ?? 0) > 1 ? `${name} (${environment})` : name;
      const queue = scalar(task['queue']);
      entries.push({
        id: `job:solid-queue:${shown}`,
        source: { file },
        extractionMethod: 'config',
        certainty: 'high',
        name: shown,
        kind: CRON_LINE.test(schedule) ? 'cron' : 'scheduled-task',
        schedule,
        ...(queue === undefined ? {} : { channel: queue }),
        runtime: 'solid-queue',
      });
    }
  }
  return { entries, gaps };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function scalar(value: unknown): string | undefined {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' || typeof first === 'number' ? String(first) : undefined;
}
