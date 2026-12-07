import { baseTypeName } from './go-syntax.js';
import type { GoExpr, GoFunctionModel, GoStmt, GoStructModel } from './go-syntax.js';
import { directCalls, pathForm, receiverField, sourcesOf } from './go-wrapper-forms.js';
import type { JoinSeparator, MethodContext } from './go-wrapper-forms.js';
import { routerChain } from './go-wrapper-routes.js';
import type { Candidate, StructureProof } from './go-wrapper-types.js';

/**
 * Proof of a wrapper type's structuring methods: prefix-stack groups, child
 * groups and `Use`-style middleware methods.
 */

/**
 * `func (r *T) G(p string, fn func(), mw ...X)` that adds `p` to a string
 * field (`r.prefix += p`), calls `fn()`, and restores the field from a local
 * saved before the change — a prefix stack, as Gitea's `web.Router.Group`.
 * The same save / change / restore of a list field with
 * `append(r.list, mw...)` makes `mw` middleware of every route inside.
 */
export function proveGroup(context: MethodContext, fn: GoFunctionModel): StructureProof | undefined {
  const pathIndex = fn.params.findIndex((param) => param.type === 'string' && !param.variadic);
  const fnIndex = fn.params.findIndex((param) => param.type === 'func()');
  if (pathIndex < 0 || fnIndex < 0) return undefined;
  const pathName = fn.params[pathIndex]?.name ?? '';
  const fnName = fn.params[fnIndex]?.name ?? '';
  const body = fn.body;
  const callAt = body.findIndex(
    (stmt) => stmt.kind === 'expr' && stmt.expr.kind === 'call' && stmt.expr.callee.kind === 'ident' && stmt.expr.callee.name === fnName && stmt.expr.args.length === 0,
  );
  if (callAt < 0) return undefined;
  const prefixField = stackField(context, body, callAt, (field, value, operator) =>
    (operator === '+=' && value.kind === 'ident' && value.name === pathName) ||
    (operator === '=' && value.kind === 'binary' && value.operator === '+' && receiverField(context, value.left) === field && value.right.kind === 'ident' && value.right.name === pathName),
  );
  if (prefixField === undefined || !context.stringFields.has(prefixField)) return undefined;
  const mwIndex = fn.params.findIndex((param) => param.variadic);
  const mwName = mwIndex < 0 ? '' : (fn.params[mwIndex]?.name ?? '');
  const middlewareField = mwIndex < 0 ? undefined : stackField(context, body, callAt, (field, value, operator) => operator === '=' && isAppendOf(context, value, field, mwName));
  return {
    method: {
      kind: 'group',
      path: pathIndex,
      fn: fnIndex,
      ...(mwIndex >= 0 && middlewareField !== undefined ? { middleware: mwIndex } : {}),
      ...(mwIndex >= 0 && middlewareField === undefined ? { middlewareUnproven: true } : {}),
    },
    prefixField,
    ...(middlewareField === undefined ? {} : { middlewareField }),
  };
}

/**
 * A field changed before statement `callAt` by an assignment `accepts`, and
 * restored after it from a local saved before the change: the field holds a
 * stack frame for the duration of the call.
 */
function stackField(context: MethodContext, body: readonly GoStmt[], callAt: number, accepts: (field: string, value: GoExpr, operator: string) => boolean): string | undefined {
  for (let index = 0; index < callAt; index += 1) {
    const stmt = body[index];
    if (stmt?.kind !== 'assign' || stmt.targets.length !== 1 || stmt.values.length !== 1) continue;
    const field = receiverField(context, stmt.targets[0]);
    const value = stmt.values[0] as GoExpr;
    if (field === undefined || !accepts(field, value, stmt.operator)) continue;
    const savedBefore = (name: string): boolean =>
      body
        .slice(0, index)
        .some((item) => item.kind === 'assign' && item.operator === ':=' && item.targets.some((target, at) => target.kind === 'ident' && target.name === name && receiverField(context, item.values[at]) === field));
    const restored = body.slice(callAt + 1).some(
      (item) =>
        item.kind === 'assign' &&
        item.operator === '=' &&
        item.targets.length === item.values.length &&
        item.targets.some((target, at) => {
          const saved = item.values[at];
          return receiverField(context, target) === field && saved?.kind === 'ident' && savedBefore(saved.name);
        }),
    );
    if (restored) return field;
  }
  return undefined;
}

/** `append(r.field, name...)`. */
export function isAppendOf(context: MethodContext, value: GoExpr, field: string, name: string): boolean {
  return (
    value.kind === 'call' &&
    value.callee.kind === 'ident' &&
    value.callee.name === 'append' &&
    value.spread &&
    value.args.length === 2 &&
    receiverField(context, value.args[0]) === field &&
    value.args[1]?.kind === 'ident' &&
    value.args[1].name === name
  );
}

/**
 * `func (r *T) U(mw ...X)` that appends `mw` to a list field
 * (`r.middlewares = append(r.middlewares, mw...)`), or hands its elements to
 * the inner router's `Use`. Either way it is middleware for the routes
 * registered after it; whether a route reads that field is checked later.
 */
