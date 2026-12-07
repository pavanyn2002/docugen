import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import { bracketed, splitArguments } from '../proto/source-text.js';
import { normaliseDjangoPath } from './django.js';
import { joinPath } from './paths.js';
import {
  evaluatePythonString,
  keywordArgument,
  lineOf,
  moduleStringConstants,
  PYTHON_METHOD,
  pythonParams,
  readPythonImports,
  resolvePythonModule,
  stripPythonComments,
} from './python.js';

/**
 * Realtime endpoints in Python, other than FastAPI's `@router.websocket`
 * (read by the FastAPI reader so router prefixes and dependencies apply):
 *
 * - Starlette `WebSocketRoute("/ws", endpoint)`, with the prefixes of the
 *   `Mount("/prefix", routes=[...])` it sits in, in the same file;
 * - Django Channels: the `"websocket"` branch of `ProtocolTypeRouter`, through
 *   middleware wrappers (`AuthMiddlewareStack`, `AllowedHostsOriginValidator`,
 *   listed as guards, outermost first) and nested `URLRouter([...])` lists of
 *   `path()` / `re_path()` entries, followed across modules. Consumers carry
 *   no event names, so each route is one `WS` entry;
 * - python-socketio (`socketio.AsyncServer`) and Flask-SocketIO (`SocketIO`):
 *   `@sio.event`, `@sio.on('event', namespace='/x')`, `on_event(...)`, and
 *   class-based namespaces (`on_<event>` methods) registered with
 *   `register_namespace` / `on_namespace`. Each namespace is a `WS` entry and
 *   each handler an `EVENT`; decorators stacked under the event decorator
 *   (`@authenticated_only`) wrap the handler and are listed as its guards.
 *   `connect` / `disconnect` handlers are lifecycle hooks, not events.
 */

interface PyFile {
  readonly file: string;
  readonly code: string;
  readonly constants: ReadonlyMap<string, string>;
  readonly imports: ReadonlyMap<string, string>;
}

const LIFECYCLE = new Set(['connect', 'disconnect', 'connect_error']);

export async function extractPythonRealtime(args: {
  root: string;
  exclude: readonly string[];
  workspaces: readonly string[];
}): Promise<{ found: boolean; entries: readonly EndpointEntry[]; gaps: readonly Gap[] }> {
  const files = (await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true }))
    .map(toPosix).sort(compareStrings);
  const fileSet = new Set(files);
  const sources: PyFile[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    if (!/socketio|SocketIO|URLRouter|WebSocketRoute|websocket_urlpatterns|ProtocolTypeRouter/.test(text)) continue;
    const code = stripPythonComments(text);
    sources.push({ file, code, constants: moduleStringConstants(code), imports: readPythonImports(code) });
  }
  const scopeOf = (file: string): string =>
    [...args.workspaces].filter((dir) => dir === '' || file.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0] ?? '';
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  for (const read of [starletteRoutes(sources), channelsRoutes(sources, fileSet), socketIoHandlers(sources, scopeOf)]) {
    entries.push(...read.entries);
    gaps.push(...read.gaps);
  }
  return { found: entries.length > 0 || gaps.length > 0, entries, gaps };
}

function entry(
  method: 'WS' | 'EVENT',
  routePath: string,
  source: SourceRef & { line: number },
  protocol: 'websocket' | 'socket.io',
  middleware: readonly string[],
  extra: Partial<EndpointEntry> = {},
): EndpointEntry {
  return {
    id: `endpoint:${method}:${routePath}`,
    source,
    extractionMethod: PYTHON_METHOD,
    certainty: 'low',
    method,
    path: routePath,
    params: method === 'WS' ? pythonParams(routePath) : [],
    handler: source,
    middleware: [...new Set(middleware)],
    protocol,
    ...extra,
  };
}

/** Starting offsets of every `name(` call in the code, with the argument text. */
function calls(code: string, pattern: RegExp): { offset: number; args: readonly string[]; end: number }[] {
  const out: { offset: number; args: readonly string[]; end: number }[] = [];
  for (const match of code.matchAll(pattern)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const inner = bracketed(code, open);
    if (inner === undefined) continue;
    out.push({ offset: match.index ?? 0, args: splitArguments(inner), end: open + inner.length + 1 });
  }
  return out;
}

