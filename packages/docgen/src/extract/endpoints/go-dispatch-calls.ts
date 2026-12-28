import type { HttpMethod } from '../../types/entries.js';
import { patternPath } from './go-dispatch-pattern.js';
import { evaluateArgs, evaluateExpression, evaluateLiteral, invoke, localStringValue } from './go-eval.js';
import type { AnyValue, CallExpr } from './go-eval.js';
import { labelOf, listedMethods, middlewareName, pushRoute } from './go-register.js';
import type { GoExpr } from './go-syntax.js';
import type { DispatchCompiler, DispatchMatcher, WrapperDispatch, WrapperGroup } from './go-wrapper-types.js';
import { fnKey } from './go-routes.js';
import type { DispatchValue, Frame, Located, PatternValue, RouteGraph, RouterState } from './go-routes.js';

/**
 * Calls that go through a proven dispatch group (go-wrapper-dispatch.ts).
 *
 * The callback is walked with the group bound, each matcher it adds is one
 * route below the catch-all, and the catch-all itself is documented only when
 * something about the group could not be read: then it is the honest answer to
 * "what is served here", beside a gap for each matcher that is missing.
 */

/** Said about a dispatch group, with what the caller needs to act on it. */
function report(graph: RouteGraph, frame: Frame, call: CallExpr, kind: string, message: string, expression: string, affects: readonly string[] = []): void {
  graph.gaps.push({
    extractor: 'endpoints',
    kind,
    message,
    source: { file: frame.analysis.file, line: call.line },
    framework: 'go',
    expression: expression.replace(/\s+/g, ' ').trim(),
    ...(affects.length === 0 ? {} : { affects }),
  });
}

/**
 * `m.PathGroup("/commits/*", func(g *web.RouterPathGroup) {...}, mw...)`.
 * `routePath` is the catch-all's path behind the wrapper's group prefix.
 * Returns true when every matcher was read, so the catch-all is not a route of
 * its own.
 */
export function dispatchGroup(
  graph: RouteGraph,
  frame: Frame,
  call: CallExpr,
  state: RouterState,
  method: WrapperDispatch,
  routePath: string,
  viaHelper: boolean,
  middleware: readonly GoExpr[],
): boolean {
  const label = labelOf(call);
  const callback = call.args[method.fn];
  if (callback === undefined) return false;
  if (method.middlewareUnproven !== undefined && call.args.length > method.middlewareUnproven) {
    const extra = call.args.slice(method.middlewareUnproven).map((arg) => arg.text).join(', ');
    report(graph, frame, call, 'go-route-middleware-unproven', `${label}(...) passes ${extra} to a dispatch group docgen could not prove applies them to its matchers, so the routes inside do not show them.`, extra);
  }
  const group: DispatchValue = {
    kind: 'dispatch',
    spec: method.spec,
    router: method.route.middleware ? state : { ...state, middleware: [] },
    base: basePath(routePath, method.capture),
    viaHelper,
    prefix: '',
    middleware: [...middleware],
    tally: { routes: 0, unresolved: 0 },
  };
  if (callback.kind === 'func') {
    const name = callback.params[0]?.name ?? '';
    evaluateLiteral(graph, frame, callback, new Map(name === '' ? [] : [[name, group]]));
  } else {
    const value = evaluateExpression(graph, frame, callback);
    if (value?.kind === 'func' && !value.walked) invoke(graph, frame, value, [group]);
    else unresolved(graph, frame, call, group, `${label}(...) is given '${callback.text}', which docgen could not trace to a function, so the matchers it adds are not documented.`, callback.text);
  }
  if (group.tally.routes > 0 && group.tally.unresolved === 0 && !graph.limitReported) return true;
  if (group.tally.routes === 0 && group.tally.unresolved === 0) {
    report(graph, frame, call, 'go-route-group-unresolved', `${label}(...) hands its callback a ${method.spec.name}, but docgen saw no matcher added to it, so only the catch-all is documented.`, callback.text);
  }
  return false;
}

/** The catch-all's path without its last segment, when that segment is the parameter the matchers are tried on. */
function basePath(routePath: string, capture: string): string | undefined {
  const name = /\/(?:\*(\w*)|\{(\w+)\.\.\.\})$/.exec(routePath);
  if (name === null) return undefined;
  return (name[1] ?? name[2] ?? '') === (capture === '*' ? '' : capture) ? routePath.slice(0, name.index) : undefined;
}

function unresolved(graph: RouteGraph, frame: Frame, call: CallExpr, group: DispatchValue, message: string, expression: string, kind = 'go-route-group-unresolved', affects: readonly string[] = []): void {
  group.tally.unresolved += 1;
  report(graph, frame, call, kind, message, expression, affects);
}

