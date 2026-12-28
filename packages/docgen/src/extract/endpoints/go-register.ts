import type { SourceRef } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { frameworkSpec, HANDLE_NAMES, TITLE_VERBS, VERBS } from './go-frameworks.js';
import { dottedName } from './go-syntax.js';
import type { GoExpr } from './go-syntax.js';
import { evaluateArgs, invokeWithRouter, localStringValue } from './go-eval.js';
import type { CallExpr } from './go-eval.js';
import { describeHandler } from './go-handlers.js';
import { wrapperCall } from './go-wrapper-calls.js';
import { joinPath } from './paths.js';
import type { Frame, MiddlewareUse, RouteBuilder, RouteGraph, RouterState, Value } from './go-routes.js';

/**
 * What each router method means: registrations, groups, middleware, mounts,
 * and gorilla/mux's route builders. Called by go-eval.ts once the receiver of
 * a call is proven to be a router.
 */

/** gorilla/mux methods on a router that start a route. */
const GORILLA_STARTERS: ReadonlySet<string> = new Set([
  'HandleFunc',
  'Handle',
  'Path',
  'PathPrefix',
  'Methods',
  'NewRoute',
  'Name',
  'Host',
  'Headers',
  'Queries',
  'Schemes',
  'MatcherFunc',
  'HeadersRegexp',
]);
/** gorilla/mux matchers that make a route conditional on more than its path and method. */
const GORILLA_CONSTRAINTS: ReadonlySet<string> = new Set(['Host', 'Headers', 'Queries', 'Schemes', 'MatcherFunc', 'HeadersRegexp']);

/** `receiver.Name` as written, for messages. */
export function labelOf(call: CallExpr): string {
  const callee = call.callee;
  return callee.kind === 'selector' ? `${callee.operand.text}.${callee.field}` : callee.text;
}

