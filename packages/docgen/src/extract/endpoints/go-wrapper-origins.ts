import { baseTypeName } from './go-syntax.js';
import type { GoExpr, GoFunctionModel, GoStmt } from './go-syntax.js';
import { directCalls, methodContext, paramIndex, pathForm, receiverField, SPLITTERS, stdCall, visitSources } from './go-wrapper-forms.js';
import type { MethodContext, PathForm } from './go-wrapper-forms.js';
import { patternSyntaxOf } from './go-dispatch-pattern.js';
import type { PatternSyntax } from './go-dispatch-pattern.js';
import { compositeFields } from './go-wrapper-structure.js';
import type { Located, RouteGraph } from './go-routes.js';

/**
 * Where a value in a wrapper's package comes from: which parameters, receiver
 * fields and constants the fields of a struct are built from, through the
 * constructors and forwards in between. Used by the dispatch group proof
 * (go-wrapper-dispatch.ts).
 */

type CallExpr = Extract<GoExpr, { kind: 'call' }>;

const MAX_DEPTH = 8;
/** Bound on the expressions one proof follows, so mutually calling helpers cannot run away. */
const MAX_STEPS = 10_000;

/** A function body with what its names refer to. */
export interface Code {
  readonly item: Located;
  readonly context: MethodContext;
}

export interface Trace {
  readonly graph: RouteGraph;
  readonly dir: string;
  steps: number;
}

export function codeOf(trace: Trace, item: Located): Code {
  const struct = item.fn.receiverType === undefined ? undefined : trace.graph.struct(trace.dir, item.fn.receiverType)?.struct;
  const strings = new Set((struct?.fields ?? []).filter((field) => !field.embedded && field.type === 'string').map((field) => field.name));
  return { item, context: methodContext(trace.graph, item.analysis, item.fn.receiverName ?? '', item.fn.params, item.fn.body, strings, new Map()) };
}

/** The proof ran into its bound: what it found so far may be incomplete. */
export function exhausted(trace: Trace): boolean {
  return trace.steps >= MAX_STEPS;
}

export function rootName(expr: GoExpr): string | undefined {
  if (expr.kind === 'ident') return expr.name;
  return expr.kind === 'selector' ? rootName(expr.operand) : undefined;
}

// ── where a field comes from ─────────────────────────────────────────────────

/** Something a value is built from, in terms of the function that builds it. */
export interface Origin {
  /** A parameter, or with `chain` a field of one. */
  readonly param?: number;
  /** A field of the receiver. */
  readonly receiver?: string;
  readonly constant?: string;
  readonly chain: readonly string[];
}

/** What a trace saw on the way: separators a string was split on, and whether a string was concatenated. */
export interface Notes {
  readonly separators: Set<string>;
  concatenated: boolean;
}

/**
 * Everything field `chain` of a value (or the value itself, for an empty
 * chain) is built from, through composite literals, assignments to its
 * fields, calls that fill a field (`p.methods.Add(m)`) and functions of the
 * package that build and return it.
 */
export function originsOf(trace: Trace, code: Code, expr: GoExpr, chain: readonly string[], notes?: Notes, depth = 0): Origin[] {
  trace.steps += 1;
  if (depth > MAX_DEPTH) trace.steps = MAX_STEPS;
  if (exhausted(trace)) return [];
  const next = (value: GoExpr, rest: readonly string[]): Origin[] => originsOf(trace, code, value, rest, notes, depth + 1);
  const value = expr.kind === 'unary' && expr.operator === '&' ? expr.operand : expr;
  if (chain.length === 0) return leafOrigins(trace, code, value, notes, depth);
  const [field, ...rest] = chain as [string, ...string[]];
  if (value.kind === 'selector') {
    const receiver = receiverField(code.context, value);
    return receiver === undefined ? next(value.operand, [value.field, ...chain]) : [{ receiver, chain }];
  }
  if (value.kind === 'composite') return (elementOf(trace, value, field) ?? []).flatMap((item) => next(item, rest));
  if (value.kind === 'ident') {
    const index = paramIndex(code.context, value.name);
    if (index >= 0) return [{ param: index, chain }];
    const built = (code.context.assignments.get(value.name) ?? []).flatMap((item) => (item.value === undefined ? [] : next(item.value, chain)));
    return unique([...built, ...writesTo(code.item.fn.body, value.name, field).flatMap((item) => next(item, rest))]);
  }
  if (value.kind !== 'call') return [];
  const callee = calleeOf(trace, code, value);
  if (callee === undefined) return [];
  return unique(returnedValues(callee.item.fn).flatMap((item) => originsOf(trace, callee, item, chain, notes, depth + 1)).flatMap((origin) => mapOrigin(trace, code, callee, value, origin, notes, depth)));
}

/** An origin inside a called function, in terms of the caller. */
export function mapOrigin(trace: Trace, code: Code, callee: Code, call: CallExpr, origin: Origin, notes: Notes | undefined, depth: number): Origin[] {
  if (origin.param === undefined) return [origin];
  const param = callee.item.fn.params[origin.param];
  const args = param?.variadic === true ? call.args.slice(origin.param) : call.args.slice(origin.param, origin.param + 1);
  return args.flatMap((arg) => originsOf(trace, code, arg, origin.chain, notes, depth + 1));
}

