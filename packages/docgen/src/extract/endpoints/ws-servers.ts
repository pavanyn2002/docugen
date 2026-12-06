import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { getProperty, literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { interceptorLabel } from '../proto/source-text.js';
import type { SourceText } from './nest-gateways.js';

/**
 * Plain WebSocket servers in Node: the `ws` package, uWebSockets.js and
 * express-ws.
 *
 * `new WebSocketServer({ server, path: '/ws' })` is one `WS /ws` endpoint.
 * Without `path` it accepts upgrades on every path of its server (`WS /*`);
 * with `noServer: true` the application routes upgrades itself
 * (`server.on('upgrade', ...)`), so the path is not established and the
 * endpoint is listed with an empty, unresolved path and a gap. `verifyClient`
 * can refuse a connection, so it is listed as the endpoint's guard.
 * `ws` messages carry no event names, so no events are listed: a `switch` on a
 * field of the parsed message is application code docgen does not interpret.
 *
 * uWebSockets.js: `uWS.App().ws('/chat', { ... })`. express-ws:
 * `app.ws('/echo', handler)` on the application `expressWs(app)` patched; a
 * router's mount prefix is not followed, so routes on routers are unresolved.
 */

export function readWsServers(sources: readonly SourceText[]): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  for (const sourceText of sources) {
    const text = sourceText.text;
    const usesWs = /['"]ws['"]/.test(text);
    const usesUws = text.includes('uWebSockets.js');
    const usesExpressWs = text.includes('express-ws');
    if (!usesWs && !usesUws && !usesExpressWs) continue;
    const source = parseSourceFile(sourceText.file, text);
    const file = sourceText.file;
    const wsClasses = usesWs ? wsServerClasses(source) : new Set<string>();
    const uwsApps = new Set<string>();
    const expressWsApps = new Set<string>();

    walk(source, (node) => {
      // uWS.App() / uWS.SSLApp() bound to a name.
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
        if (usesUws && isUwsApp(node.initializer, source)) uwsApps.add(node.name.text);
      }
      // `expressWs(app)` patches `app`; `const { app } = expressWs(express())` exposes it.
      if (usesExpressWs && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^expressWs$|^enableWs$/i.test(node.expression.text)) {
        const first = node.arguments[0];
        if (first !== undefined && ts.isIdentifier(first)) expressWsApps.add(first.text);
        const parent = node.parent;
        if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
          for (const element of parent.name.elements) if (ts.isIdentifier(element.name) && element.name.text === 'app') expressWsApps.add('app');
        }
      }
    });

    walk(source, (node) => {
      if (ts.isNewExpression(node) && wsClasses.has(node.expression.getText(source))) {
        entries.push(wsEntry(node, source, file, gaps));
        return;
      }
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'ws') return;
      const receiver = node.expression.expression;
      const routePath = literalString(node.arguments[0]);
      const site = positionOf(source, node, file);
      const isUws = usesUws && (isUwsApp(receiver, source) || (ts.isIdentifier(receiver) && uwsApps.has(receiver.text)));
      const isExpressWs = usesExpressWs && ts.isIdentifier(receiver);
      if (!isUws && !isExpressWs) return;
      if (routePath === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-path-computed',
          message: `.ws(${node.arguments[0]?.getText(source) ?? ''}, ...) gives its path as an expression that is not a literal, so this WebSocket endpoint is not documented.`,
          source: site,
        });
        return;
      }
      const onApp = isUws || (ts.isIdentifier(receiver) && expressWsApps.has(receiver.text));
      if (!onApp) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-mount-unresolved',
          message: `${receiver.getText(source)}.ws('${routePath}', ...) is registered on a router whose mount prefix is not followed, so its full path is not established.`,
          source: site,
        });
      }
      const guards = node.arguments.slice(1, -1).map((argument) => interceptorLabel(argument.getText(source))).filter((label): label is string => label !== undefined);
      entries.push({
        id: `endpoint:WS:${routePath}`,
        source: site,
        extractionMethod: 'ast',
        certainty: 'high',
        method: 'WS',
        path: routePath,
        params: [],
        handler: site,
        middleware: isUws ? [] : guards,
        protocol: 'websocket',
        ...(onApp ? {} : { finalPathResolved: false }),
      });
    });
  }
  return { entries, gaps };
}

