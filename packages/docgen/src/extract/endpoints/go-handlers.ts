import type { SourceRef } from '../../types/core.js';
import type { ShapeRef } from '../../types/entries.js';
import { baseTypeName, dottedName } from './go-syntax.js';
import type { GoExpr, GoParam, GoStmt } from './go-syntax.js';
import { visitStatements } from './go-eval.js';
import { fnKey } from './go-routes.js';
import type { Frame, GoFileAnalysis, Located, RouteGraph } from './go-routes.js';

/**
 * What a route's handler argument says beyond its name: where the handler is
 * declared, the wrappers around it (`auth(h)` is middleware), whether it
 * upgrades the connection to a WebSocket, and the request and response types
 * it binds and writes when those are unambiguous.
 *
 * Only the handler body docgen resolved is read: a call into another function
 * that upgrades or binds is not followed, so nothing here is inferred from
 * code that is not on the handler's own lines.
 */

export interface HandlerInfo {
  readonly ref?: SourceRef;
  /** Wrapper calls around the handler, outermost first: `bouncer.AdminAccess(httperror.LoggerHandler(h))`. */
  readonly wrappers: readonly string[];
  readonly websocket: boolean;
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
}

/** Context methods that decode the request body into their argument. */
const BIND_METHODS: ReadonlySet<string> = new Set([
  'ShouldBindJSON',
  'BindJSON',
  'ShouldBind',
  'Bind',
  'ShouldBindXML',
  'BindXML',
  'ShouldBindYAML',
  'BindYAML',
  'ShouldBindTOML',
  'BodyParser',
]);
/** Context methods that write their last argument as the response body. */
const RESPONSE_METHODS: ReadonlySet<string> = new Set(['JSON', 'IndentedJSON', 'PureJSON', 'SecureJSON', 'AsciiJSON', 'XML', 'YAML', 'JSONPretty']);
/** Untyped containers: a response written as one of these has no named shape. */
const UNTYPED = /^(?:\*?(?:gin\.H|fiber\.Map|echo\.Map|map\[.*|\[\]any|\[\]interface\{\}|any|interface\{\}|string|\[\]byte|error))$/;
/** `http.StatusOK`-style names of 2xx statuses. */
const SUCCESS_STATUS = /^http\.Status(?:OK|Created|Accepted|NonAuthoritativeInfo|NoContent|ResetContent|PartialContent|MultiStatus|AlreadyReported|IMUsed)$/;

const WEBSOCKET_IMPORTS = {
  gorilla: 'github.com/gorilla/websocket',
  nhooyr: ['nhooyr.io/websocket', 'github.com/coder/websocket'],
  fiber: ['github.com/gofiber/websocket', 'github.com/gofiber/contrib/websocket'],
  xnet: 'golang.org/x/net/websocket',
} as const;

/** Handler bodies already read, per evaluation: a handler registered on several routes is read once. */
const caches = new WeakMap<RouteGraph, Map<string, Omit<HandlerInfo, 'ref' | 'wrappers'>>>();

export function describeHandler(graph: RouteGraph, frame: Frame, handler: GoExpr): HandlerInfo {
  const wrappers: string[] = [];
  let current = handler;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current.kind === 'unary' && current.operator === '&') {
      current = current.operand;
      continue;
    }
    if (current.kind !== 'call') break;
    // Fiber's `websocket.New(fn)` and x/net's `websocket.Handler(fn)` are the upgrade itself.
    const upgradeBuilder = websocketHandlerBuilder(graph, frame.analysis, current);
    if (upgradeBuilder !== undefined) {
      const inner = current.args[0];
      const located = inner === undefined ? undefined : resolveFunction(graph, frame, inner);
      return { wrappers, websocket: true, ...(located === undefined ? {} : { ref: refOf(located) }) };
    }
    const name = dottedName(current.callee);
    const only = current.args.length === 1 && !current.spread ? current.args[0] : undefined;
    if (name === undefined || only === undefined || !isHandlerLike(graph, frame, only)) break;
    // `http.HandlerFunc(f)` is a conversion, not a wrapper.
    if (!/^http\.HandlerFunc$/.test(name)) wrappers.push(name);
    current = only;
  }

  if (current.kind === 'func') return { wrappers, ...inspect(graph, frame.analysis, current.params, current.body, `${frame.analysis.file}#${current.line}:${current.column}`) };
  if (current.kind !== 'ident' && current.kind !== 'selector') return { wrappers, websocket: false };
  const located = resolveFunction(graph, frame, current);
  if (located === undefined) return { wrappers, websocket: false };
  return { wrappers, ref: refOf(located), ...inspect(graph, located.analysis, located.fn.params, located.fn.body, fnKey(located)) };
}

function refOf(located: Located): SourceRef {
  return { file: located.analysis.file, line: located.fn.line };
}