// ── Starlette ────────────────────────────────────────────────────────────────

function starletteRoutes(sources: readonly PyFile[]): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  for (const source of sources) {
    if (!source.code.includes('WebSocketRoute')) continue;
    const mounts = calls(source.code, /\bMount\s*\(/g);
    for (const route of calls(source.code, /\bWebSocketRoute\s*\(/g)) {
      const line = lineOf(source.code, route.offset);
      const own = evaluatePythonString(route.args[0] ?? '', source.constants);
      const prefixes: (string | undefined)[] = mounts
        .filter((mount) => mount.offset < route.offset && mount.end > route.end)
        .sort((a, b) => a.offset - b.offset)
        .map((mount) => evaluatePythonString(mount.args[0] ?? '', source.constants));
      // `routes = [WebSocketRoute(...)]` mounted elsewhere in the file: `Mount("/api", routes=routes)`.
      const list = /^(\w+)[ \t]*=[ \t]*\[/gm;
      for (const assignment of source.code.matchAll(list)) {
        const open = (assignment.index ?? 0) + assignment[0].length - 1;
        const inner = bracketed(source.code, open);
        if (inner === undefined || route.offset < open || route.offset > open + inner.length) continue;
        const mount = new RegExp(`\\bMount\\s*\\(\\s*([^,]+),\\s*routes\\s*=\\s*${assignment[1] as string}\\b`).exec(source.code);
        if (mount !== null) prefixes.unshift(evaluatePythonString(mount[1] as string, source.constants));
      }
      if (own === undefined || prefixes.some((prefix) => prefix === undefined)) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-path-computed',
          message: 'A Starlette WebSocketRoute (or a Mount around it) gives its path as an expression that is not a literal, so its full path is not established.',
          source: { file: source.file, line },
        });
        if (own === undefined) continue;
      }
      const full = joinPath(prefixes.filter((prefix): prefix is string => prefix !== undefined).join('/'), own);
      entries.push(entry('WS', full, { file: source.file, line }, 'websocket', [],
        prefixes.some((prefix) => prefix === undefined) ? { finalPathResolved: false } : {}));
    }
  }
  return { entries, gaps };
}

// ── Django Channels ──────────────────────────────────────────────────────────

