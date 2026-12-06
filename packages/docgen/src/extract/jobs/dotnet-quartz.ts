import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ancestor, descendants, field, lineOf, namedChildren } from '../../parse/tree-sitter.js';
import { argumentValue, compact, evaluateString, simpleTypeName, stringExpr, typeText } from '../csharp-tree.js';
import type { CSharpConstants } from '../csharp-tree.js';
import { chainTop, readChain } from '../schema/efcore-scan.js';
import type { FluentChain } from '../schema/efcore-scan.js';

/**
 * Quartz.NET schedules, read from the C# syntax tree.
 *
 * A Quartz job class says nothing about when it runs: a trigger does, built
 * elsewhere and tied to the job by its key or by the call that schedules both.
 * This reads the four ways that tie is written —
 *
 * - `q.ScheduleJob<T>(trigger => trigger.WithCronSchedule("..."))`
 * - `q.AddJob<T>(opts => opts.WithIdentity(key))` with
 *   `q.AddTrigger(opts => opts.ForJob(key).WithCronSchedule("..."))`
 * - `JobBuilder.Create<T>().WithIdentity("name")` with a trigger's `ForJob("name")`
 * - `scheduler.ScheduleJob(job, trigger)` with `job = JobBuilder.Create<T>()...`
 *
 * — and records, per trigger, the job class or key it targets and its
 * schedule as written. Keys are resolved across files by the caller.
 */

/** A job a trigger runs: a class name, or a key to look up among the registrations. */
export type QuartzTarget = { readonly jobClass: string } | { readonly jobKey: string };

export interface QuartzTrigger {
  readonly file: string;
  readonly line: number;
  readonly target?: QuartzTarget;
  /** The trigger's own identity, when it states one. */
  readonly identity?: string;
  readonly schedule?: string;
  readonly isCron: boolean;
  /** The schedule as written, when it could not be read. */
  readonly unreadSchedule?: string;
  /** The local variable the trigger is assigned to. */
  readonly variable?: string;
  /** `Class.Method` when a method returns the trigger (`public static ITrigger GetTrigger() => ...`). */
  readonly method?: string;
}

/**
 * A job type and a trigger written side by side: `new Tuple<Type, ITrigger>(typeof(T), trigger)`,
 * `new(typeof(T), T.GetTrigger())`, `(typeof(T), trigger)`. The pair is how the code
 * hands both to the code that schedules them.
 */
export interface QuartzPair {
  readonly file: string;
  readonly jobClass: string;
  readonly variable?: string;
  readonly method?: string;
}

/** `JobBuilder.Create<T>().WithIdentity("name")` or `AddJob<T>(...)`: the key a class is registered under. */
export interface QuartzRegistration {
  readonly jobKey: string;
  readonly jobClass: string;
}

export interface QuartzFacts {
  readonly triggers: readonly QuartzTrigger[];
  readonly registrations: readonly QuartzRegistration[];
  readonly pairs: readonly QuartzPair[];
}

const SCHEDULE_LINKS: ReadonlySet<string> = new Set(['WithCronSchedule', 'WithSimpleSchedule', 'WithSchedule', 'WithDailyTimeIntervalSchedule', 'WithCalendarIntervalSchedule']);

export function readQuartz(file: string, root: SyntaxNode, constants: CSharpConstants): QuartzFacts {
  const context = new QuartzReader(file, root, constants);
  return context.read();
}

class QuartzReader {
  private readonly declarators = new Map<string, SyntaxNode[]>();

  constructor(
    private readonly file: string,
    private readonly root: SyntaxNode,
    private readonly constants: CSharpConstants,
  ) {
    for (const declarator of descendants(root, 'variable_declarator')) {
      const name = field(declarator, 'name')?.text;
      if (name === undefined) continue;
      this.declarators.set(name, [...(this.declarators.get(name) ?? []), declarator]);
    }
  }