/** The single repository function or method a handler expression names. */
function resolveFunction(graph: RouteGraph, frame: Frame, expr: GoExpr): Located | undefined {
  if (expr.kind === 'ident') {
    if (frame.locals.has(expr.name)) return undefined;
    const targets = graph.functionsNamed(frame.analysis.dir, expr.name);
    return targets.length === 1 ? targets[0] : undefined;
  }
  if (expr.kind !== 'selector' || expr.operand.kind !== 'ident') return undefined;
  const operand = expr.operand.name;
  if (!frame.locals.has(operand) && !frame.env.has(operand) && graph.aliases(frame.analysis).has(operand)) {
    const dir = graph.dirOfAlias(frame.analysis, operand);
    const targets = dir === undefined ? [] : graph.functionsNamed(dir, expr.field);
    return targets.length === 1 ? targets[0] : undefined;
  }
  const value = frame.env.get(operand);
  const targets = graph.methodsNamed(frame.analysis.dir, expr.field, value?.kind === 'typed' ? value.type : undefined);
  return targets.length === 1 ? targets[0] : undefined;
}

/** Can this expression be a handler: a function literal, a function reference, or a call that wraps one? */
function isHandlerLike(graph: RouteGraph, frame: Frame, expr: GoExpr): boolean {
  if (expr.kind === 'func') return true;
  if (expr.kind === 'ident' || expr.kind === 'selector') return resolveFunction(graph, frame, expr) !== undefined;
  if (expr.kind === 'call') {
    const only = expr.args.length === 1 && !expr.spread ? expr.args[0] : undefined;
    return only !== undefined && isHandlerLike(graph, frame, only);
  }
  return false;
}

function importOf(graph: RouteGraph, analysis: GoFileAnalysis, alias: string): string | undefined {
  return graph.aliases(analysis).get(alias);
}

function websocketHandlerBuilder(graph: RouteGraph, analysis: GoFileAnalysis, call: Extract<GoExpr, { kind: 'call' }>): string | undefined {
  if (call.callee.kind !== 'selector' || call.callee.operand.kind !== 'ident') return undefined;
  const importPath = importOf(graph, analysis, call.callee.operand.name);
  if (importPath === undefined) return undefined;
  const fiber = WEBSOCKET_IMPORTS.fiber.some((item) => importPath === item || importPath.startsWith(`${item}/`));
  if (fiber && call.callee.field === 'New') return importPath;
  if (importPath === WEBSOCKET_IMPORTS.xnet && (call.callee.field === 'Handler' || call.callee.field === 'Server')) return importPath;
  return undefined;
}

function inspect(
  graph: RouteGraph,
  analysis: GoFileAnalysis,
  params: readonly GoParam[],
  body: readonly GoStmt[],
  key: string,
): Omit<HandlerInfo, 'ref' | 'wrappers'> {
  let cache = caches.get(graph);
  if (cache === undefined) {
    cache = new Map();
    caches.set(graph, cache);
  }
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const result = inspectBody(graph, analysis, params, body);
  cache.set(key, result);
  return result;
}

