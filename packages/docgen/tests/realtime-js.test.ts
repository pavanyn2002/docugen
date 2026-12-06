import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { endpointsExtractor } from '../src/extract/endpoints/index.js';
import { loadConfig } from '../src/config/load.js';
import type { EndpointsResult } from '../src/types/entries.js';
import { createLogger } from '../src/util/logger.js';

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function run(files: Record<string, string>): Promise<EndpointsResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-realtime-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  const config = await loadConfig({ root });
  return (await endpointsExtractor.run({ root: config.root, config, logger: silent })) as EndpointsResult;
}

/** `METHOD path protocol [guards]` per entry, in result order. */
const rows = (result: EndpointsResult): string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path} ${entry.protocol ?? 'http'} [${entry.middleware.join(', ')}]${entry.finalPathResolved === false ? ' unresolved' : ''}`);
const gapKinds = (result: EndpointsResult): string[] => result.gaps.map((gap) => gap.kind).sort();

describe('NestJS gateways', () => {
  it('reads namespaces, events and guards; socket.io by default', async () => {
    const result = await run({
      'package.json': '{"dependencies":{"@nestjs/core":"^10","@nestjs/websockets":"^10"}}',
      'src/chat.gateway.ts': [
        "import { WebSocketGateway, SubscribeMessage } from '@nestjs/websockets';",
        "@WebSocketGateway({ namespace: 'chat', cors: true })",
        '@UseGuards(WsJwtGuard)',
        'export class ChatGateway {',
        "  @SubscribeMessage('sendMessage')",
        '  send() {}',
        "  @SubscribeMessage('typing')",
        '  @UseGuards(RateLimit)',
        '  typing() {}',
        '  @SubscribeMessage(EVENTS.join)',
        '  join() {}',
        '}',
        '@WebSocketGateway(81)',
        'export class EventsGateway {',
        "  @SubscribeMessage('events') events() {}",
        '}',
      ].join('\n'),
    });
    expect(rows(result)).toEqual([
      'WS / socket.io []',
      'EVENT /#events socket.io []',
      'WS /chat socket.io []',
      'EVENT /chat#sendMessage socket.io [WsJwtGuard]',
      'EVENT /chat#typing socket.io [WsJwtGuard, RateLimit]',
    ]);
    expect(gapKinds(result)).toEqual(['realtime-event-name-computed']);
    expect(result.detected).toContain('nestjs-websockets');
  });

  it('uses the gateway path with the ws adapter', async () => {
    const result = await run({
      'src/main.ts': "const app = await NestFactory.create(AppModule);\napp.useWebSocketAdapter(new WsAdapter(app));\n",
      'src/events.gateway.ts': "@WebSocketGateway({ path: '/ws' })\nexport class G {\n  @SubscribeMessage('ping') ping() {}\n}\n",
    });
    expect(rows(result)).toEqual(['WS /ws websocket []', 'EVENT /ws#ping websocket []']);
  });

  it('applies the ws adapter to its own workspace only, and ignores a commented-out one', async () => {
    const result = await run({
      'package.json': '{"private":true,"workspaces":["apps/*"]}',
      'apps/plain/package.json': '{"name":"plain","dependencies":{"@nestjs/websockets":"^10"}}',
      'apps/plain/src/main.ts': '// app.useWebSocketAdapter(new WsAdapter(app));\n',
      'apps/plain/src/events.gateway.ts': "@WebSocketGateway()\nexport class A {\n  @SubscribeMessage('a') a() {}\n}\n",
      'apps/raw/package.json': '{"name":"raw","dependencies":{"@nestjs/platform-ws":"^10"}}',
      'apps/raw/src/main.ts': 'app.useWebSocketAdapter(new WsAdapter(app));\n',
      'apps/raw/src/events.gateway.ts': "@WebSocketGateway({ path: '/raw' })\nexport class B {\n  @SubscribeMessage('b') b() {}\n}\n",
    });
    expect(rows(result)).toEqual(['WS / socket.io []', 'EVENT /#a socket.io []', 'WS /raw websocket []', 'EVENT /raw#b websocket []']);
  });
});

describe('socket.io servers', () => {
  it('reads namespaces, middleware, events and handlers registered in another file', async () => {
    const result = await run({
      'package.json': '{"dependencies":{"socket.io":"^4","express":"^4"}}',
      'server.js': [
        "const { Server } = require('socket.io');",
        "const registerOrderHandlers = require('./handlers/order');",
        "import { registerChat } from './handlers/chat';",
        'const io = new Server(httpServer);',
        'io.use(authenticate);',
        "io.on('connection', (socket) => {",
        '  socket.use(rateLimit);',
        "  socket.on('chat message', (msg) => {});",
        "  socket.on('disconnect', () => {});",
        '  socket.on(dynamicName, () => {});',
        '  registerChat(io, socket);',
        '});',
        "const admin = io.of('/admin');",
        'admin.use(requireAdmin);',
        "admin.on('connection', onAdmin);",
        "function onAdmin(s) { s.on('ban', () => {}); }",
      ].join('\n'),
      'handlers/chat.ts': "export function registerChat(io, socket) {\n  socket.on('room:join', () => {});\n}\n",
    });
    expect(rows(result)).toEqual([
      'WS / socket.io [authenticate]',
      'EVENT /#chat message socket.io [authenticate, rateLimit]',
      'EVENT /#room:join socket.io [authenticate]',
      'WS /admin socket.io [requireAdmin]',
      'EVENT /admin#ban socket.io [requireAdmin]',
    ]);
    expect(result.entries.find((entry) => entry.path === '/#room:join')?.source.file).toBe('handlers/chat.ts');
    expect(gapKinds(result)).toEqual(['realtime-event-name-computed']);
  });
});

describe('plain WebSocket servers', () => {
  it('reads ws servers with a path, without one, and with noServer', async () => {
    const result = await run({
      'package.json': '{"dependencies":{"ws":"^8"}}',
      'a.mjs': "import { WebSocketServer } from 'ws';\nconst wss = new WebSocketServer({ server, path: '/live', verifyClient: checkToken });\n",
      'b.js': "const WebSocket = require('ws');\nconst wss = new WebSocket.Server({ port: 8080 });\n",
      'c.js': "const { WebSocketServer } = require('ws');\nconst wss = new WebSocketServer({ noServer: true });\n",
    });
    expect(rows(result)).toEqual([
      'WS  websocket [] unresolved',
      'WS /* websocket []',
      'WS /live websocket [checkToken]',
    ]);
    expect(gapKinds(result)).toEqual(['realtime-path-unresolved']);
  });

  it('reads uWebSockets.js, express-ws, Fastify and Hono websocket routes', async () => {
    const result = await run({
      'package.json': '{"dependencies":{"fastify":"^4","@fastify/websocket":"^8","hono":"^4","uWebSockets.js":"uNetworking/uWebSockets.js#v20.44.0","express-ws":"^5"}}',
      'uws.js': "const uWS = require('uWebSockets.js');\nuWS.App().ws('/chat', { message: () => {} }).listen(9001, () => {});\n",
      'ews.js': "const expressWs = require('express-ws');\nconst app = express();\nexpressWs(app);\napp.ws('/echo', auth, (ws, req) => {});\nrouter.ws('/sub', (ws) => {});\n",
      'fastify.js': "const fastify = require('fastify')();\nfastify.register(require('@fastify/websocket'));\nfastify.get('/socket', { websocket: true }, (conn) => {});\nfastify.get('/plain', async () => 'ok');\nfastify.listen({ port: 3000 });\n",
      'hono.ts': "import { Hono } from 'hono';\nimport { upgradeWebSocket } from 'hono/cloudflare-workers';\nconst app = new Hono();\napp.get('/ws', upgradeWebSocket((c) => ({})));\nexport default app;\n",
    });
    const all = rows(result);
    expect(all).toContain('WS /chat websocket []');
    expect(all).toContain('WS /echo websocket [auth]');
    expect(all).toContain('WS /sub websocket [] unresolved');
    expect(all).toContain('WS /socket websocket []');
    expect(all).toContain('GET /plain http []');
    expect(all).toContain('WS /ws websocket []');
    expect(gapKinds(result)).toContain('realtime-mount-unresolved');
  });

  it('does not scan sources when no package.json declares a realtime library', async () => {
    const result = await run({
      'package.json': '{"dependencies":{"express":"^4"},"overrides":{"ws":"8.17.1"}}',
      'server.js': "const { WebSocketServer } = require('ws');\nconst wss = new WebSocketServer({ server, path: '/live' });\n",
    });
    expect(result.entries.filter((entry) => entry.method === 'WS')).toEqual([]);
  });
});
