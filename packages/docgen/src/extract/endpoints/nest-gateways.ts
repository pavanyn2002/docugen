import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, EndpointProtocol } from '../../types/entries.js';
import { getProperty, literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { compareStrings } from '../../util/sort.js';
import { stripComments } from '../proto/source-text.js';

/**
 * NestJS WebSocket gateways.
 *
 * `@WebSocketGateway({ namespace: 'chat' })` is a connection endpoint (`WS`);
 * each `@SubscribeMessage('sendMessage')` method is an event handled on it
 * (`EVENT /chat#sendMessage`). Nest serves gateways through socket.io unless
 * the application installs the ws adapter (`app.useWebSocketAdapter(new
 * WsAdapter(app))`), in which case the gateway's `path` option is the URL and
 * there are no namespaces. The adapter applies to the gateways of its own
 * workspace only, and a commented-out call installs nothing.
 *
 * Guards: `@UseGuards` / `@UseInterceptors` on the class or method run before
 * each message handler. They do not run when the connection is opened, so the
 * `WS` entry carries none; a gateway that authenticates connections does it in
 * `handleConnection` or adapter middleware, which is code docgen does not
 * interpret.
 */

export interface SourceText {
  readonly file: string;
  readonly text: string;
}

interface AdapterUse {
  readonly file: string;
  readonly scope: string;
  readonly protocol: EndpointProtocol;
}

export function readNestGateways(sources: readonly SourceText[], scopeOf: (file: string) => string = () => ''): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const adapters: AdapterUse[] = [];
  for (const source of sources) {
    if (!source.text.includes('useWebSocketAdapter')) continue;
    for (const match of stripComments(source.text, 'c').matchAll(/useWebSocketAdapter\s*\(\s*new\s+(\w+)/g)) {
      const adapter = match[1] as string;
      adapters.push({ file: source.file, scope: scopeOf(source.file), protocol: /^Ws/.test(adapter) ? 'websocket' : 'socket.io' });
    }
  }

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  for (const sourceText of sources) {
    if (!sourceText.text.includes('@WebSocketGateway')) continue;
    const source = parseSourceFile(sourceText.file, sourceText.text);
    const scope = scopeOf(sourceText.file);
    const protocol = adapterFor(adapters.filter((use) => use.scope === scope), sourceText.file);
    walk(source, (node) => {
      if (!ts.isClassDeclaration(node)) return;
      const gateway = decorator(node, 'WebSocketGateway');
      if (gateway === undefined) return;
      const position = positionOf(source, node, sourceText.file);
      const connection = connectionPath(gateway, protocol);
      if (connection === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-path-computed',
          message:
            `@WebSocketGateway(${gateway.arguments.map((argument) => argument.getText(source)).join(', ')}) gives its ` +
            `${protocol === 'socket.io' ? 'namespace' : 'path'} as an expression that is not a literal, so the connection ` +
            'path of this gateway and its events is not established.',
          source: position,
        });
      }
      const wsPath = connection ?? '';
      entries.push({
        id: `endpoint:WS:${wsPath}`,
        source: position,
        extractionMethod: 'ast',
        certainty: 'high',
        method: 'WS',
        path: wsPath,
        params: [],
        handler: position,
        middleware: [],
        protocol,
        ...(connection === undefined ? { finalPathResolved: false } : {}),
      });
      const classGuards = [...names(decorator(node, 'UseGuards'), source), ...names(decorator(node, 'UseInterceptors'), source)];
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const subscribe = decorator(member, 'SubscribeMessage');
        if (subscribe === undefined) continue;
        const memberPosition = positionOf(source, member, sourceText.file);
        const event = literalString(subscribe.arguments[0]);
        if (event === undefined) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'realtime-event-name-computed',
            message:
              `@SubscribeMessage(${subscribe.arguments.map((argument) => argument.getText(source)).join(', ')}) names its event ` +
              'with an expression that is not a literal, so the event it handles is not documented.',
            source: memberPosition,
          });
          continue;
        }
        entries.push({
          id: `endpoint:EVENT:${wsPath}#${event}`,
          source: memberPosition,
          extractionMethod: 'ast',
          certainty: 'high',
          method: 'EVENT',
          path: `${wsPath}#${event}`,
          params: [],
          handler: memberPosition,
          middleware: [...new Set([
            ...classGuards,
            ...names(decorator(member, 'UseGuards'), source),
            ...names(decorator(member, 'UseInterceptors'), source),
          ])],
          protocol,
          ...(connection === undefined ? { finalPathResolved: false } : {}),
        });
      }
    });
  }
  return { entries, gaps };
}

/** The adapter installed nearest the gateway's file (by shared directory prefix) in its workspace; socket.io by default. */
function adapterFor(adapters: readonly AdapterUse[], file: string): EndpointProtocol {
  if (adapters.length === 0) return 'socket.io';
  const from = path.posix.dirname(file).split('/');
  const score = (use: AdapterUse): number => {
    const dir = path.posix.dirname(use.file).split('/');
    let shared = 0;
    while (shared < from.length && shared < dir.length && from[shared] === dir[shared]) shared += 1;
    return shared;
  };
  const ranked = [...adapters].sort((a, b) => score(b) - score(a) || compareStrings(a.file, b.file));
  return (ranked[0] as AdapterUse).protocol;
}

/**
 * The connection path: for socket.io the namespace (`/` by default; Nest
 * prefixes a bare name with `/`), for the ws adapter the `path` option (`/`
 * when absent). Undefined when the value is not a literal.
 */
function connectionPath(gateway: ts.CallExpression, protocol: EndpointProtocol): string | undefined {
  const options = gateway.arguments.find(ts.isObjectLiteralExpression);
  if (options === undefined) {
    // A non-literal options argument (`@WebSocketGateway(config)`) hides the namespace.
    const opaque = gateway.arguments.some((argument) => !ts.isNumericLiteral(argument) && !ts.isObjectLiteralExpression(argument));
    return opaque ? undefined : '/';
  }
  if (options.properties.some((property) => ts.isSpreadAssignment(property))) return undefined;
  const value = getProperty(options, protocol === 'socket.io' ? 'namespace' : 'path');
  if (value === undefined) return '/';
  const literal = literalString(value);
  if (literal === undefined) return undefined;
  return literal.startsWith('/') ? literal : `/${literal}`;
}

function decorator(node: ts.Node, name: string): ts.CallExpression | undefined {
  const list = ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
  for (const item of list) {
    const expression = item.expression;
    if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === name) return expression;
  }
  return undefined;
}

function names(call: ts.CallExpression | undefined, source: ts.SourceFile): readonly string[] {
  if (call === undefined) return [];
  return call.arguments
    .map((argument) => (ts.isIdentifier(argument) ? argument.text : ts.isNewExpression(argument) ? argument.expression.getText(source) : undefined))
    .filter((name): name is string => name !== undefined);
}