function inspectBody(graph: RouteGraph, analysis: GoFileAnalysis, params: readonly GoParam[], body: readonly GoStmt[]): Omit<HandlerInfo, 'ref' | 'wrappers'> {
  const aliases = graph.aliases(analysis);
  const pathOf = (alias: string): string | undefined => aliases.get(alias);
  // Locals whose type the body states: `var req T`, `req := T{}`, `req := &T{}`, `req := new(T)`.
  const types = new Map<string, string>();
  const contexts = new Set<string>();
  for (const param of params) {
    if (param.name === '') continue;
    types.set(param.name, param.type);
    if (/^(?:\*gin\.Context|echo\.Context|\*fiber\.Ctx|fiber\.Ctx|\*http\.Request|http\.ResponseWriter)$/.test(param.type)) contexts.add(param.name);
  }
  const typeOfValue = (value: GoExpr): string | undefined => {
    const inner = value.kind === 'unary' && value.operator === '&' ? value.operand : value;
    if (inner.kind === 'composite' && inner.type !== '') return inner.type;
    if (inner.kind === 'call' && inner.callee.kind === 'ident' && inner.callee.name === 'new' && inner.args.length === 1) return (inner.args[0] as GoExpr).text;
    return undefined;
  };
  const conflicting = new Set<string>();
  const declare = (name: string, type: string | undefined): void => {
    if (type === undefined) {
      conflicting.add(name);
      return;
    }
    const existing = types.get(name);
    if (existing !== undefined && existing !== type) conflicting.add(name);
    types.set(name, type);
  };
  visitStatements(
    body,
    (stmt) => {
      if (stmt.kind === 'var') stmt.names.forEach((name, index) => declare(name, stmt.type ?? (stmt.values[index] === undefined ? undefined : typeOfValue(stmt.values[index] as GoExpr))));
      if (stmt.kind === 'assign' && stmt.operator === ':=') {
        stmt.targets.forEach((target, index) => {
          if (target.kind !== 'ident') return;
          const value = stmt.values.length === stmt.targets.length ? stmt.values[index] : undefined;
          declare(target.name, value === undefined ? undefined : typeOfValue(value));
        });
      }
    },
    () => undefined,
  );
  const typeOf = (expr: GoExpr): string | undefined => {
    const inner = expr.kind === 'unary' && expr.operator === '&' ? expr.operand : expr;
    if (inner.kind === 'ident') return conflicting.has(inner.name) ? undefined : types.get(inner.name);
    return typeOfValue(inner);
  };

  let websocket = false;
  const requests = new Set<string>();
  const responses = new Set<string>();
  visitStatements(
    body,
    () => undefined,
    (expr) => {
      if (expr.kind !== 'call' || expr.callee.kind !== 'selector') return;
      const callee = expr.callee;
      const method = callee.field;
      const receiver = callee.operand;
      const receiverName = receiver.kind === 'ident' ? receiver.name : undefined;
      const receiverImport = receiverName === undefined ? undefined : pathOf(receiverName);

      // WebSocket upgrades: gorilla `upgrader.Upgrade(w, r, h)`, nhooyr/coder `websocket.Accept(w, r, opts)`.
      if (method === 'Upgrade' && expr.args.length === 3 && isGorillaUpgrader(graph, analysis, receiver, types)) websocket = true;
      if (receiverImport === WEBSOCKET_IMPORTS.gorilla && method === 'Upgrade') websocket = true;
      if (receiverImport !== undefined && (WEBSOCKET_IMPORTS.nhooyr as readonly string[]).some((item) => receiverImport === item || receiverImport.startsWith(`${item}/`)) && method === 'Accept') websocket = true;

      // Request bodies: `c.ShouldBindJSON(&req)`, `json.NewDecoder(r.Body).Decode(&req)`, `json.Unmarshal(b, &req)`.
      if (receiverName !== undefined && contexts.has(receiverName) && BIND_METHODS.has(method) && expr.args.length === 1) addShape(requests, typeOf(expr.args[0] as GoExpr));
      if (method === 'Decode' && expr.args.length === 1 && isJsonDecoderOfRequest(receiver, contexts, pathOf)) addShape(requests, typeOf(expr.args[0] as GoExpr));
      if (receiverImport === 'encoding/json' && method === 'Unmarshal' && expr.args.length === 2) addShape(requests, typeOf(expr.args[1] as GoExpr));
      // Fiber v3: `c.Bind().Body(&req)` / `.JSON(&req)`.
      if ((method === 'Body' || method === 'JSON') && receiver.kind === 'call' && receiver.callee.kind === 'selector' && receiver.callee.field === 'Bind' && expr.args.length === 1) {
        const base = receiver.callee.operand;
        if (base.kind === 'ident' && contexts.has(base.name)) addShape(requests, typeOf(expr.args[0] as GoExpr));
        return;
      }

      // Responses: `c.JSON(200, resp)`, Fiber `c.JSON(resp)` / `c.Status(201).JSON(resp)`, `json.NewEncoder(w).Encode(resp)`.
      if (RESPONSE_METHODS.has(method)) {
        const contextReceiver = receiverName !== undefined && contexts.has(receiverName) ? receiverName : statusChainContext(receiver, contexts);
        if (contextReceiver === undefined) return;
        const status = expr.args.length === 2 ? expr.args[0] : receiver.kind === 'call' ? receiver.args[0] : undefined;
        const success = status === undefined ? true : isSuccess(status, pathOf);
        if (success === false) return;
        const value = expr.args[expr.args.length - 1];
        if (success === undefined) responses.add(UNKNOWN);
        else if (value !== undefined && (expr.args.length === 2 || expr.args.length === 1)) addShape(responses, typeOf(value));
      }
      if (method === 'Encode' && expr.args.length === 1 && receiver.kind === 'call' && dottedName(receiver.callee) !== undefined) {
        const encoder = receiver.callee;
        if (encoder.kind === 'selector' && encoder.field === 'NewEncoder' && encoder.operand.kind === 'ident' && pathOf(encoder.operand.name) === 'encoding/json') {
          addShape(responses, typeOf(expr.args[0] as GoExpr));
        }
      }
    },
  );

  const request = requests.size === 1 ? shapeRef(graph, analysis, [...requests][0] as string) : undefined;
  const response = responses.size === 1 ? shapeRef(graph, analysis, [...responses][0] as string) : undefined;
  return {
    websocket,
    ...(request === undefined ? {} : { requestShape: request }),
    ...(response === undefined ? {} : { responseShape: response }),
  };
}

