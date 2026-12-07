import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { elementsOf, evaluateName, loadJvmGrammars, nestedAnnotations, readJvmFile } from '../jvm-tree.js';
import type { JvmAnnotation, JvmFile, JvmValue } from '../jvm-tree.js';
import { JVM_TEST_GLOBS } from '../test-sources.js';
import { buildQuartzJobs, QUARTZ_HINT, readQuartzFacts } from './quartz-jobs.js';
import type { QuartzFacts } from './quartz-jobs.js';

/**
 * Background work in a Spring application: `@Scheduled` methods, message
 * listeners, and Quartz jobs (quartz-jobs.ts), read from the Java and Kotlin
 * syntax trees.
 *
 * A schedule is recorded exactly as written — Spring cron has six fields with
 * seconds first, and rewriting it to five would change its meaning. A value
 * that comes from a property is shown as the placeholder with a gap; one that
 * is neither a literal nor a constant of the same file is left out, and a gap
 * says so.
 */

export interface SpringJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

interface ListenerSpec {
  readonly runtime: string;
  /** Annotation arguments that can name the destination, in preference order. */
  readonly keys: readonly string[];
}

const LISTENERS: Readonly<Record<string, ListenerSpec>> = Object.freeze({
  KafkaListener: { runtime: 'spring-kafka', keys: ['topics', 'value'] },
  RabbitListener: { runtime: 'spring-amqp', keys: ['queues', 'value'] },
  JmsListener: { runtime: 'spring-jms', keys: ['destination', 'value'] },
  SqsListener: { runtime: 'spring-sqs', keys: ['value', 'queueNames'] },
});

const TIME_UNIT_SUFFIX: Readonly<Record<string, string>> = Object.freeze({
  NANOSECONDS: 'ns',
  MICROSECONDS: 'us',
  MILLISECONDS: 'ms',
  SECONDS: 's',
  MINUTES: 'm',
  HOURS: 'h',
  DAYS: 'd',
});

const JOB_ANNOTATION = /@(?:[\w.]+\.)?(?:Scheduled|Schedules|KafkaListener|RabbitListener|JmsListener|SqsListener)\b/;
/** Methods a class-level listener dispatches to, by payload type. */
const HANDLER_ANNOTATIONS: ReadonlySet<string> = new Set(['KafkaHandler', 'RabbitHandler']);

/** An entry together with the method or class that declares it, for telling duplicates apart. */
interface Declared {
  readonly entry: JobEntry;
  readonly owner: string;
}