/** The URLRouter / middleware expression, peeled: guards outermost first, then the router's argument. */
function peel(expression: string): { guards: readonly string[]; router?: string } {
  const guards: string[] = [];
  let current = expression.trim();
  for (let depth = 0; depth < 10; depth += 1) {
    const call = /^([\w.]+)\s*\(/.exec(current);
    if (call === null) return { guards };
    const name = call[1] as string;
    // `consumers.ChatConsumer.as_asgi()` is the consumer itself, not a wrapper.
    if (name.endsWith('.as_asgi')) return { guards };
    const inner = bracketed(current, call[0].length - 1) ?? '';
    const first = splitArguments(inner)[0] ?? '';
    if (name.split('.').pop() === 'URLRouter') return { guards, router: first };
    guards.push(name.split('.').pop() as string);
    current = first;
  }
  return { guards };
}

function channelsRoutes(sources: readonly PyFile[], fileSet: ReadonlySet<string>): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const byFile = new Map(sources.map((source) => [source.file, source]));
  const visitedLists = new Set<string>();

  /** A list expression (`[...]`, a name, or `module.name`) to its file and text. */
  const resolveList = (from: PyFile, expression: string): { file: PyFile; text: string; offset: number } | undefined => {
    const trimmed = expression.trim();
    if (trimmed.startsWith('[')) return { file: from, text: trimmed, offset: from.code.indexOf(trimmed) };
    const parts = trimmed.split('.');
    const name = parts.pop() as string;
    let target: PyFile | undefined = from;
    if (parts.length > 0) {
      const head = parts[0] as string;
      const specifier = from.imports.get(head);
      // `import chat.routing` binds `chat` to `chat.routing`; `from chat import routing` binds `routing` to it.
      const candidates = [parts.join('.'), ...(specifier === undefined ? [] : [[specifier, ...parts.slice(1)].join('.')])];
      const resolved = candidates.map((module) => resolvePythonModule(from.file, module, fileSet)).find((file) => file !== undefined);
      target = resolved === undefined ? undefined : byFile.get(resolved);
    } else if (!new RegExp(`^${name}[ \\t]*=`, 'm').test(from.code)) {
      const specifier = from.imports.get(name);
      const module = specifier?.split('.').slice(0, -1).join('.');
      const resolved = module === undefined ? undefined : resolvePythonModule(from.file, module, fileSet);
      target = resolved === undefined ? undefined : byFile.get(resolved);
    }
    if (target === undefined) return undefined;
    const assigned = new RegExp(`^${name}[ \\t]*(?::[^=\\n]+)?=[ \\t]*\\[`, 'm').exec(target.code);
    if (assigned === null) return undefined;
    const open = (assigned.index ?? 0) + assigned[0].length - 1;
    const inner = bracketed(target.code, open);
    return inner === undefined ? undefined : { file: target, text: `[${inner}]`, offset: open };
  };

  const walkList = (from: PyFile, expression: string, prefix: string, guards: readonly string[], site: SourceRef & { line: number }, mounted: boolean): void => {
    const list = resolveList(from, expression);
    if (list === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'channels-routes-unresolved',
        message: `URLRouter(${expression.trim()}) could not be followed to a list of routes in this repository, so the WebSocket routes it serves are not documented.`,
        source: site,
      });
      return;
    }
    const key = `${list.file.file}:${list.offset}:${prefix}`;
    if (visitedLists.has(key)) return;
    visitedLists.add(key);
    const inner = list.text.slice(1, -1);
    for (const item of splitArguments(inner)) {
      const call = /^(path|re_path|url)\s*\(/.exec(item);
      if (call === null) continue;
      const itemOffset = list.offset + 1 + inner.indexOf(item);
      const line = lineOf(list.file.code, itemOffset);
      const args = splitArguments(bracketed(item, call[0].length - 1) ?? '');
      const raw = evaluatePythonString(args[0] ?? '', list.file.constants);
      const target = (args[1] ?? '').trim();
      if (raw === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-path-computed',
          message: `A Channels route gives its path as ${args[0] ?? ''}, an expression that is not a literal, so it is not documented.`,
          source: { file: list.file.file, line },
        });
        continue;
      }
      const segment = normaliseDjangoPath(raw, call[1] !== 'path');
      const full = `${prefix.replace(/\/$/, '')}${segment}`.replace(/\/+/g, '/');
      const nested = peel(target);
      if (nested.router !== undefined) {
        walkList(list.file, nested.router, full, [...guards, ...nested.guards], { file: list.file.file, line }, mounted);
        continue;
      }
      entries.push(entry('WS', full, { file: list.file.file, line }, 'websocket', [...guards, ...nested.guards],
        mounted ? {} : { finalPathResolved: false }));
    }
  };

  let mountedAnywhere = false;
  for (const source of sources) {
    for (const router of calls(source.code, /\bProtocolTypeRouter\s*\(/g)) {
      const body = router.args[0] ?? '';
      const branch = /["']websocket["']\s*:\s*/.exec(body);
      if (branch === null) continue;
      const value = splitArguments(body.slice(branch.index + branch[0].length).replace(/\}\s*$/, ''))[0] ?? '';
      const peeled = peel(value);
      const site = { file: source.file, line: lineOf(source.code, router.offset) };
      if (peeled.router === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'channels-routes-unresolved',
          message: `The "websocket" branch of ProtocolTypeRouter (${value.trim()}) does not lead to a URLRouter docgen can read, so its WebSocket routes are not documented.`,
          source: site,
        });
        continue;
      }
      mountedAnywhere = true;
      walkList(source, peeled.router, '/', peeled.guards, site, true);
    }
  }
  // Route lists nothing mounts: listed, not resolved, and reported.
  if (!mountedAnywhere) {
    for (const source of sources) {
      const declared = /^websocket_urlpatterns[ \t]*(?::[^=\n]+)?=[ \t]*\[/m.exec(source.code);
      if (declared === null) continue;
      const site = { file: source.file, line: lineOf(source.code, declared.index ?? 0) };
      walkList(source, 'websocket_urlpatterns', '/', [], site, false);
      gaps.push({
        extractor: 'endpoints',
        kind: 'channels-routes-not-mounted',
        message: 'websocket_urlpatterns is declared, but no ProtocolTypeRouter that serves it was found, so its WebSocket routes are listed without their mount and guards.',
        source: site,
      });
    }
  }
  return { entries, gaps };
}

