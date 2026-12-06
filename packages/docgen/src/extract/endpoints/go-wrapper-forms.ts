import type { GoExpr, GoParam, GoStmt } from './go-syntax.js';
import type { GoFileAnalysis, RouteGraph } from './go-routes.js';

/**
 * Expression forms the wrapper proof (go-wrappers.ts) recognises inside one
 * method of a repository type: how a path parameter reaches a router, where an
 * HTTP method comes from, and which parameters and fields an argument is
 * built from.
 *
 * Every form is read from the method's own syntax tree. Anything outside the
 * forms below is "not proven", and the caller keeps today's gap.
 */

/** How the group prefix is put in front of a path: exactly (`prefix + p`) or with a slash (`path.Join`). */
export type JoinSeparator = '' | '/';

/** A path built from one string parameter, optionally behind a string field of the receiver. */
export interface PathForm {
  readonly param: number;
  readonly join?: { readonly field: string; readonly separator: JoinSeparator };
}

/** Where a registration's HTTP method comes from. */
export type MethodSource =
  | { readonly kind: 'fixed'; readonly method: string }
  | { readonly kind: 'param'; readonly param: number; readonly separator?: string };

interface Assignment {
  readonly value?: GoExpr;
  readonly range?: GoExpr;
  readonly operator: string;
  readonly index: number;
}

/** What one method's body is read against. */
export interface MethodContext {
  readonly graph: RouteGraph;
  readonly analysis: GoFileAnalysis;
  /** The receiver's name, '' for a plain function. */
  readonly receiver: string;
  readonly params: readonly GoParam[];
  /** Every assignment to a bare name in the body, closures excluded, in source order. */
  readonly assignments: ReadonlyMap<string, readonly Assignment[]>;
  /** String fields of the receiver's struct. */
  readonly stringFields: ReadonlySet<string>;
  /** Methods of the receiver's type proven to return a path form of their only parameter. */
  readonly joiners: ReadonlyMap<string, PathForm>;
}

export function methodContext(
  graph: RouteGraph,
  analysis: GoFileAnalysis,
  receiver: string,
  params: readonly GoParam[],
  body: readonly GoStmt[],
  stringFields: ReadonlySet<string>,
  joiners: ReadonlyMap<string, PathForm>,
): MethodContext {
  const assignments = new Map<string, Assignment[]>();
  const add = (name: string, item: Assignment): void => {
    if (name === '_') return;
    assignments.set(name, [...(assignments.get(name) ?? []), item]);
  };
  body.forEach((stmt, index) => {
    if (stmt.kind === 'assign') {
      stmt.targets.forEach((target, position) => {
        if (target.kind !== 'ident') return;
        // `a, b := f()`: every target comes from the one call.
        const value = stmt.values.length === stmt.targets.length ? stmt.values[position] : stmt.values[0];
        add(target.name, {
          operator: stmt.operator,
          index,
          ...(value === undefined ? {} : { value }),
          ...(stmt.range === undefined ? {} : { range: stmt.range }),
        });
      });
    } else if (stmt.kind === 'var') {
      stmt.names.forEach((name, position) => {
        const value = stmt.values[position];
        add(name, { operator: '=', index, ...(value === undefined ? {} : { value }) });
      });
    }
  });
  return { graph, analysis, receiver, params, assignments, stringFields, joiners };
}

export function paramIndex(context: { readonly params: readonly GoParam[] }, name: string): number {
  return context.params.findIndex((param) => param.name === name && name !== '' && name !== '_');
}

/** `recv.Field`: the field name, when the selector is on the receiver. */
export function receiverField(context: MethodContext, expr: GoExpr | undefined): string | undefined {
  if (expr?.kind !== 'selector' || expr.operand.kind !== 'ident' || context.receiver === '') return undefined;
  return expr.operand.name === context.receiver ? expr.field : undefined;
}

/** The standard-library package an alias names in this file (`strings`, `path`), if it is one. */
function stdPackage(context: MethodContext, expr: GoExpr): string | undefined {
  if (expr.kind !== 'ident') return undefined;
  const importPath = context.graph.aliases(context.analysis).get(expr.name);
  return importPath === 'strings' || importPath === 'path' ? importPath : undefined;
}