export function proveUse(context: MethodContext, candidate: Candidate, fn: GoFunctionModel): StructureProof | undefined {
  if (fn.params.length !== 1 || fn.params[0]?.variadic !== true) return undefined;
  const name = fn.params[0].name;
  for (const stmt of fn.body) {
    if (stmt.kind !== 'assign' || stmt.targets.length !== 1 || stmt.operator !== '=') continue;
    const field = receiverField(context, stmt.targets[0]);
    const value = stmt.values[0];
    if (field !== undefined && value !== undefined && isAppendOf(context, value, field, name)) return { method: { kind: 'use', middleware: 0 }, middlewareField: field };
  }
  for (const call of directCalls(fn.body)) {
    if (call.callee.kind !== 'selector' || call.callee.field !== 'Use') continue;
    if (routerChain(context, call.callee.operand, candidate.routerField) === undefined) continue;
    if (sourcesOf(context, call.args).names.has(name)) return { method: { kind: 'use', middleware: 0 } };
  }
  return undefined;
}

/**
 * `func (r *T) G(p string, mw ...X) *T` returning a new value of the type
 * whose router is the inner router's `Group(p, mw...)`, or whose router is
 * the receiver's and whose prefix field is the receiver's joined with `p`.
 * Every other field must be copied from the receiver (or, for a list field,
 * `append(r.list, mw...)`).
 */
export function proveChild(context: MethodContext, candidate: Candidate, fn: GoFunctionModel): StructureProof | undefined {
  if (fn.results.length !== 1 || baseTypeName(fn.results[0] ?? '') !== candidate.struct.name) return undefined;
  const pathIndex = fn.params.findIndex((param) => param.type === 'string' && !param.variadic);
  if (pathIndex < 0) return undefined;
  const pathName = fn.params[pathIndex]?.name ?? '';
  const mwIndex = fn.params.findIndex((param) => param.variadic);
  const mwName = mwIndex < 0 ? undefined : fn.params[mwIndex]?.name;
  const returns = fn.body.filter((stmt): stmt is Extract<GoStmt, { kind: 'return' }> => stmt.kind === 'return');
  if (returns.length !== 1) return undefined;
  const fields = compositeFields(returns[0]?.values[0], candidate.struct);
  if (fields === undefined) return undefined;
  const router = fields.get(candidate.routerField);
  let inner = false;
  let join: JoinSeparator | undefined;
  let prefixField: string | undefined;
  let middleware = false;
  let middlewareField: string | undefined;
  if (router?.kind === 'call' && router.callee.kind === 'selector' && router.callee.field === 'Group' && receiverField(context, router.callee.operand) === candidate.routerField) {
    const [first, ...rest] = router.args;
    if (first?.kind !== 'ident' || first.name !== pathName || rest.length > 1) return undefined;
    if (rest.length === 1) {
      if (!(router.spread && rest[0]?.kind === 'ident' && rest[0].name === mwName)) return undefined;
      middleware = true;
    }
    inner = true;
  } else if (receiverField(context, router) !== candidate.routerField) return undefined;
  for (const [field, value] of fields) {
    if (field === candidate.routerField || receiverField(context, value) === field) continue;
    const form = candidate.stringFields.has(field) && !inner ? pathForm(context, value) : undefined;
    if (form !== undefined && form.param === pathIndex && form.join?.field === field && prefixField === undefined) {
      join = form.join.separator;
      prefixField = field;
      continue;
    }
    if (mwName !== undefined && isAppendOf(context, value, field, mwName) && middlewareField === undefined) {
      middleware = true;
      middlewareField = field;
      continue;
    }
    return undefined;
  }
  if (!inner && join === undefined) return undefined;
  return {
    method: { kind: 'child', path: pathIndex, inner, ...(join === undefined ? {} : { join }), ...(middleware && mwIndex >= 0 ? { middleware: mwIndex } : {}) },
    ...(prefixField === undefined ? {} : { prefixField }),
    ...(middlewareField === undefined ? {} : { middlewareField }),
  };
}

/** The fields a `&T{...}` / `T{...}` literal sets, by name (positional elements follow the struct's field order). */
export function compositeFields(expr: GoExpr | undefined, struct: GoStructModel): ReadonlyMap<string, GoExpr> | undefined {
  const literal = expr?.kind === 'unary' && expr.operator === '&' ? expr.operand : expr;
  if (literal?.kind !== 'composite' || baseTypeName(literal.type).split('.').pop() !== struct.name) return undefined;
  const keyed = literal.elements.every((element) => element.key !== undefined);
  const positional = literal.elements.every((element) => element.key === undefined);
  if (!keyed && !positional) return undefined;
  if (positional && literal.elements.length > 0 && literal.elements.length !== struct.fields.length) return undefined;
  const fields = new Map<string, GoExpr>();
  literal.elements.forEach((element, index) => {
    const name = element.key ?? struct.fields[index]?.name;
    if (name !== undefined) fields.set(name, element.value);
  });
  return fields;
}