// ── python-socketio and Flask-SocketIO ───────────────────────────────────────

interface SocketNamespace {
  readonly path: string;
  readonly source: SourceRef & { line: number };
  readonly events: Map<string, { source: SourceRef & { line: number }; guards: readonly string[] }>;
}

/** Names bound to a socket.io server: `sio = socketio.AsyncServer(...)`, `socketio = SocketIO(app)`. */
function serverNames(source: PyFile): ReadonlyMap<string, number> {
  const imported = new Set<string>();
  for (const [local, specifier] of source.imports) {
    if (/^(?:socketio|flask_socketio)\.(?:AsyncServer|Server|SocketIO)$/.test(specifier)) imported.add(local);
  }
  const servers = new Map<string, number>();
  for (const match of source.code.matchAll(/^[ \t]*(\w+)[ \t]*(?::[^=\n]+)?=[ \t]*([\w.]+)[ \t]*\(/gm)) {
    const callee = match[2] as string;
    if (/^(?:socketio|flask_socketio)\.(?:AsyncServer|Server|SocketIO)$/.test(callee) || imported.has(callee)) {
      servers.set(match[1] as string, match.index ?? 0);
    }
  }
  return servers;
}

function socketIoHandlers(sources: readonly PyFile[], scopeOf: (file: string) => string): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const gaps: Gap[] = [];
  const namespaces = new Map<string, SocketNamespace>();
  const namespace = (file: string, nsPath: string, site: SourceRef & { line: number }): SocketNamespace => {
    const key = `${scopeOf(file)} ${nsPath}`;
    let found = namespaces.get(key);
    if (found === undefined) {
      found = { path: nsPath, source: site, events: new Map() };
      namespaces.set(key, found);
    }
    return found;
  };
  // Server names defined anywhere, so `from app import sio` then `@sio.on(...)` is read.
  const definedServers = new Map<string, string>();
  for (const source of sources) {
    for (const [name, offset] of serverNames(source)) {
      if (!definedServers.has(name)) definedServers.set(name, source.file);
      namespace(source.file, '/', { file: source.file, line: lineOf(source.code, offset) });
    }
  }
  if (definedServers.size === 0) return { entries: [], gaps };

  const namespaceOf = (source: PyFile, argumentText: string, site: SourceRef & { line: number }): string | undefined => {
    const expression = keywordArgument(`(${argumentText}`, 'namespace');
    if (expression === undefined) return '/';
    const value = evaluatePythonString(expression, source.constants);
    if (value === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'realtime-path-computed',
        message: `A socket.io handler names its namespace with ${expression}, an expression that is not a literal, so it is not documented.`,
        source: site,
      });
    }
    return value;
  };

  for (const source of sources) {
    const local = serverNames(source);
    const servers = new Set([...definedServers.keys()].filter((name) => local.has(name) || source.imports.has(name)));
    if (servers.size === 0) continue;
    const pattern = new RegExp(`^([ \\t]*)@(${[...servers].join('|')})\\.(event|on)\\b`, 'gm');
    for (const match of source.code.matchAll(pattern)) {
      const offset = match.index ?? 0;
      const site = { file: source.file, line: lineOf(source.code, offset) };
      const after = source.code.slice(offset + match[0].length);
      const argumentText = after.startsWith('(') ? bracketed(after, 0) ?? '' : '';
      const rest = after.slice(argumentText === '' && !after.startsWith('(') ? 0 : argumentText.length + 2);
      // Decorators stacked under this one wrap the handler; then the def.
      const stacked: string[] = [];
      const lines = rest.split('\n').slice(1);
      let handler: string | undefined;
      for (const text of lines) {
        const decorator = /^[ \t]*@([\w.]+)/.exec(text);
        if (decorator !== null) {
          stacked.push((decorator[1] as string).split('.').pop() as string);
          continue;
        }
        handler = /^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)/.exec(text)?.[1];
        break;
      }
      const positional = splitArguments(argumentText)[0];
      let event: string | undefined;
      if (match[3] === 'event') event = handler;
      else if (positional !== undefined && !/^\w+\s*=/.test(positional)) event = evaluatePythonString(positional, source.constants);
      else event = handler;
      const nsPath = namespaceOf(source, argumentText, site);
      if (nsPath === undefined) continue;
      const target = namespace(source.file, nsPath, site);
      if (event === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'realtime-event-name-computed',
          message: `@${match[2] as string}.on(${positional ?? ''}) names its event with an expression that is not a literal, so the event it handles is not documented.`,
          source: site,
        });
        continue;
      }
      if (LIFECYCLE.has(event)) continue;
      target.events.set(event, { source: site, guards: stacked });
    }
    // `socketio.on_event('evt', handler, namespace='/x')`.
    for (const call of calls(source.code, new RegExp(`\\b(?:${[...servers].join('|')})\\.on_event\\s*\\(`, 'g'))) {
      const site = { file: source.file, line: lineOf(source.code, call.offset) };
      const event = evaluatePythonString(call.args[0] ?? '', source.constants);
      const nsPath = namespaceOf(source, call.args.join(','), site);
      if (nsPath === undefined) continue;
      if (event === undefined) {
        gaps.push({ extractor: 'endpoints', kind: 'realtime-event-name-computed', message: `on_event(${call.args[0] ?? ''}, ...) names its event with an expression that is not a literal, so it is not documented.`, source: site });
        continue;
      }
      if (!LIFECYCLE.has(event)) namespace(source.file, nsPath, site).events.set(event, { source: site, guards: [] });
    }
    // Class-based namespaces.
    for (const call of calls(source.code, new RegExp(`\\b(?:${[...servers].join('|')})\\.(?:register_namespace|on_namespace)\\s*\\(`, 'g'))) {
      const site = { file: source.file, line: lineOf(source.code, call.offset) };
      const instance = /^(\w+)\s*\(([\s\S]*)\)$/.exec((call.args[0] ?? '').trim());
      if (instance === null) continue;
      const nsPath = evaluatePythonString(splitArguments(instance[2] as string)[0] ?? "'/'", source.constants);
      if (nsPath === undefined) {
        gaps.push({ extractor: 'endpoints', kind: 'realtime-path-computed', message: `${instance[1] as string}(${instance[2] as string}) is registered at a namespace that is not a literal, so its events are not documented.`, source: site });
        continue;
      }
      const target = namespace(source.file, nsPath, site);
      const declared = sources.find((candidate) => new RegExp(`^class[ \\t]+${instance[1] as string}\\b`, 'm').test(candidate.code));
      if (declared === undefined) continue;
      const classMatch = new RegExp(`^class[ \\t]+${instance[1] as string}\\b[^\\n]*\\n`, 'm').exec(declared.code);
      if (classMatch === null) continue;
      const body = declared.code.slice((classMatch.index ?? 0) + classMatch[0].length);
      for (const method of body.matchAll(/^([ \t]+)(?:async[ \t]+)?def[ \t]+on_(\w+)/gm)) {
        // Stop at the end of the class: a line indented less than its methods.
        const before = body.slice(0, method.index ?? 0);
        if (/^\S/m.test(before)) break;
        const event = method[2] as string;
        if (LIFECYCLE.has(event)) continue;
        target.events.set(event, { source: { file: declared.file, line: lineOf(declared.code, (classMatch.index ?? 0) + classMatch[0].length + (method.index ?? 0)) }, guards: [] });
      }
    }
  }

  const entries: EndpointEntry[] = [];
  for (const ns of namespaces.values()) {
    entries.push(entry('WS', ns.path, ns.source, 'socket.io', []));
    for (const [event, fact] of ns.events) entries.push(entry('EVENT', `${ns.path}#${event}`, fact.source, 'socket.io', fact.guards));
  }
  return { entries, gaps };
}