/** Local names of the `ws` server class: `WebSocketServer`, `WebSocket.Server`, `WSServer`, `Server`. */
function wsServerClasses(source: ts.SourceFile): Set<string> {
  const classes = new Set<string>();
  const addBinding = (imported: string, local: string): void => {
    if (imported === 'WebSocketServer' || imported === 'Server') classes.add(local);
    if (imported === 'default' || imported === 'WebSocket') {
      classes.add(`${local}.Server`);
      classes.add(`${local}.WebSocketServer`);
    }
  };
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || literalString(statement.moduleSpecifier) !== 'ws') continue;
    const clause = statement.importClause;
    if (clause?.name !== undefined) addBinding('default', clause.name.text);
    const named = clause?.namedBindings;
    if (named !== undefined && ts.isNamedImports(named)) {
      for (const element of named.elements) addBinding((element.propertyName ?? element.name).text, element.name.text);
    }
    if (named !== undefined && ts.isNamespaceImport(named)) addBinding('default', named.name.text);
  }
  walk(source, (node) => {
    if (!ts.isVariableDeclaration(node) || node.initializer === undefined) return;
    let init: ts.Expression = node.initializer;
    // `require('ws').Server`
    let member: string | undefined;
    if (ts.isPropertyAccessExpression(init)) {
      member = init.name.text;
      init = init.expression;
    }
    if (!ts.isCallExpression(init) || !ts.isIdentifier(init.expression) || init.expression.text !== 'require' || literalString(init.arguments[0]) !== 'ws') return;
    if (ts.isIdentifier(node.name)) addBinding(member ?? 'default', node.name.text);
    if (ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const imported = element.propertyName !== undefined && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text;
        addBinding(imported, element.name.text);
      }
    }
  });
  return classes;
}

function isUwsApp(node: ts.Expression, source: ts.SourceFile): boolean {
  return ts.isCallExpression(node) && /(?:^|\.)(?:App|SSLApp)$/.test(node.expression.getText(source));
}

function wsEntry(node: ts.NewExpression, source: ts.SourceFile, file: string, gaps: Gap[]): EndpointEntry {
  const site = positionOf(source, node, file);
  const [options] = node.arguments ?? [];
  const base = {
    source: site,
    extractionMethod: 'ast' as const,
    certainty: 'high' as const,
    method: 'WS' as const,
    params: [],
    handler: site,
    protocol: 'websocket' as const,
  };
  if (options === undefined || !ts.isObjectLiteralExpression(options) || options.properties.some(ts.isSpreadAssignment)) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'realtime-path-computed',
      message: 'A ws WebSocketServer is created with options docgen cannot read, so the path it serves is not established.',
      source: site,
    });
    return { ...base, id: 'endpoint:WS:', path: '', middleware: [], finalPathResolved: false };
  }
  const verify = getProperty(options, 'verifyClient');
  const middleware = verify === undefined
    ? []
    : [ts.isIdentifier(verify) || ts.isPropertyAccessExpression(verify) ? verify.getText(source) : 'verifyClient'];
  const pathOption = getProperty(options, 'path');
  if (pathOption !== undefined) {
    const literal = literalString(pathOption);
    if (literal !== undefined) return { ...base, id: `endpoint:WS:${literal}`, path: literal, middleware };
    gaps.push({
      extractor: 'endpoints',
      kind: 'realtime-path-computed',
      message: `A ws WebSocketServer serves path ${pathOption.getText(source)}, an expression that is not a literal, so its path is not established.`,
      source: site,
    });
    return { ...base, id: 'endpoint:WS:', path: '', middleware, finalPathResolved: false };
  }
  const noServer = getProperty(options, 'noServer');
  if (noServer !== undefined && noServer.kind === ts.SyntaxKind.TrueKeyword) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'realtime-path-unresolved',
      message:
        'A ws WebSocketServer is created with noServer: true, so the application decides in its own upgrade handler which ' +
        'paths reach it; that path is not established.',
      source: site,
    });
    return { ...base, id: 'endpoint:WS:', path: '', middleware, finalPathResolved: false };
  }
  // No path: every upgrade request on the server (or port) is accepted.
  return { ...base, id: 'endpoint:WS:/*', path: '/*', middleware };
}
