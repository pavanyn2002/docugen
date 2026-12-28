import { frameworkSpec, REGISTRATION_NAMES } from './go-frameworks.js';
import { baseTypeName, dottedName } from './go-syntax.js';
import type { GoExpr, GoFunctionModel, GoParam, GoStmt } from './go-syntax.js';
import { auditCall } from './go-audit.js';
import { builderCall, routerCall } from './go-register.js';
import { auditDispatch, compiledPattern, dispatchCall, dispatchEscapes, dispatchNotFollowed } from './go-dispatch-calls.js';
import { comboCall } from './go-wrapper-calls.js';
import { typeKey } from './go-wrapper-types.js';
import { calleeTouchingShared, fnKey, MAX_DEPTH, MAX_EVALUATIONS, sharedKey } from './go-routes.js';
import type { Env, Frame, FuncValue, GoFileAnalysis, Located, RouteGraph, RouterState, Value } from './go-routes.js';

/**
 * Walks Go function bodies in source order, tracking which names hold a
 * router, and follows routers into the functions they are passed to.
 *
 * Every expression is evaluated exactly once, inner before outer, so in
 * `r.Group("/a").GET("/b", h)` the group exists before the route is
 * registered on it, and in `register(r.Group("/a"))` the group is what the
 * callee's parameter is bound to.
 */

export type CallExpr = Extract<GoExpr, { kind: 'call' }>;
export type FuncExpr = Extract<GoExpr, { kind: 'func' }>;

export type AnyValue = Value;

let funcIds = 0;

/** Struct fields and package variables that hold routers, found before any function is evaluated. */
export function prescanSharedRouters(graph: RouteGraph): void {
  for (const analysis of graph.analyses) {
    // A struct field typed as a router is a router, wherever it is filled in.
    for (const struct of analysis.model.structs) {
      for (const item of struct.fields) {
        const framework = graph.routerTypeFramework(analysis, item.type);
        if (framework === undefined) continue;
        if (item.embedded) {
          const key = sharedKey(analysis.dir, `.${item.name}`);
          graph.embeddedRouters.set(key, { struct: struct.name, source: { file: analysis.file, line: item.line } });
          graph.shared.set(key, embeddedRouter(graph, key, graph.freshRouter(framework, false, true, graph.wrapperOfType(analysis, item.type))));
          continue;
        }
        const state = graph.routerOfType(analysis, item.type, false) as RouterState;
        state.shared = true;
        state.root.untraced = {
          kind: 'go-route-group-unresolved',
          message:
            `Routes are registered on the router held in the field '${item.name}', which docgen could not trace back to ` +
            'an engine, so their prefix and middleware are unknown.',
          source: { file: analysis.file, line: item.line },
        };
        graph.shared.set(sharedKey(analysis.dir, `.${item.name}`), state);
      }
    }
    // `var APIv1 *gin.RouterGroup`: a package variable declared with only a
    // type, filled in by an assignment in another function and read by a
    // third. PhotoPrism builds its whole REST API this way — `APIv1 =
    // router.Group(...)` in start.go, `api.GetAlbums(APIv1)` in routes.go.
    // Untraced until an evaluated `APIv1 = ...` replaces it.
    for (const item of analysis.model.packageVars) {
      if (item.value !== undefined) {
        const framework = constructorFramework(graph, analysis, item.value);
        if (framework !== undefined) {
          const state = graph.freshRouter(framework, true, true);
          state.shared = true;
          graph.shared.set(sharedKey(analysis.dir, item.name), state);
        }
        continue;
      }
      if (item.type === undefined) continue;
      const state = graph.routerOfType(analysis, item.type, false);
      if (state === undefined) continue;
      state.shared = true;
      state.root.untraced = {
        kind: 'go-route-group-unresolved',
        message:
          `Routes are registered on the router held in the package variable '${item.name}', which docgen could not trace ` +
          'back to an engine, so their prefix and middleware are unknown.',
        source: { file: analysis.file, line: item.line },
      };
      graph.shared.set(sharedKey(analysis.dir, item.name), state);
    }
    // `s.router = gin.New()` and `&Server{router: gin.New()}` anywhere: a
    // field that methods of the struct read.
    for (const fn of analysis.model.functions) {
      visitStatements(fn.body, (stmt) => {
        if (stmt.kind !== 'assign') return;
        stmt.targets.forEach((target, index) => {
          const value = stmt.values[index];
          if (target.kind !== 'selector' || value === undefined) return;
          const framework = constructorFramework(graph, analysis, value);
          if (framework !== undefined) setSharedConstructed(graph, analysis, `.${target.field}`, framework);
        });
      }, (expr) => {
        if (expr.kind !== 'composite') return;
        for (const element of expr.elements) {
          if (element.key === undefined) continue;
          const framework = constructorFramework(graph, analysis, element.value);
          if (framework !== undefined) setSharedConstructed(graph, analysis, `.${element.key}`, framework);
        }
      });
    }
  }
}

