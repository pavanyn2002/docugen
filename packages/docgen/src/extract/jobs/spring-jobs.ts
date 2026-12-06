import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import {
  annotationArguments,
  annotationsAfter,
  arrayElements,
  enclosingType,
  readJavaSource,
  stringLiteral,
} from '../java-source.js';
import type { JavaAnnotation, JavaSource } from '../java-source.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { JVM_TEST_GLOBS } from '../test-sources.js';

/**
 * Background work in a Spring application: `@Scheduled` methods and message
 * listeners.
 *
 * Read heuristically (there is no Java parser here) and marked low certainty.
 * A schedule is recorded exactly as written — Spring cron has six fields with
 * seconds first, and rewriting it to five would change its meaning. A value
 * that comes from a property or a constant is never resolved by guesswork: the
 * placeholder is shown as the trigger, or the trigger is left out, and a gap
 * says which.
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

const JOB_ANNOTATION = /@(?:Scheduled|Schedules|KafkaListener|RabbitListener|JmsListener|SqsListener)\b/;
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
  for (const file of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    if (!JOB_ANNOTATION.test(contents)) continue;
    const parsed = readSpringJobs(file, contents);
    declared.push(...parsed.declared);
    gaps.push(...parsed.gaps);
  }
  return { entries: withDistinctIds(declared), gaps };
}

export function parseSpringJobs(file: string, contents: string): SpringJobsResult {
  const parsed = readSpringJobs(file, contents);
  return { entries: withDistinctIds(parsed.declared), gaps: parsed.gaps };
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

function readSpringJobs(file: string, contents: string): { declared: Declared[]; gaps: Gap[] } {
  const source = readJavaSource(file, contents);
  const declared: Declared[] = [];
  const entries = {
    push(owner: string, entry: JobEntry): void {
      declared.push({ entry, owner });
    },
  };
  const gaps: Gap[] = [];

  for (const annotation of source.annotations) {
    const listener = LISTENERS[annotation.name];
    const isSchedule = annotation.name === 'Scheduled' || annotation.name === 'Schedules';
    if (!isSchedule && listener === undefined) continue;

    const position = { file, line: annotation.line };

    // A listener on the class itself consumes through its @KafkaHandler /
    // @RabbitHandler methods. Without one it does nothing, so it is not listed.
    const listenerClass =
      listener === undefined ? undefined : source.types.find((type) => type.annotations.includes(annotation));
    if (listener !== undefined && listenerClass !== undefined) {
      const dispatches = source.annotations.some(
        (candidate) =>
          HANDLER_ANNOTATIONS.has(candidate.name) && enclosingType(source, candidate.start) === listenerClass,
      );
      if (dispatches) {
        readListener({
          listener,
          args: annotationArguments(annotation.args),
          qualified: listenerClass.name,
          position,
          entries,
          gaps,
        });
      }
      continue;
    }

    const method = annotatedMethod(source, annotation);
    // On a class or an annotation definition there is no method to name.
    if (method === undefined) continue;
    const owner = enclosingType(source, annotation.start)?.name;
    const qualified = owner === undefined ? method : `${owner}.${method}`;

    if (listener !== undefined) {
      readListener({ listener, args: annotationArguments(annotation.args), qualified, position, entries, gaps });
      continue;
    }

    // `@Schedules({ @Scheduled(...), @Scheduled(...) })` is several schedules on one method.
    const schedules =
      annotation.name === 'Schedules' ? nestedAnnotationArgs(annotation.args ?? '', 'Scheduled') : [annotation.args];
    for (const scheduleArgs of schedules) {
      readScheduled({ args: annotationArguments(scheduleArgs), qualified, position, entries, gaps });
    }
  }

  return { declared, gaps };
}

/** Collects entries with the method or class that declared them. */
interface EntrySink {
  push(owner: string, entry: JobEntry): void;
}

/**
 * The argument text of every `@name(...)` nested in an annotation's arguments.
 * Parentheses inside a string literal (a cron expression has none, but a
 * SpEL value can) do not count.
 */
function nestedAnnotationArgs(args: string, name: string): readonly string[] {
  const found: string[] = [];
  const opener = new RegExp(`@(?:[\\w.]+\\.)?${name}\\s*\\(`, 'g');
  let match: RegExpExecArray | null;
  while ((match = opener.exec(args)) !== null) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let inString = false;
    for (let index = open; index < args.length; index += 1) {
      const char = args[index];
      if (inString) {
        if (char === '\\') index += 1;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          found.push(args.slice(open + 1, index));
          opener.lastIndex = index + 1;
          break;
        }
      }
    }
  }
  return found;
}

