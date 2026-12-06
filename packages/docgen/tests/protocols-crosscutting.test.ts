import { describe, expect, it } from 'vitest';
import { buildSnapshot } from '../src/drift/snapshot.js';
import type { Snapshot } from '../src/drift/snapshot.js';
import { diffSnapshots } from '../src/drift/diff.js';
import { compareTraffic, parseTraffic } from '../src/drift/traffic.js';
import { renderApiPage } from '../src/render/pages/api.js';
import type { StackReport } from '../src/detect/stack.js';
import type { ExtractResult, ExtractorId } from '../src/types/core.js';
import type { EndpointEntry, EndpointsResult } from '../src/types/entries.js';

const base = { extractionMethod: 'ast' as const, certainty: 'high' as const, params: [], middleware: [] };
const entry = (method: EndpointEntry['method'], routePath: string, extra: Partial<EndpointEntry> = {}): EndpointEntry => ({
  ...base, id: `endpoint:${method}:${routePath}`, source: { file: 'src/app.ts', line: 1 }, method, path: routePath, ...extra,
});
const result = (entries: readonly EndpointEntry[]): EndpointsResult => ({
  extractor: 'endpoints', entries, gaps: [], skips: [], detected: [], applicable: true, durationMs: 0,
});
const snapshotOf = (entries: readonly EndpointEntry[]): Snapshot =>
  buildSnapshot(new Map<ExtractorId, ExtractResult>([['endpoints', result(entries)]]));

const sayHello = entry('RPC', '/helloworld.Greeter/SayHello', {
  protocol: 'grpc', source: { file: 'proto/helloworld.proto', line: 7 },
  requestShape: { name: 'helloworld.HelloRequest', kind: 'protobuf' }, responseShape: { name: 'helloworld.HelloReply', kind: 'protobuf' },
});
const chat = entry('RPC', '/helloworld.Greeter/Chat', { protocol: 'grpc', streaming: 'bidi', middleware: ['auth.Unary()'] });
const ws = entry('WS', '/chat', { protocol: 'socket.io', middleware: ['WsAuthGuard'] });
const event = entry('EVENT', '/chat#sendMessage', { protocol: 'socket.io', middleware: ['WsAuthGuard'] });

describe('snapshot facts for non-HTTP endpoints', () => {
  it('records protocol and streaming only when present', () => {
    const snapshot = snapshotOf([entry('GET', '/orders'), sayHello, chat]);
    expect(snapshot.endpoints?.['GET /orders']).not.toHaveProperty('protocol');
    expect(snapshot.endpoints?.['GET /orders']).not.toHaveProperty('streaming');
    expect(snapshot.endpoints?.['RPC /helloworld.Greeter/SayHello']).toMatchObject({ protocol: 'grpc', request: 'helloworld.HelloRequest' });
    expect(snapshot.endpoints?.['RPC /helloworld.Greeter/SayHello']).not.toHaveProperty('streaming');
    expect(snapshot.endpoints?.['RPC /helloworld.Greeter/Chat']).toMatchObject({ protocol: 'grpc', streaming: 'bidi' });
  });
});

describe('diff rules for gRPC and realtime endpoints', () => {
  const impacts = (before: readonly EndpointEntry[], after: readonly EndpointEntry[]): string[] =>
    diffSnapshots(snapshotOf(before), snapshotOf(after)).changes.map((change) => `${change.impact} ${change.change} ${change.subject}${change.field === undefined ? '' : ` ${change.field}`}`);

  it('a removed RPC, WS or EVENT is breaking and an added one additive', () => {
    expect(impacts([sayHello, ws, event], [])).toEqual([
      'breaking removed EVENT /chat#sendMessage', 'breaking removed RPC /helloworld.Greeter/SayHello', 'breaking removed WS /chat',
    ]);
    expect(impacts([], [sayHello, event])).toEqual(['additive added EVENT /chat#sendMessage', 'additive added RPC /helloworld.Greeter/SayHello']);
    const messages = diffSnapshots(snapshotOf([sayHello, ws, event]), snapshotOf([])).changes.map((change) => change.message);
    expect(messages).toContain('gRPC method RPC /helloworld.Greeter/SayHello was removed.');
    expect(messages).toContain('Realtime event EVENT /chat#sendMessage was removed.');
    expect(messages).toContain('Realtime connection WS /chat was removed.');
  });

  it('a changed streaming mode or protocol is breaking', () => {
    expect(impacts([chat], [{ ...chat, streaming: 'server' }])).toEqual(['breaking changed RPC /helloworld.Greeter/Chat streaming']);
    const { streaming: _streaming, ...unary } = chat;
    void _streaming;
    expect(impacts([chat], [unary])).toEqual(['breaking changed RPC /helloworld.Greeter/Chat streaming']);
    expect(impacts([ws], [{ ...ws, protocol: 'websocket' }])).toEqual(['breaking changed WS /chat protocol']);
  });

  it('guards follow the HTTP rules: lost is security, gained is breaking', () => {
    expect(impacts([event], [{ ...event, middleware: [] }])).toEqual(['security changed EVENT /chat#sendMessage guards']);
    expect(impacts([sayHello], [{ ...sayHello, middleware: ['auth'] }])).toEqual(['breaking changed RPC /helloworld.Greeter/SayHello guards']);
  });

  it('a baseline written before protocol was recorded reports no protocol or streaming change', () => {
    const { protocol: _protocol, streaming: _streaming, ...older } = chat;
    void _protocol;
    void _streaming;
    expect(impacts([older], [chat])).toEqual([]);
    const { protocol: _wsProtocol, ...olderWs } = ws;
    void _wsProtocol;
    expect(impacts([olderWs], [ws])).toEqual([]);
  });

  it('a shape that gains or drops its proto package qualifier is info, a different message breaking', () => {
    const named = (request: string): EndpointEntry => ({ ...sayHello, requestShape: { name: request, kind: 'protobuf' } });
    expect(impacts([named('HelloRequest')], [sayHello])).toEqual(['info changed RPC /helloworld.Greeter/SayHello request']);
    expect(impacts([named('Greeting')], [sayHello])).toEqual(['breaking changed RPC /helloworld.Greeter/SayHello request']);
  });

  it('HTTP-only snapshots are unchanged by the new facts', () => {
    expect(JSON.stringify(snapshotOf([entry('GET', '/orders')]).endpoints)).toBe(
      '{"GET /orders":{"method":"GET","path":"/orders","params":[],"guards":[],"resolved":true,"certainty":"high","file":"src/app.ts"}}',
    );
  });
});

