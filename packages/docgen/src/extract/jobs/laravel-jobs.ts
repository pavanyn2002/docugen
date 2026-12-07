import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { children, descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, walk, withTreeSync } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  PHP_TREE_IGNORE_GLOBS,
  argumentsOf,
  evaluate,
  importsOf,
  namespaceOf,
  staticCallChain,
  stringOf,
  variableCallChain,
} from '../php-tree.js';
import type { PhpCallLink, PhpEvalContext } from '../php-tree.js';

/**
 * Background work in a Laravel application: queued classes and the scheduler.
 *
 * A class is a queued job when it implements `ShouldQueue` and has a `handle`
 * method. Scheduled work is read from the `Schedule` facade (routes/console.php,
 * Laravel 11) and from `$schedule->` in the console kernel. A frequency is kept
 * exactly as the code writes it — `dailyAt('02:30')` — because turning Laravel's
 * frequency helpers into cron would mean re-implementing them.
 *
 * Read from the PHP syntax tree (tree-sitter): entries are `ast`, high
 * certainty, and a file that does not parse completely is reported.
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

/** What one PHP file says about queued classes. */
export interface LaravelClassFacts {
  readonly name: string;
  readonly namespace: string;
  readonly line: number;
  readonly isAbstract: boolean;
  /** Short name of the parent class, as written in `extends`. */
  readonly parent?: string;
  readonly implementsShouldQueue: boolean;
  /** Line of an own `handle()` method. */
  readonly handleLine?: number;
  /** `public $queue = '...'` or `$this->onQueue('...')`. */
  readonly queue?: string;
}

export interface LaravelJobFile {
  readonly file: string;
  readonly classes: readonly LaravelClassFacts[];
  readonly schedule: LaravelJobsResult;
  readonly gaps: readonly Gap[];
}