/** `strings.F` / `path.F`: the package and function a call names. */
function stdCall(context: MethodContext, expr: GoExpr): { pkg: string; name: string } | undefined {
  if (expr.kind !== 'call' || expr.callee.kind !== 'selector') return undefined;
  const pkg = stdPackage(context, expr.callee.operand);
  return pkg === undefined ? undefined : { pkg, name: expr.callee.field };
}

const onlySlashes = (expr: GoExpr | undefined): boolean => expr?.kind === 'string' && /^\/*$/.test(expr.value);

type FormResult = PathForm | 'self' | undefined;

const sameForm = (a: PathForm, b: PathForm): boolean =>
  a.param === b.param && a.join?.field === b.join?.field && a.join?.separator === b.join?.separator;

/**
 * The path form of an expression: a string parameter, possibly behind one
 * string field of the receiver (`r.prefix + p`, `path.Join(r.prefix, p)`, a
 * proven joiner method `r.getPattern(p)`), possibly normalised with leading
 * or trailing slashes (`"/" + p`, `strings.TrimSuffix(p, "/")`, `path.Clean`),
 * possibly through locals whose every assignment has the same form.
 */
export function pathForm(context: MethodContext, expr: GoExpr): PathForm | undefined {
  const result = formOf(context, expr, new Set());
  return result === 'self' ? undefined : result;
}

function formOf(context: MethodContext, expr: GoExpr, visiting: ReadonlySet<string>): FormResult {
  switch (expr.kind) {
    case 'ident':
      return identForm(context, expr.name, visiting);
    case 'binary':
      return expr.operator === '+' ? concatForm(context, expr.left, expr.right, visiting) : undefined;
    case 'call':
      return callForm(context, expr, visiting);
    default:
      return undefined;
  }
}

function identForm(context: MethodContext, name: string, visiting: ReadonlySet<string>): FormResult {
  if (visiting.has(name)) return 'self';
  const index = paramIndex(context, name);
  const assignments = context.assignments.get(name) ?? [];
  const bases: PathForm[] = index >= 0 && context.params[index]?.type === 'string' && !context.params[index]?.variadic ? [{ param: index }] : [];
  if (index < 0 && assignments.length === 0) return undefined;
  const inner = new Set([...visiting, name]);
  for (const assignment of assignments) {
    if (assignment.value === undefined || assignment.range !== undefined) return undefined;
    if (assignment.operator !== ':=' && assignment.operator !== '=') return undefined;
    const form = formOf(context, assignment.value, inner);
    if (form === undefined) return undefined;
    if (form !== 'self') bases.push(form);
  }
  const first = bases[0];
  if (first === undefined) return undefined;
  return bases.every((item) => sameForm(item, first)) ? first : undefined;
}

function concatForm(context: MethodContext, left: GoExpr, right: GoExpr, visiting: ReadonlySet<string>): FormResult {
  // `"/" + p`: a leading slash, which docgen's path normalisation adds anyway.
  if (onlySlashes(left)) return formOf(context, right, visiting);
  // `r.prefix + p` and `r.prefix + "/" + p`.
  let field = receiverField(context, left);
  let separator: JoinSeparator = '';
  if (field === undefined && left.kind === 'binary' && left.operator === '+' && left.right.kind === 'string' && left.right.value === '/') {
    field = receiverField(context, left.left);
    separator = '/';
  }
  if (field === undefined || !context.stringFields.has(field)) return undefined;
  const inner = formOf(context, right, visiting);
  if (inner === undefined || inner === 'self' || inner.join !== undefined) return undefined;
  return { param: inner.param, join: { field, separator } };
}

