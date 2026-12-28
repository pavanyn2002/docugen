import type { HttpMethod } from '../../types/entries.js';
import { REGISTRATION_NAMES } from './go-frameworks.js';
import type { GoExpr } from './go-syntax.js';
import { evaluateArgs, evaluateExpression, evaluateLiteral, invoke, localStringValue } from './go-eval.js';
import type { CallExpr } from './go-eval.js';
import { dispatchGroup, spreadArgs } from './go-dispatch-calls.js';
import { labelOf, listedMethods, mountRouter, pathValue, pushRoute, use } from './go-register.js';
import type { JoinSeparator } from './go-wrapper-forms.js';
import type { WrapperChild, WrapperDispatch, WrapperGroup, WrapperHandlers, WrapperMount, WrapperRoute, WrapperSpec } from './go-wrapper-types.js';
import type { ComboValue, Frame, RouteGraph, RouterState, Value } from './go-routes.js';

/**
 * Calls on a value of a proven router wrapper type (go-wrappers.ts): each
 * proven method is replayed on the router it wraps, with the call's own
 * arguments — the path behind the wrapper's group prefix, the HTTP method the
 * wrapper forwards, the handler and middleware arguments where the wrapper
 * passes them.
 *
 * A prefix-stack group (`m.Group("/repos", func() {...}, reqToken())`) is
 * replayed the way the wrapper runs it: the prefix and middleware are pushed
 * onto the wrapper value, the function literal is walked, and both are
 * restored — so every route registered on that value while the literal runs,
 * through any alias or callee, gets them, exactly as the wrapper's own fields
 * would.
 */

export function wrapperCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, name: string): Value | undefined {
  const spec = state.wrapper as WrapperSpec;
  const method = spec.methods.get(name);
  if (method === undefined) return unprovenCall(graph, frame, call, state, spec, name);
  switch (method.kind) {
    case 'route':
      evaluateArgs(graph, frame, call.args);
      emitWrapperRoute(graph, frame, call, state, method, call.args[method.path.param], call.args, handlerArgs(frame, method.handlers, call.args, call.spread));
      if (method.undispatched !== undefined) {
        graph.gap(
          'go-route-group-unresolved',
          `${labelOf(call)}(...) serves its path by dispatching inside a callback, but docgen could not follow how (${method.undispatched}), so only the path it registers is documented.`,
          frame.analysis.file,
          call.line,
        );
      }
      return undefined;
    case 'dispatch':
      dispatchRoute(graph, frame, call, state, method);
      return undefined;
    case 'mount':
      mountWrapper(graph, frame, call, state, method);
      return undefined;
    case 'group':
      groupStack(graph, frame, call, state, method);
      return undefined;
    case 'child':
      return childGroup(graph, frame, call, state, method);
    case 'use': {
      evaluateArgs(graph, frame, call.args);
      const site = { file: frame.analysis.file, line: call.line };
      for (const arg of spreadArgs(frame, call.args.slice(method.middleware), call.spread).list) state.middleware.push({ ...use(arg), site, ...(state.shared === true ? { entry: frame.entry } : {}) });
      return undefined;
    }
    case 'combo':
      evaluateArgs(graph, frame, call.args);
      return {
        kind: 'combo',
        router: state,
        spec: method.combo,
        ...(call.args[method.path] === undefined ? {} : { pathArg: call.args[method.path] as GoExpr }),
        handlers: method.handlers === undefined ? [] : spreadArgs(frame, call.args.slice(method.handlers), call.spread).list,
      };
  }
}

/** `m.Combo("/x").Get(h).Post(h)`: each proven combo method registers at the combo's path. */
export function comboCall(graph: RouteGraph, frame: Frame, call: CallExpr, combo: ComboValue, name: string): Value | undefined {
  evaluateArgs(graph, frame, call.args);
  const method = combo.spec.methods.get(name);
  if (method === undefined) {
    if (REGISTRATION_NAMES.has(name) && frame.analysis.support !== true) {
      graph.gap(
        'go-route-group-unresolved',
        `${labelOf(call)}(...) calls ${name} on ${combo.spec.name}, which docgen could not prove registers a route, so it is not documented.`,
        frame.analysis.file,
        call.line,
      );
    }
    return undefined;
  }
  const own = spreadArgs(frame, method.rest === undefined ? [] : call.args.slice(method.rest), method.rest !== undefined && call.spread);
  const handlers = [...(method.keepsHandlers ? combo.handlers : []), ...own.list];
  emitWrapperRoute(graph, frame, call, combo.router, method.route, combo.pathArg, [], { list: handlers, spread: own.spread });
  return method.chain ? combo : undefined;
}

/**
 * A method of the wrapper that is not proven. Its arguments are still read
 * (a function literal among them may register routes on the wrapper), but
 * what the method does around them is unknown, so whatever they register is
 * marked unresolved.
 */
