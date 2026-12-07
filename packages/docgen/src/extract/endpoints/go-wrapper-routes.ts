import { TITLE_VERBS, VERBS } from './go-frameworks.js';
import type { GoFramework } from './go-frameworks.js';
import type { GoExpr, GoStmt } from './go-syntax.js';
import { directCalls, methodSource, paramIndex, pathForm, receiverField, sourcesOf } from './go-wrapper-forms.js';
import type { MethodContext, MethodSource, PathForm } from './go-wrapper-forms.js';
import type { Candidate, RegistrationProof, WrapperHandlers, WrapperPath } from './go-wrapper-types.js';
import type { Located } from './go-routes.js';

/**
 * Proof of a wrapper type's route and mount methods: a method registers on
 * the router it holds (`r.mux.Get(p, h)`, `r.mux.With(mw...).Method(m, p, h)`,
 * `r.mux.Mount(p, sub.mux)`) or forwards to another proven method of the
 * type, with its path parameter passed through, and every registration in
 * the method agrees.
 */

type CallExpr = Extract<GoExpr, { kind: 'call' }>;

/** One registration found in a method body, before the method as a whole is judged. */
interface Registration {
  readonly kind: 'route' | 'mount';
  readonly path: PathForm;
  readonly method?: MethodSource;
  readonly handlers?: WrapperHandlers;
  readonly sub?: number;
  readonly reads: ReadonlySet<string>;
  readonly forwardsTo?: string;
}

/** Methods `func (r *T) m(p string) string` whose every return is a path form of `p` (`r.prefix + p`, normalised). */
export function proveJoiners(candidate: Candidate, contextOf: (item: Located, joiners: ReadonlyMap<string, PathForm>) => MethodContext): ReadonlyMap<string, PathForm> {
  const joiners = new Map<string, PathForm>();
  for (let round = 0; round < 3; round += 1) {
    for (const item of candidate.methods) {
      const fn = item.fn;
      if (joiners.has(fn.name) || fn.params.length !== 1 || fn.params[0]?.type !== 'string' || fn.results.length !== 1 || fn.results[0] !== 'string') continue;
      const context = contextOf(item, joiners);
      const returns = fn.body.filter((stmt): stmt is Extract<GoStmt, { kind: 'return' }> => stmt.kind === 'return');
      const forms = returns.map((stmt) => (stmt.values[0] === undefined ? undefined : pathForm(context, stmt.values[0])));
      const first = forms[0];
      if (first === undefined || first.param !== 0) continue;
      if (forms.every((form) => form !== undefined && form.param === 0 && form.join?.field === first.join?.field && form.join?.separator === first.join?.separator)) {
        joiners.set(fn.name, first);
      }
    }
  }
  return joiners;
}

/** `recv.field` or `recv.field.With(a...)...`: the router field a chain starts at, with the `With` arguments. */
export function routerChain(context: MethodContext, expr: GoExpr, routerField: string): { withArgs: GoExpr[] } | undefined {
  if (receiverField(context, expr) === routerField) return { withArgs: [] };
  if (expr.kind === 'call' && expr.callee.kind === 'selector' && expr.callee.field === 'With') {
    const inner = routerChain(context, expr.callee.operand, routerField);
    return inner === undefined ? undefined : { withArgs: [...inner.withArgs, ...expr.args] };
  }
  return undefined;
}

/**
 * Prove a method registers routes (or mounts). Returns 'none' when it does not
 * touch the router at all, a reason when it does but could not be proven, or
 * the proof.
 */
export function proveRegistration(
  candidate: Candidate,
  item: Located,
  context: MethodContext,
  proven: ReadonlyMap<string, RegistrationProof>,
): RegistrationProof | string | 'none' {
  const registrations: Registration[] = [];
  let touched = false;
  let failure: string | undefined;
  const ownMethods = new Set(candidate.methods.map((method) => method.fn.name));
  for (const call of directCalls(item.fn.body)) {
    if (call.callee.kind !== 'selector') continue;
    const name = call.callee.field;
    const chain = routerChain(context, call.callee.operand, candidate.routerField);
    if (chain !== undefined) {
      if (name === 'With') continue;
      const found = innerRegistration(context, candidate, call, name, chain.withArgs);
      if (found === 'ignore') continue;
      touched = true;
      if (typeof found === 'string') failure ??= found;
      else registrations.push(found);
      continue;
    }
    const onReceiver = call.callee.operand.kind === 'ident' && call.callee.operand.name === context.receiver && context.receiver !== '';
    if (!onReceiver || !ownMethods.has(name)) continue;
    const target = proven.get(name);
    if (target === undefined) {
      if (touchesRouter(candidate, name)) {
        touched = true;
        failure ??= `it calls ${name}, which is not proven to register routes`;
      }
      continue;
    }
    touched = true;
    const forwarded = forwardRegistration(context, call, name, target);
    if (typeof forwarded === 'string') failure ??= forwarded;
    else registrations.push(forwarded);
  }
  if (!touched) return 'none';
  if (failure !== undefined) return failure;
  return combine(registrations);
}