/** Markers that keep a shape set ambiguous: a body docgen could not type, or an untyped map. */
const UNKNOWN = '\u0000unknown';
const UNTYPED_MARK = '\u0000untyped';

function addShape(into: Set<string>, type: string | undefined): void {
  // Two writes, one unreadable or a bare map, have no single shape.
  if (type === undefined) into.add(UNKNOWN);
  else if (UNTYPED.test(type)) into.add(UNTYPED_MARK);
  else into.add(type.replace(/^\*/, ''));
}

/** True for a 2xx status, false for any other, undefined when the status is computed. */
function isSuccess(status: GoExpr, pathOf: (alias: string) => string | undefined): boolean | undefined {
  if (status.kind === 'other' && /^\d+$/.test(status.text)) {
    const code = Number(status.text);
    return code >= 200 && code < 300;
  }
  if (status.kind === 'selector' && status.operand.kind === 'ident' && pathOf(status.operand.name) === 'net/http') {
    return /^Status/.test(status.field) ? SUCCESS_STATUS.test(`http.${status.field}`) : undefined;
  }
  return undefined;
}

/** `c.Status(201).JSON(v)`: the context a status chain starts from. */
function statusChainContext(receiver: GoExpr, contexts: ReadonlySet<string>): string | undefined {
  if (receiver.kind !== 'call' || receiver.callee.kind !== 'selector' || receiver.callee.field !== 'Status') return undefined;
  const base = receiver.callee.operand;
  return base.kind === 'ident' && contexts.has(base.name) ? base.name : undefined;
}

function isJsonDecoderOfRequest(receiver: GoExpr, contexts: ReadonlySet<string>, pathOf: (alias: string) => string | undefined): boolean {
  if (receiver.kind !== 'call' || receiver.callee.kind !== 'selector' || receiver.callee.field !== 'NewDecoder') return false;
  const pkg = receiver.callee.operand;
  if (pkg.kind !== 'ident' || pathOf(pkg.name) !== 'encoding/json') return false;
  const source = receiver.args[0];
  return source?.kind === 'selector' && source.field === 'Body' && source.operand.kind === 'ident' && contexts.has(source.operand.name);
}

/** Is this receiver a gorilla `websocket.Upgrader`: a typed local, a package variable, or a struct field of that type? */
function isGorillaUpgrader(graph: RouteGraph, analysis: GoFileAnalysis, receiver: GoExpr, types: ReadonlyMap<string, string>): boolean {
  const isUpgraderType = (type: string | undefined): boolean => {
    if (type === undefined) return false;
    const match = /^([A-Za-z_]\w*)\.Upgrader$/.exec(baseTypeName(type));
    return match !== null && graph.aliases(analysis).get(match[1] as string) === WEBSOCKET_IMPORTS.gorilla;
  };
  if (receiver.kind === 'ident') {
    if (isUpgraderType(types.get(receiver.name))) return true;
    for (const other of graph.analyses) {
      if (other.dir !== analysis.dir) continue;
      const declared = other.model.packageVars.find((item) => item.name === receiver.name);
      if (declared === undefined) continue;
      const valueType = declared.value?.kind === 'composite' ? declared.value.type : declared.value?.kind === 'unary' && declared.value.operand.kind === 'composite' ? declared.value.operand.type : undefined;
      const type = declared.type ?? valueType;
      if (type === undefined) continue;
      const match = /^([A-Za-z_]\w*)\.Upgrader$/.exec(baseTypeName(type));
      if (match !== null && graph.aliases(other).get(match[1] as string) === WEBSOCKET_IMPORTS.gorilla) return true;
    }
    return false;
  }
  if (receiver.kind === 'selector') {
    for (const other of graph.analyses) {
      if (other.dir !== analysis.dir) continue;
      for (const struct of other.model.structs) {
        const declared = struct.fields.find((item) => item.name === receiver.field);
        if (declared === undefined) continue;
        const match = /^([A-Za-z_]\w*)\.Upgrader$/.exec(baseTypeName(declared.type));
        if (match !== null && graph.aliases(other).get(match[1] as string) === WEBSOCKET_IMPORTS.gorilla) return true;
      }
    }
  }
  return false;
}

function shapeRef(graph: RouteGraph, analysis: GoFileAnalysis, type: string): ShapeRef | undefined {
  if (type === UNKNOWN || type === UNTYPED_MARK) return undefined;
  const ref = graph.typeRef(analysis, type);
  const declared = ref.dir === undefined ? undefined : graph.struct(ref.dir, ref.name);
  return {
    name: type,
    kind: 'go',
    ...(declared === undefined ? {} : { source: { file: declared.file, line: declared.struct.line } }),
  };
}