function leafOrigins(trace: Trace, code: Code, value: GoExpr, notes: Notes | undefined, depth: number): Origin[] {
  const constant = constantOf(trace, code, value);
  if (constant !== undefined) return [{ constant, chain: [] }];
  const found: Origin[] = [];
  visitSources(code.context, [value], (item) => {
    if (item.kind === 'binary' && item.operator === '+' && notes !== undefined) notes.concatenated = true;
    const std = notes === undefined ? undefined : stdCall(code.context, item);
    if (std?.pkg === 'strings' && SPLITTERS.has(std.name) && item.kind === 'call' && item.args[1]?.kind === 'string') notes?.separators.add(item.args[1].value);
    if (item.kind === 'selector') {
      const receiver = receiverField(code.context, item);
      if (receiver !== undefined) {
        found.push({ receiver, chain: [] });
        return false;
      }
      const root = rootName(item);
      if (root === undefined || (paramIndex(code.context, root) < 0 && !code.context.assignments.has(root))) return true;
      found.push(...originsOf(trace, code, item.operand, [item.field], notes, depth + 1));
      return false;
    }
    if (item.kind === 'ident') {
      const index = paramIndex(code.context, item.name);
      if (index >= 0) found.push({ param: index, chain: [] });
    }
    return true;
  });
  return unique(found);
}

/** A string constant, unless the name is a local or a parameter of the function. */
export function constantOf(trace: Trace, code: Code, value: GoExpr): string | undefined {
  const root = rootName(value);
  if (root !== undefined && (root === code.context.receiver || paramIndex(code.context, root) >= 0 || code.context.assignments.has(root))) return undefined;
  return trace.graph.constants.evaluate(value, trace.graph.scope(code.item.analysis), { helpers: false })?.value;
}

export function unique(origins: readonly Origin[]): Origin[] {
  const seen = new Map(origins.map((origin) => [`${origin.param ?? ''}:${origin.receiver ?? ''}:${origin.constant ?? '\u0000'}:${origin.chain.join('.')}`, origin]));
  return [...seen.values()];
}

/** A composite literal's value for a field; an empty list when the literal leaves it out. */
function elementOf(trace: Trace, value: Extract<GoExpr, { kind: 'composite' }>, field: string): GoExpr[] | undefined {
  const struct = trace.graph.struct(trace.dir, baseTypeName(value.type))?.struct;
  const fields = struct === undefined ? undefined : compositeFields(value, struct);
  const found = fields?.get(field);
  return fields === undefined ? undefined : found === undefined ? [] : [found];
}

/** What a body puts into `name.field`: assignments to it or into it, and arguments of calls on it. */
function writesTo(body: readonly GoStmt[], name: string, field: string): GoExpr[] {
  const isField = (expr: GoExpr | undefined): boolean => expr?.kind === 'selector' && expr.field === field && expr.operand.kind === 'ident' && expr.operand.name === name;
  const found: GoExpr[] = [];
  for (const stmt of body) {
    if (stmt.kind !== 'assign') continue;
    stmt.targets.forEach((target, index) => {
      if (!isField(target) && !(target.kind === 'other' && isField(target.parts[0]))) return;
      const value = stmt.values.length === stmt.targets.length ? stmt.values[index] : stmt.values[0];
      if (value !== undefined) found.push(value);
      // `p.methods[m] = true`: what is put in is the key.
      if (target.kind === 'other') found.push(...target.parts.slice(1));
    });
  }
  for (const call of directCalls(body)) if (call.callee.kind === 'selector' && isField(call.callee.operand)) found.push(...call.args);
  return found;
}

/** The function of the package, or method of the same receiver, a call names. */
export function calleeOf(trace: Trace, code: Code, call: CallExpr): Code | undefined {
  let found: readonly Located[] = [];
  if (call.callee.kind === 'ident') {
    if (paramIndex(code.context, call.callee.name) < 0 && !code.context.assignments.has(call.callee.name)) found = trace.graph.functionsNamed(trace.dir, call.callee.name);
  } else if (call.callee.kind === 'selector' && call.callee.operand.kind === 'ident' && call.callee.operand.name === code.context.receiver && code.item.fn.receiverType !== undefined) {
    const name = call.callee.field;
    found = trace.graph.methodsOfType(trace.dir, code.item.fn.receiverType).filter((method) => method.fn.name === name);
  }
  return found.length === 1 ? codeOf(trace, found[0] as Located) : undefined;
}

/** The first value of every `return`, a bare `nil` (beside an error) left out. */
export function returnedValues(fn: GoFunctionModel): GoExpr[] {
  return fn.body.flatMap((stmt) => {
    const value = stmt.kind === 'return' ? stmt.values[0] : undefined;
    return value === undefined || (value.kind === 'ident' && value.name === 'nil') ? [] : [value];
  });
}