describe('traffic against gRPC and WebSocket endpoints', () => {
  it('matches gRPC POSTs and WebSocket upgrades, and never reports events as unreached', () => {
    const log = [
      '"POST /helloworld.Greeter/SayHello HTTP/2.0"',
      '"GET /ws HTTP/1.1"',
      '"GET /socket.io/?EIO=4&transport=polling HTTP/1.1"',
      '"GET /v1/greeter/people/42 HTTP/1.1"',
      '"GET /helloworld.Greeter/SayHello HTTP/1.1"',
    ].join('\n');
    const declared = [
      sayHello,
      chat,
      entry('WS', '/ws', { protocol: 'websocket' }),
      ws,
      event,
      entry('GET', '/v1/greeter/{name=people/*}'),
    ];
    const comparison = compareTraffic(declared, parseTraffic(log));
    expect(comparison.unexercised.map((item) => `${item.method} ${item.path}`)).toEqual(['RPC /helloworld.Greeter/Chat']);
    expect(comparison.unknown.map((item) => `${item.method} ${item.path}`)).toEqual(['GET /helloworld.Greeter/SayHello']);
    expect(comparison.declared).toBe(4);
    expect(comparison.matched).toBe(3);
  });
});

describe('api.md sections for gRPC and realtime endpoints', () => {
  const stack: StackReport = { technologies: [], workspaces: [], unsupported: [] };
  const render = (entries: readonly EndpointEntry[]): string =>
    renderApiPage({ result: result(entries), stack, context: { engineVersion: 'test' }, outDir: 'docs/generated', surfaces: [], surfaceNotes: [] });

  it('keeps the HTTP table to HTTP routes and groups the rest by service and connection', () => {
    const page = render([
      entry('GET', '/orders'),
      sayHello,
      chat,
      { ...entry('RPC', '/helloworld.Greeter/Legacy', { protocol: 'grpc' }), finalPathResolved: false },
      ws,
      event,
      entry('EVENT', '#orphan', { protocol: 'socket.io' }),
    ]);
    expect(page).toContain('## Endpoints (1)');
    expect(page).toContain('## gRPC services (3 methods)');
    expect(page).toContain('### `helloworld.Greeter`');
    expect(page).toContain('| `Chat` | `bidi` | — | — | `auth.Unary()` |');
    expect(page).toContain('| `SayHello` | — | `helloworld.HelloRequest` | `helloworld.HelloReply` | — |');
    expect(page).toContain('`Legacy` _declared only_');
    expect(page).toContain('## WebSocket and realtime (1 connection, 2 events)');
    expect(page).toContain('### `/chat` (socket.io)');
    expect(page).toContain('| connection | `/chat` | `WsAuthGuard` |');
    expect(page).toContain('| event | `sendMessage` | `WsAuthGuard` |');
    expect(page).toContain('### _connection path unknown_ (socket.io)');
    // Not in the HTTP table.
    expect(page).not.toContain('| `RPC` |');
    expect(page.indexOf('## Endpoints (1)')).toBeLessThan(page.indexOf('## gRPC services'));
  });

  it('a repository with only gRPC has no empty HTTP table', () => {
    const page = render([sayHello]);
    expect(page).not.toContain('## Endpoints');
    expect(page).toContain('## gRPC services (1 method)');
  });
});