/** How a middleware argument is named in the docs: the function, with literal arguments kept. */
export function middlewareName(expr: GoExpr): string {
  const value = expr.kind === 'unary' && (expr.operator === '&' || expr.operator === '*') ? expr.operand : expr;
  if (value.kind === 'func') return '(inline)';
  if (value.kind === 'call') {
    const name = dottedName(value.callee) ?? (value.callee.text.split('(')[0] ?? value.callee.text).trim();
    const literal = value.args.every(
      (arg) => arg.kind === 'string' || (arg.kind === 'ident' && /^(?:true|false|nil)$/.test(arg.name)) || (arg.kind === 'other' && /^-?\d[\w.]*$/.test(arg.text)),
    );
    const args = value.args.map((arg) => arg.text.replace(/\s+/g, ' ')).join(', ');
    // Literal arguments tell two uses apart: `AuthMiddleware(false)` and `AuthMiddleware(true)` are different guards.
    return literal && value.args.length > 0 && !value.spread && args.length <= 40 && !/[`]/.test(args) ? `${name}(${args})` : name;
  }
  return dottedName(value) ?? (value.text.split('(')[0] ?? value.text).trim();
}

export function use(expr: GoExpr, scope?: string): MiddlewareUse {
  return { name: middlewareName(expr), ...(scope === undefined ? {} : { scope }) };
}

/**
 * The value of a path argument: a literal, a string constant, a `+` of those,
 * or a one-argument call around one — PhotoPrism wraps every top-level path
 * in `conf.BaseUri(...)`, which prepends a base path only when one is
 * configured. What such a helper does is not visible here, so the path is
 * documented as its argument and a gap says so.
 */
export function pathValue(graph: RouteGraph, frame: Frame, call: CallExpr, arg: GoExpr): { value: string; viaHelper: boolean } | undefined {
  const resolved = graph.constants.evaluate(arg, graph.scope(frame.analysis), { helpers: true, local: (name) => localStringValue(frame, name) });
  if (resolved === undefined) return undefined;
  if (resolved.helpers.length > 0) {
    const helpers = [...new Set(resolved.helpers)].map((name) => `${name}(...)`).join(', ');
    graph.gap(
      'go-route-path-helper',
      `${labelOf(call)}(${arg.text.trim()}, ...) builds its path with ${helpers}, which docgen read as returning "${resolved.value}" ` +
        'unchanged; anything it adds at run time (a configured base path, say) is missing from the documented path.',
      frame.analysis.file,
      call.line,
    );
  }
  return { value: resolved.value, viaHelper: resolved.helpers.length > 0 };
}

/**
 * The part of a path that is known when only its beginning is computed:
 * `cfg.BaseURL + "/api/v1"` ends in `/api/v1` whatever the configuration says.
 * Undefined unless what is left starts a segment of its own.
 */
function knownEnd(graph: RouteGraph, frame: Frame, call: CallExpr, arg: GoExpr): { value: string; start: string } | undefined {
  if (arg.kind !== 'binary' || arg.operator !== '+') return undefined;
  const right = pathValue(graph, frame, call, arg.right)?.value;
  if (right === undefined) return undefined;
  const left = knownEnd(graph, frame, call, arg.left);
  if (left !== undefined) return { value: `${left.value}${right}`, start: left.start };
  return right.startsWith('/') ? { value: right, start: arg.left.text.trim() } : undefined;
}

/**
 * A path below a prefix. Echo joins the two as written (`Group("/user")` and
 * `GET("s", h)` serve `/users`); the others put a slash between them.
 */
function below(framework: RouterState['framework'], prefix: string, value: string): string {
  return framework === 'echo' ? `${prefix}${value}` : `${prefix}/${value}`;
}

/** What to say about a prefix that could not be read in full. */
function prefixGap(label: string, known: { start: string } | undefined, what: string): string {
  return known === undefined
    ? `The prefix of ${label} is computed, so ${what} are documented without it.`
    : `The prefix of ${label} begins with ${known.start}, which is computed, so ${what} are documented without that part.`;
}

/** A call on a value proven to be a router. Returns the router or route it produces, if any. */
export function routerCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, name: string): Value | undefined {
  if (state.wrapper !== undefined) return wrapperCall(graph, frame, call, state, name);
  const framework = state.framework;
  switch (name) {
    case 'Use':
      useCall(graph, frame, call, state);
      // Gin and Fiber return the router: `g.Group("/user").Use(mw).POST("", h)`.
      return state;
    case 'Pre':
      if (framework === 'echo') {
        useCall(graph, frame, call, state);
        return undefined;
      }
      break;
    case 'Group':
    case 'Route':
      return groupCall(graph, frame, call, state, name);
    case 'With':
      return withCall(graph, frame, call, state);
    case 'Mount':
      mountCall(graph, frame, call, state);
      return undefined;
    case 'Match':
      // chi's and gorilla's `Match` look a route up; they register nothing.
      if (framework === 'gin' || framework === 'echo') {
        evaluateArgs(graph, frame, call.args);
        matchCall(graph, frame, call, state);
        return undefined;
      }
      break;
    case 'Static':
    case 'StaticFS':
    case 'StaticFile':
    case 'StaticFileFS':
      if (framework === 'gin') {
        ginStaticCall(graph, frame, call, state, name);
        return undefined;
      }
      break;
    case 'Any':
    case 'All': {
      // Gin/Echo `Any(path, h)` and Fiber `All(path, h)` answer every method:
      // one `ALL` endpoint, as Express's `app.all()` is documented.
      evaluateArgs(graph, frame, call.args);
      const pathArg = call.args[0];
      if (pathArg !== undefined) emit(graph, frame, call, state, 'ALL', pathArg, call.args.slice(1));
      return undefined;
    }
    default:
      break;
  }
  if (framework === 'gorilla' && GORILLA_STARTERS.has(name)) return gorillaStart(graph, frame, call, state, name);
  if (VERBS.has(name) || TITLE_VERBS.has(name)) {
    evaluateArgs(graph, frame, call.args);
    const pathArg = call.args[0];
    if (pathArg !== undefined) emit(graph, frame, call, state, name.toUpperCase() as HttpMethod, pathArg, call.args.slice(1));
    return undefined;
  }
  if (HANDLE_NAMES.has(name)) {
    handleCall(graph, frame, call, state, name);
    return undefined;
  }
  evaluateArgs(graph, frame, call.args);
  return undefined;
}

function useCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState): void {
  // `app.Use("/admin", mw)`: the string is where the middleware applies, not a middleware.
  const first = call.args[0];
  const scopeLiteral = first?.kind === 'string' ? first.value : undefined;
  const scope = scopeLiteral === undefined ? undefined : joinPath('', `${state.prefix}/${scopeLiteral}`);
  const site: SourceRef = { file: frame.analysis.file, line: call.line };
  const spec = state.framework === undefined ? undefined : frameworkSpec(state.framework);
  const orderFree = spec?.useOrder === 'free' || (spec?.useOrder === 'root-free' && state.isRoot === true);
  const args = scopeLiteral === undefined ? call.args : call.args.slice(1);
  const values = evaluateArgs(graph, frame, args);
  args.forEach((arg, index) => {
    const value = values[index];
    // Fiber v3 mounts a sub-app with `app.Use("/prefix", subApp)`.
    if (value?.kind === 'router') {
      mountRouter(graph, frame, call, state, first, value, scopeLiteral === undefined ? '' : undefined);
      return;
    }
    if (orderFree) {
      graph.find(state.root).orderFree.push(use(arg, scope));
      return;
    }
    state.middleware.push({ ...use(arg, scope), site, ...(state.shared === true ? { entry: frame.entry } : {}) });
  });
}

/**
 * `Group("/x", mw...)`, chi `Group(fn)`, chi/Fiber `Route("/x", fn)`: a router
 * under a longer prefix, with more middleware. A function argument receiving
 * a router is called with it.
 */
function groupCall(graph: RouteGraph, frame: Frame, call: CallExpr, base: RouterState, name: string): Value | undefined {
  const values = evaluateArgs(graph, frame, call.args);
  const first = call.args[0];
  const firstIsPath = first !== undefined && first.kind !== 'func' && values[0]?.kind !== 'func';
  let prefix = base.prefix;
  let resolved = base.resolved;
  if (firstIsPath) {
    const literal = pathValue(graph, frame, call, first);
    const known = literal === undefined ? knownEnd(graph, frame, call, first) : undefined;
    if (literal === undefined) {
      graph.gap(
        'go-route-path-unresolved',
        prefixGap(`${labelOf(call)}(${first.text})`, known, 'the routes below it'),
        frame.analysis.file,
        call.line,
      );
    }
    prefix = literal === undefined ? `${base.prefix}/${known?.value ?? ''}` : below(base.framework, base.prefix, literal.value);
    resolved = base.resolved && literal !== undefined;
  }
  const functions: Extract<Value, { kind: 'func' }>[] = [];
  const middleware: MiddlewareUse[] = [];
  call.args.forEach((arg, index) => {
    if (firstIsPath && index === 0) return;
    const value = values[index];
    if (value?.kind === 'func' && !value.walked) functions.push(value);
    // Fiber's `Route(prefix, fn, name)`: the trailing string names the route.
    else if (!(name === 'Route' && arg.kind === 'string')) middleware.push(use(arg));
  });
  const derived: RouterState = {
    kind: 'router',
    root: base.root,
    prefix,
    middleware: [...base.middleware, ...middleware],
    resolved,
    ...(base.framework === undefined ? {} : { framework: base.framework }),
    ...(base.methods === undefined ? {} : { methods: base.methods }),
  };
  for (const fn of functions) invokeWithRouter(graph, frame, fn, derived);
  return derived;
}

function withCall(graph: RouteGraph, frame: Frame, call: CallExpr, base: RouterState): Value {
  evaluateArgs(graph, frame, call.args);
  return {
    kind: 'router',
    root: base.root,
    prefix: base.prefix,
    middleware: [...base.middleware, ...call.args.map((arg) => use(arg))],
    resolved: base.resolved,
    ...(base.framework === undefined ? {} : { framework: base.framework }),
  };
}

/** chi `Mount(pattern, handler)`, Fiber `Mount(prefix, app)`. */
function mountCall(graph: RouteGraph, frame: Frame, call: CallExpr, parent: RouterState): void {
  const values = evaluateArgs(graph, frame, call.args);
  const [prefixArg, subArg] = call.args;
  const sub = values[1];
  if (subArg === undefined) return;
  if (sub?.kind !== 'router') {
    // A bare name is a router docgen lost track of; a call into another
    // package is usually a third-party handler with no routes of ours.
    if (subArg.kind === 'ident' || subArg.kind === 'selector') {
      graph.gap(
        'go-route-group-unresolved',
        `${labelOf(call)}(...) mounts '${subArg.text}', which docgen could not trace to a router, ` +
          'so any routes on it are documented without this prefix or not at all.',
        frame.analysis.file,
        call.line,
      );
    }
    return;
  }
  mountRouter(graph, frame, call, parent, prefixArg, sub);
}

/** Place a sub-router under a prefix of this one: chi/Fiber `Mount`, net/http `StripPrefix`, gorilla `Subrouter`. */
export function mountRouter(
  graph: RouteGraph,
  frame: Frame,
  call: CallExpr,
  parent: RouterState,
  prefixArg: GoExpr | undefined,
  sub: RouterState,
  prefixOverride?: string,
): void {
  const literal = prefixOverride ?? (prefixArg === undefined ? undefined : pathValue(graph, frame, call, prefixArg)?.value);
  const known = literal === undefined && prefixArg !== undefined ? knownEnd(graph, frame, call, prefixArg) : undefined;
  if (literal === undefined) {
    graph.gap(
      'go-route-path-unresolved',
      prefixGap(`${labelOf(call)}(${prefixArg === undefined ? '' : prefixArg.text}, ...)`, known, 'the routes of the router it mounts'),
      frame.analysis.file,
      call.line,
    );
  }
  const target = graph.find(sub.root);
  if (target === graph.find(parent.root)) return;
  target.mounts.push({
    parent: parent.root,
    prefix: `${parent.prefix}/${literal ?? known?.value ?? ''}`,
    middleware: [...parent.middleware],
    resolved: parent.resolved && literal !== undefined,
  });
}

/** Gin and Echo `Match([]string{"GET", "HEAD"}, "/p", h)`: one route per listed method. */
function matchCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState): void {
  const [methodsArg, pathArg] = call.args;
  if (methodsArg === undefined || pathArg === undefined) return;
  const methods = methodList(graph, frame, methodsArg);
  const label = `${labelOf(call)}(${methodsArg.text}, ...)`;
  if (methods === undefined) {
    graph.gap('go-route-method-unresolved', `${label} registers a route for a list of HTTP methods docgen could not read, so it is not documented.`, frame.analysis.file, call.line);
    return;
  }
  for (const method of listedMethods(graph, frame, call, methods, label)) emit(graph, frame, call, state, method, pathArg, call.args.slice(2));
}

/** A `[]string` of methods: a literal, a package variable, or a local assigned one earlier in the function. */
function methodList(graph: RouteGraph, frame: Frame, expr: GoExpr): readonly string[] | undefined {
  const local = expr.kind === 'ident' ? frame.env.get(expr.name) : undefined;
  const target: GoExpr =
    local?.kind === 'slice'
      ? { kind: 'composite', type: '[]string', elements: local.elements.map((value) => ({ value })), text: expr.text, line: expr.line, column: expr.column }
      : expr;
  return graph.constants.evaluateStringSlice(target, graph.scope(frame.analysis));
}

/** Upper-cased, de-duplicated methods; the ones docgen does not list are reported. */
export function listedMethods(graph: RouteGraph, frame: Frame, call: CallExpr, methods: readonly string[], label: string): HttpMethod[] {
  const upper = [...new Set(methods.map((method) => method.toUpperCase()))];
  const unlisted = upper.filter((method) => !VERBS.has(method));
  if (unlisted.length > 0) {
    graph.gap('go-route-method-unlisted', `${label} also answers ${unlisted.join(', ')}, which docgen does not list as endpoints.`, frame.analysis.file, call.line);
  }
  return upper.filter((method) => VERBS.has(method)) as HttpMethod[];
}

/**
 * `Handle`, `HandleFunc`, `Method`, `Add`, `Handler`, `HandlerFunc`: with a
 * method first (Gin, Echo, Fiber, chi `Method`, httprouter) or a pattern
 * first (net/http, chi), which since Go 1.22 may itself start with a method.
 */
function handleCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, name: string): void {
  const values = evaluateArgs(graph, frame, call.args);
  const [first, second] = call.args;
  if (first === undefined) return;
  // Fiber v3 `Add([]string{"GET", "POST"}, path, h)`.
  if (name === 'Add' && first.kind === 'composite' && first.type === '[]string') {
    matchCall(graph, frame, call, state);
    return;
  }
  const firstValue = pathValue(graph, frame, call, first);
  const literal = firstValue?.value;
  const methodFirst = call.args.length >= 3 && second !== undefined;

  // Gin `Handle("GET", "/p", h)`, chi `Method("GET", "/p", h)`, Echo `Add("GET", "/p", h)`.
  if (literal !== undefined && methodFirst && VERBS.has(literal.toUpperCase())) {
    emit(graph, frame, call, state, literal.toUpperCase() as HttpMethod, second, call.args.slice(2));
    return;
  }
  // Gin `Handle(header.MethodPropfind, path, h)`: a WebDAV or other extension method. Not a path.
  if (literal !== undefined && methodFirst && /^[A-Z]+$/.test(literal) && name !== 'HandleFunc') {
    graph.gap(
      'go-route-method-unlisted',
      `${labelOf(call)}("${literal}", ${second.text}, ...) registers the ${literal} method, which docgen does not list as an endpoint.`,
      frame.analysis.file,
      call.line,
    );
    return;
  }
  if (literal === undefined && methodFirst && (name === 'Add' || name === 'Method' || name === 'MethodFunc' || state.framework === 'httprouter' || state.framework === 'gin')) {
    graph.gap(
      'go-route-method-unresolved',
      `The HTTP method of ${labelOf(call)}(${first.text}, ...) is computed, so the route is not documented.`,
      frame.analysis.file,
      call.line,
    );
    return;
  }
  if (name === 'Add') return;
  // net/http since Go 1.22: `mux.HandleFunc("GET /items/{id}", h)`.
  const pattern = literal === undefined ? null : /^([A-Z]+)\s+(\S+)$/.exec(literal);
  if (pattern !== null) {
    const method = pattern[1] as string;
    const routePath = (pattern[2] as string).replace(/^[^/]+/, '');
    if (!VERBS.has(method)) {
      graph.gap('go-route-method-unlisted', `${labelOf(call)}("${literal ?? ''}", ...) registers the ${method} method, which docgen does not list as an endpoint.`, frame.analysis.file, call.line);
      return;
    }
    pushRoute(graph, frame, site(frame, call), state, method as HttpMethod, routePath, call.args.slice(1), false, false);
    return;
  }
  if (literal === undefined) {
    graph.gap('go-route-path-unresolved', `The pattern of ${labelOf(call)}(...) is computed, so the route is not documented.`, frame.analysis.file, call.line);
    return;
  }
  // `mux.Handle("/api/", http.StripPrefix("/api", api))` mounts another mux;
  // a mux handed over whole keeps its own full patterns.
  const handler = values[1];
  if (handler?.kind === 'strip') {
    mountRouter(graph, frame, call, state, handler.prefix, handler.router);
    return;
  }
  if (handler?.kind === 'router') {
    mountRouter(graph, frame, call, state, undefined, handler, '');
    return;
  }
  // No method in the pattern: chi's and net/http's `HandleFunc("/p", h)`
  // answer every method, documented as one `ALL` endpoint like `Any`.
  pushRoute(graph, frame, site(frame, call), state, 'ALL', literal.replace(/^[^/]+(?=\/)/, ''), call.args.slice(1), firstValue?.viaHelper ?? false, false);
}

function site(frame: Frame, call: CallExpr): SourceRef {
  return { file: frame.analysis.file, line: call.line };
}

function emit(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, method: HttpMethod, pathArg: GoExpr, handlers: readonly GoExpr[]): void {
  const resolved = pathValue(graph, frame, call, pathArg);
  if (resolved === undefined) {
    graph.gap(
      'go-route-path-unresolved',
      `The path of ${labelOf(call)}(${pathArg.text}, ...) is computed, so the route is not documented.`,
      frame.analysis.file,
      call.line,
    );
    return;
  }
  pushRoute(graph, frame, site(frame, call), state, method, resolved.value, handlers, resolved.viaHelper, call.spread);
}

/**
 * Gin's file servers register GET and HEAD: `StaticFile(path, file)` on the
 * path itself, `Static(prefix, dir)` and `StaticFS(prefix, fs)` on
 * `prefix/*filepath` (gin's own `path.Join(relativePath, "/*filepath")`).
 */
function ginStaticCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, name: string): void {
  evaluateArgs(graph, frame, call.args);
  const pathArg = call.args[0];
  if (pathArg === undefined) return;
  const resolved = pathValue(graph, frame, call, pathArg);
  if (resolved === undefined) {
    graph.gap('go-route-path-unresolved', `The path of ${labelOf(call)}(${pathArg.text}, ...) is computed, so the route is not documented.`, frame.analysis.file, call.line);
    return;
  }
  const routePath = name.startsWith('StaticFile') ? resolved.value : `${resolved.value.replace(/\/+$/, '')}/*filepath`;
  for (const method of ['GET', 'HEAD'] as const) {
    pushRoute(graph, frame, site(frame, call), state, method, routePath, [], resolved.viaHelper, false);
  }
}

/** Record one registration against its router; its final path is composed at the end. */
export function pushRoute(
  graph: RouteGraph,
  frame: Frame,
  source: SourceRef,
  state: RouterState,
  method: HttpMethod,
  routePath: string,
  handlers: readonly GoExpr[],
  viaHelper: boolean,
  spread: boolean,
  constrained = false,
  handlerFirstOverride?: boolean,
): void {
  // Gin and Fiber take (middleware..., handler); Echo takes (handler, middleware...).
  const framework = state.framework ?? (frame.analysis.frameworks.length === 1 ? frame.analysis.frameworks[0] : undefined);
  const handlerFirst = handlerFirstOverride ?? (framework === undefined ? false : frameworkSpec(framework).handlerFirst);
  // `r.GET("/x", handlers...)`: the spread slice's contents are not known.
  const known = spread ? handlers.slice(0, -1) : handlers;
  const handlerArg = spread && !handlerFirst ? undefined : handlerFirst ? known[0] : known[known.length - 1];
  const inline = (handlerFirst ? known.slice(1) : known.slice(0, -1)).map((arg) => use(arg));
  const info = handlerArg === undefined ? undefined : describeHandler(graph, frame, handlerArg);
  graph.pending.push({
    root: state.root,
    method,
    relativePath: routePath === '' ? state.prefix : below(framework, state.prefix, routePath),
    uses: [...state.middleware, ...inline, ...(info?.wrappers ?? []).map((name) => ({ name }))],
    resolved: state.resolved,
    source,
    ...(info?.ref === undefined ? {} : { handler: info.ref }),
    entry: frame.entry,
    viaHelper,
    ...(info?.websocket === true ? { websocket: true } : {}),
    ...(constrained ? { constrained: true } : {}),
    ...(info?.requestShape === undefined ? {} : { requestShape: info.requestShape }),
    ...(info?.responseShape === undefined ? {} : { responseShape: info.responseShape }),
  });
}

// ── gorilla/mux ──────────────────────────────────────────────────────────────

/** `r.HandleFunc(path, h)`, `r.Path(p)`, `r.PathPrefix(p)`, `r.Methods(...)`: a new route on a gorilla router. */
function gorillaStart(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, name: string): Value | undefined {
  const builder: RouteBuilder = {
    kind: 'route',
    router: state,
    path: undefined,
    isPrefix: false,
    methods: state.methods,
    constrained: false,
    site: site(frame, call),
    frame,
    label: labelOf(call),
  };
  graph.builders.push(builder);
  if (name === 'HandleFunc' || name === 'Handle') {
    evaluateArgs(graph, frame, call.args);
    const [pathArg, handler] = call.args;
    if (pathArg !== undefined) setPath(graph, frame, call, builder, pathArg, false);
    if (handler !== undefined) setHandler(graph, builder, handler);
    return builder;
  }
  return builderCall(graph, frame, call, builder, name);
}

/** A method of a gorilla `*Route` in a chain. */
export function builderCall(graph: RouteGraph, frame: Frame, call: CallExpr, builder: RouteBuilder, name: string): Value | undefined {
  const values = evaluateArgs(graph, frame, call.args);
  switch (name) {
    case 'Methods': {
      const methods: string[] = [];
      for (const arg of call.args) {
        const value = graph.constants.evaluate(arg, graph.scope(frame.analysis), { helpers: false, local: (local) => localStringValue(frame, local) });
        if (value === undefined || call.spread) {
          builder.methods = 'unresolved';
          return builder;
        }
        methods.push(value.value);
      }
      builder.methods = methods;
      return builder;
    }
    case 'Path':
    case 'PathPrefix': {
      const pathArg = call.args[0];
      if (pathArg !== undefined) setPath(graph, frame, call, builder, pathArg, name === 'PathPrefix');
      return builder;
    }
    case 'Handler':
    case 'HandlerFunc': {
      const handler = call.args[0];
      if (handler !== undefined) setHandler(graph, builder, handler);
      return builder;
    }
    case 'Subrouter': {
      const sub: RouterState = {
        kind: 'router',
        root: graph.newRoot(),
        prefix: '',
        middleware: [],
        resolved: true,
        framework: 'gorilla',
        ...(Array.isArray(builder.methods) ? { methods: builder.methods } : {}),
      };
      const path = builder.path;
      const prefix = path === undefined ? '' : path === 'unresolved' ? undefined : path.value;
      if (prefix === undefined) {
        graph.gap(
          'go-route-path-unresolved',
          `The prefix of ${builder.label}(...).Subrouter() is computed, so the routes of that subrouter are documented without it.`,
          frame.analysis.file,
          call.line,
        );
      }
      const target = graph.find(sub.root);
      target.mounts.push({
        parent: builder.router.root,
        prefix: `${builder.router.prefix}/${prefix ?? ''}`,
        middleware: [...builder.router.middleware],
        resolved: builder.router.resolved && prefix !== undefined,
      });
      return sub;
    }
    default:
      if (GORILLA_CONSTRAINTS.has(name)) builder.constrained = true;
      void values;
      return builder;
  }
}

function setPath(graph: RouteGraph, frame: Frame, call: CallExpr, builder: RouteBuilder, pathArg: GoExpr, isPrefix: boolean): void {
  const resolved = pathValue(graph, frame, call, pathArg);
  if (resolved === undefined) {
    graph.gap(
      'go-route-path-unresolved',
      `The path of ${labelOf(call)}(${pathArg.text}, ...) is computed, so the route is not documented.`,
      frame.analysis.file,
      call.line,
    );
    builder.path = 'unresolved';
    return;
  }
  builder.path = resolved;
  builder.isPrefix = isPrefix;
}

function setHandler(graph: RouteGraph, builder: RouteBuilder, handler: GoExpr): void {
  if (builder.handler === undefined) graph.handledBuilders += 1;
  builder.handler = handler;
}

/**
 * Turn every gorilla route that got a handler into registrations, now that
 * each chain has run to its end (`HandleFunc(...).Methods("GET")` sets the
 * method after the handler).
 */
export function finalizeBuilders(graph: RouteGraph): void {
  for (const builder of graph.builders) {
    if (builder.handler === undefined || builder.path === 'unresolved') continue;
    const frame = builder.frame;
    const label = `${builder.label}(...)`;
    if (builder.methods === 'unresolved') {
      graph.gap('go-route-method-unresolved', `The HTTP methods of the route registered by ${label} are computed, so it is not documented.`, builder.site.file, builder.site.line ?? 0);
      continue;
    }
    const base = builder.path?.value ?? '';
    // A path prefix (or no path matcher at all) answers everything below it.
    const routePath = builder.isPrefix || builder.path === undefined ? `${base}/*` : base;
    const methods: HttpMethod[] =
      builder.methods === undefined
        ? ['ALL']
        : listedMethodsAt(graph, builder, builder.methods, label);
    for (const method of methods) {
      pushRoute(graph, frame, builder.site, builder.router, method, routePath, [builder.handler], builder.path?.viaHelper ?? false, false, builder.constrained);
    }
  }
}

function listedMethodsAt(graph: RouteGraph, builder: RouteBuilder, methods: readonly string[], label: string): HttpMethod[] {
  const upper = [...new Set(methods.map((method) => method.toUpperCase()))];
  const unlisted = upper.filter((method) => !VERBS.has(method));
  if (unlisted.length > 0) {
    graph.gap('go-route-method-unlisted', `${label} also answers ${unlisted.join(', ')}, which docgen does not list as endpoints.`, builder.site.file, builder.site.line ?? 0);
  }
  return upper.filter((method) => VERBS.has(method)) as HttpMethod[];
}
