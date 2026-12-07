import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { JS_TEST_SOURCE_GLOBS } from '../test-sources.js';
import { npmDependencies } from '../proto/manifests.js';
import { readNestGateways } from './nest-gateways.js';
import type { SourceText } from './nest-gateways.js';
import { readSocketIo } from './socketio.js';
import { readWsServers } from './ws-servers.js';

/**
 * Realtime endpoints in JavaScript and TypeScript: NestJS gateways, socket.io
 * servers, and plain WebSocket servers (ws, uWebSockets.js, express-ws).
 * Fastify (`{ websocket: true }`) and Hono (`upgradeWebSocket`) routes are
 * marked by their own readers. Only files that mention a realtime library are
 * parsed.
 */

export interface RealtimeResult {
  readonly found: boolean;
  /** NestJS gateways, owned like Nest controllers. */
  readonly nest: { readonly entries: readonly EndpointEntry[]; readonly gaps: readonly Gap[] };
  /** socket.io and plain WebSocket servers. */
  readonly servers: { readonly entries: readonly EndpointEntry[]; readonly gaps: readonly Gap[] };
}

const REALTIME_PACKAGES = [
  'socket.io', 'ws', 'uWebSockets.js', 'express-ws',
  '@nestjs/websockets', '@nestjs/platform-ws', '@nestjs/platform-socket.io',
];

const MENTIONS =/@WebSocketGateway|useWebSocketAdapter|socket\.io|['"]ws['"]|uWebSockets\.js|express-ws|\bsocket\b/;

export async function extractJsRealtime(args: {
  root: string;
  exclude: readonly string[];
  workspaces: readonly string[];
}): Promise<RealtimeResult> {
  // A repository whose package.json files declare none of the libraries has no
  // server of theirs; one without any package.json is scanned anyway.
  const npm = await npmDependencies(args.root, args.exclude);
  if (npm.manifests > 0 && !REALTIME_PACKAGES.some((name) => npm.names.has(name))) {
    return { found: false, nest: { entries: [], gaps: [] }, servers: { entries: [], gaps: [] } };
  }
  const files = (await fg(['**/*.{ts,tsx,js,mjs,cjs}'], {
    cwd: args.root,
    ignore: [...args.exclude, ...JS_TEST_SOURCE_GLOBS, '**/*.d.ts'],
    onlyFiles: true,
  })).map(toPosix).sort(compareStrings);
  const sources: SourceText[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    if (MENTIONS.test(text)) sources.push({ file, text });
  }
  const scopeOf = (file: string): string =>
    [...args.workspaces].filter((dir) => dir === '' || file.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0] ?? '';
  const nest = readNestGateways(sources, scopeOf);
  const socketIo = readSocketIo(sources, scopeOf);
  const ws = readWsServers(sources);
  const servers = { entries: [...socketIo.entries, ...ws.entries], gaps: [...socketIo.gaps, ...ws.gaps] };
  return {
    found: nest.entries.length + nest.gaps.length + servers.entries.length + servers.gaps.length > 0,
    nest,
    servers,
  };
}