export async function extractLaravelJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<LaravelJobsResult> {
  const ignore = [...args.exclude, ...PHP_TREE_IGNORE_GLOBS];
  const markers = (await fg(['artisan', '**/artisan'], { cwd: args.root, ignore, onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  if (markers.length > 0) await loadGrammar('php');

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

    const texts = new Map<string, string>();
    for (const file of files) {
      try {
        texts.set(file, await fs.readFile(path.join(args.root, file), 'utf8'));
      } catch {
        // Unreadable files are simply absent.
      }
    }
    const read = readQueuedAndScheduled(texts);

    const bases = queuedBasesOf(read.flatMap((item) => item.classes));
    for (const item of read) {
      entries.push(...queuedEntries(item.file, item.classes, bases));
      entries.push(...item.schedule.entries);
      gaps.push(...item.schedule.gaps, ...item.gaps);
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

/**
 * Parse only the files that can matter: those naming `ShouldQueue` or a
 * schedule, then, round by round, those that extend a class already known to
 * be queued (a text test first, so most of app/ is never parsed).
 */
function readQueuedAndScheduled(texts: ReadonlyMap<string, string>): readonly LaravelJobFile[] {
  const read = new Map<string, LaravelJobFile>();
  const parse = (file: string): void => {
    if (!read.has(file)) read.set(file, readLaravelJobFile(file, texts.get(file) as string));
  };
  for (const [file, contents] of texts) if (/\bShouldQueue\b|\bSchedule\b|\$schedule\b/.test(contents)) parse(file);
  for (let round = 0; round < texts.size; round += 1) {
    const bases = [...queuedBasesOf([...read.values()].flatMap((item) => item.classes)).keys()];
    if (bases.length === 0) break;
    // `extends Base`, `extends \App\Jobs\Base`, `extends Jobs\Base`.
    const extendsBase = new RegExp(String.raw`\bextends\s+\\?(?:[\w\\]*\\)?(?:${bases.map(escapeRegExp).join('|')})\b`);
    const before = read.size;
    for (const [file, contents] of texts) if (!read.has(file) && extendsBase.test(contents)) parse(file);
    if (read.size === before) break;
  }
  return [...read.keys()].sort(compareStrings).map((file) => read.get(file) as LaravelJobFile);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Two events for the same command are both real; the line tells them apart. */
function disambiguate(entries: readonly JobEntry[]): JobEntry[] {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  return entries.map((entry) =>
    (counts.get(entry.id) ?? 0) > 1 ? { ...entry, id: `${entry.id}:${entry.source.file}:${entry.source.line ?? 0}` } : entry,
  );
}

/**
 * Parse one file once and read both its classes and its schedule.
 * Synchronous: the PHP grammar must be loaded (`await loadGrammar('php')`).
 */
export function readLaravelJobFile(file: string, contents: string): LaravelJobFile {
  return withTreeSync('php', contents, (root) => {
    const syntax = syntaxErrorGap('jobs', file, root, 'Jobs and schedules');
    const context: PhpEvalContext = { file, appDir: '', namespace: namespaceOf(root), imports: importsOf(root), env: new Map() };
    const classes = descendants(root, 'class_declaration').map((node) => classFacts(node, context.namespace));
    const schedule = /\bSchedule\b|\$schedule\b/.test(contents) ? readSchedule(file, root, context) : { entries: [], gaps: [] };
    // A syntax error only matters where there is something to read.
    const relevant = classes.some((item) => item.implementsShouldQueue || item.parent !== undefined) || schedule.entries.length > 0 || schedule.gaps.length > 0;
    return { file, classes, schedule, gaps: syntax !== undefined && relevant ? [syntax] : [] };
  });
}

function shortName(written: string): string {
  return written.replace(/^\\/, '').split('\\').pop() as string;
}

function classFacts(node: SyntaxNode, namespace: string): LaravelClassFacts {
  const name = field(node, 'name')?.text ?? '';
  const base = namedChildren(node).find((child) => child.type === 'base_clause');
  const parentName = base === undefined ? undefined : namedChildren(base)[0]?.text;
  const interfaces = namedChildren(node).find((child) => child.type === 'class_interface_clause');
  const implementsShouldQueue =
    interfaces !== undefined && namedChildren(interfaces).some((child) => shortName(child.text) === 'ShouldQueue');
  const body = field(node, 'body');
  const methods = body === undefined ? [] : namedChildren(body).filter((child) => child.type === 'method_declaration');
  const handle = methods.find((method) => field(method, 'name')?.text === 'handle');
  const queue = body === undefined ? undefined : queueOf(body);
  return {
    name,
    namespace,
    line: lineOf(node),
    isAbstract: children(node).some((child) => child.type === 'abstract_modifier'),
    ...(parentName === undefined ? {} : { parent: shortName(parentName) }),
    implementsShouldQueue,
    ...(handle === undefined ? {} : { handleLine: lineOf(handle) }),
    ...(queue === undefined ? {} : { queue }),
  };
}

/** `public $queue = 'billing';` first, then the first `$this->onQueue('billing')`. */
function queueOf(body: SyntaxNode): string | undefined {
  for (const property of namedChildren(body).filter((child) => child.type === 'property_declaration')) {
    for (const element of namedChildren(property).filter((child) => child.type === 'property_element')) {
      if (field(element, 'name')?.text !== '$queue') continue;
      const value = field(element, 'default_value');
      const literal = value?.type === 'string' || value?.type === 'encapsed_string' ? stringOf(evaluate(value, EMPTY_CONTEXT)) : undefined;
      if (literal !== undefined) return literal;
    }
  }
  for (const call of descendants(body, 'member_call_expression')) {
    if (field(call, 'object')?.text !== '$this' || field(call, 'name')?.text !== 'onQueue') continue;
    const [first] = argumentsOf(call);
    const literal = first?.value.type === 'string' || first?.value.type === 'encapsed_string' ? stringOf(evaluate(first.value, EMPTY_CONTEXT)) : undefined;
    if (literal !== undefined) return literal;
  }
  return undefined;
}

const EMPTY_CONTEXT: PhpEvalContext = Object.freeze({ file: '', appDir: '', namespace: '', imports: new Map(), env: new Map() });

/** In-repo classes that are queued, by short name, and whether each defines `handle`. */
export type QueuedBases = ReadonlyMap<string, { readonly hasHandle: boolean }>;

/**
 * Classes that are queued by inheritance.
 *
 * `class SendReport extends BaseJob`, where `abstract class BaseJob implements
 * ShouldQueue`, is as much a queued job as one that names the interface itself.
 * The base classes are found first, transitively, so the subclasses can be
 * recognised wherever they live.
 */
function queuedBasesOf(declared: readonly LaravelClassFacts[]): QueuedBases {
  const bases = new Map<string, { hasHandle: boolean }>();
  for (const entry of declared) if (entry.implementsShouldQueue) bases.set(entry.name, { hasHandle: entry.handleLine !== undefined });
  // Bounded by the number of classes: each pass adds at least one or stops.
  for (let pass = 0; pass < declared.length; pass += 1) {
    let changed = false;
    for (const entry of declared) {
      if (bases.has(entry.name) || entry.parent === undefined) continue;
      const parent = bases.get(entry.parent);
      if (parent === undefined) continue;
      bases.set(entry.name, { hasHandle: entry.handleLine !== undefined || parent.hasHandle });
      changed = true;
    }
    if (!changed) break;
  }
  return bases;
}

/** Queued base classes among the given files' contents. Synchronous: the PHP grammar must be loaded. */
export function queuedBaseClasses(contents: Iterable<string>): QueuedBases {
  return queuedBasesOf([...contents].flatMap((text, index) => readLaravelJobFile(`${index}.php`, text).classes));
}

function queuedEntries(file: string, classes: readonly LaravelClassFacts[], queuedBases: QueuedBases): readonly JobEntry[] {
  const entries: JobEntry[] = [];
  for (const declaration of classes) {
    // An abstract class is never dispatched; its concrete subclasses are the jobs.
    if (declaration.isAbstract) continue;
    const inherited = declaration.parent === undefined ? undefined : queuedBases.get(declaration.parent);
    if (!declaration.implementsShouldQueue && inherited === undefined) continue;
    // Without `handle` this is a queued mailable or notification, not a job class.
    if (declaration.handleLine === undefined && inherited?.hasHandle !== true) continue;
    const qualified = declaration.namespace === '' ? declaration.name : `${declaration.namespace}\\${declaration.name}`;
    entries.push({
      id: `job:laravel-queue:${qualified}`,
      source: { file, line: declaration.line },
      extractionMethod: 'ast',
      certainty: 'high',
      name: declaration.name,
      kind: 'queue-consumer',
      ...(declaration.queue === undefined ? {} : { channel: declaration.queue }),
      handler: { file, line: declaration.handleLine ?? declaration.line },
      runtime: 'laravel-queue',
    });
  }
  return entries;
}

/** Queued job classes declared in one file. Synchronous: the PHP grammar must be loaded. */
export function parseLaravelQueuedClasses(file: string, contents: string, queuedBases: QueuedBases = new Map()): readonly JobEntry[] {
  return queuedEntries(file, readLaravelJobFile(file, contents).classes, queuedBases);
}

/** Scheduled work declared in one file. Synchronous: the PHP grammar must be loaded. */
export function parseLaravelSchedule(file: string, contents: string): LaravelJobsResult {
  return readLaravelJobFile(file, contents).schedule;
}

/** A scheduled event: `Schedule::command(...)->...` or `$schedule->job(...)->...`. */
function scheduleChain(node: SyntaxNode): readonly PhpCallLink[] | undefined {
  const fromFacade = staticCallChain(node);
  if (fromFacade !== undefined) {
    return /^\\?(?:Illuminate\\Support\\Facades\\)?Schedule$/.test(fromFacade.scope) ? fromFacade.links : undefined;
  }
  const fromVariable = variableCallChain(node);
  return fromVariable?.variable === 'schedule' ? fromVariable.links : undefined;
}

function readSchedule(file: string, root: SyntaxNode, context: PhpEvalContext): LaravelJobsResult {
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];

  walk(root, (node) => {
    if (node.type !== 'member_call_expression' && node.type !== 'scoped_call_expression') return true;
    const links = scheduleChain(node);
    const target = links?.[0];
    if (links === undefined || target === undefined || !SCHEDULE_TARGETS.has(target.name)) return true;
    const line = lineOf(node);

    const first = target.args[0]?.value;
    const written = first?.text.trim() ?? '';
    const name = target.name === 'call' ? `closure (${file}:${line})` : first === undefined ? undefined : targetName(first, context);
    if (name === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'laravel-schedule-target-unresolved',
        message: `A scheduled ${target.name}(${written.slice(0, 60)}) is not a literal command or class, so it is not listed.`,
        source: { file, line },
      });
      return false;
    }

    const frequency = links.slice(1).filter((call) => !NOT_A_FREQUENCY.has(call.name));
    const cron = frequency.find((call) => call.name === 'cron');
    const cronValue = cron?.args[0]?.value;
    const cronExpression = cronValue === undefined ? undefined : stringOf(evaluate(cronValue, context));
    const schedule =
      cronExpression ??
      (frequency.length === 0 ? undefined : frequency.map((call) => `${call.name}(${argumentText(call)})`).join('->'));

    entries.push({
      id: `job:laravel-schedule:${name}`,
      source: { file, line },
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: cronExpression === undefined ? 'scheduled-task' : 'cron',
      ...(schedule === undefined ? {} : { schedule }),
      runtime: 'laravel-scheduler',
    });
    // The arguments may hold closures with schedules of their own only in
    // contrived code; one event is one chain.
    return false;
  });

  return { entries, gaps };
}

/** A literal command name, `X::class`, or `new X(...)`, as the short name. */
function targetName(node: SyntaxNode, context: PhpEvalContext): string | undefined {
  const value = evaluate(node, context);
  const literal = stringOf(value);
  if (literal !== undefined) return literal;
  if (value.kind === 'class') return shortName(value.name);
  if (node.type === 'object_creation_expression') {
    const created = namedChildren(node).find((child) => child.type === 'name' || child.type === 'qualified_name');
    return created === undefined ? undefined : shortName(created.text);
  }
  return undefined;
}

/** The arguments of a call as written, without the parentheses, whitespace collapsed. */
function argumentText(call: PhpCallLink): string {
  const list = field(call.node, 'arguments');
  return (list?.text ?? '()').replace(/^\(|\)$/g, '').replace(/\s+/g, ' ').trim();
}
