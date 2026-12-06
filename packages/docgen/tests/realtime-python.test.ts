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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-pyrealtime-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  const config = await loadConfig({ root });
  return (await endpointsExtractor.run({ root: config.root, config, logger: silent })) as EndpointsResult;
}

const rows = (result: EndpointsResult, filter: (method: string) => boolean = () => true): string[] =>
  result.entries.filter((entry) => filter(entry.method))
    .map((entry) => `${entry.method} ${entry.path} ${entry.protocol ?? 'http'} [${entry.middleware.join(', ')}]${entry.finalPathResolved === false ? ' unresolved' : ''}`);
const gapKinds = (result: EndpointsResult): string[] => result.gaps.map((gap) => gap.kind).sort();

describe('FastAPI and Starlette websockets', () => {
  it('reads @router.websocket through include_router prefixes and dependencies', async () => {
    const result = await run({
      'requirements.txt': 'fastapi\n',
      'app/main.py': [
        'from fastapi import FastAPI, Depends',
        'from app.routers import chat',
        'app = FastAPI()',
        'app.include_router(chat.router, prefix="/api", dependencies=[Depends(verify_token)])',
        '@app.websocket("/ws")',
        'async def ws(websocket: WebSocket):',
        '    pass',
        '@app.get("/health")',
        'def health():',
        '    return {}',
      ].join('\n'),
      'app/routers/chat.py': [
        'from fastapi import APIRouter',
        'router = APIRouter(prefix="/chat")',
        '@router.websocket("/{room}")',
        'async def room(websocket: WebSocket, room: str):',
        '    pass',
        'router.add_api_websocket_route("/raw", raw_handler)',
      ].join('\n'),
    });
    expect(rows(result)).toEqual([
      'WS /api/chat/raw websocket [verify_token]',
      'WS /api/chat/{room} websocket [verify_token]',
      'GET /health http []',
      'WS /ws websocket []',
    ]);
  });

  it('reads Starlette WebSocketRoute inside Mount', async () => {
    const result = await run({
      'requirements.txt': 'starlette\n',
      'app.py': [
        'from starlette.applications import Starlette',
        'from starlette.routing import Mount, WebSocketRoute',
        'ws_routes = [WebSocketRoute("/feed", Feed)]',
        'app = Starlette(routes=[',
        '    WebSocketRoute("/ws", Echo),',
        '    Mount("/v1", routes=[WebSocketRoute("/live", Live)]),',
        '    Mount("/v2", routes=ws_routes),',
        '])',
      ].join('\n'),
    });
    expect(rows(result)).toEqual(['WS /v1/live websocket []', 'WS /v2/feed websocket []', 'WS /ws websocket []']);
  });
});

describe('Django Channels', () => {
  it('follows ProtocolTypeRouter through middleware and nested URLRouters across modules', async () => {
    const result = await run({
      'requirements.txt': 'channels\ndjango\n',
      'mysite/asgi.py': [
        'from channels.routing import ProtocolTypeRouter, URLRouter',
        'from channels.auth import AuthMiddlewareStack',
        'from channels.security.websocket import AllowedHostsOriginValidator',
        'import chat.routing',
        'application = ProtocolTypeRouter({',
        '    "http": django_asgi_app,',
        '    "websocket": AllowedHostsOriginValidator(AuthMiddlewareStack(URLRouter(chat.routing.websocket_urlpatterns))),',
        '})',
      ].join('\n'),
      'chat/routing.py': [
        'from django.urls import path, re_path',
        'from . import consumers',
        'websocket_urlpatterns = [',
        '    re_path(r"ws/chat/(?P<room_name>\\w+)/$", consumers.ChatConsumer.as_asgi()),',
        '    path("ws/admin/", TokenAuthMiddleware(URLRouter([',
        '        path("stats/", consumers.Stats.as_asgi()),',
        '    ]))),',
        ']',
      ].join('\n'),
    });
    expect(rows(result)).toEqual([
      'WS /ws/admin/stats/ websocket [AllowedHostsOriginValidator, AuthMiddlewareStack, TokenAuthMiddleware]',
      'WS /ws/chat/<room_name>/ websocket [AllowedHostsOriginValidator, AuthMiddlewareStack]',
    ]);
    expect(result.entries.find((entry) => entry.path === '/ws/chat/<room_name>/')?.params).toEqual(['room_name']);
  });

  it('lists route lists nothing mounts as unresolved, with a gap', async () => {
    const result = await run({
      'chat/routing.py': 'from django.urls import path\nwebsocket_urlpatterns = [\n    path("ws/x/", C.as_asgi()),\n]\n',
    });
    expect(rows(result)).toEqual(['WS /ws/x/ websocket [] unresolved']);
    expect(gapKinds(result)).toEqual(['channels-routes-not-mounted']);
  });
});

describe('python-socketio and Flask-SocketIO', () => {
  it('reads events, namespaces, stacked guards and class namespaces', async () => {
    const result = await run({
      'requirements.txt': 'python-socketio\nflask-socketio\n',
      'server/app.py': [
        'import socketio',
        'sio = socketio.AsyncServer(async_mode="asgi")',
        '@sio.event',
        'async def connect(sid, environ):',
        '    pass',
        '@sio.event',
        'async def chat_message(sid, data):',
        '    pass',
        "@sio.on('join', namespace='/rooms')",
        'async def join(sid, data):',
        '    pass',
        '@sio.on(EVENT_NAME)',
        'async def computed(sid):',
        '    pass',
        "sio.register_namespace(Admin('/admin'))",
      ].join('\n'),
      'server/admin.py': [
        'import socketio',
        'class Admin(socketio.AsyncNamespace):',
        '    def on_connect(self, sid, environ):',
        '        pass',
        '    def on_ban(self, sid, data):',
        '        pass',
        'def other():',
        '    def on_ignored(): pass',
      ].join('\n'),
      'web/app.py': [
        'from flask_socketio import SocketIO',
        'socketio = SocketIO(app)',
        "@socketio.on('my event', namespace='/test')",
        '@authenticated_only',
        'def handle(data):',
        '    pass',
      ].join('\n'),
      'web/views.py': [
        'from web.app import socketio',
        "socketio.on_event('ping', ping_handler)",
      ].join('\n'),
    });
    expect(rows(result)).toEqual([
      'WS / socket.io []',
      'EVENT /#chat_message socket.io []',
      'EVENT /#ping socket.io []',
      'WS /admin socket.io []',
      'EVENT /admin#ban socket.io []',
      'WS /rooms socket.io []',
      'EVENT /rooms#join socket.io []',
      'WS /test socket.io []',
      'EVENT /test#my event socket.io [authenticated_only]',
    ]);
    expect(gapKinds(result)).toEqual(['realtime-event-name-computed']);
  });
});
