import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ancestor, descendants, field, lineOf, loadGrammar, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  RUBY_TREE_IGNORE_GLOBS,
  rubyArgs,
  rubyArgumentsText,
  rubyBlock,
  rubyBodyStatements,
  rubyLiteral,
  rubyMethodName,
} from '../ruby-literals.js';
import { parseSidekiqSchedule, parseSolidQueueRecurring } from './rails-schedules.js';

export { parseSidekiqSchedule, parseSolidQueueRecurring } from './rails-schedules.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Background work in a Rails application, read from the Ruby syntax tree.
 *
 * Four declarations are read: Active Job and Sidekiq classes (a class is a job
 * only when it defines `perform`, which leaves abstract bases out), the
 * `whenever` schedule in config/schedule.rb, Sidekiq cron schedules kept in
 * YAML, and Solid Queue's config/recurring.yml. A schedule is recorded as
 * written; a queue name that is computed is left out and reported rather than
 * guessed.
 */

export interface RailsJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

const JOB_HINT = /ApplicationJob|ActiveJob::Base|Sidekiq::(?:Job|Worker)|<\s*[\w:]*Job\b/;

export interface JobClass {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly superclass?: string;
  readonly sidekiq: boolean;
  readonly queue?: string;
  readonly queueComputedLine?: number;
  readonly performLine?: number;
}

