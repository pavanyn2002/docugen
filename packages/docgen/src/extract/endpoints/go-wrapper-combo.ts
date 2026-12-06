import { frameworkSpec } from './go-frameworks.js';
import { baseTypeName } from './go-syntax.js';
import type { GoExpr, GoFunctionModel, GoStmt } from './go-syntax.js';
import { directCalls, paramIndex } from './go-wrapper-forms.js';
import type { MethodContext } from './go-wrapper-forms.js';
import { compositeFields } from './go-wrapper-structure.js';
import type { Candidate, ComboMethod, StructureProof, WrapperRoute } from './go-wrapper-types.js';
import type { GoFileAnalysis, RouteGraph } from './go-routes.js';

/**
 * Proof of combos and constructors.
 *
 * A combo (Gitea's `m.Combo("/path").Get(h).Post(h)`) is a method returning a
 * second type that keeps the receiver, the path and the handlers it was given
 * (`&Combo{r, pattern, h}`), whose own methods each forward to a proven route
 * method of the wrapper with that path (`c.r.Get(c.pattern, append(c.h, h...)...)`).
 *
 * A constructor (`web.NewRouter()`) is a function of the wrapper's package that
 * returns a new value of the wrapper whose router field is a framework
 * constructor's result and whose other fields are left empty.
 */

export function proveCombo(graph: RouteGraph, context: MethodContext, candidate: Candidate, fn: GoFunctionModel, routes: ReadonlyMap<string, WrapperRoute>): StructureProof | undefined {
  if (fn.results.length !== 1 || context.receiver === '') return undefined;
  const comboName = baseTypeName(fn.results[0] ?? '');
  if (comboName === candidate.struct.name || comboName.includes('.')) return undefined;
  const comboStruct = graph.struct(candidate.analysis.dir, comboName);
  if (comboStruct === undefined) return undefined;
  const pathIndex = fn.params.findIndex((param) => param.type === 'string' && !param.variadic);
  if (pathIndex < 0) return undefined;
  const restIndex = fn.params.findIndex((param) => param.variadic);
  const returns = fn.body.filter((stmt): stmt is Extract<GoStmt, { kind: 'return' }> => stmt.kind === 'return');
  if (returns.length !== 1) return undefined;
  const fields = compositeFields(returns[0]?.values[0], comboStruct.struct);
  if (fields === undefined) return undefined;
  let routerField: string | undefined;
  let pathField: string | undefined;
  let handlerField: string | undefined;
  for (const [field, value] of fields) {
    if (value.kind !== 'ident') return undefined;
    if (value.name === context.receiver) routerField = field;
    else if (value.name === fn.params[pathIndex]?.name) pathField = field;
    else if (restIndex >= 0 && value.name === fn.params[restIndex]?.name) handlerField = field;
    else return undefined;
  }
  if (routerField === undefined || pathField === undefined) return undefined;
  const declared = comboStruct.struct.fields.find((item) => item.name === routerField);
  if (declared === undefined || baseTypeName(declared.type) !== candidate.struct.name) return undefined;

  const methods = new Map<string, ComboMethod>();
  for (const item of graph.methodsOfType(candidate.analysis.dir, comboName)) {
    const method = comboMethod(graph, item.analysis, item.fn, { routerField, pathField, ...(handlerField === undefined ? {} : { handlerField }) }, routes);
    if (method !== undefined) methods.set(item.fn.name, method);
  }
  if (methods.size === 0) return undefined;
  return {
    method: {
      kind: 'combo',
      path: pathIndex,
      ...(handlerField !== undefined && restIndex >= 0 ? { handlers: restIndex } : {}),
      combo: { name: comboName, dir: candidate.analysis.dir, methods },
    },
  };
}

interface ComboFields {
  readonly routerField: string;
  readonly pathField: string;
  readonly handlerField?: string;
}