/** A group handed to code docgen does not follow may gain matchers there. */
export function dispatchEscapes(graph: RouteGraph, frame: Frame, call: CallExpr, label: string, values: readonly (AnyValue | undefined)[]): void {
  values.forEach((value, index) => {
    if (value?.kind !== 'dispatch') return;
    unresolved(graph, frame, call, value, `${label}(...) is passed the ${value.spec.name} '${call.args[index]?.text ?? ''}', but docgen could not follow the call, so any matchers it adds are not documented.`, call.text);
  });
}

/** A call whose target is known but was not evaluated: too deep, recursive, or the group is not bound to a name there. */
export function dispatchNotFollowed(graph: RouteGraph, target: Located, values: readonly (AnyValue | undefined)[]): void {
  for (const value of values) {
    if (value?.kind !== 'dispatch') continue;
    value.tally.unresolved += 1;
    graph.gaps.push({
      extractor: 'endpoints',
      kind: 'go-route-group-unresolved',
      message: `${target.fn.name}(...) is passed a ${value.spec.name}, but docgen did not follow that call (it is recursive, too deep, or does not name the parameter), so any matchers it adds are not documented.`,
      source: { file: target.analysis.file, line: target.fn.line },
      framework: 'go',
      expression: target.fn.name,
    });
  }
}

/** A method called on the group object. */
export function dispatchCall(graph: RouteGraph, frame: Frame, call: CallExpr, group: DispatchValue, name: string): AnyValue | undefined {
  const spec = group.spec;
  const matcher = spec.matchers.get(name);
  if (matcher !== undefined) {
    addMatcher(graph, frame, call, group, matcher);
    return undefined;
  }
  const compiler = spec.compilers.get(name);
  if (compiler !== undefined) {
    evaluateArgs(graph, frame, call.args);
    return compiledPattern(graph, frame, call, compiler);
  }
  const nested = spec.groups.get(name);
  if (nested !== undefined) {
    nestedGroup(graph, frame, call, group, nested);
    return undefined;
  }
  const values = evaluateArgs(graph, frame, call.args);
  const rest = spec.uses.get(name);
  if (rest !== undefined) group.middleware.push(...spreadArgs(frame, call.args.slice(rest), call.spread).list);
  const reason = spec.unproven.get(name);
  if (reason !== undefined) {
    unresolved(graph, frame, call, group, `${labelOf(call)}(...) changes what a ${spec.name} matches in a way docgen could not follow (${reason}), so it is not documented.`, call.text);
  }
  dispatchEscapes(graph, frame, call, labelOf(call), values);
  return undefined;
}

/** `g.Group("/x", func() {...}, mw...)` on a group that keeps its own prefix stack. */
function nestedGroup(graph: RouteGraph, frame: Frame, call: CallExpr, group: DispatchValue, method: WrapperGroup): void {
  const pathArg = call.args[method.path];
  const callback = call.args[method.fn];
  evaluateArgs(graph, frame, call.args.filter((_, index) => index !== method.fn));
  if (pathArg === undefined || callback === undefined) return;
  const prefix = exactString(graph, frame, pathArg);
  const saved = { prefix: group.prefix, middleware: group.middleware };
  group.prefix = prefix === undefined || saved.prefix === undefined ? undefined : `${saved.prefix}${prefix}`;
  if (method.middleware !== undefined) group.middleware = [...saved.middleware, ...spreadArgs(frame, call.args.slice(method.middleware), call.spread).list];
  try {
    const value = callback.kind === 'func' ? undefined : evaluateExpression(graph, frame, callback);
    if (callback.kind === 'func') evaluateLiteral(graph, frame, callback, new Map());
    else if (value?.kind === 'func' && value.deferred === true) invoke(graph, frame, value, []);
    else unresolved(graph, frame, call, group, `${labelOf(call)}(...) is given '${callback.text}' rather than a function literal, so matchers it adds are not documented.`, callback.text);
  } finally {
    group.prefix = saved.prefix;
    group.middleware = saved.middleware;
  }
}

/** A string docgen knows exactly: literals, constants and locals assigned once, no helper calls read as the identity. */
function exactString(graph: RouteGraph, frame: Frame, arg: GoExpr): string | undefined {
  return graph.constants.evaluate(arg, graph.scope(frame.analysis), { helpers: false, local: (name) => localStringValue(frame, name) })?.value;
}

/** `g.PatternRegexp("/<name>", mw...)`: the pattern, kept until a matcher is added with it. */
export function compiledPattern(graph: RouteGraph, frame: Frame, call: CallExpr, compiler: DispatchCompiler): PatternValue | undefined {
  const arg = call.args[compiler.pattern];
  const text = arg === undefined ? undefined : exactString(graph, frame, arg);
  if (text === undefined) return undefined;
  return {
    kind: 'pattern',
    type: compiler.type,
    text,
    syntax: compiler.syntax,
    middleware: compiler.middleware === undefined ? [] : spreadArgs(frame, call.args.slice(compiler.middleware), call.spread).list,
  };
}