function setSharedConstructed(graph: RouteGraph, analysis: GoFileAnalysis, name: string, framework: RouterState['framework']): void {
  const key = sharedKey(analysis.dir, name);
  const state = embeddedRouter(graph, key, graph.freshRouter(framework, true, true));
  state.shared = true;
  graph.shared.set(key, state);
}

/**
 * A router stored in an embedded field (`Handler{Router: mux.NewRouter()}`)
 * makes the struct itself an `http.Handler`, served wherever the struct is
 * passed: often a `ServeHTTP` that switches on the path at run time, as in
 * Portainer. docgen cannot see that prefix, so a fresh root stored there is
 * marked unresolved with a gap instead of claiming its routes sit at `/`.
 * Any other value (not embedded, or already mounted) is returned unchanged.
 */
export function embeddedRouter(graph: RouteGraph, key: string, state: RouterState): RouterState {
  const embedded = graph.embeddedRouters.get(key);
  const root = graph.find(state.root);
  if (embedded === undefined || !state.isRoot || root.mounts.length > 0) return state;
  root.untraced ??= {
    kind: 'go-route-group-unresolved',
    message:
      `Routes are registered on the router embedded in ${embedded.struct}, which serves them wherever the struct is ` +
      'used as a handler; docgen could not see where that is, so they are documented without a mount prefix.',
    source: embedded.source,
  };
  return { ...state, resolved: false };
}

/** `gin.New()`, `chi.NewRouter()`, ...: the framework whose constructor this call is. */
export function constructorFramework(graph: RouteGraph, analysis: GoFileAnalysis, expr: GoExpr): RouterState['framework'] | undefined {
  const value = expr.kind === 'unary' ? expr.operand : expr;
  if (value.kind !== 'call' || value.callee.kind !== 'selector' || value.callee.operand.kind !== 'ident') return undefined;
  const framework = graph.frameworkOfAlias(analysis, value.callee.operand.name);
  return framework !== undefined && frameworkSpec(framework).constructors.includes(value.callee.field) ? framework : undefined;
}

/** Visit statements and every expression in them, including function literal bodies. */
export function visitStatements(stmts: readonly GoStmt[], onStmt: (stmt: GoStmt) => void, onExpr: (expr: GoExpr) => void): void {
  const expr = (item: GoExpr): void => {
    onExpr(item);
    switch (item.kind) {
      case 'call':
        expr(item.callee);
        item.args.forEach(expr);
        return;
      case 'selector':
        expr(item.operand);
        return;
      case 'func':
        visitStatements(item.body, onStmt, onExpr);
        return;
      case 'binary':
        expr(item.left);
        expr(item.right);
        return;
      case 'unary':
        expr(item.operand);
        return;
      case 'composite':
        for (const element of item.elements) expr(element.value);
        return;
      case 'other':
        item.parts.forEach(expr);
        return;
      default:
        return;
    }
  };
  for (const stmt of stmts) {
    onStmt(stmt);
    if (stmt.kind === 'expr') expr(stmt.expr);
    else if (stmt.kind === 'assign') {
      stmt.targets.forEach(expr);
      stmt.values.forEach(expr);
    } else stmt.values.forEach(expr);
  }
}

const singleAssignedCache = new WeakMap<GoFunctionModel, ReadonlySet<string>>();

/** Locals assigned exactly once anywhere in the function, closures included. */
function singleAssignedOf(fn: GoFunctionModel): ReadonlySet<string> {
  let found = singleAssignedCache.get(fn);
  if (found !== undefined) return found;
  const counts = new Map<string, number>();
  // An unrolled loop repeats its statements: one written assignment counts once.
  const written = new Set<string>();
  const count = (name: string, line: number): void => {
    const site = `${line} ${name}`;
    if (!written.has(site)) counts.set(name, (counts.get(name) ?? 0) + 1);
    written.add(site);
  };
  visitStatements(
    fn.body,
    (stmt) => {
      if (stmt.kind === 'assign') for (const target of stmt.targets) if (target.kind === 'ident') count(target.name, stmt.line);
      if (stmt.kind === 'var') for (const name of stmt.names) count(name, stmt.line);
    },
    () => undefined,
  );
  for (const param of fn.params) count(param.name, -1);
  found = new Set([...counts].filter(([, value]) => value === 1).map(([name]) => name));
  singleAssignedCache.set(fn, found);
  return found;
}

export interface EvaluationContext {
  readonly entry: string;
  readonly depth: number;
  readonly stack: ReadonlySet<string>;
}

