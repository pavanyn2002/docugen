import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  PHP_IGNORE_GLOBS,
  phpClassConstant,
  phpLineOf,
  phpNamespace,
  phpString,
  readPhpChain,
  readPhpSource,
  splitPhpArgs,
} from '../php-source.js';

/**
 * Background work in a Laravel application: queued classes and the scheduler.
 *
 * A class is a queued job when it implements `ShouldQueue` and has a `handle`
 * method. Scheduled work is read from the `Schedule` facade (routes/console.php,
 * Laravel 11) and from `$schedule->` in the console kernel. A frequency is kept
 * exactly as the code writes it — `dailyAt('02:30')` — because turning Laravel's
 * frequency helpers into cron would mean re-implementing them.
 */

export interface LaravelJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

/** Chained calls on a scheduled event that say nothing about when it runs. */
const NOT_A_FREQUENCY: ReadonlySet<string> = new Set([
  'name',
  'description',
  'withoutOverlapping',
  'onOneServer',
  'runInBackground',
  'environments',
  'when',
  'skip',
  'timezone',
  'before',
  'after',
  'then',
  'onSuccess',
  'onFailure',
  'appendOutputTo',
  'sendOutputTo',
  'emailOutputTo',
  'emailOutputOnFailure',
  'evenInMaintenanceMode',
  'pingBefore',
  'thenPing',
  'pingOnSuccess',
  'pingOnFailure',
  'storeOutput',
  'user',
]);

const SCHEDULE_TARGETS: ReadonlySet<string> = new Set(['command', 'job', 'exec', 'call']);

