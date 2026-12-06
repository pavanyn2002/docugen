import fg from '../../util/glob.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { lineOf, stripPythonComments } from '../endpoints/python.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  callBody,
  decoratedFunction,
  findCalls,
  cronFromKeywords,
  intervalFromKeywords,
  intervalFromSeconds,
  matchingClose,
  importPath,
  parseCallArguments,
  splitTopLevel,
  stringLiteral,
} from './python-call-args.js';
import type { CallArguments, PythonJobFile, PythonJobsResult } from './python-call-args.js';

export type { PythonJobFile, PythonJobsResult } from './python-call-args.js';
import { parseApschedulerJobs, parseRqJobs, readRqQueues } from './python-queue-jobs.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Background work declared in Python: Celery, RQ and APScheduler.
 *
 * Read with pattern matching and marked low certainty, like the other Python
 * readers. A task's existence is easy to prove — it is a decorated function.
 * Its schedule is only stated when every part of it is a literal; a computed
 * schedule is reported as a gap, because "runs every five minutes" is a claim
 * about production behaviour.
 */

export async function extractPythonJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<PythonJobsResult> {
  const files = (await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);

  const sources: PythonJobFile[] = [];
  for (const file of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, file));
    } catch {
      continue;
    }
    // A tasks module may import nothing from celery but the app object, so a
    // `@x.task` decorator has to count as a reason to read the file.
    if (!/celery|\brq\b|apscheduler|^[ \t]*@[\w.]+\.task\b/im.test(contents)) continue;
    sources.push({ file, code: stripPythonComments(contents.replace(/\r\n/g, '\n')) });
  }
  if (sources.length === 0) return { entries: [], gaps: [] };

  // A queue is usually created in one module and used from another, so the
  // names are gathered across every file before any enqueue call is read.
  const queues = readRqQueues(sources);
  // Likewise the Celery app: created once, imported by every tasks module.
  const celeryApps = new Set(sources.flatMap((source) => celeryAppNames(source.code)));

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const derivedNames: string[] = [];
  for (const source of sources) {
    const celery = readCeleryJobs(source, celeryApps);
    derivedNames.push(...celery.derivedNames);
    for (const parsed of [celery, parseRqJobs(source, queues), parseApschedulerJobs(source)]) {
      entries.push(...parsed.entries);
      gaps.push(...parsed.gaps);
    }
  }
  const derivedGap = derivedNameGap(derivedNames);
  if (derivedGap !== undefined) gaps.push(derivedGap);

  // The same function enqueued from several places is one job, not several.
  const seen = new Set<string>();
  const unique = entries.filter((entry) => {
    if (entry.runtime !== 'rq') return true;
    const key = `${entry.name}\u0000${entry.channel ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { entries: unique, gaps };
}

const CELERY_TASK = /^[ \t]*@((?:[\w.]+\.)?(?:shared_task|task))\b[ \t]*(\()?/gm;
const BEAT_SCHEDULE = /\b(?:beat_schedule|CELERY_BEAT_SCHEDULE|CELERYBEAT_SCHEDULE)\b[ \t]*(?::[^=\n]+)?=[ \t]*\{/g;
const CRONTAB_FIELDS = ['minute', 'hour', 'day_of_month', 'month_of_year', 'day_of_week'] as const;
const NO_KEYWORDS: ReadonlySet<string> = new Set();

/** Variables bound to a Celery app: `app = Celery('x')`, `celery = make_celery(flask_app)`. */
function celeryAppNames(code: string): readonly string[] {
  return [...code.matchAll(/^[ \t]*([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=[ \t]*(?:[\w.]+\.)?\w*celery\w*[ \t]*\(/gim)].map(
    (match) => match[1] as string,
  );
}

/** Names this file imports, whatever module they come from. */
function importedNames(code: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const match of code.matchAll(/^[ \t]*from[ \t]+[.\w]+[ \t]+import[ \t]+\(?([^\n)]*(?:\n[^\n)]*)*?)\)?[ \t]*$/gm)) {
    for (const piece of (match[1] as string).split(',')) {
      const name = /(\w+)\s*$/.exec(piece.trim())?.[1];
      if (name !== undefined) names.add(name);
    }
  }
  return names;
}

/**
 * Whether a `@…task` decorator is Celery's.
 *
 * `@task` is also the decorator of Invoke, Fabric, Airflow, Prefect and Locust.
 * Reading every one of them as a Celery task documented a repository's build
 * script as its background workers. A decorator counts only when the name it
 * is called on provably comes from Celery.
 */
function isCeleryDecorator(decorator: string, code: string, celeryApps: ReadonlySet<string>): boolean {
  const fromCelery = (name: string): boolean =>
    new RegExp(`^[ \\t]*from[ \\t]+celery(?:\\.[\\w.]+)?[ \\t]+import[ \\t]+[^\\n]*\\b${name}\\b`, 'm').test(code);

  if (decorator === 'shared_task' || decorator === 'task') return fromCelery(decorator);

  const receiver = decorator.slice(0, decorator.lastIndexOf('.'));
  // `@celery.shared_task` / `@celery.task` after `import celery`.
  if (receiver === 'celery' && /^[ \t]*import[ \t]+celery\b/m.test(code) && !celeryApps.has('celery')) return true;
  if (decorator.endsWith('.shared_task')) return false;
  // `current_app` and `app` exported by celery itself.
  if (receiver === 'current_app' && fromCelery('current_app')) return true;

  const variable = receiver.split('.').pop() as string;
  if (!celeryApps.has(variable)) return false;
  // Declared here, reached through an import, or an attribute of something imported.
  return (
    celeryAppNames(code).includes(variable) ||
    importedNames(code).has(receiver.split('.')[0] as string) ||
    new RegExp(`^[ \\t]*import[ \\t]+[\\w.]*\\b${receiver.split('.')[0] as string}\\b`, 'm').test(code)
  );
}

function derivedNameGap(names: readonly string[]): Gap | undefined {
  if (names.length === 0) return undefined;
  const sorted = [...new Set(names)].sort(compareStrings);
  return {
    extractor: 'jobs',
    kind: 'celery-task-name-derived',
    message:
      `${sorted.length} Celery task(s) declare no name=, so the name shown was derived from the file path: ` +
      `${sorted.join(', ')}. Celery names a task by the path it is imported under, which usually ` +
      'matches but depends on how the project is laid out and installed.',
  };
}

/** Celery tasks and beat schedules of one file. Other files are not consulted. */
export function parseCeleryJobs(source: PythonJobFile): PythonJobsResult {
  const read = readCeleryJobs(source, new Set(celeryAppNames(source.code)));
  const gap = derivedNameGap(read.derivedNames);
  return { entries: read.entries, gaps: gap === undefined ? read.gaps : [...read.gaps, gap] };
}

function readCeleryJobs(
  source: PythonJobFile,
  celeryApps: ReadonlySet<string>,
): PythonJobsResult & { readonly derivedNames: readonly string[] } {
  const { file, code } = source;

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const derivedNames: string[] = [];
  const module = importPath(file);

  CELERY_TASK.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CELERY_TASK.exec(code)) !== null) {
    let args: CallArguments = { positional: [], named: new Map() };
    if (!isCeleryDecorator(match[1] as string, code, celeryApps)) continue;
    let end = match.index + match[0].length;
    if (match[2] !== undefined) {
      const close = matchingClose(code, end - 1);
      if (close === -1) continue;
      args = parseCallArguments(code.slice(end, close));
      end = close + 1;
    }
    const functionName = decoratedFunction(code, end);
    if (functionName === undefined) continue;

    const line = lineOf(code, match.index + match[0].indexOf('@'));
    const explicit = stringLiteral(args.named.get('name'));
    const name = explicit ?? `${module}.${functionName}`;
    if (explicit === undefined) derivedNames.push(name);
    const queue = stringLiteral(args.named.get('queue'));
    entries.push({
      id: `job:celery:${name}`,
      source: { file, line },
      extractionMethod: 'regex',
      certainty: 'low',
      name,
      kind: 'queue-consumer',
      ...(queue === undefined ? {} : { channel: queue }),
      handler: { file, line },
      runtime: 'celery',
    });
  }

  const beat = (label: string, task: string | undefined, schedule: string | undefined, offset: number): void => {
    const line = lineOf(code, offset);
    const rendered = renderCelerySchedule(schedule);
    if (rendered === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'celery-schedule-unresolved',
        message:
          `The periodic task '${label}' is scheduled with '${(schedule ?? '').slice(0, 60)}', which is not a ` +
          'literal interval or crontab(). It runs on a schedule docgen cannot state.',
        source: { file, line },
      });
      return;
    }
    const name = task === undefined ? label : `${label} (${task})`;
    entries.push({
      id: `job:celery-beat:${label}`,
      source: { file, line },
      extractionMethod: 'regex',
      certainty: 'low',
      name,
      kind: 'scheduled-task',
      schedule: rendered,
      runtime: 'celery-beat',
    });
  };

  BEAT_SCHEDULE.lastIndex = 0;
  while ((match = BEAT_SCHEDULE.exec(code)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(code, open);
    if (close === -1) continue;

    let cursor = open + 1;
    for (const item of splitTopLevel(code.slice(open + 1, close))) {
      const offset = code.indexOf(item, cursor);
      cursor = offset + item.length;
      const [rawKey, ...rest] = splitTopLevel(item, ':');
      const label = stringLiteral(rawKey);
      const value = rest.join(':').trim();
      if (label === undefined || !value.startsWith('{')) continue;

      const fields = new Map<string, string>();
      for (const pair of splitTopLevel(value.slice(1, matchingClose(value, 0)))) {
        const [key, ...tail] = splitTopLevel(pair, ':');
        const fieldName = stringLiteral(key);
        if (fieldName !== undefined) fields.set(fieldName, tail.join(':').trim());
      }
      beat(label, stringLiteral(fields.get('task')), fields.get('schedule'), offset);
    }
  }

  for (const call of findCalls(code, /\.add_periodic_task\s*\(/)) {
    const signature = call.args.positional[1];
    const task = signature === undefined ? undefined : /^([A-Za-z_][\w.]*?)(?:\.(?:s|si|signature))?\s*\(/.exec(signature)?.[1];
    const label = stringLiteral(call.args.named.get('name')) ?? task;
    if (label === undefined) continue;
    beat(label, stringLiteral(call.args.named.get('name')) === undefined ? undefined : task, call.args.positional[0], call.match.index);
  }

  return { entries, gaps, derivedNames };
}

/** A Celery schedule value as text, or undefined when any part is computed. */
function renderCelerySchedule(expression: string | undefined): string | undefined {
  if (expression === undefined) return undefined;
  const seconds = intervalFromSeconds(expression);
  if (seconds !== undefined) return seconds;

  const delta = callBody(expression, /timedelta/);
  if (delta !== undefined) {
    const args = parseCallArguments(delta);
    return args.positional.length > 0 ? undefined : intervalFromKeywords(args.named, NO_KEYWORDS);
  }

  const crontab = callBody(expression, /crontab/);
  if (crontab !== undefined) {
    const args = parseCallArguments(crontab);
    return args.positional.length > 0 ? undefined : cronFromKeywords(args.named, CRONTAB_FIELDS, NO_KEYWORDS);
  }
  return undefined;
}