function callForm(context: MethodContext, expr: Extract<GoExpr, { kind: 'call' }>, visiting: ReadonlySet<string>): FormResult {
  const std = stdCall(context, expr);
  const [first, second] = expr.args;
  if (std !== undefined && !expr.spread) {
    if (std.pkg === 'strings' && (std.name === 'TrimSuffix' || std.name === 'TrimRight') && expr.args.length === 2 && first !== undefined && onlySlashes(second)) {
      return formOf(context, first, visiting);
    }
    if (std.pkg === 'path' && std.name === 'Clean' && expr.args.length === 1 && first !== undefined) return formOf(context, first, visiting);
    if (std.pkg === 'path' && std.name === 'Join' && expr.args.length === 1 && first !== undefined) return formOf(context, first, visiting);
    if (std.pkg === 'path' && std.name === 'Join' && expr.args.length === 2 && second !== undefined) {
      const field = receiverField(context, first);
      if (field === undefined || !context.stringFields.has(field)) return undefined;
      const inner = formOf(context, second, visiting);
      if (inner === undefined || inner === 'self' || inner.join !== undefined) return undefined;
      return { param: inner.param, join: { field, separator: '/' } };
    }
    return undefined;
  }
  // `r.getPattern(p)`: a method of the same type proven to join a prefix.
  if (expr.callee.kind === 'selector' && expr.callee.operand.kind === 'ident' && expr.callee.operand.name === context.receiver && context.receiver !== '') {
    const joiner = context.joiners.get(expr.callee.field);
    if (joiner === undefined || expr.args.length !== 1 || first === undefined || expr.spread) return undefined;
    const inner = formOf(context, first, visiting);
    if (inner === undefined || inner === 'self' || (inner.join !== undefined && joiner.join !== undefined)) return undefined;
    const join = inner.join ?? joiner.join;
    return { param: inner.param, ...(join === undefined ? {} : { join }) };
  }
  return undefined;
}

const SPLITTERS: ReadonlySet<string> = new Set(['Split', 'SplitSeq']);
const METHOD_NORMALISERS: ReadonlySet<string> = new Set(['TrimSpace', 'ToUpper']);

/**
 * Where an HTTP method argument comes from: a constant, a string parameter,
 * or one element of that parameter split on a constant separator
 * (`for m := range strings.SplitSeq(methods, ",")` with
 * `strings.TrimSpace(m)`).
 *
 * A parameter shadowed by `p := strings.Split(p, ",")` is still the
 * parameter where a string is required: the shadow is a slice or an
 * iterator, so code that compiles can only be passing the string.
 */
export function methodSource(context: MethodContext, expr: GoExpr): MethodSource | undefined {
  if (expr.kind === 'ident') {
    const index = paramIndex(context, expr.name);
    if (index >= 0) {
      const param = context.params[index];
      if (param?.type !== 'string' || param.variadic) return undefined;
      const shadows = context.assignments.get(expr.name) ?? [];
      return shadows.every((item) => item.value !== undefined && splitOf(context, item.value) !== undefined) ? { kind: 'param', param: index } : undefined;
    }
  }
  if (expr.kind === 'call') {
    const std = stdCall(context, expr);
    const arg = expr.args[0];
    if (std?.pkg === 'strings' && METHOD_NORMALISERS.has(std.name) && expr.args.length === 1 && arg?.kind === 'ident') {
      const loop = context.assignments.get(arg.name) ?? [];
      const only = loop.length === 1 ? loop[0] : undefined;
      const split = only?.range === undefined ? undefined : splitOf(context, only.range);
      if (split !== undefined) return { kind: 'param', param: split.param, separator: split.separator };
    }
  }
  if (expr.kind === 'ident' && context.assignments.has(expr.name)) return undefined;
  const constant = context.graph.constants.evaluate(expr, context.graph.scope(context.analysis), { helpers: false });
  return constant === undefined ? undefined : { kind: 'fixed', method: constant.value };
}

/** `strings.Split(p, ",")` / `strings.SplitSeq(p, ",")` of a string parameter, directly or through one local. */
function splitOf(context: MethodContext, expr: GoExpr): { param: number; separator: string } | undefined {
  // A local, or a parameter shadowed by `p := strings.Split(p, ",")` (the loop ranges over the shadow).
  if (expr.kind === 'ident') {
    const assignments = context.assignments.get(expr.name) ?? [];
    const only = assignments.length === 1 ? assignments[0] : undefined;
    return only?.value === undefined ? undefined : splitOf(context, only.value);
  }
  const std = stdCall(context, expr);
  if (std?.pkg !== 'strings' || !SPLITTERS.has(std.name) || expr.kind !== 'call' || expr.args.length !== 2) return undefined;
  const [source, separator] = expr.args;
  if (source?.kind !== 'ident' || separator?.kind !== 'string' || separator.value === '') return undefined;
  const index = paramIndex(context, source.name);
  return index >= 0 && context.params[index]?.type === 'string' ? { param: index, separator: separator.value } : undefined;
}