/** Evaluate one function with some names already bound. Returns the router it returns, if any. */
export function evaluateFunction(graph: RouteGraph, item: Located, env: Env, context: EvaluationContext): AnyValue | undefined {
  graph.evaluations += 1;
  if (graph.evaluations > MAX_EVALUATIONS) {
    if (!graph.limitReported) {
      graph.limitReported = true;
      graph.gap(
        'go-route-evaluation-limit',
        `Route registration in this repository fans out through more than ${MAX_EVALUATIONS} function calls, so ` +
          'evaluation stopped here and some routes may be missing.',
        item.analysis.file,
        item.fn.line,
      );
    }
    return undefined;
  }
  graph.evaluated.add(fnKey(item));
  const frame: Frame = {
    analysis: item.analysis,
    owner: item,
    entry: context.entry,
    depth: context.depth,
    stack: context.stack,
    env,
    locals: new Set(),
    singleAssigned: singleAssignedOf(item.fn),
    deferred: [],
  };
  const receiver: GoParam[] =
    item.fn.receiverName === undefined ? [] : [{ name: item.fn.receiverName, type: item.fn.receiverType ?? '', variadic: false }];
  declareParams(graph, frame, [...receiver, ...item.fn.params]);
  evaluateStatements(graph, frame, item.fn.body);
  // A deferred literal nothing visibly called still declares its routes, read where it was written.
  for (const fn of frame.deferred ?? []) if (!fn.invoked) invoke(graph, frame, fn, []);

  // `return r`: whoever calls this function gets the router built here.
  const returned = frame.returned;
  if (returned?.kind === 'router') {
    const placeholderRoot = graph.resultRootOf(item);
    const placeholder = graph.find(placeholderRoot);
    const actual = graph.find(returned.root);
    if (placeholder !== actual && placeholderRoot.alias === undefined) {
      actual.mounts.push(...placeholder.mounts);
      actual.orderFree.push(...placeholder.orderFree);
      placeholder.mounts = [];
      placeholder.orderFree = [];
      placeholder.alias = actual;
    }
  }
  return returned;
}

function declareParams(graph: RouteGraph, frame: Frame, params: readonly GoParam[]): void {
  for (const param of params) {
    if (param.name === '' || param.name === '_') continue;
    frame.locals.add(param.name);
    if (frame.env.has(param.name)) continue;
    if (graph.routerTypeFramework(frame.analysis, param.type) !== undefined) continue;
    frame.env.set(param.name, { kind: 'typed', type: graph.typeRef(frame.analysis, param.variadic ? `[]${param.type}` : param.type) });
  }
}

export function evaluateStatements(graph: RouteGraph, frame: Frame, stmts: readonly GoStmt[]): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'expr':
        evaluateExpression(graph, frame, stmt.expr);
        break;
      case 'return': {
        const values = stmt.values.map((value) => evaluateExpression(graph, frame, value));
        const first = values[0];
        if (frame.returned === undefined && (first?.kind === 'router' || first?.kind === 'route')) frame.returned = first as Value;
        break;
      }
      case 'var': {
        const values = stmt.values.map((value) => evaluateExpression(graph, frame, value));
        stmt.names.forEach((name, index) => {
          frame.locals.add(name);
          const valueExpr = stmt.values[index];
          let value = values[index];
          if (value === undefined && valueExpr === undefined && stmt.type !== undefined) {
            value = graph.routerTypeFramework(frame.analysis, stmt.type) === undefined ? { kind: 'typed', type: graph.typeRef(frame.analysis, stmt.type) } : undefined;
          }
          value ??= valueExpr === undefined ? undefined : localString(graph, frame, name, valueExpr);
          bindLocal(frame, name, value);
        });
        break;
      }
      case 'assign':
        assign(graph, frame, stmt);
        break;
    }
  }
}

/** A string local assigned once from a constant expression: `prefix := "/api"`. */
function localString(graph: RouteGraph, frame: Frame, name: string, valueExpr: GoExpr): AnyValue | undefined {
  if (!frame.singleAssigned.has(name)) return undefined;
  const resolved = graph.constants.evaluate(valueExpr, graph.scope(frame.analysis), { helpers: false, local: (local) => localStringValue(frame, local) });
  return resolved === undefined ? undefined : { kind: 'string', value: resolved.value };
}

export function localStringValue(frame: Frame, name: string): string | undefined {
  const value = frame.env.get(name);
  return value?.kind === 'string' && frame.singleAssigned.has(name) ? value.value : undefined;
}

function bindLocal(frame: Frame, name: string, value: AnyValue | undefined): void {
  if (name === '_') return;
  if (value === undefined) frame.env.delete(name);
  else frame.env.set(name, value as Value);
}

