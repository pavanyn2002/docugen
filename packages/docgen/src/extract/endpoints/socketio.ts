import type { Gap, SourceRef } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { resolveRelativeImport } from '../../util/modules.js';
import { interceptorLabel } from '../proto/source-text.js';
import type { SourceText } from './nest-gateways.js';

/**
 * socket.io servers (Node).
 *
 * A server is `new Server(httpServer)` (imported from `socket.io`) or
 * `require('socket.io')(server)`. Each namespace it serves is a connection
 * endpoint (`WS /` for the main namespace, `WS /admin` for `io.of('/admin')`),
 * and each `socket.on('event', ...)` inside a `connection` handler is an event
 * (`EVENT /admin#event`). Handlers registered by a function the connection
 * handler passes the socket to (`registerOrderHandlers(io, socket)`, the
 * pattern socket.io's documentation recommends) are followed, in the same file
 * or a relatively imported one.
 *
 * Middleware: `io.use(fn)` runs for the main namespace only (socket.io v3+),
 * `nsp.use(fn)` for its namespace, both before a connection is accepted; they
 * are the guards of the connection and of every event on it. `socket.use(fn)`
 * inside the connection handler runs before every event of that socket.
 * The lifecycle events `disconnect`, `disconnecting` and `error` are not
 * events a client sends, and are left out.
 */

const LIFECYCLE = new Set(['disconnect', 'disconnecting', 'error', 'connect_error']);

interface Namespace {
  path: string | undefined;
  readonly source: SourceRef & { line: number };
  readonly middleware: string[];
  readonly events: Map<string, { source: SourceRef & { line: number }; middleware: readonly string[] }>;
}

/**
 * @param scopeOf the workspace a file belongs to: namespaces of the same path in
 *   two workspaces are two servers, not one.
 */