/**
 * The names and receiver fields an argument is built from, following locals
 * through their assignments (and loop variables through what they range
 * over): `handlerFunc` from `wrap(r.afterRouting, r.curMiddlewares, h)`
 * reaches `h`, `afterRouting` and `curMiddlewares`.
 */
export function sourcesOf(context: MethodContext, exprs: readonly GoExpr[]): { names: ReadonlySet<string>; fields: ReadonlySet<string> } {
  const names = new Set<string>();
  const fields = new Set<string>();
  const seen = new Set<string>();
  const visit = (expr: GoExpr): void => {
    switch (expr.kind) {
      case 'ident': {
        names.add(expr.name);
        if (seen.has(expr.name)) return;
        seen.add(expr.name);
        for (const assignment of context.assignments.get(expr.name) ?? []) {
          if (assignment.value !== undefined) visit(assignment.value);
          if (assignment.range !== undefined) visit(assignment.range);
        }
        return;
      }
      case 'selector': {
        const field = receiverField(context, expr);
        if (field !== undefined) fields.add(field);
        else visit(expr.operand);
        return;
      }
      case 'call':
        visit(expr.callee);
        expr.args.forEach(visit);
        return;
      case 'binary':
        visit(expr.left);
        visit(expr.right);
        return;
      case 'unary':
        visit(expr.operand);
        return;
      case 'composite':
        for (const element of expr.elements) visit(element.value);
        return;
      case 'other':
        expr.parts.forEach(visit);
        return;
      default:
        return;
    }
  };
  exprs.forEach(visit);
  return { names, fields };
}

/** Calls in statements, not entering function literals (whose bodies run at some other time). */
export function directCalls(stmts: readonly GoStmt[]): Extract<GoExpr, { kind: 'call' }>[] {
  const found: Extract<GoExpr, { kind: 'call' }>[] = [];
  const visit = (expr: GoExpr): void => {
    switch (expr.kind) {
      case 'call':
        found.push(expr);
        visit(expr.callee);
        expr.args.forEach(visit);
        return;
      case 'selector':
        visit(expr.operand);
        return;
      case 'binary':
        visit(expr.left);
        visit(expr.right);
        return;
      case 'unary':
        visit(expr.operand);
        return;
      case 'composite':
        for (const element of expr.elements) visit(element.value);
        return;
      case 'other':
        expr.parts.forEach(visit);
        return;
      default:
        return;
    }
  };
  for (const stmt of stmts) {
    if (stmt.kind === 'expr') visit(stmt.expr);
    else if (stmt.kind === 'assign') {
      stmt.targets.forEach(visit);
      stmt.values.forEach(visit);
    } else stmt.values.forEach(visit);
  }
  return found;
}

/** Does the body contain a function literal that registers on the receiver? Such code runs at an unknown time. */
export function hasLiteralCalls(stmts: readonly GoStmt[], receiver: string): boolean {
  let found = false;
  const visit = (expr: GoExpr, inside: boolean): void => {
    if (found) return;
    switch (expr.kind) {
      case 'func':
        for (const call of directCalls(expr.body)) if (rootName(call.callee) === receiver) found = true;
        return;
      case 'call':
        visit(expr.callee, inside);
        expr.args.forEach((arg) => visit(arg, inside));
        return;
      case 'selector':
        visit(expr.operand, inside);
        return;
      case 'binary':
        visit(expr.left, inside);
        visit(expr.right, inside);
        return;
      case 'unary':
        visit(expr.operand, inside);
        return;
      case 'composite':
        for (const element of expr.elements) visit(element.value, inside);
        return;
      case 'other':
        expr.parts.forEach((part) => visit(part, inside));
        return;
      default:
        return;
    }
  };
  for (const stmt of stmts) {
    if (stmt.kind === 'expr') visit(stmt.expr, false);
    else stmt.values.forEach((value) => visit(value, false));
  }
  return found;
}

function rootName(expr: GoExpr): string | undefined {
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind === 'selector') return rootName(expr.operand);
  if (expr.kind === 'call') return rootName(expr.callee);
  return undefined;
}