function assign(graph: RouteGraph, frame: Frame, stmt: Extract<GoStmt, { kind: 'assign' }>): void {
  const values = stmt.values.map((value, index) => deferredLiteral(frame, stmt.targets[index], value) ?? evaluateExpression(graph, frame, value));
  stmt.targets.forEach((target, index) => {
    const valueExpr = stmt.values.length === stmt.targets.length ? stmt.values[index] : undefined;
    let value = stmt.values.length === stmt.targets.length ? values[index] : index === 0 ? values[0] : undefined;
    if (target.kind === 'ident') {
      if (stmt.operator === ':=') frame.locals.add(target.name);
      if (stmt.operator !== ':=' && stmt.operator !== '=') {
        frame.env.delete(target.name);
        return;
      }
      if (value === undefined && valueExpr !== undefined) value = localString(graph, frame, target.name, valueExpr);
      // `APIv1 = router.Group("/api/v1")`: a plain `=` to a package variable,
      // not shadowed by a local or a parameter, fills it for every reader.
      const key = sharedKey(frame.analysis.dir, target.name);
      if (stmt.operator === '=' && !frame.locals.has(target.name) && value?.kind === 'router' && graph.shared.has(key)) {
        value.shared = true;
        graph.shared.set(key, value);
      }
      bindLocal(frame, target.name, value);
      return;
    }
    const dotted = dottedName(target);
    if (dotted === undefined || target.kind !== 'selector') return;
    if (value?.kind === 'router') value = embeddedRouter(graph, sharedKey(frame.analysis.dir, `.${target.field}`), value);
    if (value === undefined) frame.env.delete(dotted);
    else frame.env.set(dotted, value as Value);
    // `s.api = s.router.Group("/api")`: other methods read the field too.
    if (value?.kind === 'router') {
      value.shared = true;
      graph.shared.set(sharedKey(frame.analysis.dir, `.${target.field}`), value);
    }
  });
}

const argumentNamesCache = new WeakMap<GoFunctionModel, ReadonlySet<string>>();

/** Names passed as a call argument anywhere in the function, closures included. */
function argumentNames(fn: GoFunctionModel): ReadonlySet<string> {
  let found = argumentNamesCache.get(fn);
  if (found !== undefined) return found;
  const names = new Set<string>();
  visitStatements(fn.body, () => undefined, (expr) => {
    if (expr.kind === 'call') for (const arg of expr.args) if (arg.kind === 'ident') names.add(arg.name);
  });
  found = names;
  argumentNamesCache.set(fn, found);
  return found;
}

/**
 * `f := func() {...}` where `f` is later passed as an argument: kept as a
 * deferred value instead of being walked here, so a wrapper's prefix-stack
 * group it is handed to (`m.Group("/actions", f)`) runs it under its prefix.
 */
function deferredLiteral(frame: Frame, target: GoExpr | undefined, value: GoExpr): FuncValue | undefined {
  if (value.kind !== 'func' || value.params.length > 0 || target?.kind !== 'ident' || frame.deferred === undefined) return undefined;
  if (!argumentNames(frame.owner.fn).has(target.name)) return undefined;
  funcIds += 1;
  const fn: FuncValue = { kind: 'func', id: funcIds, literal: value, closure: frame, walked: false, invoked: false, deferred: true };
  frame.deferred.push(fn);
  return fn;
}

/** Is this identifier an import alias here, not shadowed by a local? */
export function isPackageAlias(graph: RouteGraph, frame: Frame, name: string): boolean {
  return !frame.locals.has(name) && !frame.env.has(name) && graph.aliases(frame.analysis).has(name);
}

function lookupName(graph: RouteGraph, frame: Frame, name: string): AnyValue | undefined {
  const local = frame.env.get(name);
  if (local !== undefined) return local;
  if (frame.locals.has(name)) return undefined;
  const shared = graph.shared.get(sharedKey(frame.analysis.dir, name));
  if (shared !== undefined) return shared;
  // A named function used as a value: `r.Route("/x", users.Routes)` resolves elsewhere; a bare one here.
  const targets = graph.functionsNamed(frame.analysis.dir, name);
  return targets.length === 1 ? funcValue(graph, targets[0] as Located) : undefined;
}

function funcValue(graph: RouteGraph, target: Located): FuncValue {
  funcIds += 1;
  const takesRouter = target.fn.params.some((param) => graph.carriesRouter(target.analysis, param.type) || graph.isDispatchType(target.analysis, param.type));
  return { kind: 'func', id: funcIds, target, walked: !takesRouter, invoked: false };
}

/** The value a selector chain names: a local `s.router`, a struct field, or another package's variable. */
function lookupSelector(graph: RouteGraph, frame: Frame, expr: Extract<GoExpr, { kind: 'selector' }>): AnyValue | undefined {
  const dotted = dottedName(expr);
  if (dotted === undefined) return undefined;
  const local = frame.env.get(dotted);
  if (local !== undefined) return local;
  if (expr.operand.kind === 'ident' && isPackageAlias(graph, frame, expr.operand.name)) {
    const dir = graph.dirOfAlias(frame.analysis, expr.operand.name);
    if (dir === undefined) return undefined;
    const shared = graph.shared.get(sharedKey(dir, expr.field));
    if (shared !== undefined) return shared;
    const targets = graph.functionsNamed(dir, expr.field);
    return targets.length === 1 ? funcValue(graph, targets[0] as Located) : undefined;
  }
  const operand = expr.operand.kind === 'ident' ? frame.env.get(expr.operand.name) : undefined;
  if (operand?.kind === 'typed' && operand.type.dir !== undefined) {
    const shared = graph.shared.get(sharedKey(operand.type.dir, `.${expr.field}`));
    if (shared !== undefined) return shared;
    // A method value: `h.List` on a typed receiver.
    const methods = graph.methodsNamed(frame.analysis.dir, expr.field, operand.type);
    if (methods.length === 1) return funcValue(graph, methods[0] as Located);
    const struct = graph.struct(operand.type.dir, operand.type.name);
    const declared = struct?.struct.fields.find((item) => item.name === expr.field);
    const owner = struct === undefined ? undefined : graph.analyses.find((item) => item.file === struct.file);
    if (declared !== undefined && owner !== undefined && graph.routerTypeFramework(owner, declared.type) === undefined) {
      return { kind: 'typed', type: graph.typeRef(owner, declared.type) };
    }
  }
  return graph.shared.get(sharedKey(frame.analysis.dir, `.${expr.field}`));
}