export async function extractRailsJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<RailsJobsResult> {
  const ignore = [...args.exclude, ...RUBY_TREE_IGNORE_GLOBS];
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

  // Files that name a job library are read first. A job can also subclass an
  // application base class (`class Foo < ::Jobs::Base`) whose file is the only
  // one that mentions Sidekiq, so files extending a class already read are
  // read next, until no new ones turn up.
  const classes: JobClass[] = [];
  const pending = new Map<string, string>();
  for (const file of await glob([
    'app/**/*.rb',
    'lib/**/*.rb',
    '**/app/**/*.rb',
    '**/lib/**/*.rb',
    // Engines and plugins (discourse's plugins/<name>/jobs/) keep jobs beside app/.
    '**/jobs/**/*.rb',
    '**/workers/**/*.rb',
  ])) {
    const contents = await read(file);
    if (contents !== undefined && /\bclass\b/.test(contents)) pending.set(file, contents);
  }
  let wanted = (contents: string): boolean => JOB_HINT.test(contents);
  for (;;) {
    const batch = [...pending].filter(([, contents]) => wanted(contents));
    if (batch.length === 0) break;
    await loadGrammar('ruby');
    for (const [file, contents] of batch) {
      pending.delete(file);
      const parsed = readJobClassFile(file, contents);
      classes.push(...parsed.classes);
      if (parsed.syntaxGap !== undefined) gaps.push(parsed.syntaxGap);
    }
    const { runtimeOf } = lineage(classes);
    const names = new Set(classes.filter((job) => runtimeOf(job, new Set()) !== undefined).map((job) => job.name.split('::').pop() as string));
    wanted = (contents: string): boolean =>
      [...contents.matchAll(/<\s*(?:::)?(?:[A-Z]\w*::)*([A-Z]\w*)/g)].some((match) => names.has(match[1] as string));
  }
  const built = buildJobEntries(classes);
  entries.push(...built.entries);
  gaps.push(...built.gaps);

  for (const file of await glob(['config/schedule.rb', '**/config/schedule.rb'])) {
    const contents = await read(file);
    if (contents === undefined) continue;
    await loadGrammar('ruby');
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

  for (const file of await glob(['config/recurring.yml', '**/config/recurring.yml'])) {
    const contents = await read(file);
    if (contents === undefined) continue;
    const parsed = parseSolidQueueRecurring(file, contents);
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

/** Job-like classes of one file. Synchronous: `loadGrammar('ruby')` first. */
export function parseRailsJobClasses(file: string, contents: string): readonly JobClass[] {
  return readJobClassFile(file, contents).classes;
}

function readJobClassFile(file: string, contents: string): { classes: readonly JobClass[]; syntaxGap?: Gap } {
  return withTreeSync('ruby', contents, (root) => {
    // The `class` keyword token has the same type name as the declaration; only named nodes are declarations.
    const classes = descendants(root, 'class')
      .filter((node) => node.isNamed)
      .map((node) => readJobClass(file, node));
    const syntaxGap = syntaxErrorGap('jobs', file, root, 'Job classes');
    return syntaxGap === undefined ? { classes } : { classes, syntaxGap };
  });
}

/** `class A::B < Base` inside `module M`: `M::A::B`. */
function qualifiedName(node: SyntaxNode): string {
  const own = field(node, 'name')?.text ?? '';
  // `class ::Blog::Post` is absolute: the enclosing modules do not apply.
  if (own.startsWith('::')) return own.slice(2);
  const parts = [own];
  for (let current = ancestor(node, ['class', 'module']); current !== undefined; current = ancestor(current, ['class', 'module'])) {
    const name = field(current, 'name')?.text ?? '';
    parts.unshift(name.replace(/^::/, ''));
    if (name.startsWith('::')) break;
  }
  return parts.filter((part) => part !== '').join('::');
}

function readJobClass(file: string, node: SyntaxNode): JobClass {
  const superclassNode = field(node, 'superclass');
  const superclassName = superclassNode === undefined ? undefined : superclassNode.namedChildren[0];
  const superclass =
    superclassName !== null && superclassName !== undefined && (superclassName.type === 'constant' || superclassName.type === 'scope_resolution')
      ? superclassName.text
      : undefined;

  let sidekiq = false;
  let queue: string | undefined;
  let queueComputedLine: number | undefined;
  let performLine: number | undefined;
  for (const written of rubyBodyStatements(node)) {
    if (written.type === 'method' && field(written, 'name')?.text === 'perform') {
      performLine ??= lineOf(written);
      continue;
    }
    // `queue_as :low if Rails.env.production?`: the queue depends on a condition.
    const conditional = written.type === 'if_modifier' || written.type === 'unless_modifier';
    const statement = conditional ? field(written, 'body') : written;
    if (statement?.type !== 'call' || statement.childForFieldName('receiver') !== null) continue;
    const method = rubyMethodName(statement);
    const args = rubyArgs(statement);
    if (method === 'include' && args.positional.some((arg) => /^(?:::)?Sidekiq::(?:Job|Worker)$/.test(arg.text))) {
      sidekiq = true;
      continue;
    }
    const queueNode = method === 'queue_as' ? (args.positional[0] ?? statement) : method === 'sidekiq_options' ? args.options.get('queue') : undefined;
    if (queueNode === undefined) continue;
    const literal = conditional ? undefined : rubyLiteral(queueNode);
    if (literal === undefined) queueComputedLine = lineOf(statement);
    else queue = literal;
  }
  return {
    file,
    name: qualifiedName(node),
    line: lineOf(node),
    ...(superclass === undefined ? {} : { superclass }),
    sidekiq,
    ...(queue === undefined ? {} : { queue }),
    ...(queueComputedLine === undefined ? {} : { queueComputedLine }),
    ...(performLine === undefined ? {} : { performLine }),
  };
}

/** How job classes relate through in-repo superclasses. */
function lineage(classes: readonly JobClass[]) {
  const byName = new Map<string, JobClass>();
  for (const job of classes) byName.set(job.name, job);

  /**
   * The in-repo class a superclass names: `::Jobs::Base` absolutely, `Base`
   * first in the namespaces enclosing the subclass (Ruby's constant lookup),
   * then at the top level. A class of the same short name in an unrelated
   * namespace is never taken: `ActiveRecord::Base` or `Categories::Types::Base`
   * is not the application's `Jobs::Base`.
   */
  const parentOf = (job: JobClass): JobClass | undefined => {
    if (job.superclass === undefined) return undefined;
    const written = job.superclass.replace(/^::/, '');
    const candidates: (JobClass | undefined)[] = [];
    if (!job.superclass.startsWith('::')) {
      const namespaces = job.name.split('::').slice(0, -1);
      for (let depth = namespaces.length; depth > 0; depth -= 1) {
        candidates.push(byName.get(`${namespaces.slice(0, depth).join('::')}::${written}`));
      }
    }
    candidates.push(byName.get(written));
    return candidates.find((item) => item !== undefined && item !== job);
  };

  /** The runtime a class belongs to, following in-repo superclasses. */
  const runtimeOf = (job: JobClass, seen: ReadonlySet<JobClass>): 'active-job' | 'sidekiq' | undefined => {
    if (job.sidekiq) return 'sidekiq';
    if (job.superclass === undefined || seen.has(job)) return undefined;
    if (/^(?:::)?(?:ApplicationJob|ActiveJob::Base)$/.test(job.superclass)) return 'active-job';
    const parent = parentOf(job);
    return parent === undefined ? undefined : runtimeOf(parent, new Set([...seen, job]));
  };
  const queueOf = (job: JobClass, seen: ReadonlySet<JobClass>): string | undefined => {
    if (job.queue !== undefined || job.queueComputedLine !== undefined || seen.has(job)) return job.queue;
    const parent = parentOf(job);
    return parent === undefined ? undefined : queueOf(parent, new Set([...seen, job]));
  };
  /** A `perform` the class defines or inherits from a class in the repository. */
  const performs = (job: JobClass, seen: ReadonlySet<JobClass>): boolean => {
    if (job.performLine !== undefined) return true;
    const parent = seen.has(job) ? undefined : parentOf(job);
    return parent !== undefined && performs(parent, new Set([...seen, job]));
  };
  return { parentOf, runtimeOf, queueOf, performs };
}

function buildJobEntries(classes: readonly JobClass[]): RailsJobsResult {
  const { parentOf, runtimeOf, queueOf, performs } = lineage(classes);
  const extended = new Set(classes.map(parentOf).filter((item): item is JobClass => item !== undefined));

  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  const bases: JobClass[] = [];
  for (const job of classes) {
    const runtime = runtimeOf(job, new Set());
    // No `perform` at all means an abstract base such as ApplicationJob itself.
    // A class that only inherits `perform` and is itself extended is an
    // intermediate base (discourse's `Jobs::Scheduled`), not a job.
    if (runtime === undefined || !performs(job, new Set())) continue;
    if (job.performLine === undefined && extended.has(job)) {
      bases.push(job);
      continue;
    }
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
      extractionMethod: 'ast',
      certainty: 'high',
      name: job.name,
      kind: 'queue-consumer',
      ...(queue === undefined ? {} : { channel: queue }),
      // An inherited `perform` runs the parent's code; the class's own work is
      // in whatever that calls, which is not followed.
      ...(job.performLine === undefined ? {} : { handler: { file: job.file, line: job.performLine } }),
      runtime,
    });
  }
  if (bases.length > 0) {
    const first = bases[0] as JobClass;
    gaps.push({
      extractor: 'jobs',
      kind: 'rails-job-base-not-listed',
      message:
        `${bases.length} job class(es) inherit perform and are themselves extended by other job classes, so they are ` +
        'taken for abstract bases and not listed. One that is also enqueued directly is a job docgen does not show: ' +
        `${bases.map((job) => job.name).sort(compareStrings).join(', ')}.`,
      source: { file: first.file, line: first.line },
    });
  }
  return { entries, gaps };
}

const CRON_STRING = /^\S+(?:\s+\S+){4}$/;

/**
 * `every 1.day, at: '4:30 am' do rake "x" end` — the `whenever` gem.
 * Synchronous: `loadGrammar('ruby')` first.
 */
export function parseWheneverSchedule(file: string, contents: string): RailsJobsResult {
  return withTreeSync('ruby', contents, (root) => {
    const entries: JobEntry[] = [];
    const gaps: Gap[] = [];
    for (const every of descendants(root, 'call')) {
      if (rubyMethodName(every) !== 'every' || every.childForFieldName('receiver') !== null) continue;
      const block = rubyBlock(every);
      if (block === undefined) continue;
      // A nested `every` belongs to the outer one's block, which whenever does not support.
      const outer = ancestor(every, 'call');
      if (outer !== undefined && rubyMethodName(outer) === 'every') continue;

      const literal = rubyLiteral(rubyArgs(every).positional[0]);
      const schedule =
        literal !== undefined && CRON_STRING.test(literal)
          ? { text: literal, cron: true }
          : { text: `every ${rubyArgumentsText(every)}`, cron: false };

      for (const task of rubyBodyStatements(block)) {
        // `rake "x"`, `runner "X.y"`, `command "..."`, or a custom job type.
        if (task.type !== 'call' || task.childForFieldName('receiver') !== null || field(task, 'arguments') === undefined) continue;
        const type = rubyMethodName(task) ?? '';
        const name = rubyLiteral(rubyArgs(task).positional[0]);
        if (name === undefined) {
          gaps.push({
            extractor: 'jobs',
            kind: 'whenever-task-unresolved',
            message: `A \`${type}\` task under \`${schedule.text}\` is not a literal string, so it is not listed.`,
            source: { file, line: lineOf(task) },
          });
          continue;
        }
        entries.push({
          id: `job:whenever:${name}`,
          source: { file, line: lineOf(task) },
          extractionMethod: 'ast',
          certainty: 'high',
          name,
          kind: schedule.cron ? 'cron' : 'scheduled-task',
          schedule: schedule.text,
          runtime: 'whenever',
        });
      }
    }
    const syntax = syntaxErrorGap('jobs', file, root, 'Schedules');
    if (syntax !== undefined) gaps.push(syntax);
    return { entries, gaps };
  });
}
