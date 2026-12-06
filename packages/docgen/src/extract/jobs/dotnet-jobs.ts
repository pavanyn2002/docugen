import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { CSHARP_IGNORE_GLOBS, compact, matchingBracket, readCSharpSource, topLevelRanges } from '../csharp-source.js';
import type { CSharpSource, CSharpTypeDecl } from '../csharp-source.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Background work in .NET services: hosted services, Hangfire recurring jobs
 * and Quartz jobs.
 *
 * Read heuristically (see csharp-source.ts), so every entry is `regex` / low
 * certainty. A schedule is recorded exactly as written — `Cron.Daily` stays
 * `Cron.Daily` — because translating Hangfire's helpers to a cron string would
 * state a time of day the source does not.
 */

export interface DotnetJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

const HINT = /\bBackgroundService\b|\bIHostedService\b|\bAddOrUpdate\b|\bIJob\b/;
const ADD_OR_UPDATE = /\b([A-Za-z_]\w*)\s*\.\s*AddOrUpdate\s*(?:<[^<>()]*>)?\s*\(/g;

export async function extractDotnetJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<DotnetJobsResult> {
  const files = (
    await fg(['**/*.cs'], {
      cwd: args.root,
      ignore: [...args.exclude, ...CSHARP_IGNORE_GLOBS],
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

  // A worker usually derives from a project base class, declared in another
  // file, rather than from BackgroundService itself. Collect every class that
  // reaches a hosted-service base, to a fixed point, before listing anything.
  const hostedBases = new Set<string>(HOSTED_ROOTS);
  for (let pass = 0; pass <= sources.size; pass += 1) {
    const names = wordPattern(hostedBases);
    let grew = false;
    for (const [file, contents] of sources) {
      if (!names.test(contents)) continue;
      for (const decl of readCSharpSource(file, contents).types) {
        if (decl.keyword !== 'class' || hostedBases.has(decl.name)) continue;
        if (!decl.bases.some((base) => hostedBases.has(base))) continue;
        hostedBases.add(decl.name);
        grew = true;
      }
    }
    if (!grew) break;
  }

  const hostedNames = wordPattern(hostedBases);
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  for (const [file, contents] of sources) {
    if (!HINT.test(contents) && !hostedNames.test(contents)) continue;
    const parsed = parseDotnetJobs(file, contents, hostedBases);
    entries.push(...parsed.entries);
    gaps.push(...parsed.gaps);
  }
  return { entries: sortEntries(entries), gaps };
}

const HOSTED_ROOTS: readonly string[] = Object.freeze(['BackgroundService', 'IHostedService']);

/** Matches any of `names` as a whole word. Names are C# identifiers, so need no escaping. */
function wordPattern(names: ReadonlySet<string>): RegExp {
  return new RegExp(`\\b(?:${[...names].sort(compareStrings).join('|')})\\b`);
}

/**
 * Read the jobs one file declares.
 *
 * `hostedBases` names classes known, from other files, to be hosted services;
 * a class deriving from one is a hosted service too.
 */
export function parseDotnetJobs(
  file: string,
  contents: string,
  hostedBases: ReadonlySet<string> = new Set(HOSTED_ROOTS),
): DotnetJobsResult {
  const source = readCSharpSource(file, contents);
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];

  // Bases declared in this same file count as well.
  const hosted = new Set(hostedBases);
  for (let pass = 0; pass <= source.types.length; pass += 1) {
    const before = hosted.size;
    for (const decl of source.types) {
      if (decl.keyword === 'class' && decl.bases.some((base) => hosted.has(base))) hosted.add(decl.name);
    }
    if (hosted.size === before) break;
  }

  for (const decl of source.types) {
    if (decl.keyword !== 'class' || decl.isAbstract) continue;
    const where = { file, line: decl.line };
    if (decl.bases.some((base) => hosted.has(base))) {
      entries.push({
        id: `job:dotnet-hosted-service:${decl.name}`,
        source: where,
        extractionMethod: 'regex',
        certainty: 'low',
        name: decl.name,
        kind: 'worker',
        handler: where,
        runtime: 'dotnet-hosted-service',
      });
    }
    if (decl.bases.includes('IJob') && isQuartzJob(source, decl)) {
      entries.push({
        id: `job:quartz:${decl.name}`,
        source: where,
        extractionMethod: 'regex',
        certainty: 'low',
        name: decl.name,
        kind: 'scheduled-task',
        handler: where,
        runtime: 'quartz',
      });
      gaps.push({
        extractor: 'jobs',
        kind: 'quartz-schedule-not-linked',
        message:
          `'${decl.name}' is a Quartz job. Its trigger is configured separately from the class and is not ` +
          'linked to it, so no schedule is shown.',
        source: where,
      });
    }
  }

  // No `using Hangfire` is required: a project-wide `global using` removes it
  // from every file, and the receiver check in readHangfire is the real proof.
  readHangfire(source, entries, gaps);
  return { entries: sortEntries(entries), gaps };
}

/**
 * `IJob` is a common name for a project's own interface. The class is Quartz's
 * when the file says so, or when it implements Quartz's own signature,
 * `Execute(IJobExecutionContext)`.
 */
function isQuartzJob(source: CSharpSource, decl: CSharpTypeDecl): boolean {
  if (/\bQuartz\b/.test(source.masked)) return true;
  if (decl.bodyStart === undefined || decl.bodyEnd === undefined) return false;
  return /\bExecute\s*\(\s*IJobExecutionContext\b/.test(source.masked.slice(decl.bodyStart, decl.bodyEnd));
}

/**
 * `RecurringJob.AddOrUpdate("id", () => ..., schedule)`.
 *
 * `AddOrUpdate` is also a method of every concurrent dictionary, so the
 * receiver has to be Hangfire's: the static `RecurringJob`, or a variable
 * declared as an `IRecurringJobManager`.
 */
function readHangfire(source: CSharpSource, entries: JobEntry[], gaps: Gap[]): void {
  const { masked, code, file } = source;
  const managers = new Set(
    [...source.flat.matchAll(/\bI?RecurringJobManager(?:V2)?\s+([A-Za-z_]\w*)/g)].map((match) => match[1] as string),
  );

  ADD_OR_UPDATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ADD_OR_UPDATE.exec(masked)) !== null) {
    const receiver = match[1] as string;
    if (receiver !== 'RecurringJob' && !managers.has(receiver)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingBracket(masked, open);
    if (close === -1) continue;

    const where = { file, line: source.lineAt(match.index) };
    const args = topLevelRanges(masked, open + 1, close).map(([start, end]) => code.slice(start, end).trim());
    const id = /^"([^"]+)"$/.exec(args[0] ?? '')?.[1];
    if (id === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'hangfire-job-id-unresolved',
        message: `A Hangfire recurring job is registered with the id ${compact(args[0] ?? '')}, which is not a string literal, so it is not listed.`,
        source: where,
      });
      continue;
    }

    // The schedule is the first argument after the job expression that is not a lambda or an option.
    const scheduleText = args.slice(1).find((arg) => !/=>/.test(arg) && !/^[A-Za-z_]\w*\s*:/.test(arg));
    const literal = scheduleText === undefined ? undefined : /^"([^"]+)"$/.exec(scheduleText)?.[1];
    const helper =
      scheduleText !== undefined && /^Cron\s*\.\s*[A-Za-z]+\s*(?:\([\d\s,]*\))?$/.test(scheduleText)
        ? compact(scheduleText).replace(/\(\)$/, '')
        : undefined;
    const schedule = literal ?? helper;
    if (schedule === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'hangfire-schedule-unresolved',
        message:
          `The schedule of the Hangfire job '${id}' is ${compact(scheduleText ?? '(missing)')}, which is not a ` +
          'cron literal or a Cron helper, so it is listed without one.',
        source: where,
      });
    }
    entries.push({
      id: `job:hangfire:${id}`,
      source: where,
      extractionMethod: 'regex',
      certainty: 'low',
      name: id,
      kind: 'cron',
      ...(schedule === undefined ? {} : { schedule }),
      runtime: 'hangfire',
    });
  }
}

function sortEntries(entries: readonly JobEntry[]): readonly JobEntry[] {
  return [...entries].sort(
    (a, b) =>
      compareStrings(a.runtime ?? '', b.runtime ?? '') ||
      compareStrings(a.name, b.name) ||
      compareStrings(a.source.file, b.source.file) ||
      (a.source.line ?? 0) - (b.source.line ?? 0),
  );
}
