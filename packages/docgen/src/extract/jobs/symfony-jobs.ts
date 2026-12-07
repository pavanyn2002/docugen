import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  PHP_TREE_IGNORE_GLOBS,
  argumentAt,
  attributesOf,
  evaluate,
  importsOf,
  namespaceOf,
  resolveClassName,
  staticCallChain,
  stringOf,
} from '../php-tree.js';
import type { PhpAttribute, PhpEvalContext } from '../php-tree.js';
import { composerAppsRequiring } from '../php-composer.js';

/**
 * Background work in a Symfony application, read from the PHP syntax tree.
 *
 * - **Messenger handlers**: a class or method marked `#[AsMessageHandler]`, or
 *   a class implementing the older `MessageHandlerInterface`. The handled
 *   message is the `handles:` argument or the type of the handler's first
 *   parameter. Its channel is the transport it is consumed from: the
 *   attribute's `fromTransport:`, else the transport `config/packages/
 *   messenger.yaml` routes the message class to. When neither says, the
 *   channel is the message class itself (it may be handled synchronously).
 * - **Scheduler tasks**: `#[AsCronTask('expr')]` and
 *   `#[AsPeriodicTask(frequency: ...)]` on a class or method, and
 *   `RecurringMessage::cron(...)` / `RecurringMessage::every(...)` in a
 *   schedule provider. The schedule is kept as written.
 *
 * Applications are found by their composer.json requiring `symfony/messenger`
 * or `symfony/scheduler`. Anything that looks like one of these but cannot be
 * read is a gap.
 */

export interface SymfonyJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

const MESSENGER_NAMESPACE = 'Symfony\\Component\\Messenger\\';
const SCHEDULER_NAMESPACE = 'Symfony\\Component\\Scheduler\\';
const MARKERS = /AsMessageHandler|MessageHandlerInterface|MessageSubscriberInterface|AsCronTask|AsPeriodicTask|RecurringMessage/;

/** Message class (fully qualified, or `*`) to the transports it is routed to. */
export type MessengerRouting = ReadonlyMap<string, readonly string[]>;

export async function extractSymfonyJobs(args: { root: string; exclude: readonly string[] }): Promise<SymfonyJobsResult> {
  const ignore = [...args.exclude, ...PHP_TREE_IGNORE_GLOBS];
  // Only applications that depend on Messenger or Scheduler are walked.
  const apps = await composerAppsRequiring(args.root, ignore, ['symfony/messenger', 'symfony/scheduler']);
  if (apps.length === 0) return { entries: [], gaps: [] };
  const files = (await fg(apps.map((app) => `${app}**/*.php`), { cwd: args.root, ignore, onlyFiles: true })).map(toPosix).sort(compareStrings);
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  let routing: MessengerRouting | undefined;
  for (const file of files) {
    const contents = await readText(args.root, file);
    if (contents === undefined || !MARKERS.test(contents)) continue;
    if (routing === undefined) {
      await loadGrammar('php');
      routing = await readRouting(args.root, ignore);
    }
    const parsed = parseSymfonyJobs(file, contents, routing);
    entries.push(...parsed.entries);
    gaps.push(...parsed.gaps);
  }
  return {
    entries: entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id)),
    gaps,
  };
}

async function readText(root: string, relative: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(root, relative), 'utf8');
  } catch {
    return undefined;
  }
}

async function readRouting(root: string, ignore: readonly string[]): Promise<MessengerRouting> {
  const found = (await fg(['config/packages/messenger.{yaml,yml}', '**/config/packages/messenger.{yaml,yml}'], { cwd: root, ignore: [...ignore], onlyFiles: true }))
    .map(toPosix)
    .sort((a, b) => a.split('/').length - b.split('/').length || compareStrings(a, b));
  const first = found[0];
  if (first === undefined) return new Map();
  const text = await readText(root, first);
  return text === undefined ? new Map() : readMessengerRouting(text);
}

