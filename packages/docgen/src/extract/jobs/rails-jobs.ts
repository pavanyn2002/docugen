import fg from '../../util/glob.js';
import path from 'node:path';
import YAML from 'yaml';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  RUBY_IGNORE_GLOBS,
  closesRubyBlock,
  opensRubyBlock,
  parseRubyArgs,
  readRubySource,
  rubyLiteral,
  rubyStatements,
} from '../ruby-source.js';
import type { RubyStatement } from '../ruby-source.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Background work in a Rails application.
 *
 * Three declarations are read: Active Job and Sidekiq classes (a class is a job
 * only when it defines `perform`, which leaves abstract bases out), the
 * `whenever` schedule in config/schedule.rb, and Sidekiq cron schedules kept in
 * YAML. A schedule is recorded as written; a queue name that is computed is
 * left out and reported rather than guessed.
 */

export interface RailsJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

const JOB_HINT = /ApplicationJob|ActiveJob::Base|Sidekiq::(?:Job|Worker)|<\s*[\w:]*Job\b/;

interface JobClass {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly superclass?: string;
  sidekiq: boolean;
  queue?: string;
  queueComputedLine?: number;
  performLine?: number;
}

export async function extractRailsJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<RailsJobsResult> {
  const ignore = [...args.exclude, ...RUBY_IGNORE_GLOBS];
  const read = (relative: string): Promise<string | undefined> =>
    readRepoText(path.join(args.root, relative)).then(
      (contents) => contents,
      () => undefined,
    );
  const glob = async (patterns: readonly string[]): Promise<readonly string[]> =>
    [...new Set((await fg([...patterns], { cwd: args.root, ignore, onlyFiles: true })).map(toPosix))].sort(
      compareStrings,
    );

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];

  const classes: JobClass[] = [];
  for (const file of await glob(['app/**/*.rb', 'lib/**/*.rb', '**/app/**/*.rb', '**/lib/**/*.rb'])) {
    const contents = await read(file);
    if (contents === undefined || !JOB_HINT.test(contents)) continue;
    classes.push(...parseRailsJobClasses(file, contents));
  }
  const built = buildJobEntries(classes);
  entries.push(...built.entries);
  gaps.push(...built.gaps);

  for (const file of await glob(['config/schedule.rb', '**/config/schedule.rb'])) {
    const contents = await read(file);
    if (contents === undefined) continue;
    const parsed = parseWheneverSchedule(file, contents);
    entries.push(...parsed.entries);
    gaps.push(...parsed.gaps);
  }

  for (const file of await glob([
    'config/sidekiq.yml',
    'config/schedule.yml',
    'config/sidekiq_cron.yml',
    '**/config/sidekiq.yml',
    '**/config/schedule.yml',
    '**/config/sidekiq_cron.yml',
  ])) {
    const contents = await read(file);
    if (contents === undefined) continue;
    const parsed = parseSidekiqSchedule(file, contents);
    entries.push(...parsed.entries);
    gaps.push(...parsed.gaps);
  }

  return {
    entries: entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id)),
    gaps: gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0),
    ),
  };
}

export function parseRailsJobClasses(file: string, contents: string): readonly JobClass[] {
  const classes: JobClass[] = [];
  /** Open blocks, innermost last; a class or module contributes its name. */
  const stack: { name?: string; job?: JobClass }[] = [];

  for (const statement of rubyStatements(readRubySource(contents))) {
    if (closesRubyBlock(statement.masked)) {
      stack.pop();
      continue;
    }
    const current = [...stack].reverse().find((frame) => frame.job !== undefined)?.job;

    const declaration = /^(class|module)\s+([\w:]+)(?:\s*<\s*([\w:]+))?/.exec(statement.masked);
    if (declaration !== null) {
      const qualified = [...stack.map((frame) => frame.name), declaration[2]].filter(Boolean).join('::');
      if (declaration[1] === 'class') {
        const job: JobClass = {
          file,
          name: qualified,
          line: statement.line,
          ...(declaration[3] === undefined ? {} : { superclass: declaration[3] }),
          sidekiq: false,
        };
        classes.push(job);
        stack.push({ name: declaration[2] as string, job });
      } else {
        stack.push({ name: declaration[2] as string });
      }
      continue;
    }

    if (current !== undefined) readJobStatement(current, statement, stack.length);
    if (opensRubyBlock(statement.masked)) stack.push({});
  }
  return classes;
}

function readJobStatement(job: JobClass, statement: RubyStatement, depth: number): void {
  if (/^include\s+Sidekiq::(?:Job|Worker)\b/.test(statement.masked)) {
    job.sidekiq = true;
    return;
  }
  if (/^def\s+perform\b/.test(statement.masked) && job.performLine === undefined) {
    job.performLine = statement.line;
    return;
  }
  // Only declarations in the class body, not calls inside a method.
  if (depth > 3) return;

  const queueAs = /^queue_as\b\s*([\s\S]*)$/.exec(statement.code);
  if (queueAs !== null) {
    const queue = rubyLiteral(stripParens(queueAs[1] as string));
    if (queue === undefined) job.queueComputedLine = statement.line;
    else job.queue = queue;
    return;
  }
  const sidekiqOptions = /^sidekiq_options\b\s*([\s\S]*)$/.exec(statement.code);
  if (sidekiqOptions !== null) {
    const written = parseRubyArgs(stripParens(sidekiqOptions[1] as string)).options.get('queue');
    if (written === undefined) return;
    const queue = rubyLiteral(written);
    if (queue === undefined) job.queueComputedLine = statement.line;
    else job.queue = queue;
  }
}