  read(): QuartzFacts {
    const triggers: QuartzTrigger[] = [];
    const registrations: QuartzRegistration[] = [];
    for (const call of descendants(this.root, 'invocation_expression')) {
      if (chainTop(call).id !== call.id) continue;
      const chain = readChain(call);
      const registration = this.registrationOf(call, chain);
      if (registration !== undefined) registrations.push(registration);
      if (chain.links.some((link) => SCHEDULE_LINKS.has(link.name))) triggers.push(this.triggerOf(call, chain));
    }
    return { triggers, registrations, pairs: this.pairs() };
  }

  private pairs(): readonly QuartzPair[] {
    const found: QuartzPair[] = [];
    for (const list of descendants(this.root, ['argument_list', 'tuple_expression'])) {
      const values = namedChildren(list)
        .filter((child) => child.type === 'argument')
        .map((argument) => argumentValue(argument));
      if (values.length !== 2) continue;
      const typeOf = values.find((value) => value?.type === 'typeof_expression');
      const other = values.find((value) => value !== typeOf);
      if (typeOf === undefined || other === undefined) continue;
      const jobClass = simpleTypeName(typeText(field(typeOf, 'type')));
      if (other.type === 'identifier') {
        found.push({ file: this.file, jobClass, variable: other.text });
        continue;
      }
      if (other.type !== 'invocation_expression') continue;
      const args = namedChildren(field(other, 'arguments') ?? other).filter((child) => child.type === 'argument');
      const fn = field(other, 'function');
      if (args.length > 0 || fn === undefined) continue;
      if (fn.type === 'member_access_expression' && field(fn, 'expression')?.type === 'identifier') {
        found.push({ file: this.file, jobClass, method: `${field(fn, 'expression')?.text ?? ''}.${field(fn, 'name')?.text ?? ''}` });
      } else if (fn.type === 'identifier') {
        const owner = ancestor(list, 'class_declaration');
        const ownerName = owner === undefined ? undefined : field(owner, 'name')?.text;
        if (ownerName !== undefined) found.push({ file: this.file, jobClass, method: `${ownerName}.${fn.text}` });
      }
    }
    return found;
  }

  private triggerOf(top: SyntaxNode, chain: FluentChain): QuartzTrigger {
    const schedule = this.scheduleOf(chain);
    const identity = this.identityOf(chain);
    const target = this.targetOf(top);
    const variable = top.parent?.type === 'variable_declarator' ? field(top.parent, 'name')?.text : undefined;
    const method = returningMethod(top);
    return {
      file: this.file,
      line: lineOf(top),
      ...(variable === undefined ? {} : { variable }),
      ...(method === undefined ? {} : { method }),
      ...(target === undefined ? {} : { target }),
      ...(identity === undefined ? {} : { identity }),
      ...schedule,
    };
  }