function unprovenCall(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, spec: WrapperSpec, name: string): undefined {
  const resolved = state.resolved;
  state.resolved = false;
  try {
    evaluateArgs(graph, frame, call.args);
  } finally {
    state.resolved = resolved;
  }
  const reason = spec.unproven.get(name);
  if ((reason !== undefined || REGISTRATION_NAMES.has(name)) && frame.analysis.support !== true) {
    graph.gap(
      'go-route-group-unresolved',
      `${labelOf(call)}(...) calls ${name} on ${spec.name}, a router wrapper of this repository, but docgen could not prove that method ` +
        `registers routes${reason === undefined ? '' : ` (${reason})`}, so it is not documented.`,
      frame.analysis.file,
      call.line,
    );
  }
  return undefined;
}

interface HandlerArgs {
  /** In registration order: middleware first, handler last. */
  readonly list: readonly GoExpr[];
  /** The last element is a spread slice whose contents are unknown. */
  readonly spread: boolean;
}

function handlerArgs(frame: Frame, handlers: WrapperHandlers, args: readonly GoExpr[], spread: boolean): HandlerArgs {
  const given = handlers.rest === undefined ? [] : args.slice(handlers.rest);
  const { list: rest, spread: restSpread } = spreadArgs(frame, given, spread && given.length > 0);
  const single = handlers.handler === undefined ? undefined : args[handlers.handler];
  if (single === undefined) return { list: rest, spread: restSpread };
  // Echo's order: a handler parameter plus variadic middleware. A spread slice
  // of middleware has unknown contents and is left out.
  return { list: [...(restSpread ? rest.slice(0, -1) : rest), single], spread: false };
}

/** Put the wrapper's group prefix in front of a path, as the wrapper's own code does. */
function behindPrefix(state: RouterState, value: string, join: JoinSeparator | undefined): string {
  if (join === undefined) return value;
  const prefix = state.stackPrefix ?? '';
  return join === '' ? `${prefix}${value}` : `${prefix}/${value}`;
}

/** One registration through a proven route method. */
function emitWrapperRoute(
  graph: RouteGraph,
  frame: Frame,
  call: CallExpr,
  state: RouterState,
  route: WrapperRoute,
  pathArg: GoExpr | undefined,
  args: readonly GoExpr[],
  handlers: HandlerArgs,
): void {
  if (pathArg === undefined) return;
  const resolved = pathValue(graph, frame, call, pathArg);
  if (resolved === undefined) {
    graph.gap('go-route-path-unresolved', `The path of ${labelOf(call)}(${pathArg.text}, ...) is computed, so the route is not documented.`, frame.analysis.file, call.line);
    return;
  }
  const methods = methodsOf(graph, frame, call, route, args);
  if (methods === undefined) return;
  const target = route.middleware ? state : { ...state, middleware: [] };
  const routePath = behindPrefix(state, resolved.value, route.path.join);
  const site = { file: frame.analysis.file, line: call.line };
  for (const method of methods) pushRoute(graph, frame, site, target, method, routePath, handlers.list, resolved.viaHelper, handlers.spread, false, false);
}

/** A catch-all served by matchers: the matchers are the routes, and the catch-all only when one of them could not be read. */
function dispatchRoute(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, method: WrapperDispatch): void {
  const { route } = method;
  evaluateArgs(graph, frame, call.args.filter((_, index) => index !== method.fn));
  const pathArg = call.args[route.path.param];
  const resolved = pathArg === undefined ? undefined : pathValue(graph, frame, call, pathArg);
  if (pathArg === undefined || resolved === undefined) {
    graph.gap(
      'go-route-path-unresolved',
      `The path of ${labelOf(call)}(${pathArg?.text ?? ''}, ...) is computed, so neither it nor the routes matched under it are documented.`,
      frame.analysis.file,
      call.line,
    );
    return;
  }
  const routePath = behindPrefix(state, resolved.value, route.path.join);
  const middleware = method.middleware === undefined ? [] : spreadArgs(frame, call.args.slice(method.middleware), call.spread).list;
  if (dispatchGroup(graph, frame, call, state, method, routePath, resolved.viaHelper, middleware)) return;
  const site = { file: frame.analysis.file, line: call.line };
  const handlers = handlerArgs(frame, route.handlers, call.args, call.spread);
  pushRoute(graph, frame, site, route.middleware ? state : { ...state, middleware: [] }, 'ALL', routePath, handlers.list, resolved.viaHelper, handlers.spread, false, false);
}

function methodsOf(graph: RouteGraph, frame: Frame, call: CallExpr, route: WrapperRoute, args: readonly GoExpr[]): HttpMethod[] | undefined {
  const label = labelOf(call);
  if (route.method.kind === 'fixed') {
    if (route.method.method === 'ALL') return ['ALL'];
    return listedMethods(graph, frame, call, [route.method.method], `${label}(...)`);
  }
  const arg = args[route.method.param];
  const value = arg === undefined ? undefined : graph.constants.evaluate(arg, graph.scope(frame.analysis), { helpers: false, local: (name) => localStringValue(frame, name) });
  if (arg === undefined || value === undefined) {
    graph.gap('go-route-method-unresolved', `The HTTP method of ${label}(${arg?.text ?? ''}, ...) is computed, so the route is not documented.`, frame.analysis.file, call.line);
    return undefined;
  }
  const separator = route.method.separator;
  const listed = (separator === undefined ? [value.value] : value.value.split(separator)).map((item) => item.trim()).filter((item) => item !== '');
  return listedMethods(graph, frame, call, listed, `${label}(${arg.text}, ...)`);
}