export function readSocketIo(
  sources: readonly SourceText[],
  scopeOf: (file: string) => string = () => '',
): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const gaps: Gap[] = [];
  const files = new Set(sources.map((source) => source.file));
  const parsedCache = new Map<string, ts.SourceFile | undefined>();
  const textOf = new Map(sources.map((source) => [source.file, source.text]));
  const parse = (file: string): ts.SourceFile | undefined => {
    if (parsedCache.has(file)) return parsedCache.get(file);
    const text = textOf.get(file);
    const parsed = text === undefined ? undefined : parseSourceFile(file, text);
    parsedCache.set(file, parsed);
    return parsed;
  };
  /** Namespaces by path ('' key for a namespace whose path is computed, per site). */
  const namespaces = new Map<string, Namespace>();
  const namespace = (nsPath: string | undefined, source: SourceRef & { line: number }): Namespace => {
    const key = `${scopeOf(source.file)}\u0000${nsPath ?? `?${source.file}:${source.line}`}`;
    let found = namespaces.get(key);
    if (found === undefined) {
      found = { path: nsPath, source, middleware: [], events: new Map() };
      namespaces.set(key, found);
    }
    return found;
  };

  for (const sourceText of sources) {
    if (!/socket\.io['"]/.test(sourceText.text)) continue;
    const source = parse(sourceText.file);
    if (source === undefined) continue;
    const file = sourceText.file;
    const serverNames = socketIoServerNames(source);
    if (serverNames.servers.size === 0 && serverNames.typed.size === 0) continue;
    const isServer = (node: ts.Expression): boolean =>
      ts.isIdentifier(node) && (serverNames.servers.has(node.text) || serverNames.typed.has(node.text));
    /** The namespace an expression denotes: `io` → '/', `io.of('/x')` → '/x', a variable bound to either. */
    const namespaceVariables = new Map<string, string | undefined>();
    const namespaceOf = (node: ts.Expression): { path: string | undefined } | undefined => {
      if (isServer(node)) return { path: '/' };
      if (ts.isIdentifier(node) && namespaceVariables.has(node.text)) return { path: namespaceVariables.get(node.text) };
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'of' &&
        isServer(node.expression.expression)) {
        const literal = literalString(node.arguments[0]);
        return { path: literal === undefined ? undefined : literal.startsWith('/') ? literal : `/${literal}` };
      }
      return undefined;
    };

    // Servers created here are namespaces even before anything listens on them.
    for (const name of serverNames.servers) {
      const site = serverNames.sites.get(name);
      if (site !== undefined) namespace('/', positionOf(source, site, file));
    }

    walk(source, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
        const ns = namespaceOf(node.initializer);
        if (ns !== undefined && !isServer(node.name)) namespaceVariables.set(node.name.text, ns.path);
      }
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const method = node.expression.name.text;
      const ns = namespaceOf(node.expression.expression);
      if (ns === undefined) return;
      const site = positionOf(source, node, file);
      if (ns.path === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-path-computed',
          message: `io.of(${(node.expression.expression as ts.CallExpression).arguments?.[0]?.getText(source) ?? ''}) names a namespace with an expression that is not a literal (a dynamic namespace), so its path is not established.`,
          source: site,
        });
      }
      const target = namespace(ns.path, site);
      if (method === 'use') {
        for (const argument of node.arguments) {
          const label = interceptorLabel(argument.getText(source));
          if (label !== undefined && !target.middleware.includes(label)) target.middleware.push(label);
        }
        return;
      }
      if ((method === 'on' || method === 'once') && ['connection', 'connect'].includes(literalString(node.arguments[0]) ?? '')) {
        const handler = node.arguments[1];
        if (handler !== undefined) readConnectionHandler(source, file, handler, target, 0);
      }
    });
  }

  /** `socket.on('event', ...)` in a connection handler, following functions the socket is passed to. */
  function readConnectionHandler(source: ts.SourceFile, file: string, handler: ts.Node, target: Namespace, depth: number, socketIndex = 0): void {
    const fn = resolveFunction(source, handler);
    if (fn === undefined || depth > 3) return;
    const parameter = fn.parameters[socketIndex];
    if (parameter === undefined || !ts.isIdentifier(parameter.name)) return;
    const socket = parameter.name.text;
    const socketMiddleware: string[] = [];
    walk(fn.body ?? fn, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === socket) {
        const method = callee.name.text;
        if (method === 'use') {
          for (const argument of node.arguments) {
            const label = interceptorLabel(argument.getText(source));
            if (label !== undefined) socketMiddleware.push(label);
          }
          return;
        }
        if (method !== 'on' && method !== 'once') return;
        const site = positionOf(source, node, file);
        const event = literalString(node.arguments[0]);
        if (event === undefined) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'realtime-event-name-computed',
            message: `${socket}.${method}(${node.arguments[0]?.getText(source) ?? ''}, ...) names its event with an expression that is not a literal, so the event it handles is not documented.`,
            source: site,
          });
          return;
        }
        if (LIFECYCLE.has(event)) return;
        target.events.set(event, { source: site, middleware: [...socketMiddleware] });
        return;
      }
      // `registerHandlers(io, socket)`: follow the function the socket is handed to.
      const index = node.arguments.findIndex((argument) => ts.isIdentifier(argument) && argument.text === socket);
      if (index === -1 || !ts.isIdentifier(callee)) return;
      const local = resolveFunction(source, callee);
      if (local !== undefined) {
        readConnectionHandler(source, file, callee, target, depth + 1, index);
        return;
      }
      const imported = importedFunction(source, file, callee.text);
      if (imported !== undefined) readConnectionHandler(imported.source, imported.file, imported.node, target, depth + 1, index);
    });
  }

  function importedFunction(source: ts.SourceFile, file: string, name: string): { source: ts.SourceFile; file: string; node: ts.Node } | undefined {
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const specifier = literalString(statement.moduleSpecifier);
      const bindings = statement.importClause;
      if (specifier === undefined || bindings === undefined) continue;
      const named = bindings.namedBindings !== undefined && ts.isNamedImports(bindings.namedBindings)
        ? bindings.namedBindings.elements.find((element) => element.name.text === name)
        : undefined;
      const isDefault = bindings.name?.text === name;
      if (named === undefined && !isDefault) continue;
      const target = resolveRelativeImport(file, specifier, files);
      const targetSource = target === undefined ? undefined : parse(target);
      if (target === undefined || targetSource === undefined) return undefined;
      const exported = named?.propertyName?.text ?? named?.name.text;
      let found: ts.Node | undefined;
      walk(targetSource, (node) => {
        if (found !== undefined) return;
        if (isDefault && ts.isExportAssignment(node)) found = node.expression;
        if (!isDefault && ts.isFunctionDeclaration(node) && node.name?.text === exported) found = node;
        if (!isDefault && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === exported && node.initializer !== undefined) found = node.initializer;
      });
      return found === undefined ? undefined : { source: targetSource, file: target, node: found };
    }
    return undefined;
  }

  const entries: EndpointEntry[] = [];
  for (const ns of namespaces.values()) {
    const wsPath = ns.path ?? '';
    entries.push({
      id: `endpoint:WS:${wsPath}`,
      source: ns.source,
      extractionMethod: 'ast',
      certainty: 'high',
      method: 'WS',
      path: wsPath,
      params: [],
      middleware: [...ns.middleware],
      protocol: 'socket.io',
      ...(ns.path === undefined ? { finalPathResolved: false } : {}),
    });
    for (const [event, fact] of ns.events) {
      entries.push({
        id: `endpoint:EVENT:${wsPath}#${event}`,
        source: fact.source,
        extractionMethod: 'ast',
        certainty: 'high',
        method: 'EVENT',
        path: `${wsPath}#${event}`,
        params: [],
        handler: fact.source,
        middleware: [...new Set([...ns.middleware, ...fact.middleware])],
        protocol: 'socket.io',
        ...(ns.path === undefined ? { finalPathResolved: false } : {}),
      });
    }
  }
  return { entries, gaps };
}