/** Does the named method of the type call its router directly? */
function touchesRouter(candidate: Candidate, name: string): boolean {
  return candidate.methods.some((method) => {
    if (method.fn.name !== name) return false;
    const receiver = method.fn.receiverName ?? '';
    return directCalls(method.fn.body).some(
      (call) => call.callee.kind === 'selector' && receiver !== '' && chainsFrom(call.callee.operand, receiver, candidate.routerField),
    );
  });
}

function chainsFrom(expr: GoExpr, receiver: string, field: string): boolean {
  if (expr.kind === 'selector' && expr.field === field && expr.operand.kind === 'ident' && expr.operand.name === receiver) return true;
  return expr.kind === 'call' && expr.callee.kind === 'selector' && expr.callee.field === 'With' && chainsFrom(expr.callee.operand, receiver, field);
}

interface Shape {
  readonly kind: 'route' | 'mount' | 'use';
  readonly path: number;
  readonly method?: number;
  readonly fixed?: string;
}

/** The argument layout of an inner router's registration call, per framework. */
function registrationShape(framework: GoFramework, name: string, arity: number): Shape | undefined {
  if (name === 'Use') return { kind: 'use', path: -1 };
  if (VERBS.has(name) || TITLE_VERBS.has(name)) return { kind: 'route', path: 0, fixed: name.toUpperCase() };
  if (name === 'Any' || name === 'All') return { kind: 'route', path: 0, fixed: 'ALL' };
  if (name === 'Mount' && (framework === 'chi' || framework === 'fiber')) return { kind: 'mount', path: 0 };
  if ((name === 'Method' || name === 'MethodFunc') && framework === 'chi') return { kind: 'route', path: 1, method: 0 };
  if (name === 'Add' && (framework === 'echo' || framework === 'fiber') && arity >= 3) return { kind: 'route', path: 1, method: 0 };
  if (name === 'Handle' && arity >= 3 && (framework === 'gin' || framework === 'httprouter')) return { kind: 'route', path: 1, method: 0 };
  if ((name === 'Handle' || name === 'HandleFunc') && arity === 2 && (framework === 'chi' || framework === 'net/http')) return { kind: 'route', path: 0, fixed: 'ALL' };
  return undefined;
}

/** Names that register or structure routes on some router; on the inner router in an unknown form they fail the proof. */
const STRUCTURE_NAMES = /^(?:Group|Route|Match|Static\w*|Path|PathPrefix|NewRoute|Handle\w*|Method\w*|Mount|Add|Any|All)$/;

/** A call on the inner router: what it registers, 'ignore' when it registers nothing, or why it is not proven. */
function innerRegistration(context: MethodContext, candidate: Candidate, call: CallExpr, name: string, withArgs: readonly GoExpr[]): Registration | 'ignore' | string {
  const args = call.args;
  const shape = registrationShape(candidate.framework, name, args.length);
  if (shape === undefined) return STRUCTURE_NAMES.test(name) ? `it calls ${name} on the router in a form docgen does not follow` : 'ignore';
  if (shape.kind === 'use') return 'ignore';
  const pathArg = args[shape.path];
  const path = pathArg === undefined ? undefined : pathForm(context, pathArg);
  if (path === undefined) return `the path it passes to ${name} is not its path parameter`;
  const sources = sourcesOf(context, [...args.filter((_, index) => index !== shape.path && index !== shape.method), ...withArgs]);
  if (shape.kind === 'mount') {
    const subArg = args[1];
    const sub = subArg?.kind === 'selector' && subArg.field === candidate.routerField && subArg.operand.kind === 'ident' ? paramIndex(context, subArg.operand.name) : -1;
    if (sub < 0) return `it mounts something other than a parameter's ${candidate.routerField}`;
    return { kind: 'mount', path, sub, reads: sources.fields };
  }
  const methodArg = shape.method === undefined ? undefined : args[shape.method];
  const method: MethodSource | undefined =
    shape.method === undefined ? { kind: 'fixed', method: shape.fixed ?? 'ALL' } : methodArg === undefined ? undefined : methodSource(context, methodArg);
  if (method === undefined) return `the HTTP method it passes to ${name} is not a constant or a parameter`;
  return { kind: 'route', path, method, handlers: handlersOf(context, sources.names, path.param), reads: sources.fields };
}

/**
 * Which parameters reach the registration as handlers: the variadic one
 * (`h ...any`) and/or a single handler parameter. The path parameter, string
 * parameters and a `func()` group body are not handlers.
 */
function handlersOf(context: MethodContext, names: ReadonlySet<string>, pathParam: number): WrapperHandlers {
  let rest: number | undefined;
  let handler: number | undefined;
  context.params.forEach((param, index) => {
    if (index === pathParam || !names.has(param.name) || param.type === 'string') return;
    if (param.variadic) rest = index;
    else if (handler === undefined && param.type !== 'func()') handler = index;
  });
  return { ...(rest === undefined ? {} : { rest }), ...(handler === undefined ? {} : { handler }) };
}