  private scheduleOf(chain: FluentChain): Pick<QuartzTrigger, 'schedule' | 'isCron' | 'unreadSchedule'> {
    const link = chain.links.find((candidate) => SCHEDULE_LINKS.has(candidate.name));
    const arg = link?.args[0];
    if (link === undefined || arg === undefined) return { isCron: false, unreadSchedule: '(missing)' };
    if (link.name === 'WithCronSchedule') {
      const cron = evaluateString(arg.expr, this.constants);
      return cron === undefined ? { isCron: true, unreadSchedule: arg.text } : { isCron: true, schedule: cron };
    }
    // `WithSchedule(CronScheduleBuilder.CronSchedule("0 0 * * * ?"))`.
    const cronBuilder = /^CronScheduleBuilder\s*\.\s*CronSchedule\s*\(\s*"([^"\\]+)"\s*\)$/.exec(arg.text)?.[1];
    if (cronBuilder !== undefined) return { isCron: true, schedule: cronBuilder };
    // A builder helper stays as written: `CronScheduleBuilder.DailyAtHourAndMinute(2, 0)`.
    if (/^(?:CronScheduleBuilder|SimpleScheduleBuilder)\s*\.\s*\w+\s*\([\d\s,]*\)$/.test(arg.text)) {
      return { isCron: false, schedule: compact(arg.text) };
    }
    // `WithSimpleSchedule(x => x.WithIntervalInSeconds(10).RepeatForever())`: the calls, as written.
    const simple = /^\w+\s*=>\s*\w+\s*\.\s*((?:\w+\s*\([\d\s,.]*\)\s*\.?\s*)+)$/.exec(arg.text)?.[1];
    if (simple !== undefined && link.name !== 'WithSchedule') return { isCron: false, schedule: compact(simple).replace(/\s*\.\s*/g, '.') };
    return { isCron: false, unreadSchedule: arg.text };
  }

  private identityOf(chain: FluentChain): string | undefined {
    const link = chain.links.find((candidate) => candidate.name === 'WithIdentity');
    const arg = link?.args[0];
    return arg === undefined ? undefined : evaluateString(arg.expr, this.constants);
  }

  /** What the trigger at `top` runs. */
  private targetOf(top: SyntaxNode): QuartzTarget | undefined {
    // `ScheduleJob<T>(trigger => ...)`: the enclosing call names the class.
    for (let current = top.parent; current !== null; current = current.parent) {
      if (current.type !== 'invocation_expression') continue;
      const link = readChain(current).links.at(-1);
      if (link?.name === 'ScheduleJob' && link.typeArgs !== undefined) return { jobClass: simpleTypeName(link.typeArgs) };
      if (link?.name === 'AddTrigger' || link?.name === 'ScheduleJob') break;
    }

    // `.ForJob(key)` / `.ForJob(job)`.
    const forJob = this.forJobArgument(top);
    if (forJob !== undefined) return this.targetOfExpression(forJob, 0);

    // `scheduler.ScheduleJob(job, trigger)`.
    const variable = top.parent?.type === 'variable_declarator' ? field(top.parent, 'name')?.text : undefined;
    for (const call of descendants(this.root, 'invocation_expression')) {
      const link = readChain(call).links.at(-1);
      if (link?.name !== 'ScheduleJob' || link.typeArgs !== undefined) continue;
      const args = namedChildren(field(call, 'arguments') ?? call).filter((child) => child.type === 'argument');
      const job = args[0] === undefined ? undefined : argumentValue(args[0]);
      const trigger = args[1] === undefined ? undefined : argumentValue(args[1]);
      if (job === undefined || trigger === undefined) continue;
      const isThisTrigger =
        (trigger.startIndex <= top.startIndex && top.endIndex <= trigger.endIndex) ||
        (variable !== undefined && trigger.type === 'identifier' && trigger.text === variable);
      if (isThisTrigger) return this.targetOfExpression(job, 0);
    }
    return undefined;
  }

  private forJobArgument(top: SyntaxNode): SyntaxNode | undefined {
    for (let current: SyntaxNode | undefined = top; current?.type === 'invocation_expression'; ) {
      const fn = field(current, 'function');
      if (fn?.type !== 'member_access_expression') return undefined;
      if (field(fn, 'name')?.text === 'ForJob') {
        const args = namedChildren(field(current, 'arguments') ?? current).filter((child) => child.type === 'argument');
        return args[0] === undefined ? undefined : argumentValue(args[0]);
      }
      current = field(fn, 'expression');
    }
    return undefined;
  }

  /** A job class or key from an expression: a key, a key variable, or a job detail. */
  private targetOfExpression(node: SyntaxNode, depth: number): QuartzTarget | undefined {
    if (depth > 4) return undefined;
    if (node.type === 'identifier') {
      const found = this.declarators.get(node.text) ?? [];
      const value = found.length === 1 ? valueOf(found[0] as SyntaxNode) : undefined;
      // A variable whose value cannot be read still ties the two calls that use it.
      return value === undefined ? { jobKey: `var:${this.file}:${node.text}` } : this.targetOfExpression(value, depth + 1);
    }
    if (node.type === 'invocation_expression') {
      const chain = readChain(chainTop(node));
      const jobClass = jobClassOfChain(chain);
      if (jobClass !== undefined) return { jobClass };
      const create = chain.links.at(-1);
      if (chain.receiver === 'JobKey' && create?.name === 'Create' && create.args[0] !== undefined) {
        const key = evaluateString(create.args[0].expr, this.constants);
        return key === undefined ? undefined : { jobKey: `name:${key}` };
      }
    }
    if (node.type === 'object_creation_expression' && simpleTypeName(typeText(field(node, 'type'))) === 'JobKey') {
      const args = namedChildren(field(node, 'arguments') ?? node).filter((child) => child.type === 'argument');
      return args[0] === undefined ? undefined : this.targetOfExpression(argumentValue(args[0]) ?? args[0], depth + 1);
    }
    const key = evaluateString(stringExpr(node), this.constants);
    return key === undefined ? undefined : { jobKey: `name:${key}` };
  }

  private registrationOf(top: SyntaxNode, chain: FluentChain): QuartzRegistration | undefined {
    // `JobBuilder.Create<T>().WithIdentity("name")`.
    const built = jobClassOfChain(chain);
    if (built !== undefined) {
      const identity = this.identityOf(chain);
      if (identity !== undefined) return { jobKey: `name:${identity}`, jobClass: built };
      const variable = top.parent?.type === 'variable_declarator' ? field(top.parent, 'name')?.text : undefined;
      return variable === undefined ? undefined : { jobKey: `var:${this.file}:${variable}`, jobClass: built };
    }
    // `q.AddJob<T>(key)` / `q.AddJob<T>(opts => opts.WithIdentity(key))`.
    const addJob = chain.links.at(-1);
    if (addJob?.name !== 'AddJob' || addJob.typeArgs === undefined) return undefined;
    const jobClass = simpleTypeName(addJob.typeArgs);
    const args = namedChildren(field(top, 'arguments') ?? top).filter((child) => child.type === 'argument');
    for (const argument of args) {
      const value = argumentValue(argument);
      if (value === undefined) continue;
      const identity =
        value.type === 'lambda_expression'
          ? descendants(value, 'invocation_expression').find((call) => readChain(call).links.at(-1)?.name === 'WithIdentity')
          : undefined;
      const keyNode = identity === undefined ? (value.type === 'lambda_expression' ? undefined : value) : firstArgument(identity);
      const target = keyNode === undefined ? undefined : this.targetOfExpression(keyNode, 0);
      if (target !== undefined && 'jobKey' in target) return { jobKey: target.jobKey, jobClass };
    }
    return undefined;
  }
}