function stripParens(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1) : trimmed;
}

function buildJobEntries(classes: readonly JobClass[]): RailsJobsResult {
  const byName = new Map<string, JobClass>();
  for (const job of classes) {
    byName.set(job.name, job);
    const short = job.name.split('::').pop() as string;
    if (!byName.has(short)) byName.set(short, job);
  }

  /** The runtime a class belongs to, following in-repo superclasses. */
  const runtimeOf = (job: JobClass, seen: ReadonlySet<JobClass>): 'active-job' | 'sidekiq' | undefined => {
    if (job.sidekiq) return 'sidekiq';
    if (job.superclass === undefined || seen.has(job)) return undefined;
    if (/^(?:::)?(?:ApplicationJob|ActiveJob::Base)$/.test(job.superclass)) return 'active-job';
    const parent = byName.get(job.superclass) ?? byName.get(job.superclass.split('::').pop() as string);
    return parent === undefined || parent === job ? undefined : runtimeOf(parent, new Set([...seen, job]));
  };
  const queueOf = (job: JobClass, seen: ReadonlySet<JobClass>): string | undefined => {
    if (job.queue !== undefined || job.queueComputedLine !== undefined || seen.has(job)) return job.queue;
    const parent = job.superclass === undefined ? undefined : byName.get(job.superclass);
    return parent === undefined || parent === job ? undefined : queueOf(parent, new Set([...seen, job]));
  };

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  for (const job of classes) {
    const runtime = runtimeOf(job, new Set());
    // No `perform` means an abstract base such as ApplicationJob itself.
    if (runtime === undefined || job.performLine === undefined) continue;
    const queue = queueOf(job, new Set());

    if (job.queueComputedLine !== undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'rails-job-queue-unresolved',
        message: `${job.name} chooses its queue with a value that is not a literal, so the queue is not listed.`,
        source: { file: job.file, line: job.queueComputedLine },
      });
    }
    entries.push({
      id: `job:${runtime}:${job.name}`,
      source: { file: job.file, line: job.line },
      extractionMethod: 'regex',
      certainty: 'low',
      name: job.name,
      kind: 'queue-consumer',
      ...(queue === undefined ? {} : { channel: queue }),
      handler: { file: job.file, line: job.performLine },
      runtime,
    });
  }
  return { entries, gaps };
}

const CRON_STRING = /^\S+(?:\s+\S+){4}$/;

/** `every 1.day, at: '4:30 am' do rake "x" end` — the `whenever` gem. */
export function parseWheneverSchedule(file: string, contents: string): RailsJobsResult {
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  let schedule: { text: string; cron: boolean } | undefined;
  let depth = 0;

  for (const statement of rubyStatements(readRubySource(contents))) {
    if (closesRubyBlock(statement.masked)) {
      depth -= 1;
      if (depth <= 0) {
        depth = 0;
        schedule = undefined;
      }
      continue;
    }

    const every = /^every\s+([\s\S]*?)\s+do\s*$/.exec(statement.code);
    if (every?.[1] !== undefined && depth === 0) {
      const first = parseRubyArgs(stripParens(every[1])).positional[0];
      const literal = first === undefined ? undefined : rubyLiteral(first);
      schedule =
        literal !== undefined && CRON_STRING.test(literal)
          ? { text: literal, cron: true }
          : { text: `every ${every[1]}`, cron: false };
      depth = 1;
      continue;
    }
    if (opensRubyBlock(statement.masked)) {
      depth += depth > 0 ? 1 : 0;
      continue;
    }
    if (schedule === undefined || depth !== 1) continue;

    // `rake "x"`, `runner "X.y"`, `command "..."`, or a custom job type.
    const task = /^([a-z_]\w*)\s+([\s\S]+)$/.exec(statement.code);
    if (task === null) continue;
    const name = rubyLiteral(parseRubyArgs(stripParens(task[2] as string)).positional[0] ?? '');
    if (name === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'whenever-task-unresolved',
        message: `A \`${task[1]}\` task under \`${schedule.text}\` is not a literal string, so it is not listed.`,
        source: { file, line: statement.line },
      });
      continue;
    }
    entries.push({
      id: `job:whenever:${name}`,
      source: { file, line: statement.line },
      extractionMethod: 'regex',
      certainty: 'low',
      name,
      kind: schedule.cron ? 'cron' : 'scheduled-task',
      schedule: schedule.text,
      runtime: 'whenever',
    });
  }
  return { entries, gaps };
}

/** Sidekiq cron schedules: sidekiq-cron's schedule.yml, or `:schedule:` in sidekiq.yml. */
export function parseSidekiqSchedule(file: string, contents: string): RailsJobsResult {
  // ERB in the YAML means the schedule is assembled at boot.
  if (contents.includes('<%')) {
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
      : { entries: [], gaps: [] };
  }

  let document: unknown;
  try {
    document = YAML.parse(contents);
  } catch {
    return { entries: [], gaps: [] };
  }
  const record = asRecord(document);
  if (record === undefined) return { entries: [], gaps: [] };

  const isSidekiqConfig = /sidekiq\.yml$/.test(file);
  const scheduler = asRecord(record[':scheduler'] ?? record['scheduler']);
  const schedule = isSidekiqConfig
    ? asRecord(record[':schedule'] ?? record['schedule'] ?? scheduler?.[':schedule'] ?? scheduler?.['schedule'])
    : record;
  if (schedule === undefined) return { entries: [], gaps: [] };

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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function scalar(value: unknown): string | undefined {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' || typeof first === 'number' ? String(first) : undefined;
}