/** A call of another proven method of the type, its arguments mapped onto this method's parameters. */
function forwardRegistration(context: MethodContext, call: CallExpr, name: string, target: RegistrationProof): Registration | string {
  const method = target.method;
  const pathArg = call.args[method.path.param];
  const inner = pathArg === undefined ? undefined : pathForm(context, pathArg);
  if (inner === undefined) return 'the path it forwards is not its path parameter';
  if (inner.join !== undefined && method.path.join !== undefined) return 'it adds the group prefix twice';
  const join = inner.join ?? (method.path.join === undefined || target.joinField === undefined ? undefined : { field: target.joinField, separator: method.path.join });
  const path: PathForm = { param: inner.param, ...(join === undefined ? {} : { join }) };
  if (method.kind === 'mount') {
    const subArg = call.args[method.sub];
    const sub = subArg?.kind === 'ident' ? paramIndex(context, subArg.name) : -1;
    if (sub < 0) return 'the router it forwards is not a parameter';
    return { kind: 'mount', path, sub, reads: new Set(), forwardsTo: name };
  }
  let source: MethodSource | undefined = method.method;
  if (method.method.kind === 'param') {
    const methodArg = call.args[method.method.param];
    const given = methodArg === undefined ? undefined : methodSource(context, methodArg);
    const separator = method.method.separator;
    source = given === undefined ? undefined : given.kind === 'fixed' ? given : { ...given, ...(separator === undefined ? {} : { separator }) };
  }
  if (source === undefined) return 'the HTTP method it forwards is not a constant or a parameter';
  const handlers: { rest?: number; handler?: number } = {};
  if (method.handlers.rest !== undefined) {
    // `r.Methods("GET", p, h...)`: this method's variadic, spread into the target's.
    const arg = call.args[method.handlers.rest];
    const index = arg?.kind === 'ident' && call.spread && call.args.length - 1 === method.handlers.rest ? paramIndex(context, arg.name) : -1;
    if (index >= 0 && context.params[index]?.variadic === true) handlers.rest = index;
  }
  if (method.handlers.handler !== undefined) {
    const arg = call.args[method.handlers.handler];
    const index = arg?.kind === 'ident' ? paramIndex(context, arg.name) : -1;
    if (index >= 0) handlers.handler = index;
  }
  return { kind: 'route', path, method: source, handlers, reads: new Set(), forwardsTo: name };
}

/** All registrations of a method must agree; the method is then one route or mount method. */
function combine(registrations: readonly Registration[]): RegistrationProof | string {
  const first = registrations[0];
  if (first === undefined) return 'it touches the router without registering a route';
  const shapeOf = (path: PathForm): string => `${path.param}:${path.join?.separator ?? '-'}`;
  if (!registrations.every((item) => item.kind === first.kind && shapeOf(item.path) === shapeOf(first.path))) return 'it registers in more than one way';
  const joinFields = new Set(registrations.map((item) => item.path.join?.field).filter((field): field is string => field !== undefined));
  if (joinFields.size > 1) return 'it joins its path to more than one field';
  const joinField = [...joinFields][0];
  const path: WrapperPath = { param: first.path.param, ...(first.path.join === undefined ? {} : { join: first.path.join.separator }) };
  const reads = new Set(registrations.flatMap((item) => [...item.reads]));
  const forwardsTo = [...new Set(registrations.map((item) => item.forwardsTo).filter((name): name is string => name !== undefined))];
  const base = { ...(joinField === undefined ? {} : { joinField }), reads, forwardsTo };
  if (first.kind === 'mount') {
    if (!registrations.every((item) => item.sub === first.sub)) return 'it mounts more than one router';
    return { ...base, method: { kind: 'mount', path, sub: first.sub ?? 0, middleware: false } };
  }
  const method = mergeMethods(registrations.map((item) => item.method).filter((item): item is MethodSource => item !== undefined));
  if (method === undefined) return 'it registers more than one HTTP method source';
  const handlerKey = (item: WrapperHandlers | undefined): string => `${item?.rest ?? '-'}:${item?.handler ?? '-'}`;
  if (!registrations.every((item) => handlerKey(item.handlers) === handlerKey(first.handlers))) return 'its handlers reach the router in more than one way';
  return { ...base, method: { kind: 'route', path, method, handlers: first.handlers ?? {}, middleware: false } };
}

/**
 * `Method(methods, ...)` beside `Method(strings.TrimSpace(m), ...)` for each `m`
 * of `strings.SplitSeq(methods, ",")`: one source, split on ",". A value
 * without the separator is the same either way; with it, the unsplit call
 * would register a method no router accepts, so the split reading is the one
 * a running server can have.
 */
function mergeMethods(sources: readonly MethodSource[]): MethodSource | undefined {
  const first = sources[0];
  if (first === undefined) return undefined;
  if (first.kind === 'fixed') return sources.every((item) => item.kind === 'fixed' && item.method === first.method) ? first : undefined;
  if (!sources.every((item) => item.kind === 'param' && item.param === first.param)) return undefined;
  const separators = new Set(sources.map((item) => (item.kind === 'param' ? item.separator : undefined)).filter((item): item is string => item !== undefined));
  if (separators.size > 1) return undefined;
  const separator = [...separators][0];
  return { kind: 'param', param: first.param, ...(separator === undefined ? {} : { separator }) };
}