/** `g.MatchPath("GET,HEAD", "/<ref:*>/status", mw..., h)`: one route per method. */
function addMatcher(graph: RouteGraph, frame: Frame, call: CallExpr, group: DispatchValue, matcher: DispatchMatcher): void {
  const values = evaluateArgs(graph, frame, call.args);
  const label = labelOf(call);
  const rest = matcher.handlers.rest === undefined ? { list: [], spread: false } : spreadArgs(frame, call.args.slice(matcher.handlers.rest), call.spread);
  const single = matcher.handlers.handler === undefined ? undefined : call.args[matcher.handlers.handler];
  const own = single === undefined ? rest : { list: [...(rest.spread ? rest.list.slice(0, -1) : rest.list), single], spread: false };
  const last = own.spread ? undefined : own.list[own.list.length - 1];
  const affects = last === undefined ? [] : [middlewareName(last)];

  const arg = call.args[matcher.pattern];
  const value = values[matcher.pattern];
  const known = arg?.kind !== 'ident' || frame.singleAssigned.has(arg.name);
  const compiled = matcher.compiled !== undefined && value?.kind === 'pattern' && value.type === matcher.compiled && known ? value : undefined;
  const text = matcher.syntax === undefined ? compiled?.text : arg === undefined ? undefined : exactString(graph, frame, arg);
  const syntax = matcher.syntax ?? compiled?.syntax;
  const prefix = matcher.join === undefined ? '' : group.prefix === undefined ? undefined : `${group.prefix}${matcher.join}`;
  const path = text === undefined || prefix === undefined || syntax === undefined ? undefined : patternPath(syntax, `${prefix}${text}`);
  const written = arg?.text ?? '';
  if (path === undefined || group.base === undefined) {
    const why =
      path === undefined
        ? text === undefined || prefix === undefined ? 'is computed' : `("${text}") cannot be written as a path`
        : 'is tried on something other than the end of its catch-all\'s path';
    unresolved(graph, frame, call, group, `The pattern of ${label}(..., ${written}, ...) ${why}, so the route is not documented; the catch-all it is matched under is.`, written, 'go-route-path-unresolved', affects);
    return;
  }

  let listed: readonly string[];
  if ('fixed' in matcher.method) listed = matcher.method.fixed;
  else {
    const methodArg = call.args[matcher.method.param];
    const methods = methodArg === undefined ? undefined : exactString(graph, frame, methodArg);
    if (methods === undefined) {
      unresolved(graph, frame, call, group, `The HTTP method of ${label}(${methodArg?.text ?? ''}, ...) is computed, so the route is not documented; the catch-all it is matched under is.`, methodArg?.text ?? '', 'go-route-method-unresolved', affects);
      return;
    }
    const { separator } = matcher.method;
    listed = (separator === undefined ? [methods] : methods.split(separator)).map((item) => item.trim()).filter((item) => item !== '');
  }
  const site = { file: frame.analysis.file, line: call.line };
  const handlers = [...group.middleware, ...(compiled?.middleware ?? []), ...own.list];
  const methods: readonly HttpMethod[] = listedMethods(graph, frame, call, listed, `${label}(...)`);
  for (const item of methods) pushRoute(graph, frame, site, group.router, item, `${group.base}/${path}`, handlers, group.viaHelper, own.spread, false, false);
  group.tally.routes += methods.length;
}

/**
 * A call's trailing arguments. `list...` of a local slice assigned once from a
 * literal is its elements; any other spread slice stays the name it was
 * written with, and `spread` says its contents are not known.
 */
export function spreadArgs(frame: Frame, args: readonly GoExpr[], spread: boolean): { list: readonly GoExpr[]; spread: boolean } {
  const last = args[args.length - 1];
  if (!spread || last === undefined) return { list: args, spread: false };
  const slice = last.kind === 'ident' && frame.singleAssigned.has(last.name) ? frame.env.get(last.name) : undefined;
  return slice?.kind === 'slice' ? { list: [...args.slice(0, -1), ...slice.elements], spread: false } : { list: args, spread: true };
}

/** A matcher added to a group docgen was never handed: a function nothing traceable calls. */
export function auditDispatch(graph: RouteGraph, frame: Frame, call: CallExpr, name: string, receiver: AnyValue | undefined): void {
  if (receiver?.kind !== 'typed' || receiver.type.dir === undefined || call.callee.kind !== 'selector') return;
  const spec = graph.dispatchNamed(receiver.type.dir, receiver.type.name);
  if (spec === undefined || !(spec.matchers.has(name) || spec.unproven.has(name))) return;
  graph.unproven.push({
    fn: fnKey(frame.owner),
    receiver: call.callee.operand.kind === 'ident' ? call.callee.operand.name : '',
    gap: {
      extractor: 'endpoints',
      kind: 'go-route-group-unresolved',
      message: `${labelOf(call)}(...) adds a matcher to a ${spec.name} docgen could not trace to the catch-all it is served under, so it is not documented.`,
      source: { file: frame.analysis.file, line: call.line },
      framework: 'go',
      expression: call.text.replace(/\s+/g, ' ').trim(),
    },
  });
}