function readScheduled(input: {
  args: ReadonlyMap<string, string>;
  qualified: string;
  position: { file: string; line: number };
  entries: EntrySink;
  gaps: Gap[];
}): void {
  const { args, qualified, position, entries, gaps } = input;
  const trigger = readSchedule(args);
  if (trigger.gap !== undefined) {
    gaps.push({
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
  entries.push(qualified, {
    id: `job:spring:${qualified}`,
    source: position,
    extractionMethod: 'regex',
    certainty: 'low',
    name: qualified,
    kind: trigger.isCron ? 'cron' : 'scheduled-task',
    ...(trigger.schedule === undefined ? {} : { schedule: trigger.schedule }),
    handler: position,
    runtime: 'spring-scheduled',
  });
}

/** Name of the method an annotation sits on, past the other annotations beside it. */
function annotatedMethod(source: JavaSource, annotation: JavaAnnotation): string | undefined {
  const run = annotationsAfter(source, annotation.start);
  const end = run.length === 0 ? annotation.end : (run[run.length - 1] as JavaAnnotation).end;
  const declaration = /^[^;{}=]*?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(source.flat.slice(end, end + 600));
  const name = declaration?.[1];
  // `class Foo(` is a Kotlin primary constructor, not a method.
  if (name === undefined || /\b(?:class|interface|record|enum|object)\s+[A-Za-z_]\w*\s*$/.test(declaration?.[0].slice(0, -1).trimEnd() ?? '')) {
    return undefined;
  }
  return name;
}

interface Schedule {
  readonly schedule?: string;
  readonly isCron: boolean;
  readonly gap?: 'spring-schedule-from-property' | 'spring-schedule-unresolved';
  readonly raw: string;
}

function readSchedule(args: ReadonlyMap<string, string>): Schedule {
  const cron = args.get('cron');
  if (cron !== undefined) {
    const literal = stringLiteral(cron);
    if (literal === undefined) return { isCron: true, gap: 'spring-schedule-unresolved', raw: cron };
    return {
      schedule: literal,
      isCron: true,
      raw: cron,
      ...(isPlaceholder(literal) ? { gap: 'spring-schedule-from-property' as const } : {}),
    };
  }

  const unitName = /([A-Z_]+)\s*$/.exec(args.get('timeUnit') ?? 'MILLISECONDS')?.[1] ?? '';
  const unit = TIME_UNIT_SUFFIX[unitName];

  for (const key of ['fixedRate', 'fixedDelay']) {
    const numeric = args.get(key);
    if (numeric !== undefined) {
      const digits = /^(\d[\d_]*)[lL]?$/.exec(numeric.trim())?.[1];
      if (digits === undefined || unit === undefined) return { isCron: false, gap: 'spring-schedule-unresolved', raw: numeric };
      return { schedule: `every ${digits.replace(/_/g, '')}${unit}`, isCron: false, raw: numeric };
    }

    const text = args.get(`${key}String`);
    if (text !== undefined) {
      const literal = stringLiteral(text);
      if (literal === undefined) return { isCron: false, gap: 'spring-schedule-unresolved', raw: text };
      if (isPlaceholder(literal)) return { schedule: literal, isCron: false, gap: 'spring-schedule-from-property', raw: text };
      // A plain number is in the annotation's time unit; anything else is an
      // ISO-8601 duration such as PT5M, shown as written.
      const interval = /^\d+$/.test(literal) && unit !== undefined ? `${literal}${unit}` : literal;
      return { schedule: `every ${interval}`, isCron: false, raw: text };
    }
  }

  return { isCron: false, gap: 'spring-schedule-unresolved', raw: [...args.keys()].join(', ') || '(no trigger)' };
}

function isPlaceholder(value: string): boolean {
  return value.includes('${') || value.includes('#{');
}

function readListener(input: {
  listener: ListenerSpec;
  args: ReadonlyMap<string, string>;
  qualified: string;
  position: { file: string; line: number };
  entries: EntrySink;
  gaps: Gap[];
}): void {
  const { listener, args, qualified, position, entries, gaps } = input;
  const expression = listener.keys.map((key) => args.get(key)).find((value) => value !== undefined);
  // A consumer group is part of who is consuming: two groups on one topic each
  // receive every message.
  const group = stringLiteral(args.get('groupId') ?? '');

  if (expression === undefined) {
    gaps.push({
      extractor: 'jobs',
      kind: 'spring-listener-destination-unresolved',
      message:
        `${qualified} is a message listener whose destination is not given as a literal name ` +
        `(arguments: ${[...args.keys()].join(', ') || 'none'}), so what it consumes is not documented.`,
      source: position,
    });
    return;
  }

  for (const element of arrayElements(expression)) {
    const destination = stringLiteral(element);
    if (destination === undefined) {
      gaps.push({
        extractor: 'jobs',
        kind: 'spring-listener-destination-unresolved',
        message:
          `${qualified} listens on '${element.slice(0, 60)}', which is not a literal, so what it ` +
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
      extractionMethod: 'regex',
      certainty: 'low',
      name: destination,
      kind: 'queue-consumer',
      channel: destination,
      handler: position,
      runtime: listener.runtime,
    });
  }
}