export async function extractSpringJobs(args: {
  root: string;
  exclude: readonly string[];
}): Promise<SpringJobsResult> {
  const files = (
    await fg(['**/*.{java,kt}'], {
      cwd: args.root,
      ignore: [...args.exclude, ...JVM_TEST_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const declared: Declared[] = [];
  const gaps: Gap[] = [];
  const quartz: QuartzFacts[] = [];
  let loaded = false;
  for (const file of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    const hasAnnotations = JOB_ANNOTATION.test(contents);
    const hasQuartz = QUARTZ_HINT.test(contents);
    if (!hasAnnotations && !hasQuartz) continue;
    if (!loaded) {
      await loadJvmGrammars();
      loaded = true;
    }
    const parsed = readFile(file, contents, hasQuartz);
    declared.push(...parsed.declared);
    gaps.push(...parsed.gaps);
    if (parsed.quartz !== undefined) quartz.push(parsed.quartz);
  }
  const quartzJobs = buildQuartzJobs(quartz);
  return {
    entries: [...withDistinctIds(declared), ...quartzJobs.entries],
    gaps: [...gaps, ...quartzJobs.gaps],
  };
}

/** One file's Spring jobs. Synchronous: the Java and Kotlin grammars must be loaded ({@link loadJvmGrammars}). */
export function parseSpringJobs(file: string, contents: string): SpringJobsResult {
  const parsed = readFile(file, contents, QUARTZ_HINT.test(contents));
  const quartzJobs = buildQuartzJobs(parsed.quartz === undefined ? [] : [parsed.quartz]);
  return { entries: [...withDistinctIds(parsed.declared), ...quartzJobs.entries], gaps: [...parsed.gaps, ...quartzJobs.gaps] };
}

function readFile(file: string, contents: string, withQuartz: boolean): { declared: Declared[]; gaps: Gap[]; quartz?: QuartzFacts } {
  const source = readJvmFile(file, contents, { extractor: 'jobs', what: 'Jobs' }, withQuartz ? readQuartzFacts : undefined);
  const { declared, gaps } = readSpringJobs(source);
  if (source.syntaxGap !== undefined) gaps.push(source.syntaxGap);
  const quartz = source.extra === undefined ? undefined : { ...source.extra, file, classes: source.classes, imports: source.imports };
  return { declared, gaps, ...(quartz === undefined ? {} : { quartz }) };
}

/**
 * Give entries that would share an id one each.
 *
 * Two consumer groups on one topic, or two listeners on one queue, are separate
 * consumers; under one id the second silently replaced the first. A collision
 * is settled by the declaring method, and by position only when one method
 * genuinely declares the same thing twice (two `@Scheduled` on one method).
 */
function withDistinctIds(declared: readonly Declared[]): readonly JobEntry[] {
  const count = (ids: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
  };

  const first = count(declared.map((item) => item.entry.id));
  const byOwner = declared.map((item) =>
    (first.get(item.entry.id) ?? 0) > 1 && !item.entry.id.endsWith(`:${item.owner}`)
      ? { ...item.entry, id: `${item.entry.id}:${item.owner}` }
      : item.entry,
  );

  const second = count(byOwner.map((entry) => entry.id));
  const seen = new Map<string, number>();
  return byOwner.map((entry) => {
    if ((second.get(entry.id) ?? 0) < 2) return entry;
    const ordinal = (seen.get(entry.id) ?? 0) + 1;
    seen.set(entry.id, ordinal);
    return { ...entry, id: `${entry.id}:${ordinal}` };
  });
}

/** Collects entries with the method or class that declared them. */
interface EntrySink {
  push(owner: string, entry: JobEntry): void;
}

function readSpringJobs(source: JvmFile): { declared: Declared[]; gaps: Gap[] } {
  const declared: Declared[] = [];
  const entries: EntrySink = { push: (owner, entry) => declared.push({ entry, owner }) };
  const gaps: Gap[] = [];
  // Quarkus' `io.quarkus.scheduler.Scheduled` shares the annotation's simple name.
  const quarkus = source.imports.some((name) => name.startsWith('io.quarkus.scheduler'));
  const context: ReadContext = { file: source.file, constants: source.constants, entries, gaps, quarkus };

  for (const type of source.classes) {
    // A listener on the class itself consumes through its @KafkaHandler /
    // @RabbitHandler methods. Without one it does nothing, so it is not listed.
    const dispatches = type.methods.some((method) => method.annotations.some((annotation) => HANDLER_ANNOTATIONS.has(annotation.name)));
    for (const annotation of type.annotations) {
      const listener = LISTENERS[annotation.name];
      if (listener !== undefined && dispatches) readListener(context, listener, annotation, type.name);
    }

    for (const method of type.methods) {
      const qualified = `${type.name}.${method.name}`;
      for (const annotation of method.annotations) {
        const listener = LISTENERS[annotation.name];
        if (listener !== undefined) {
          readListener(context, listener, annotation, qualified);
          continue;
        }
        if (annotation.name === 'Scheduled') readScheduled(context, annotation.args, qualified, annotation.line);
        // `@Schedules({ @Scheduled(...), @Scheduled(...) })` is several schedules on one method.
        if (annotation.name === 'Schedules') {
          for (const nested of nestedAnnotations(annotation.args.get('value'), 'Scheduled')) {
            readScheduled(context, nested.args, qualified, annotation.line);
          }
        }
      }
    }
  }
  return { declared, gaps };
}

interface ReadContext {
  /** The file uses Quarkus' scheduler: `every = "10s"`, `{config.key}` placeholders. */
  readonly quarkus: boolean;
  readonly file: string;
  readonly constants: ReadonlyMap<string, string>;
  readonly entries: EntrySink;
  readonly gaps: Gap[];
}

function readScheduled(context: ReadContext, args: ReadonlyMap<string, JvmValue>, qualified: string, line: number): void {
  const position = { file: context.file, line };
  const trigger = readSchedule(args, context.constants, context.quarkus);
  if (trigger.gap !== undefined) {
    context.gaps.push({
      extractor: 'jobs',
      kind: trigger.gap,
      message:
        trigger.gap === 'spring-schedule-from-property'
          ? `${qualified} is scheduled by '${trigger.schedule ?? ''}', a configuration property. Its actual ` +
            'schedule is set per environment and is not read here.'
          : `${qualified} is @Scheduled with '${trigger.raw.slice(0, 60)}', which is not a literal. ` +
            'The job exists but its trigger is unknown.',
      source: position,
    });
  }
  context.entries.push(qualified, {
    id: `job:${context.quarkus ? 'quarkus' : 'spring'}:${qualified}`,
    source: position,
    extractionMethod: 'ast',
    certainty: 'high',
    name: qualified,
    kind: trigger.isCron ? 'cron' : 'scheduled-task',
    ...(trigger.schedule === undefined ? {} : { schedule: trigger.schedule }),
    handler: position,
    runtime: context.quarkus ? 'quarkus-scheduler' : 'spring-scheduled',
  });
}

interface Schedule {
  readonly schedule?: string;
  readonly isCron: boolean;
  readonly gap?: 'spring-schedule-from-property' | 'spring-schedule-unresolved';
  readonly raw: string;
}

function readSchedule(args: ReadonlyMap<string, JvmValue>, constants: ReadonlyMap<string, string>, quarkus = false): Schedule {
  const placeholder = (value: string): boolean => isPlaceholder(value) || (quarkus && /\{[^}]+\}/.test(value));
  const cron = args.get('cron') ?? (quarkus ? args.get('value') : undefined);
  const every = quarkus ? args.get('every') : undefined;
  if (cron === undefined && every !== undefined) {
    const value = evaluateName(every, constants);
    if (value === undefined) return { isCron: false, gap: 'spring-schedule-unresolved', raw: every.text };
    if (placeholder(value)) return { schedule: value, isCron: false, gap: 'spring-schedule-from-property', raw: every.text };
    return { schedule: `every ${value}`, isCron: false, raw: every.text };
  }
  if (cron !== undefined) {
    const value = evaluateName(cron, constants);
    if (value === undefined) return { isCron: true, gap: 'spring-schedule-unresolved', raw: cron.text };
    return {
      schedule: value,
      isCron: true,
      raw: cron.text,
      ...(placeholder(value) ? { gap: 'spring-schedule-from-property' as const } : {}),
    };
  }

  const unitName = /([A-Z_]+)\s*$/.exec(args.get('timeUnit')?.text ?? 'MILLISECONDS')?.[1] ?? '';
  const unit = TIME_UNIT_SUFFIX[unitName];

  for (const key of ['fixedRate', 'fixedDelay']) {
    const numeric = args.get(key);
    if (numeric !== undefined) {
      const digits = /^(\d[\d_]*)[lL]?$/.exec(numeric.text.trim())?.[1];
      if (digits === undefined || unit === undefined) return { isCron: false, gap: 'spring-schedule-unresolved', raw: numeric.text };
      return { schedule: `every ${digits.replace(/_/g, '')}${unit}`, isCron: false, raw: numeric.text };
    }

    const text = args.get(`${key}String`);
    if (text !== undefined) {
      const value = evaluateName(text, constants);
      if (value === undefined) return { isCron: false, gap: 'spring-schedule-unresolved', raw: text.text };
      if (isPlaceholder(value)) return { schedule: value, isCron: false, gap: 'spring-schedule-from-property', raw: text.text };
      // A plain number is in the annotation's time unit; anything else is an
      // ISO-8601 duration such as PT5M, shown as written.
      const interval = /^\d+$/.test(value) && unit !== undefined ? `${value}${unit}` : value;
      return { schedule: `every ${interval}`, isCron: false, raw: text.text };
    }
  }

  return { isCron: false, gap: 'spring-schedule-unresolved', raw: [...args.keys()].join(', ') || '(no trigger)' };
}

function isPlaceholder(value: string): boolean {
  return value.includes('${') || value.includes('#{');
}

function readListener(context: ReadContext, listener: ListenerSpec, annotation: JvmAnnotation, qualified: string): void {
  const position = { file: context.file, line: annotation.line };
  const { gaps, entries } = context;
  const expression = listener.keys.map((key) => annotation.args.get(key)).find((value) => value !== undefined);
  // A consumer group is part of who is consuming: two groups on one topic each
  // receive every message.
  const groupValue = annotation.args.get('groupId');
  const group = groupValue === undefined ? undefined : evaluateName(groupValue, context.constants);

  if (expression === undefined) {
    gaps.push({
      extractor: 'jobs',
      kind: 'spring-listener-destination-unresolved',
      message:
        `${qualified} is a message listener whose destination is not given as a literal name ` +
        `(arguments: ${[...annotation.args.keys()].join(', ') || 'none'}), so what it consumes is not documented.`,
      source: position,
    });
    return;
  }

  for (const element of elementsOf(expression)) {
    const destination = evaluateName(element, context.constants);
    if (destination === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'spring-listener-destination-unresolved',
        message:
          `${qualified} listens on '${element.text.slice(0, 60)}', which is not a literal, so what it ` +
          'consumes is not documented.',
        source: position,
      });
      continue;
    }
    if (isPlaceholder(destination)) {
      gaps.push({
        extractor: 'jobs',
        kind: 'spring-listener-destination-from-property',
        message:
          `${qualified} listens on '${destination}', a configuration property. The actual destination is ` +
          'set per environment and is not read here.',
        source: position,
      });
    }
    entries.push(qualified, {
      id: `job:${listener.runtime}:${destination}${group === undefined || group === '' ? '' : `:${group}`}`,
      source: position,
      extractionMethod: 'ast',
      certainty: 'high',
      name: destination,
      kind: 'queue-consumer',
      channel: destination,
      handler: position,
      runtime: listener.runtime,
    });
  }
}