export async function extractLaravelJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<LaravelJobsResult> {
  const ignore = [...args.exclude, ...PHP_IGNORE_GLOBS];
  const markers = (await fg(['artisan', '**/artisan'], { cwd: args.root, ignore, onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];

  for (const marker of markers) {
    const appDir = path.posix.dirname(marker) === '.' ? '' : `${path.posix.dirname(marker)}/`;
    const files = (
      await fg([`${appDir}app/**/*.php`, `${appDir}routes/console.php`, `${appDir}bootstrap/app.php`], {
        cwd: args.root,
        ignore,
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort(compareStrings);

    const sources = new Map<string, string>();
    for (const file of files) {
      try {
        sources.set(file, await fs.readFile(path.join(args.root, file), 'utf8'));
      } catch {
        // Unreadable files are simply absent.
      }
    }
    const queuedBases = queuedBaseClasses(sources.values());

    for (const [file, contents] of sources) {
      if (/\bShouldQueue\b/.test(contents) || (queuedBases.size > 0 && /\bextends\b/.test(contents))) {
        entries.push(...parseLaravelQueuedClasses(file, contents, queuedBases));
      }
      if (/\bSchedule\s*::|\$schedule\s*->/.test(contents)) {
        const parsed = parseLaravelSchedule(file, contents);
        entries.push(...parsed.entries);
        gaps.push(...parsed.gaps);
      }
    }
  }

  return {
    entries: disambiguate(entries).sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id)),
    gaps: gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0),
    ),
  };
}

/** Two events for the same command are both real; the line tells them apart. */
function disambiguate(entries: readonly JobEntry[]): JobEntry[] {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  return entries.map((entry) =>
    (counts.get(entry.id) ?? 0) > 1 ? { ...entry, id: `${entry.id}:${entry.source.file}:${entry.source.line ?? 0}` } : entry,
  );
}

/** In-repo classes that are queued, by short name, and whether each defines `handle`. */
export type QueuedBases = ReadonlyMap<string, { readonly hasHandle: boolean }>;

const CLASS_DECLARATION = /\b(abstract\s+)?(?:final\s+)?(?:readonly\s+)?class\s+([A-Za-z_]\w*)\b([^{]*)\{/;

/**
 * Classes that are queued by inheritance.
 *
 * `class SendReport extends BaseJob`, where `abstract class BaseJob implements
 * ShouldQueue`, is as much a queued job as one that names the interface itself.
 * The base classes are found first, transitively, so the subclasses can be
 * recognised wherever they live.
 */
export function queuedBaseClasses(contents: Iterable<string>): QueuedBases {
  const declared: { name: string; parent?: string; queued: boolean; hasHandle: boolean }[] = [];
  for (const raw of contents) {
    if (!/\bclass\b/.test(raw)) continue;
    const source = readPhpSource(raw);
    const declaration = CLASS_DECLARATION.exec(source.masked);
    if (declaration === null) continue;
    const header = declaration[3] as string;
    const parent = /\bextends\s+\\?(?:[\w\\]*\\)?([A-Za-z_]\w*)/.exec(header)?.[1];
    declared.push({
      name: declaration[2] as string,
      ...(parent === undefined ? {} : { parent }),
      queued: /\bimplements\b[^{]*\bShouldQueue\b/.test(header),
      hasHandle: /\bfunction\s+handle\s*\(/.test(source.masked),
    });
  }

  const bases = new Map<string, { hasHandle: boolean }>();
  for (const entry of declared) if (entry.queued) bases.set(entry.name, { hasHandle: entry.hasHandle });
  // Bounded by the number of classes: each pass adds at least one or stops.
  for (let pass = 0; pass < declared.length; pass += 1) {
    let changed = false;
    for (const entry of declared) {
      if (bases.has(entry.name) || entry.parent === undefined) continue;
      const parent = bases.get(entry.parent);
      if (parent === undefined) continue;
      bases.set(entry.name, { hasHandle: entry.hasHandle || parent.hasHandle });
      changed = true;
    }
    if (!changed) break;
  }
  return bases;
}

export function parseLaravelQueuedClasses(
  file: string,
  contents: string,
  queuedBases: QueuedBases = new Map(),
): readonly JobEntry[] {
  const source = readPhpSource(contents);
  const declaration = CLASS_DECLARATION.exec(source.masked);
  if (declaration === null) return [];
  // An abstract class is never dispatched; its concrete subclasses are the jobs.
  if (declaration[1] !== undefined) return [];

  const header = declaration[3] as string;
  const parent = /\bextends\s+\\?(?:[\w\\]*\\)?([A-Za-z_]\w*)/.exec(header)?.[1];
  const inherited = parent === undefined ? undefined : queuedBases.get(parent);
  if (!/\bimplements\b[^{]*\bShouldQueue\b/.test(header) && inherited === undefined) return [];

  const ownHandle = /\bfunction\s+handle\s*\(/.exec(source.masked);
  // Without `handle` this is a queued mailable or notification, not a job class.
  if (ownHandle === null && inherited?.hasHandle !== true) return [];
  const handle = ownHandle ?? declaration;

  const className = declaration[2] as string;
  const namespace = phpNamespace(source);
  const property = /\bpublic\s+(?:\??\w+\s+)?\$queue\s*=\s*('[^']*'|"[^"]*")/.exec(source.code)?.[1];
  const onQueue = /\$this\s*->\s*onQueue\s*\(\s*('[^']*'|"[^"]*")\s*\)/.exec(source.code)?.[1];
  const queue = phpString(property ?? onQueue ?? '');

  return [
    {
      id: `job:laravel-queue:${namespace === '' ? className : `${namespace}\\${className}`}`,
      source: { file, line: phpLineOf(source.code, declaration.index) },
      extractionMethod: 'regex',
      certainty: 'low',
      name: className,
      kind: 'queue-consumer',
      ...(queue === undefined ? {} : { channel: queue }),
      handler: { file, line: phpLineOf(source.code, handle.index) },
      runtime: 'laravel-queue',
    },
  ];
}

export function parseLaravelSchedule(file: string, contents: string): LaravelJobsResult {
  const source = readPhpSource(contents);
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];

  const pattern = /(?<![\w$>\\])(Schedule(?=\s*::)|\$schedule(?=\s*->))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source.masked)) !== null) {
    const chain = readPhpChain(source.masked, match.index + (match[1] as string).length);
    const target = chain.calls[0];
    if (target === undefined || !SCHEDULE_TARGETS.has(target.name)) continue;
    pattern.lastIndex = chain.end;
    const line = phpLineOf(source.code, match.index);

    const first = splitPhpArgs(source.masked, target.args)[0];
    const written = first === undefined ? '' : source.code.slice(first.start, first.end).trim();
    const name =
      target.name === 'call'
        ? `closure (${file}:${line})`
        : (phpString(written) ??
          phpClassConstant(written)?.split('\\').pop() ??
          /^new\s+\\?(?:[\w\\]*\\)?([A-Za-z_]\w*)/.exec(written)?.[1]);
    if (name === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'laravel-schedule-target-unresolved',
        message: `A scheduled ${target.name}(${written.slice(0, 60)}) is not a literal command or class, so it is not listed.`,
        source: { file, line },
      });
      continue;
    }

    const frequency = chain.calls.slice(1).filter((call) => !NOT_A_FREQUENCY.has(call.name));
    const cron = frequency.find((call) => call.name === 'cron');
    const cronExpression =
      cron === undefined ? undefined : phpString(source.code.slice(cron.args.start, cron.args.end));
    const schedule =
      cronExpression ??
      (frequency.length === 0
        ? undefined
        : frequency
            .map((call) => `${call.name}(${source.code.slice(call.args.start, call.args.end).replace(/\s+/g, ' ').trim()})`)
            .join('->'));

    entries.push({
      id: `job:laravel-schedule:${name}`,
      source: { file, line },
      extractionMethod: 'regex',
      certainty: 'low',
      name,
      kind: cronExpression === undefined ? 'scheduled-task' : 'cron',
      ...(schedule === undefined ? {} : { schedule }),
      runtime: 'laravel-scheduler',
    });
  }

  return { entries, gaps };
}