/** `func (c *Combo) Get(h ...any) *Combo { c.r.Get(c.pattern, append(c.h, h...)...); return c }`. */
function comboMethod(graph: RouteGraph, analysis: GoFileAnalysis, fn: GoFunctionModel, fields: ComboFields, routes: ReadonlyMap<string, WrapperRoute>): ComboMethod | undefined {
  const receiver = fn.receiverName;
  if (receiver === undefined) return undefined;
  const onField = (expr: GoExpr | undefined, field: string): boolean =>
    expr?.kind === 'selector' && expr.field === field && expr.operand.kind === 'ident' && expr.operand.name === receiver;
  const forwards = directCalls(fn.body).filter((call) => call.callee.kind === 'selector' && onField(call.callee.operand, fields.routerField));
  if (forwards.length !== 1) return undefined;
  const call = forwards[0] as Extract<GoExpr, { kind: 'call' }>;
  const target = call.callee.kind === 'selector' ? routes.get(call.callee.field) : undefined;
  if (target === undefined || !onField(call.args[target.path.param], fields.pathField)) return undefined;
  let route: WrapperRoute = target;
  if (target.method.kind === 'param') {
    const methodArg = call.args[target.method.param];
    const constant = methodArg === undefined ? undefined : graph.constants.evaluate(methodArg, graph.scope(analysis), { helpers: false });
    if (constant === undefined) return undefined;
    route = { ...target, method: { kind: 'fixed', method: constant.value } };
  }
  let rest: number | undefined;
  let keepsHandlers = false;
  if (target.handlers.rest !== undefined && call.spread && call.args.length - 1 === target.handlers.rest) {
    const arg = call.args[target.handlers.rest];
    if (arg?.kind === 'ident') rest = paramIndex(fn, arg.name);
    else if (
      fields.handlerField !== undefined &&
      arg?.kind === 'call' &&
      arg.callee.kind === 'ident' &&
      arg.callee.name === 'append' &&
      arg.spread &&
      arg.args.length === 2 &&
      onField(arg.args[0], fields.handlerField) &&
      arg.args[1]?.kind === 'ident'
    ) {
      rest = paramIndex(fn, arg.args[1].name);
      keepsHandlers = true;
    }
    if (rest !== undefined && (rest < 0 || fn.params[rest]?.variadic !== true)) return undefined;
  }
  const returns = fn.body.filter((stmt): stmt is Extract<GoStmt, { kind: 'return' }> => stmt.kind === 'return');
  const chain = returns.length > 0 && returns.every((stmt) => stmt.values.length === 1 && stmt.values[0]?.kind === 'ident' && stmt.values[0].name === receiver);
  return { route, ...(rest === undefined ? {} : { rest }), keepsHandlers, chain };
}

/** Functions of `dir` returning `&T{router: <framework constructor>}` with every other field empty. */
export function proveConstructors(graph: RouteGraph, dir: string, structName: string, routerField: string): string[] {
  const found: string[] = [];
  const declared = graph.struct(dir, structName);
  if (declared === undefined) return found;
  for (const item of graph.all) {
    const fn = item.fn;
    if (item.analysis.dir !== dir || fn.receiverType !== undefined || fn.results.length < 1 || baseTypeName(fn.results[0] ?? '') !== structName) continue;
    const returns = fn.body.filter((stmt): stmt is Extract<GoStmt, { kind: 'return' }> => stmt.kind === 'return');
    if (returns.length !== 1) continue;
    let value = returns[0]?.values[0];
    const locals = assignedOnce(fn.body);
    if (value?.kind === 'ident') value = locals.get(value.name);
    const fields = compositeFields(value, declared.struct);
    if (fields === undefined || fields.size !== 1) continue;
    let router = fields.get(routerField);
    if (router?.kind === 'ident') router = locals.get(router.name);
    if (router === undefined || !isConstructorCall(graph, item.analysis, router)) continue;
    found.push(fn.name);
  }
  return found;
}

function assignedOnce(body: readonly GoStmt[]): ReadonlyMap<string, GoExpr> {
  const counts = new Map<string, number>();
  const values = new Map<string, GoExpr>();
  for (const stmt of body) {
    if (stmt.kind !== 'assign') continue;
    stmt.targets.forEach((target, index) => {
      if (target.kind !== 'ident') return;
      counts.set(target.name, (counts.get(target.name) ?? 0) + 1);
      const value = stmt.values.length === stmt.targets.length ? stmt.values[index] : undefined;
      if (value !== undefined) values.set(target.name, value);
    });
  }
  return new Map([...values].filter(([name]) => counts.get(name) === 1));
}

function isConstructorCall(graph: RouteGraph, analysis: GoFileAnalysis, expr: GoExpr): boolean {
  if (expr.kind !== 'call' || expr.callee.kind !== 'selector' || expr.callee.operand.kind !== 'ident') return false;
  const framework = graph.frameworkOfAlias(analysis, expr.callee.operand.name);
  return framework !== undefined && frameworkSpec(framework).constructors.includes(expr.callee.field);
}
