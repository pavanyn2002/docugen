import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { importAliases } from '../endpoints/go-packages.js';
import { stringValue } from '../endpoints/go-syntax.js';
import type { GoImport } from '../endpoints/go-syntax.js';
import { GO_SCHEMA_IGNORE } from '../schema/gorm-parse.js';

/**
 * Scheduled work in Go services, read from the Go syntax tree.
 *
 * Two libraries cover almost every Go scheduler:
 *
 * - **robfig/cron**: `c.AddFunc("0 * * * *", f)`, `c.AddJob(spec, job)` and
 *   `c.Schedule(cron.Every(d), job)`. The spec is recorded as written: v1 and
 *   `cron.WithSeconds()` read six fields with seconds first, v3 by default
 *   five, and rewriting one into the other would change when the job runs.
 * - **go-co-op/gocron**: v2's `s.NewJob(gocron.CronJob("...", false),
 *   gocron.NewTask(f))` with the other job definitions (`DurationJob`,
 *   `DailyJob`, ...), and v1's builder chains `s.Every(1).Day().At("10:30").Do(f)`
 *   (also jasonlvhit/gocron, which v1 forked).
 *
 * A schedule that is not a literal (a config value, a parameter of a wrapper
 * function) is never guessed: the registration is a gap at its line.
 */

export interface GoJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

type Runtime = 'robfig-cron' | 'gocron';

const LIBRARIES: readonly { readonly prefix: string; readonly runtime: Runtime }[] = Object.freeze([
  { prefix: 'github.com/robfig/cron', runtime: 'robfig-cron' },
  { prefix: 'github.com/go-co-op/gocron', runtime: 'gocron' },
  { prefix: 'github.com/jasonlvhit/gocron', runtime: 'gocron' },
]);

/** gocron v2 job definitions, by constructor name. */
const GOCRON_DEFINITIONS: ReadonlySet<string> = new Set([
  'CronJob',
  'DurationJob',
  'DurationRandomJob',
  'DailyJob',
  'WeeklyJob',
  'MonthlyJob',
  'OneTimeJob',
]);

/** gocron v1 chain links that start a schedule. */
const GOCRON_CHAIN_STARTS: ReadonlySet<string> = new Set(['Every', 'Cron', 'CronWithSeconds', 'EveryRandom']);

const CRON_FIELDS = /^\S+(?:\s+\S+){4,5}$/;