/**  when  is what a method returns. */
function returningMethod(node: SyntaxNode): string | undefined {
  const parent = node.parent;
  const method =
    parent?.type === 'arrow_expression_clause' && parent.parent?.type === 'method_declaration'
      ? parent.parent
      : parent?.type === 'return_statement'
        ? ancestor(parent, 'method_declaration')
        : undefined;
  if (method === undefined) return undefined;
  const owner = ancestor(method, 'class_declaration');
  const ownerName = owner === undefined ? undefined : field(owner, 'name')?.text;
  const name = field(method, 'name')?.text;
  return ownerName === undefined || name === undefined ? undefined : `${ownerName}.${name}`;
}

function firstArgument(call: SyntaxNode): SyntaxNode | undefined {
  const args = namedChildren(field(call, 'arguments') ?? call).filter((child) => child.type === 'argument');
  return args[0] === undefined ? undefined : argumentValue(args[0]);
}

/** The value a variable declarator is initialised with. */
function valueOf(declarator: SyntaxNode): SyntaxNode | undefined {
  const name = field(declarator, 'name');
  return namedChildren(declarator).filter((child) => child.id !== name?.id).at(-1);
}

/** `JobBuilder.Create<T>()` or `JobBuilder.Create(typeof(T))` anywhere in the chain: T. */
function jobClassOfChain(chain: FluentChain): string | undefined {
  if (chain.receiver !== 'JobBuilder') return undefined;
  const create = chain.links.find((link) => link.name === 'Create');
  if (create === undefined) return undefined;
  if (create.typeArgs !== undefined) return simpleTypeName(create.typeArgs);
  const typeOf = /^typeof\s*\(\s*([\w.]+)\s*\)$/.exec(create.args[0]?.text ?? '')?.[1];
  return typeOf === undefined ? undefined : simpleTypeName(typeOf);
}