export function evaluateExpression(graph: RouteGraph, frame: Frame, expr: GoExpr): AnyValue | undefined {
  switch (expr.kind) {
    case 'ident':
      return lookupName(graph, frame, expr.name);
    case 'selector': {
      if (expr.operand.kind !== 'ident' && expr.operand.kind !== 'selector') evaluateExpression(graph, frame, expr.operand);
      return lookupSelector(graph, frame, expr);
    }
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'call':
      return evaluateCall(graph, frame, expr);
    case 'func':
      return literalValue(graph, frame, expr);
    case 'binary':
      evaluateExpression(graph, frame, expr.left);
      evaluateExpression(graph, frame, expr.right);
      return undefined;
    case 'unary': {
      const value = evaluateExpression(graph, frame, expr.operand);
      return expr.operator === '&' || expr.operator === '*' ? value : undefined;
    }
    case 'composite':
      return evaluateComposite(graph, frame, expr);
    case 'other':
      for (const part of expr.parts) evaluateExpression(graph, frame, part);
      return undefined;
  }
}

/**
 * A function literal where it is written. One whose parameters include a
 * router is kept as a value: whoever it is handed to binds the router. Any
 * other is walked here, in the enclosing environment, as straight-line code.
 */
function literalValue(graph: RouteGraph, frame: Frame, expr: FuncExpr): FuncValue {
  funcIds += 1;
  const takesRouter = expr.params.some((param) => graph.routerTypeFramework(frame.analysis, param.type) !== undefined || graph.isDispatchType(frame.analysis, param.type));
  if (!takesRouter) evaluateLiteral(graph, frame, expr, new Map());
  return { kind: 'func', id: funcIds, literal: expr, closure: frame, walked: !takesRouter, invoked: false };
}

/** Walk a function literal's body with some parameters bound. Returns what it returns. */
export function evaluateLiteral(graph: RouteGraph, frame: Frame, expr: FuncExpr, bindings: ReadonlyMap<string, AnyValue>): AnyValue | undefined {
  const env: Env = new Map(frame.env);
  for (const [name, value] of bindings) env.set(name, value as Value);
  const child: Frame = { ...frame, env, locals: new Set(frame.locals), returned: undefined };
  declareParams(graph, child, expr.params);
  evaluateStatements(graph, child, expr.body);
  return child.returned;
}

function evaluateComposite(graph: RouteGraph, frame: Frame, expr: Extract<GoExpr, { kind: 'composite' }>): AnyValue | undefined {
  for (const element of expr.elements) {
    const value = evaluateExpression(graph, frame, element.value);
    // `Server{router: r}`: a router field filled from a local.
    if (element.key === undefined || value?.kind !== 'router') continue;
    const key = sharedKey(frame.analysis.dir, `.${element.key}`);
    if (!graph.shared.has(key)) continue;
    const stored = embeddedRouter(graph, key, value);
    stored.shared = true;
    graph.shared.set(key, stored);
  }
  if (expr.type === '') return undefined;
  if (expr.type.startsWith('[]')) return { kind: 'slice', elements: expr.elements.map((element) => element.value) };
  return { kind: 'typed', type: graph.typeRef(frame.analysis, expr.type) };
}

export function evaluateArgs(graph: RouteGraph, frame: Frame, args: readonly GoExpr[]): (AnyValue | undefined)[] {
  return args.map((arg) => evaluateExpression(graph, frame, arg));
}

const BUILTINS: ReadonlySet<string> = new Set([
  'append', 'cap', 'clear', 'close', 'complex', 'copy', 'delete', 'imag', 'len', 'make', 'max', 'min', 'panic', 'print', 'println', 'real', 'recover',
]);