/**
 * Names bound to a socket.io server in a file: `const io = new Server(...)`
 * (Server imported from socket.io under any name), `require('socket.io')(srv)`,
 * `socketIo(srv)` where `socketIo = require('socket.io')`; and parameters
 * typed with the imported `Server` (`function register(io: Server)`).
 */
function socketIoServerNames(source: ts.SourceFile): { servers: Set<string>; typed: Set<string>; sites: Map<string, ts.Node> } {
  const classes = new Set<string>();
  const factories = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && literalString(statement.moduleSpecifier) === 'socket.io') {
      const clause = statement.importClause;
      if (clause?.name !== undefined) factories.add(clause.name.text);
      if (clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          if ((element.propertyName ?? element.name).text === 'Server') classes.add(element.name.text);
        }
      }
      if (clause?.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings)) factories.add(clause.namedBindings.name.text);
    }
  }
  const isRequire = (node: ts.Node): boolean =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && literalString(node.arguments[0]) === 'socket.io';
  walk(source, (node) => {
    if (!ts.isVariableDeclaration(node) || node.initializer === undefined) return;
    if (isRequire(node.initializer)) {
      if (ts.isIdentifier(node.name)) factories.add(node.name.text);
      if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const imported = element.propertyName !== undefined && ts.isIdentifier(element.propertyName) ? element.propertyName.text : ts.isIdentifier(element.name) ? element.name.text : undefined;
          if (imported === 'Server' && ts.isIdentifier(element.name)) classes.add(element.name.text);
        }
      }
    }
  });
  const servers = new Set<string>();
  const typed = new Set<string>();
  const sites = new Map<string, ts.Node>();
  const createsServer = (node: ts.Expression): boolean => {
    if (ts.isNewExpression(node)) {
      const callee = node.expression.getText(source);
      return classes.has(callee) || [...factories].some((name) => callee === `${name}.Server`);
    }
    if (ts.isCallExpression(node)) {
      if (isRequire(node.expression)) return true;
      return ts.isIdentifier(node.expression) && factories.has(node.expression.text);
    }
    return false;
  };
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && createsServer(node.initializer)) {
      servers.add(node.name.text);
      sites.set(node.name.text, node);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && createsServer(node.right)) {
      const name = ts.isIdentifier(node.left) ? node.left.text : ts.isPropertyAccessExpression(node.left) ? undefined : undefined;
      if (name !== undefined) {
        servers.add(name);
        sites.set(name, node);
      }
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type !== undefined && classes.has(node.type.getText(source))) {
      typed.add(node.name.text);
    }
  });
  return { servers, typed, sites };
}

/** The function a handler argument denotes: an inline function, or a function or const declared in the file. */
function resolveFunction(source: ts.SourceFile, node: ts.Node): ts.SignatureDeclaration & { body?: ts.Node } | undefined {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return node;
  if (!ts.isIdentifier(node)) return undefined;
  let found: (ts.SignatureDeclaration & { body?: ts.Node }) | undefined;
  walk(source, (child) => {
    if (found !== undefined) return;
    if (ts.isFunctionDeclaration(child) && child.name?.text === node.text) found = child;
    if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name) && child.name.text === node.text && child.initializer !== undefined &&
      (ts.isArrowFunction(child.initializer) || ts.isFunctionExpression(child.initializer))) found = child.initializer;
  });
  return found;
}