/**
 * The `routing:` block of messenger.yaml: `App\Message\X: async` or
 * `'App\Message\X': [async, priority]`. Indentation decides where it ends;
 * environment overrides (`when@dev`) are not applied.
 */
export function readMessengerRouting(text: string): MessengerRouting {
  const routing = new Map<string, readonly string[]>();
  let indent: number | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '');
    if (line.trim() === '') continue;
    const depth = line.length - line.trimStart().length;
    if (indent === undefined) {
      if (/^\s*routing\s*:\s*$/.test(line) && !/when@/.test(raw)) indent = depth;
      continue;
    }
    if (depth <= indent) {
      indent = undefined;
      if (/^\s*routing\s*:\s*$/.test(line)) indent = depth;
      continue;
    }
    const match = /^\s*(['"]?)([^'":]+(?::[^'":\s]+)*)\1\s*:\s*(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const key = (match[2] as string).replace(/\\\\/g, '\\').replace(/^\\/, '');
    const value = (match[3] as string).replace(/^\[|\]$/g, '');
    const transports = value
      .split(',')
      .map((part) => part.trim().replace(/^['"]|['"]$/g, ''))
      .filter((part) => part.length > 0);
    if (transports.length > 0) routing.set(key, transports);
  }
  return routing;
}

/** One file's handlers and scheduled tasks. Synchronous: the PHP grammar must be loaded. */
export function parseSymfonyJobs(file: string, contents: string, routing: MessengerRouting = new Map()): SymfonyJobsResult {
  return withTreeSync('php', contents, (root) => {
    const context: PhpEvalContext = { file, appDir: '', namespace: namespaceOf(root), imports: importsOf(root), env: new Map() };
    const entries: JobEntry[] = [];
    const gaps: Gap[] = [];
    const syntax = syntaxErrorGap('jobs', file, root, 'Message handlers and scheduled tasks');
    if (syntax !== undefined) gaps.push(syntax);
    const gap = (kind: string, message: string, node: SyntaxNode): void => {
      gaps.push({ extractor: 'jobs', kind, message, source: { file, line: lineOf(node) } });
    };

    for (const declaration of descendants(root, 'class_declaration')) {
      readClass(declaration, { file, context, routing, entries, gap });
    }
    for (const call of descendants(root, 'scoped_call_expression')) {
      readRecurringMessage(call, { file, context, routing, entries, gap });
    }
    return { entries, gaps };
  });
}

interface Reading {
  readonly file: string;
  readonly context: PhpEvalContext;
  readonly routing: MessengerRouting;
  readonly entries: JobEntry[];
  readonly gap: (kind: string, message: string, node: SyntaxNode) => void;
}

function isAttribute(attribute: PhpAttribute, short: string, namespace: string, context: PhpEvalContext): boolean {
  if (attribute.name.split('\\').pop() !== short) return false;
  const full = resolveClassName(attribute.name, context) ?? attribute.name;
  return full.startsWith(namespace) || full === short;
}

function shortOf(name: string): string {
  return name.split('\\').pop() as string;
}

function readClass(declaration: SyntaxNode, reading: Reading): void {
  const { context } = reading;
  const short = field(declaration, 'name')?.text ?? '';
  const className = context.namespace === '' ? short : `${context.namespace}\\${short}`;
  const body = field(declaration, 'body');
  const methods = body === undefined ? [] : namedChildren(body).filter((child) => child.type === 'method_declaration');
  const methodNamed = (name: string): SyntaxNode | undefined => methods.find((method) => field(method, 'name')?.text === name);
  const classAttributes = attributesOf(declaration);
  const interfaces = namedChildren(declaration).find((child) => child.type === 'class_interface_clause');
  const implementsNamed = (name: string): boolean => interfaces !== undefined && namedChildren(interfaces).some((child) => shortOf(child.text) === name);

  for (const attribute of classAttributes.filter((item) => isAttribute(item, 'AsMessageHandler', MESSENGER_NAMESPACE, context))) {
    // AsMessageHandler(bus, fromTransport, handles, method, priority)
    const methodName = stringOf(evaluate(argumentAt(attribute.args, 3, 'method')?.value, context)) ?? '__invoke';
    addHandler(reading, className, methodName, methodNamed(methodName), attribute, declaration);
  }
  if (classAttributes.every((item) => !isAttribute(item, 'AsMessageHandler', MESSENGER_NAMESPACE, context)) && implementsNamed('MessageHandlerInterface')) {
    addHandler(reading, className, '__invoke', methodNamed('__invoke'), undefined, declaration);
  }
  if (implementsNamed('MessageSubscriberInterface')) {
    reading.gap(
      'symfony-message-subscriber-not-read',
      `'${short}' implements MessageSubscriberInterface; the messages it handles are listed by getHandledMessages() at runtime and are not read.`,
      declaration,
    );
  }
  for (const method of methods) {
    const name = field(method, 'name')?.text ?? '';
    for (const attribute of attributesOf(method).filter((item) => isAttribute(item, 'AsMessageHandler', MESSENGER_NAMESPACE, context))) {
      addHandler(reading, className, name, method, attribute, method);
    }
  }

  for (const [owner, ownerMethod] of [[declaration, undefined] as const, ...methods.map((method) => [method, field(method, 'name')?.text] as const)]) {
    for (const attribute of attributesOf(owner)) {
      const isCron = isAttribute(attribute, 'AsCronTask', SCHEDULER_NAMESPACE, context);
      const isPeriodic = isAttribute(attribute, 'AsPeriodicTask', SCHEDULER_NAMESPACE, context);
      if (!isCron && !isPeriodic) continue;
      // AsCronTask(expression, timezone, jitter, arguments, schedule, method, ...);
      // AsPeriodicTask(frequency, from, until, jitter, arguments, schedule, method, ...).
      const method = ownerMethod ?? stringOf(evaluate(argumentAt(attribute.args, isCron ? 5 : 6, 'method')?.value, context));
      const name = method === undefined || method === '__invoke' ? short : `${short}::${method}`;
      const written = argumentAt(attribute.args, 0, isCron ? 'expression' : 'frequency')?.value;
      const value = written === undefined ? undefined : evaluate(written, context);
      const text = value === undefined ? undefined : stringOf(value);
      if (text === undefined) {
        reading.gap(
          'symfony-schedule-unresolved',
          `The ${isCron ? 'cron expression' : 'frequency'} of '${name}' (${written?.text ?? 'missing'}) is not a literal, so the task is not listed.`,
          attribute.node,
        );
        continue;
      }
      const schedule = isCron ? text : value?.kind === 'number' ? `every ${text} seconds` : `every ${text}`;
      reading.entries.push({
        id: `job:symfony-scheduler:${className}${method === undefined || method === '__invoke' ? '' : `::${method}`}:${schedule}`,
        source: { file: reading.file, line: lineOf(attribute.node) },
        extractionMethod: 'ast',
        certainty: 'high',
        name,
        kind: isCron ? 'cron' : 'scheduled-task',
        schedule,
        handler: { file: reading.file, line: lineOf(owner) },
        runtime: 'symfony-scheduler',
      });
    }
  }
}

function addHandler(
  reading: Reading,
  className: string,
  methodName: string,
  method: SyntaxNode | undefined,
  attribute: PhpAttribute | undefined,
  at: SyntaxNode,
): void {
  const { context } = reading;
  const handles = attribute === undefined ? undefined : evaluate(argumentAt(attribute.args, 2, 'handles')?.value, context);
  const transport = attribute === undefined ? undefined : stringOf(evaluate(argumentAt(attribute.args, 1, 'fromTransport')?.value, context));
  const message = handles?.kind === 'class' ? handles.name : handles !== undefined && stringOf(handles) !== undefined ? (stringOf(handles) as string).replace(/^\\/, '') : parameterClass(method, context);
  const short = shortOf(className);
  const name = methodName === '__invoke' ? short : `${short}::${methodName}`;
  if (message === undefined) {
    reading.gap(
      'symfony-message-handler-unresolved',
      `'${name}' is a Messenger handler, but the message it handles is neither given by handles: nor a class-typed first parameter, so it is not listed.`,
      at,
    );
    return;
  }
  const routed = reading.routing.get(message) ?? reading.routing.get('*');
  const channel = transport ?? (routed === undefined ? shortOf(message) : routed.join(', '));
  reading.entries.push({
    id: `job:symfony-messenger:${className}${methodName === '__invoke' ? '' : `::${methodName}`}:${message}`,
    source: { file: reading.file, line: lineOf(at) },
    extractionMethod: 'ast',
    certainty: 'high',
    name,
    kind: 'queue-consumer',
    channel,
    handler: { file: reading.file, line: lineOf(method ?? at) },
    runtime: 'symfony-messenger',
  });
}

/** The class type of a method's first parameter, resolved. */
function parameterClass(method: SyntaxNode | undefined, context: PhpEvalContext): string | undefined {
  const parameters = method === undefined ? undefined : field(method, 'parameters');
  const first = parameters === undefined ? undefined : namedChildren(parameters).find((child) => child.type === 'simple_parameter' || child.type === 'property_promotion_parameter');
  const type = first === undefined ? undefined : field(first, 'type');
  if (type === undefined || type.type !== 'named_type') return undefined;
  return resolveClassName(type.text, context);
}

/** `RecurringMessage::cron('0 * * * *', new X())` and `RecurringMessage::every('1 hour', new X())`. */
function readRecurringMessage(call: SyntaxNode, reading: Reading): void {
  const chain = staticCallChain(call);
  if (chain === undefined || shortOf(chain.scope) !== 'RecurringMessage' || chain.links.length !== 1) return;
  const link = chain.links[0];
  if (link === undefined) return;
  if (link.name !== 'cron' && link.name !== 'every') {
    if (link.name === 'trigger' || link.name === 'schedule') {
      reading.gap(
        'symfony-schedule-unresolved',
        `RecurringMessage::${link.name}(...) uses a custom trigger whose timing is computed at runtime, so it is not listed.`,
        call,
      );
    }
    return;
  }
  const { context } = reading;
  const written = argumentAt(link.args, 0, link.name === 'cron' ? 'expression' : 'frequency')?.value;
  const value = written === undefined ? undefined : evaluate(written, context);
  const timing = value === undefined ? undefined : stringOf(value);
  const messageNode = argumentAt(link.args, 1, 'message')?.value;
  const created = messageNode?.type === 'object_creation_expression' ? namedChildren(messageNode).find((child) => child.type === 'name' || child.type === 'qualified_name') : undefined;
  const message = created === undefined ? undefined : resolveClassName(created.text, context);
  if (timing === undefined || message === undefined) {
    reading.gap(
      'symfony-schedule-unresolved',
      `RecurringMessage::${link.name}(${call.text.slice(call.text.indexOf('(') + 1, 80).replace(/\s+/g, ' ')}...) has a ${timing === undefined ? 'schedule' : 'message'} that is not a literal, so it is not listed.`,
      call,
    );
    return;
  }
  const schedule = link.name === 'cron' ? timing : value?.kind === 'number' ? `every ${timing} seconds` : `every ${timing}`;
  reading.entries.push({
    id: `job:symfony-scheduler:${message}:${schedule}`,
    source: { file: reading.file, line: lineOf(call) },
    extractionMethod: 'ast',
    certainty: 'high',
    name: shortOf(message),
    kind: link.name === 'cron' ? 'cron' : 'scheduled-task',
    schedule,
    runtime: 'symfony-scheduler',
  });
}