function evaluateCall(graph: RouteGraph, frame: Frame, call: CallExpr): AnyValue | undefined {
  const callee = call.callee;
  if (callee.kind === 'func') {
    evaluateArgs(graph, frame, call.args);
    evaluateLiteral(graph, frame, callee, new Map());
    return undefined;
  }
  if (callee.kind === 'selector') {
    const operand = callee.operand;
    if (operand.kind === 'ident' && isPackageAlias(graph, frame, operand.name)) return packageCall(graph, frame, call, operand.name, callee.field);
    const receiver = evaluateExpression(graph, frame, operand);
    const router = receiver?.kind === 'router' ? receiver : promotedRouter(graph, frame, operand, callee.field, receiver);
    if (router !== undefined) return routerCall(graph, frame, call, router, callee.field);
    if (receiver?.kind === 'route') return builderCall(graph, frame, call, receiver, callee.field);
    if (receiver?.kind === 'combo') return comboCall(graph, frame, call, receiver, callee.field);
    if (receiver?.kind === 'dispatch') return dispatchCall(graph, frame, call, receiver, callee.field);
    return methodCall(graph, frame, call, callee.field, receiver);
  }
  if (callee.kind === 'ident') return functionCall(graph, frame, call, callee.name);
  evaluateExpression(graph, frame, callee);
  evaluateArgs(graph, frame, call.args);
  return undefined;
}

/**
 * `h.Handle(...)` where `h` is a repository struct that embeds a router and
 * declares no method of that name: Go promotes the router's method, so the
 * call registers on the embedded router (`h.Router`).
 */
function promotedRouter(graph: RouteGraph, frame: Frame, operand: GoExpr, name: string, receiver: AnyValue | undefined): RouterState | undefined {
  if (receiver?.kind !== 'typed' || receiver.type.dir === undefined) return undefined;
  if (graph.methodsNamed(frame.analysis.dir, name, receiver.type).length > 0) return undefined;
  const declared = graph.struct(receiver.type.dir, receiver.type.name);
  const owner = declared === undefined ? undefined : graph.analyses.find((item) => item.file === declared.file);
  if (declared === undefined || owner === undefined) return undefined;
  const embedded = declared.struct.fields.filter((item) => item.embedded && graph.routerTypeFramework(owner, item.type) !== undefined);
  if (embedded.length !== 1) return undefined;
  const field = (embedded[0] as (typeof embedded)[number]).name;
  const dotted = dottedName(operand);
  const local = dotted === undefined ? undefined : frame.env.get(`${dotted}.${field}`);
  if (local?.kind === 'router') return local;
  return graph.shared.get(sharedKey(receiver.type.dir, `.${field}`));
}

/** `pkg.F(...)`: a framework constructor, the default mux, a function of this repository, or a library call. */
function packageCall(graph: RouteGraph, frame: Frame, call: CallExpr, alias: string, name: string): AnyValue | undefined {
  const framework = graph.frameworkOfAlias(frame.analysis, alias);
  if (framework !== undefined) {
    // `http.HandleFunc` registers on the default mux, which is a root router.
    if (framework === 'net/http' && (name === 'Handle' || name === 'HandleFunc')) return routerCall(graph, frame, call, graph.defaultMux(), name);
    const values = evaluateArgs(graph, frame, call.args);
    if (frameworkSpec(framework).constructors.includes(name)) return graph.freshRouter(framework, true, true);
    // `mux.Handle("/api/", http.StripPrefix("/api", api))` mounts another mux.
    const inner = values[1];
    if (framework === 'net/http' && name === 'StripPrefix' && call.args.length === 2 && inner?.kind === 'router') {
      return { kind: 'strip', prefix: call.args[0] as GoExpr, router: inner };
    }
    walkUninvoked(graph, frame, values, `${alias}.${name}`, call);
    return undefined;
  }
  const values = evaluateArgs(graph, frame, call.args);
  const dir = graph.dirOfAlias(frame.analysis, alias);
  if (dir !== undefined) return callRepositoryFunction(graph, frame, call, graph.functionsNamed(dir, name), `${alias}.${name}`, values, undefined);

  // A router handed to code outside the repository (a third-party
  // `pprof.Register(r)`) can gain routes docgen will never see. The standard
  // library registers none, so it is not worth a warning.
  if (values.some((value) => value?.kind === 'router')) {
    const importPath = graph.aliases(frame.analysis).get(alias) ?? '';
    if ((importPath.split('/')[0] ?? '').includes('.')) {
      graph.gap(
        'go-route-group-unresolved',
        `${alias}.${name}(...) is passed a router but is not defined in this repository, so any routes it registers are not documented.`,
        frame.analysis.file,
        call.line,
      );
    }
  }
  dispatchEscapes(graph, frame, call, `${alias}.${name}`, values);
  walkUninvoked(graph, frame, values, `${alias}.${name}`, call);
  return undefined;
}

function functionCall(graph: RouteGraph, frame: Frame, call: CallExpr, name: string): AnyValue | undefined {
  if (BUILTINS.has(name) && !frame.locals.has(name)) {
    evaluateArgs(graph, frame, call.args);
    return undefined;
  }
  if (name === 'new' && call.args.length === 1) return { kind: 'typed', type: graph.typeRef(frame.analysis, (call.args[0] as GoExpr).text) };
  const local = frame.env.get(name) as AnyValue | undefined;
  if (local?.kind === 'func') return invoke(graph, frame, local, evaluateArgs(graph, frame, call.args));
  const values = evaluateArgs(graph, frame, call.args);
  if (frame.locals.has(name)) return undefined;
  return callRepositoryFunction(graph, frame, call, graph.functionsNamed(frame.analysis.dir, name), name, values, undefined);
}