// ── where the pattern comes from ─────────────────────────────────────────────

/**
 * Where a matcher's regexp comes from: a string parameter with the syntax of
 * the function that compiles it, or a parameter holding an already compiled
 * pattern (`chain` is then the field with the regexp).
 */
export interface PatternOrigin {
  readonly param: number;
  readonly chain: readonly string[];
  readonly syntax?: PatternSyntax;
  readonly join?: PathForm['join'];
}

/**
 * Unlike {@link originsOf}, this allows one source only and nothing done to
 * the pattern on the way: a pattern put together from more than the call's
 * argument would otherwise be published as a path nobody serves.
 */
export function patternOrigin(trace: Trace, code: Code, expr: GoExpr, chain: readonly string[], depth = 0): PatternOrigin | undefined {
  trace.steps += 1;
  if (depth > MAX_DEPTH) trace.steps = MAX_STEPS;
  if (exhausted(trace)) return undefined;
  const value = expr.kind === 'unary' && expr.operator === '&' ? expr.operand : expr;
  const [field, ...rest] = chain;
  switch (value.kind) {
    case 'selector':
      return patternOrigin(trace, code, value.operand, [value.field, ...chain], depth + 1);
    case 'composite': {
      const element = field === undefined ? undefined : elementOf(trace, value, field)?.[0];
      return element === undefined ? undefined : patternOrigin(trace, code, element, rest, depth + 1);
    }
    case 'ident': {
      const assignments = code.context.assignments.get(value.name) ?? [];
      const index = paramIndex(code.context, value.name);
      const writes = field === undefined ? [] : writesTo(code.item.fn.body, value.name, field);
      if (index >= 0) return assignments.length + writes.length === 0 ? { param: index, chain } : undefined;
      if (assignments.length !== 1 || writes.length > 1) return undefined;
      if (writes[0] !== undefined) return patternOrigin(trace, code, writes[0], rest, depth + 1);
      const assigned = assignments[0]?.value;
      return assigned === undefined ? undefined : patternOrigin(trace, code, assigned, chain, depth + 1);
    }
    case 'call': {
      if (chain.length === 0 && isRegexpCompile(trace, code, value)) return compiledFrom(code, value);
      const callee = calleeOf(trace, code, value);
      const returned = callee === undefined ? [] : returnedValues(callee.item.fn);
      const inner = callee === undefined || returned.length !== 1 ? undefined : patternOrigin(trace, callee, returned[0] as GoExpr, chain, depth + 1);
      return inner === undefined ? undefined : throughCall(trace, code, value, inner, depth);
    }
    default:
      return undefined;
  }
}

/** A callee's pattern origin in terms of the call's own function. */
export function throughCall(trace: Trace, code: Code, call: CallExpr, inner: PatternOrigin, depth: number): PatternOrigin | undefined {
  const arg = call.args[inner.param];
  if (arg === undefined || (call.spread && inner.param === call.args.length - 1)) return undefined;
  if (inner.syntax === undefined) return patternOrigin(trace, code, arg, inner.chain, depth + 1);
  const form = pathForm(code.context, arg);
  if (form === undefined || (form.join !== undefined && inner.join !== undefined)) return undefined;
  const join = form.join ?? inner.join;
  return { param: form.param, chain: [], syntax: inner.syntax, ...(join === undefined ? {} : { join }) };
}

function isRegexpCompile(trace: Trace, code: Code, call: CallExpr): boolean {
  const callee = call.callee;
  if (callee.kind !== 'selector' || callee.operand.kind !== 'ident' || !/^(?:Must)?Compile$/.test(callee.field)) return false;
  return trace.graph.aliases(code.item.analysis).get(callee.operand.name) === 'regexp';
}

/** The function that compiles the pattern: its one string parameter, and the syntax it reads. */
function compiledFrom(code: Code, call: CallExpr): PatternOrigin | undefined {
  const params = new Set<number>();
  visitSources(code.context, call.args, (item) => {
    const index = item.kind === 'ident' ? paramIndex(code.context, item.name) : -1;
    if (index >= 0) params.add(index);
    return true;
  });
  const param = [...params][0];
  const declared = param === undefined ? undefined : code.item.fn.params[param];
  if (params.size !== 1 || param === undefined || declared?.type !== 'string' || declared.variadic || !onlyConsumed(code, declared.name)) return undefined;
  const syntax = patternSyntaxOf(code.context, code.item.fn.body);
  return syntax === undefined ? undefined : { param, chain: [], syntax };
}

/**
 * Reading a pattern from left to right may reassign it to what is left
 * (`pattern = after[end+1:]`); putting anything in front of it or in its place
 * changes which paths it matches.
 */
function onlyConsumed(code: Code, name: string): boolean {
  let changed = false;
  for (const { value } of code.context.assignments.get(name) ?? []) {
    if (value === undefined || value.kind === 'string') return false;
    visitSources(code.context, [value], (item) => {
      if (item.kind === 'binary' && item.operator === '+') changed = true;
      return !changed;
    });
  }
  return !changed;
}