export async function extractGoJobs(args: { root: string; exclude: readonly string[] }): Promise<GoJobsResult> {
  const files = (
    await fg(['**/*.go'], { cwd: args.root, ignore: [...args.exclude, ...GO_SCHEMA_IGNORE], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  let loaded = false;
  for (const file of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    if (!LIBRARIES.some((library) => contents.includes(library.prefix))) continue;
    if (!loaded) {
      await loadGrammar('go');
      loaded = true;
    }
    const parsed = parseGoJobs(file, contents);
    entries.push(...parsed.entries);
    gaps.push(...parsed.gaps);
  }
  return { entries, gaps };
}

/** One Go file's scheduler registrations. Synchronous: `loadGrammar('go')` first. */
export function parseGoJobs(file: string, contents: string): GoJobsResult {
  return withTreeSync('go', contents, (root) => readFile(file, root));
}

interface FileFacts {
  readonly file: string;
  /** Alias -> runtime, for the scheduler packages this file imports. */
  readonly aliases: ReadonlyMap<string, Runtime>;
  /** Top-level `const name = "literal"`. */
  readonly constants: ReadonlyMap<string, string>;
  /** Top-level functions by name, for a handler's line. */
  readonly functions: ReadonlyMap<string, number>;
}

function readFile(file: string, root: SyntaxNode): GoJobsResult {
  const imports: GoImport[] = [];
  for (const spec of descendants(root, 'import_spec')) {
    const pathNode = field(spec, 'path');
    const nameNode = field(spec, 'name');
    if (pathNode !== undefined) imports.push({ path: stringValue(pathNode) ?? '', ...(nameNode === undefined ? {} : { name: nameNode.text }) });
  }
  const aliases = new Map<string, Runtime>();
  for (const [alias, importPath] of importAliases(imports)) {
    const library = LIBRARIES.find((item) => importPath.startsWith(item.prefix));
    if (library !== undefined) aliases.set(alias, library.runtime);
  }
  const runtimes = new Set(
    imports.flatMap((item) => LIBRARIES.filter((library) => item.path.startsWith(library.prefix)).map((library) => library.runtime)),
  );
  if (runtimes.size === 0) return { entries: [], gaps: [] };

  const constants = new Map<string, string>();
  const topLevelConstants = namedChildren(root).filter((item) => item.type === 'const_declaration');
  for (const spec of topLevelConstants.flatMap((declaration) => descendants(declaration, 'const_spec'))) {
    const names = spec.childrenForFieldName('name').filter((item): item is SyntaxNode => item !== null);
    const values = namedChildren(field(spec, 'value') ?? spec).filter((item) => item.type !== 'comment');
    names.forEach((name, index) => {
      const value = values[index];
      const literal = value === undefined ? undefined : stringValue(value);
      if (literal !== undefined) constants.set(name.text, literal);
    });
  }
  const functions = new Map<string, number>();
  for (const declaration of namedChildren(root)) {
    if (declaration.type !== 'function_declaration') continue;
    const name = field(declaration, 'name')?.text;
    if (name !== undefined) functions.set(name, lineOf(declaration));
  }

  const facts: FileFacts = { file, aliases, constants, functions };
  const entries: JobEntry[] = [];
  const gaps: Gap[] = [];
  for (const call of descendants(root, 'call_expression')) {
    const method = methodName(call);
    if (method === undefined) continue;
    const found =
      runtimes.has('robfig-cron') && (method === 'AddFunc' || method === 'AddJob' || method === 'Schedule')
        ? robfigJob(facts, call, method)
        : runtimes.has('gocron') && method === 'NewJob'
          ? gocronV2Job(facts, call)
          : runtimes.has('gocron') && method === 'Do'
            ? gocronV1Job(facts, call)
            : undefined;
    if (found === undefined) continue;
    if ('gap' in found) gaps.push(found.gap);
    else entries.push(found.entry);
  }
  const syntax = syntaxErrorGap('jobs', file, root, 'Scheduled jobs');
  if (syntax !== undefined) gaps.push(syntax);
  return { entries, gaps };
}

type Found = { readonly entry: JobEntry } | { readonly gap: Gap };

function methodName(call: SyntaxNode): string | undefined {
  const callee = field(call, 'function');
  return callee?.type === 'selector_expression' ? field(callee, 'field')?.text : undefined;
}

function argsOf(call: SyntaxNode): SyntaxNode[] {
  return namedChildren(field(call, 'arguments') ?? call).filter((item) => item.type !== 'comment');
}

/** `c.AddFunc(spec, f)`, `c.AddJob(spec, job)`, `c.Schedule(cron.Every(d), job)`. */
function robfigJob(facts: FileFacts, call: SyntaxNode, method: string): Found | undefined {
  const [specNode, handlerNode] = argsOf(call);
  if (specNode === undefined) return undefined;
  if (method === 'Schedule') {
    // Only `cron.Every(d)` states its schedule; any other Schedule value is built at runtime.
    const every = specNode.type === 'call_expression' && methodName(specNode) === 'Every' ? argsOf(specNode)[0] : undefined;
    const interval = every === undefined ? undefined : literalText(facts, every);
    if (interval === undefined) return unresolved(facts, call, 'robfig-cron', specNode.text);
    return job(facts, call, 'robfig-cron', `@every ${interval}`, handlerNode);
  }
  const spec = stringOf(facts, specNode);
  if (spec === undefined) return unresolved(facts, call, 'robfig-cron', specNode.text);
  return job(facts, call, 'robfig-cron', spec, handlerNode);
}

/** gocron v2: `s.NewJob(gocron.CronJob("...", false), gocron.NewTask(f), gocron.WithName("x"))`. */
function gocronV2Job(facts: FileFacts, call: SyntaxNode): Found | undefined {
  const [definition, task, ...options] = argsOf(call);
  if (definition?.type !== 'call_expression') return undefined;
  const constructor = methodName(definition);
  if (constructor === undefined || !GOCRON_DEFINITIONS.has(constructor)) return undefined;
  const definitionArgs = argsOf(definition);
  let schedule: string | undefined;
  if (constructor === 'CronJob') {
    schedule = definitionArgs[0] === undefined ? undefined : stringOf(facts, definitionArgs[0]);
  } else {
    const written = definitionArgs.map((arg) => literalText(facts, arg));
    schedule = written.every((item) => item !== undefined) ? `${constructor}(${written.join(', ')})` : undefined;
  }
  if (schedule === undefined) return unresolved(facts, call, 'gocron', definition.text);
  const handler = task?.type === 'call_expression' && methodName(task) === 'NewTask' ? argsOf(task)[0] : undefined;
  const named = options
    .filter((option) => option.type === 'call_expression' && methodName(option) === 'WithName')
    .map((option) => argsOf(option)[0])
    .map((arg) => (arg === undefined ? undefined : stringOf(facts, arg)))
    .find((name) => name !== undefined);
  return job(facts, call, 'gocron', schedule, handler, named, constructor === 'CronJob');
}

/** gocron v1: `s.Every(1).Day().At("10:30").Tag("x").Do(f)`. */
function gocronV1Job(facts: FileFacts, call: SyntaxNode): Found | undefined {
  const links: { name: string; args: SyntaxNode[] }[] = [];
  let current = field(field(call, 'function') ?? call, 'operand');
  while (current?.type === 'call_expression') {
    const name = methodName(current);
    if (name === undefined) break;
    links.unshift({ name, args: argsOf(current) });
    current = field(field(current, 'function') ?? current, 'operand');
  }
  const start = links.findIndex((link) => GOCRON_CHAIN_STARTS.has(link.name));
  if (start === -1) return undefined;
  const scheduleLinks = links.slice(start).filter((link) => link.name !== 'Tag' && link.name !== 'Name');
  const tag = links
    .filter((link) => link.name === 'Tag' || link.name === 'Name')
    .map((link) => (link.args[0] === undefined ? undefined : stringOf(facts, link.args[0])))
    .find((name) => name !== undefined);
  const first = scheduleLinks[0];
  if (first !== undefined && (first.name === 'Cron' || first.name === 'CronWithSeconds') && scheduleLinks.length === 1) {
    const expression = first.args[0] === undefined ? undefined : stringOf(facts, first.args[0]);
    if (expression === undefined) return unresolved(facts, call, 'gocron', call.text);
    return job(facts, call, 'gocron', expression, argsOf(call)[0], tag, true);
  }
  const written: string[] = [];
  for (const link of scheduleLinks) {
    const args = link.args.map((arg) => literalText(facts, arg));
    if (args.some((arg) => arg === undefined)) return unresolved(facts, call, 'gocron', call.text);
    written.push(`${link.name}(${args.join(', ')})`);
  }
  return job(facts, call, 'gocron', written.join('.'), argsOf(call)[0], tag, false);
}

function job(
  facts: FileFacts,
  call: SyntaxNode,
  runtime: Runtime,
  schedule: string,
  handler: SyntaxNode | undefined,
  explicitName?: string,
  isCron?: boolean,
): Found {
  const handlerName =
    handler !== undefined && (handler.type === 'identifier' || handler.type === 'selector_expression') ? handler.text : undefined;
  const line = lineOf(call);
  const name = explicitName ?? handlerName ?? `${path.posix.basename(facts.file)}:${line}`;
  const handlerLine = handler?.type === 'func_literal' ? lineOf(handler) : handlerName === undefined ? undefined : facts.functions.get(handlerName);
  const cron = isCron ?? (CRON_FIELDS.test(schedule) || (schedule.startsWith('@') && !schedule.startsWith('@every')));
  return {
    entry: {
      id: `job:${runtime}:${name}`,
      source: { file: facts.file, line },
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: cron ? 'cron' : 'scheduled-task',
      schedule,
      ...(handlerLine === undefined ? {} : { handler: { file: facts.file, line: handlerLine } }),
      runtime,
    },
  };
}

function unresolved(facts: FileFacts, call: SyntaxNode, runtime: Runtime, written: string): Found {
  return {
    gap: {
      extractor: 'jobs',
      kind: 'go-cron-schedule-unresolved',
      message:
        `A ${runtime} job is registered with the schedule '${compact(written)}', which is not a literal docgen can ` +
        'read (a value computed or passed in at runtime), so the job is not listed.',
      source: { file: facts.file, line: lineOf(call) },
    },
  };
}

/** A string literal, or a top-level string constant of the file. */
function stringOf(facts: FileFacts, node: SyntaxNode): string | undefined {
  const literal = stringValue(node);
  if (literal !== undefined) return literal;
  return node.type === 'identifier' ? facts.constants.get(node.text) : undefined;
}

/**
 * A literal schedule argument as written: numbers, strings (quoted as Go
 * writes them), `time.Hour`-style constants, and arithmetic over those.
 */
function literalText(facts: FileFacts, node: SyntaxNode): string | undefined {
  switch (node.type) {
    case 'int_literal':
    case 'float_literal':
    case 'true':
    case 'false':
      return node.text;
    case 'interpreted_string_literal':
    case 'raw_string_literal':
      return stringValue(node) === undefined ? undefined : node.text;
    case 'identifier': {
      const constant = facts.constants.get(node.text);
      return constant === undefined ? undefined : JSON.stringify(constant);
    }
    case 'selector_expression':
      return field(node, 'operand')?.text === 'time' ? node.text : undefined;
    case 'binary_expression': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      const operator = field(node, 'operator')?.text ?? node.child(1)?.text;
      const a = left === undefined ? undefined : literalText(facts, left);
      const b = right === undefined ? undefined : literalText(facts, right);
      return a === undefined || b === undefined || operator === undefined ? undefined : `${a} ${operator} ${b}`;
    }
    case 'parenthesized_expression': {
      const inner = namedChildren(node)[0];
      const text = inner === undefined ? undefined : literalText(facts, inner);
      return text === undefined ? undefined : `(${text})`;
    }
    case 'call_expression': {
      // `gocron.NewAtTimes(gocron.NewAtTime(10, 30, 0))` and friends: library
      // helpers with literal arguments.
      const callee = field(node, 'function');
      const operand = callee?.type === 'selector_expression' ? field(callee, 'operand')?.text : undefined;
      if (operand === undefined || !facts.aliases.has(operand)) return undefined;
      const args = argsOf(node).map((arg) => literalText(facts, arg));
      return args.some((arg) => arg === undefined) ? undefined : `${callee?.text ?? ''}(${args.join(', ')})`;
    }
    default:
      return undefined;
  }
}

function compact(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 100 ? `${flat.slice(0, 97)}...` : flat;
}