/** `x.M(...)` on something that is not a router: a method of the repository, perhaps, or a library call. */
function methodCall(graph: RouteGraph, frame: Frame, call: CallExpr, name: string, receiver: AnyValue | undefined): AnyValue | undefined {
  const values = evaluateArgs(graph, frame, call.args);
  if (REGISTRATION_NAMES.has(name)) auditCall(graph, frame, call, name, receiver);
  auditDispatch(graph, frame, call, name, receiver);
  const receiverType = receiver?.kind === 'typed' ? receiver.type : undefined;
  const targets = graph.methodsNamed(frame.analysis.dir, name, receiverType);
  const callee = call.callee as Extract<GoExpr, { kind: 'selector' }>;
  return callRepositoryFunction(graph, frame, call, targets, `${callee.operand.text}.${name}`, values, receiver);
}

/** Call a function value: bind the arguments to its parameters and evaluate its body. */
export function invoke(graph: RouteGraph, frame: Frame, fn: FuncValue, values: readonly (AnyValue | undefined)[]): AnyValue | undefined {
  if (fn.literal !== undefined && fn.closure !== undefined) {
    if (fn.walked) return undefined;
    const key = `literal:${fn.id}`;
    if (frame.stack.has(key) || frame.depth >= MAX_DEPTH) return undefined;
    fn.invoked = true;
    const bindings = new Map<string, AnyValue>();
    fn.literal.params.forEach((param, index) => {
      const value = values[index];
      if (value !== undefined && param.name !== '') bindings.set(param.name, value);
    });
    return evaluateLiteral(graph, { ...fn.closure, depth: frame.depth + 1, stack: new Set([...frame.stack, key]) }, fn.literal, bindings);
  }
  if (fn.target !== undefined) {
    fn.invoked = true;
    return follow(graph, frame, fn.target, values, undefined);
  }
  return undefined;
}

/**
 * A function literal that receives a router, handed to code that docgen did
 * not see call it: its routes exist, so they are read with an untraced router.
 */
function walkUninvoked(graph: RouteGraph, frame: Frame, values: readonly (AnyValue | undefined)[], label: string, call: CallExpr): void {
  for (const value of values) {
    if (value?.kind !== 'func' || value.walked || value.invoked || value.deferred === true || value.literal === undefined || value.closure === undefined) continue;
    value.invoked = true;
    const bindings = new Map<string, AnyValue>();
    for (const param of value.literal.params) {
      const state = param.name === '' ? undefined : graph.routerOfType(value.closure.analysis, param.type, false);
      if (state !== undefined) bindings.set(param.name, { ...state, isRoot: false });
    }
    const before = graph.pending.length + graph.builders.length;
    evaluateLiteral(graph, value.closure, value.literal, bindings);
    if (graph.pending.length + graph.builders.length > before) {
      graph.gap(
        'go-route-group-unresolved',
        `A function literal that receives a router is passed to ${label}(...), which docgen could not see call it, ` +
          'so its routes are documented without their mount prefix.',
        frame.analysis.file,
        call.line,
      );
    }
  }
}

/**
 * A call of a function or method of this repository. It is followed when it
 * is handed a router (or a function value that takes one); a function
 * returning a fresh router yields that router; a method working on a shared
 * router is evaluated here so `Use` and routes keep their order.
 */
function callRepositoryFunction(
  graph: RouteGraph,
  frame: Frame,
  call: CallExpr,
  targets: readonly Located[],
  label: string,
  values: readonly (AnyValue | undefined)[],
  receiver: AnyValue | undefined,
): AnyValue | undefined {
  const passesRouter = values.some((value) => value?.kind === 'router' || value?.kind === 'route' || value?.kind === 'dispatch' || (value?.kind === 'func' && !value.walked && value.deferred !== true));
  if (passesRouter) {
    const result = followRegistration(graph, frame, call, targets, label, values, receiver);
    walkUninvoked(graph, frame, values, label, call);
    return result;
  }
  const only = targets.length === 1 ? targets[0] : undefined;
  if (only !== undefined) {
    // `web.PatternRegexp("/<name>")`: a matcher's pattern, compiled by a function of the wrapper's package.
    const compiler = only.fn.receiverType === undefined ? graph.patternCompiler(only.analysis.dir, only.fn.name) : undefined;
    if (compiler !== undefined) return compiledPattern(graph, frame, call, compiler);
    // `web.NewRouter()`: a proven wrapper constructor gives a new router at every call.
    const constructed = graph.wrappers.constructors.get(typeKey(only.analysis.dir, only.fn.name));
    const constructedSpec = constructed === undefined ? undefined : graph.wrappers.wrappers.get(constructed);
    if (constructedSpec !== undefined && only.fn.receiverType === undefined) return graph.freshRouter(constructedSpec.framework, true, true, constructedSpec);
    // `r := NewRouter()` where NewRouter builds and returns a router.
    const result = only.fn.results[0];
    const framework = result === undefined ? undefined : graph.routerTypeFramework(only.analysis, result);
    if (framework !== undefined && !only.fn.params.some((param) => graph.routerTypeFramework(only.analysis, param.type) !== undefined)) {
      const wrapper = graph.wrapperOfType(only.analysis, result ?? '');
      return {
        kind: 'router',
        root: graph.resultRootOf(only),
        prefix: '',
        middleware: [],
        resolved: true,
        framework,
        isRoot: wrapper !== undefined || baseTypeName(result ?? '') === 'echo.Echo',
        ...(wrapper === undefined ? {} : { wrapper, stackPrefix: '' }),
      };
    }
  }
  if (graph.sharedTouchers.size > 0 && frame.depth < MAX_DEPTH) {
    const receiverType = receiver?.kind === 'typed' ? receiver.type : undefined;
    const target = calleeTouchingShared(graph, frame.analysis, graph.aliases(frame.analysis), call.callee, receiverType);
    if (target !== undefined && !graph.evaluated.has(fnKey(target))) {
      evaluateFunction(graph, target, receiverEnv(target, receiver), { entry: frame.entry, depth: frame.depth + 1, stack: frame.stack });
    }
  }
  if (only !== undefined && only.fn.results[0] !== undefined) {
    const result = only.fn.results[0];
    if (graph.routerTypeFramework(only.analysis, result) === undefined) return { kind: 'typed', type: graph.typeRef(only.analysis, result) };
  }
  return undefined;
}