function mountWrapper(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, method: WrapperMount): void {
  const values = evaluateArgs(graph, frame, call.args);
  const prefixArg = call.args[method.path.param];
  const subArg = call.args[method.sub];
  const sub = values[method.sub];
  if (subArg === undefined || prefixArg === undefined) return;
  if (sub?.kind !== 'router') {
    graph.gap(
      'go-route-group-unresolved',
      `${labelOf(call)}(...) mounts '${subArg.text}', which docgen could not trace to a router, so any routes on it are documented without this prefix or not at all.`,
      frame.analysis.file,
      call.line,
    );
    return;
  }
  const parent = method.middleware ? state : { ...state, middleware: [] };
  const resolved = pathValue(graph, frame, call, prefixArg);
  if (resolved === undefined) {
    mountRouter(graph, frame, call, parent, prefixArg, sub);
    return;
  }
  mountRouter(graph, frame, call, parent, prefixArg, sub, behindPrefix(state, resolved.value, method.path.join));
}

/** A prefix-stack group: push the prefix and middleware onto the wrapper value, walk the body, restore. */
function groupStack(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, method: WrapperGroup): void {
  evaluateArgs(graph, frame, call.args.filter((_, index) => index !== method.fn));
  const pathArg = call.args[method.path];
  const fnArg = call.args[method.fn];
  if (pathArg === undefined || fnArg === undefined) return;
  const resolved = pathValue(graph, frame, call, pathArg);
  if (resolved === undefined) {
    graph.gap('go-route-path-unresolved', `The prefix of ${labelOf(call)}(${pathArg.text}) is computed, so the routes below it are documented without it.`, frame.analysis.file, call.line);
  }
  const extra = call.args.slice(Math.max(method.fn, method.path) + 1);
  if (method.middlewareUnproven === true && extra.length > 0) {
    graph.gap(
      'go-route-middleware-unproven',
      `${labelOf(call)}(...) passes ${extra.map((arg) => arg.text).join(', ')} to a group method docgen could not prove applies them to its routes, ` +
        'so the routes inside do not show them.',
      frame.analysis.file,
      call.line,
    );
  }
  const saved = { stackPrefix: state.stackPrefix, middleware: state.middleware, resolved: state.resolved };
  state.stackPrefix = `${saved.stackPrefix ?? ''}${resolved?.value ?? ''}`;
  state.resolved = saved.resolved && resolved !== undefined;
  if (method.middleware !== undefined) state.middleware = [...saved.middleware, ...spreadArgs(frame, call.args.slice(method.middleware), call.spread).list.map((arg) => use(arg))];
  try {
    const value = fnArg.kind === 'func' ? undefined : evaluateExpression(graph, frame, fnArg);
    if (fnArg.kind === 'func' && fnArg.params.length === 0) evaluateLiteral(graph, frame, fnArg, new Map());
    else if (value?.kind === 'func' && value.deferred === true) invoke(graph, frame, value, []);
    else {
      graph.gap(
        'go-route-group-unresolved',
        `${labelOf(call)}(...) is given '${fnArg.text}' rather than a function literal, so routes it registers are not documented under this group's prefix.`,
        frame.analysis.file,
        call.line,
      );
    }
  } finally {
    state.stackPrefix = saved.stackPrefix ?? '';
    state.middleware = saved.middleware;
    state.resolved = saved.resolved;
  }
}

/** `g := m.Group("/x")` returning a new wrapper: the inner router's group, or a joined prefix. */
function childGroup(graph: RouteGraph, frame: Frame, call: CallExpr, state: RouterState, method: WrapperChild): RouterState {
  evaluateArgs(graph, frame, call.args);
  const pathArg = call.args[method.path];
  const resolved = pathArg === undefined ? undefined : pathValue(graph, frame, call, pathArg);
  if (resolved === undefined) {
    graph.gap('go-route-path-unresolved', `The prefix of ${labelOf(call)}(${pathArg?.text ?? ''}) is computed, so the routes below it are documented without it.`, frame.analysis.file, call.line);
  }
  const value = resolved?.value ?? '';
  return {
    kind: 'router',
    root: state.root,
    prefix: method.inner ? `${state.prefix}/${value}` : state.prefix,
    stackPrefix: method.join === undefined ? (state.stackPrefix ?? '') : behindPrefix(state, value, method.join),
    middleware: [...state.middleware, ...(method.middleware === undefined ? [] : spreadArgs(frame, call.args.slice(method.middleware), call.spread).list.map((arg) => use(arg)))],
    resolved: state.resolved && resolved !== undefined,
    ...(state.framework === undefined ? {} : { framework: state.framework }),
    ...(state.wrapper === undefined ? {} : { wrapper: state.wrapper }),
  };
}
