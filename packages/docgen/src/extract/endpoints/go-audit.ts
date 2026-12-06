import { isKnownNonRouterType } from './go-frameworks.js';
import { rootIdentifier } from './go-syntax.js';
import type { GoExpr } from './go-syntax.js';
import { fnKey } from './go-routes.js';
import type { Frame, RouteGraph, Value } from './go-routes.js';
import type { CallExpr } from './go-eval.js';

/**
 * The completeness audit: a call that has the shape of a route registration
 * on a receiver docgen could not prove to be a router.
 *
 * Such calls used to vanish. They are not published — HTTP clients, caches
 * and session stores share the routers' method names — but each one is a gap,
 * so a router docgen does not read (a wrapper type of the repository, an
 * unsupported library, a router lost in a map) is visible instead of silent.
 *
 * Two filters keep the audit to calls that really look like registrations:
 * the receiver is not of a type known never to be a router (a request
 * context, a `*http.Request`, `url.Values`, ...), and the arguments have a
 * registration's shape — a path (a string starting with `/`, or a Go 1.22
 * `"GET /x"` pattern) followed by something that can be a handler.
 */

/** Names whose first argument (or second, after a method) is a path, followed by a handler. */
const PATH_THEN_HANDLER = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Get|Post|Put|Patch|Delete|Head|Options|Any|All|Handle|HandleFunc|Method|MethodFunc|Add|Handler|HandlerFunc|Match)$/;
/** Names that structure a router under a path: a group, a sub-route, a mount. */
const PATH_STRUCTURE = /^(?:Group|Route|Mount|PathPrefix|Path)$/;

export function auditCall(graph: RouteGraph, frame: Frame, call: CallExpr, name: string, receiver: Value | undefined): void {
  if (frame.analysis.support === true) return;
  if (receiver?.kind === 'typed' && isKnownNonRouterType(receiver.type.text)) return;
  if (receiver?.kind === 'string' || receiver?.kind === 'slice') return;
  const callee = call.callee;
  if (callee.kind !== 'selector') return;
  const path = registrationPath(graph, frame, call, name);
  if (path === undefined) return;
  const label = `${callee.operand.text}.${name}`;
  graph.unproven.push({
    fn: fnKey(frame.owner),
    receiver: rootIdentifier(callee.operand) ?? '',
    gap: {
      extractor: 'endpoints',
      kind: 'go-route-group-unresolved',
      message:
        `${label}("${path}", ...) looks like a route registration, but docgen could not prove '${callee.operand.text}' is a router, ` +
        'so it is not documented.',
      source: { file: frame.analysis.file, line: call.line },
    },
  });
}

/** The path a registration-shaped call names, or undefined when the call does not have that shape. */
function registrationPath(graph: RouteGraph, frame: Frame, call: CallExpr, name: string): string | undefined {
  const stringAt = (index: number): string | undefined => {
    const arg = call.args[index];
    return arg === undefined ? undefined : graph.constants.evaluate(arg, graph.scope(frame.analysis), { helpers: true })?.value;
  };
  if (PATH_STRUCTURE.test(name)) {
    const path = stringAt(0);
    if (path === undefined || !path.startsWith('/')) return undefined;
    if (name === 'Mount' && !isHandlerShaped(call.args[1])) return undefined;
    return path;
  }
  if (!PATH_THEN_HANDLER.test(name)) return undefined;
  for (const index of [0, 1]) {
    const path = stringAt(index);
    if (path === undefined || !(path.startsWith('/') || /^[A-Z]+ \/\S*$/.test(path))) continue;
    const rest = call.args.slice(index + 1);
    return rest.some(isHandlerShaped) ? path : undefined;
  }
  return undefined;
}

/** Could this argument be a handler? Not a literal, not `nil`, not `&out`, not a one-letter value. */
function isHandlerShaped(arg: GoExpr | undefined): boolean {
  if (arg === undefined) return false;
  switch (arg.kind) {
    case 'func':
    case 'call':
      return true;
    case 'ident':
      // A one-letter value is a context or a buffer, not a handler.
      return !/^(?:nil|true|false)$/.test(arg.name) && arg.name.length > 1;
    case 'selector':
      return true;
    default:
      return false;
  }
}