function receiverEnv(target: Located, receiver: AnyValue | undefined): Env {
  const env: Env = new Map();
  if (target.fn.receiverName !== undefined && receiver?.kind === 'typed') env.set(target.fn.receiverName, receiver);
  return env;
}

/**
 * A call that hands a router to another function: follow it and register what
 * it registers. Returns what the function returns.
 */
function followRegistration(
  graph: RouteGraph,
  frame: Frame,
  call: CallExpr,
  targets: readonly Located[],
  label: string,
  values: readonly (AnyValue | undefined)[],
  receiver: AnyValue | undefined,
): AnyValue | undefined {
  if (targets.length !== 1) dispatchEscapes(graph, frame, call, label, values);
  if (targets.length === 0) return undefined;
  if (targets.length > 1) {
    if (values.some((value) => value?.kind !== 'dispatch' && value !== undefined)) graph.gap(
      'go-route-group-unresolved',
      `${label}(...) matches ${targets.length} functions (${targets.map((item) => item.analysis.file).sort().join(', ')}), ` +
        'so docgen cannot tell which one receives this router; their routes are documented without its prefix.',
      frame.analysis.file,
      call.line,
    );
    return undefined;
  }
  return follow(graph, frame, targets[0] as Located, values, receiver);
}

function follow(
  graph: RouteGraph,
  frame: Frame,
  target: Located,
  values: readonly (AnyValue | undefined)[],
  receiver: AnyValue | undefined,
): AnyValue | undefined {
  const child = receiverEnv(target, receiver);
  const signature: string[] = [];
  let bound = 0;
  values.forEach((value, index) => {
    const param = target.fn.params[index];
    if (value === undefined || param === undefined || param.name === '' || param.variadic) return;
    if (value.kind === 'router') {
      child.set(param.name, value);
      signature.push(`${index}:${graph.rootId(graph.find(value.root))}:${value.prefix}:${value.stackPrefix ?? ''}`);
      bound += 1;
    } else if (value.kind === 'func' || value.kind === 'route' || value.kind === 'dispatch') {
      child.set(param.name, value as Value);
      signature.push(`${index}:${value.kind === 'func' ? `f${value.id}` : value.kind}`);
      bound += 1;
    } else child.set(param.name, value);
  });
  // Re-entering a function already being evaluated with the same router
  // registers nothing new, and without this a self-recursive registrar
  // multiplies its work at every level.
  const key = `${fnKey(target)}|${signature.join(',')}`;
  if (bound === 0 || frame.depth >= MAX_DEPTH || frame.stack.has(key)) {
    dispatchNotFollowed(graph, target, values);
    return undefined;
  }
  graph.followed.add(fnKey(target));
  return evaluateFunction(graph, target, child, { entry: frame.entry, depth: frame.depth + 1, stack: new Set([...frame.stack, key]) });
}


/** Call a function value with a router: chi `Route("/x", users.Routes)`, Fiber `Route("/x", func(r fiber.Router) {...})`. */
export function invokeWithRouter(graph: RouteGraph, frame: Frame, fn: FuncValue, state: RouterState): void {
  if (fn.literal !== undefined && fn.closure !== undefined) {
    const param = fn.literal.params[0];
    if (param === undefined || param.name === '') return;
    fn.invoked = true;
    evaluateLiteral(graph, { ...fn.closure, depth: frame.depth, stack: frame.stack }, fn.literal, new Map([[param.name, state]]));
    return;
  }
  if (fn.target !== undefined) {
    fn.invoked = true;
    follow(graph, frame, fn.target, [state], undefined);
  }
}
