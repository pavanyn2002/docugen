import type { EndpointEntry, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { accessNote, guardLabels } from './api-access.js';
import { certaintyBadge, code, section, sourceLink, table } from '../markdown.js';

/**
 * api.md sections for endpoints that are not HTTP routes: gRPC methods, and
 * persistent connections (WebSocket, socket.io, SignalR, STOMP, ActionCable)
 * with the events handled on them. They are kept out of the HTTP table, whose
 * columns (path parameters, an OpenAPI comparison) do not apply, so it stays
 * readable. GraphQL fields and tRPC procedures stay in the HTTP table, as
 * before.
 */

/** True for an entry rendered in a protocol section rather than the HTTP table. */
export function isProtocolEntry(entry: EndpointEntry): boolean {
  return entry.method === 'RPC' || entry.method === 'WS' || entry.method === 'EVENT';
}

const guards = (entry: EndpointEntry): string => {
  const note = accessNote(entry);
  return [...guardLabels(entry, entry.middleware), ...(note === undefined ? [] : [note])].join(', ') || '—';
};

const where = (entry: EndpointEntry, outDir: string): string =>
  `${sourceLink(entry.handler ?? entry.source, outDir)}${certaintyBadge(entry.certainty)}`;

/** Application label column, only when the rows span several applications. */
function applicationColumn(rows: readonly EndpointEntry[], label: (entry: EndpointEntry) => string) {
  return new Set(rows.map((entry) => entry.application ?? '')).size > 1
    ? [{ header: 'Application', render: (entry: EndpointEntry) => code(label(entry)) }]
    : [];
}

/** gRPC methods grouped by service (`/<package>.<Service>/<Method>`), streaming marked. */
export function renderGrpcServices(
  entries: readonly EndpointEntry[],
  outDir: string,
  label: (entry: EndpointEntry) => string,
  shapeCell: (shape: ShapeRef | undefined) => string = (shape) => (shape === undefined ? '—' : code(shape.name)),
): string {
  const rpcs = entries.filter((entry) => entry.method === 'RPC');
  if (rpcs.length === 0) return '';
  const byService = new Map<string, EndpointEntry[]>();
  for (const entry of rpcs) {
    const service = entry.path.split('/')[1] ?? entry.path;
    byService.set(service, [...(byService.get(service) ?? []), entry]);
  }
  const declaredOnly = rpcs.some((entry) => entry.finalPathResolved === false);
  let body = [
    'Each method is called as `POST /<package>.<Service>/<Method>` over HTTP/2. Streaming: `server` (the server sends a',
    'stream), `client` (the client sends one), `bidi` (both); `—` is a unary call.',
    ...(declaredOnly
      ? ['Methods marked _declared only_ are in the repository\'s `.proto` files, but no server in the repository implements them.']
      : []),
    '',
  ].join('\n');
  for (const [service, group] of [...byService].sort(([a], [b]) => compareStrings(a, b))) {
    const columns = [
      ...applicationColumn(group, label),
      {
        header: 'Method',
        render: (entry: EndpointEntry) =>
          `${code(entry.path.split('/')[2] ?? entry.path)}${entry.finalPathResolved === false ? ' _declared only_' : ''}`,
      },
      { header: 'Streaming', render: (entry: EndpointEntry) => (entry.streaming === undefined ? '—' : `\`${entry.streaming}\``) },
      { header: 'Request', render: (entry: EndpointEntry) => shapeCell(entry.requestShape) },
      { header: 'Response', render: (entry: EndpointEntry) => shapeCell(entry.responseShape) },
      { header: 'Middleware', render: guards },
      { header: 'Source', render: (entry: EndpointEntry) => where(entry, outDir) },
    ];
    body += section(code(service), table(columns, group), 3);
  }
  return section(`gRPC services (${rpcs.length} method${rpcs.length === 1 ? '' : 's'})`, body);
}

const PROTOCOL_NAMES: Readonly<Record<string, string>> = {
  websocket: 'WebSocket',
  'socket.io': 'socket.io',
  signalr: 'SignalR',
  stomp: 'STOMP',
  actioncable: 'ActionCable',
};

/** Connection path of a WS entry, or the part of an EVENT path before `#`. */
export function connectionPath(entry: EndpointEntry): string {
  if (entry.method !== 'EVENT') return entry.path;
  const hash = entry.path.lastIndexOf('#');
  return hash === -1 ? '' : entry.path.slice(0, hash);
}

/** Event name of an EVENT entry (after `#`). */
export function eventName(entry: EndpointEntry): string {
  const hash = entry.path.lastIndexOf('#');
  return hash === -1 ? entry.path : entry.path.slice(hash + 1);
}

/** Persistent connections grouped by connection path, each with the events handled on it. */
export function renderRealtime(entries: readonly EndpointEntry[], outDir: string, label: (entry: EndpointEntry) => string): string {
  const rows = entries.filter((entry) => entry.method === 'WS' || entry.method === 'EVENT');
  if (rows.length === 0) return '';
  const groups = new Map<string, EndpointEntry[]>();
  const keyOf = (entry: EndpointEntry): string =>
    `${connectionPath(entry)}\u0000${entry.protocol ?? ''}\u0000${entry.application ?? ''}`;
  for (const entry of rows) groups.set(keyOf(entry), [...(groups.get(keyOf(entry)) ?? []), entry]);
  const connections = rows.filter((entry) => entry.method === 'WS').length;
  const events = rows.length - connections;
  let body = [
    'Endpoints that upgrade to a persistent connection, and the messages handled on each. Events are listed under',
    'their connection; an event path is `<connection>#<event>`.',
    '',
  ].join('\n');
  const sorted = [...groups.values()].sort((a, b) =>
    compareStrings(connectionPath(a[0] as EndpointEntry), connectionPath(b[0] as EndpointEntry)) ||
    compareStrings(keyOf(a[0] as EndpointEntry), keyOf(b[0] as EndpointEntry)));
  for (const group of sorted) {
    const first = group[0] as EndpointEntry;
    const ordered = [...group].sort((a, b) =>
      Number(a.method === 'EVENT') - Number(b.method === 'EVENT') || compareStrings(a.path, b.path));
    const columns = [
      { header: 'Kind', render: (entry: EndpointEntry) => (entry.method === 'WS' ? 'connection' : 'event') },
      {
        header: 'Name',
        render: (entry: EndpointEntry) =>
          `${code(entry.method === 'WS' ? entry.path : eventName(entry))}${entry.finalPathResolved === false ? ' _path unresolved_' : ''}`,
      },
      { header: 'Middleware', render: guards },
      { header: 'Source', render: (entry: EndpointEntry) => where(entry, outDir) },
    ];
    const protocol = first.protocol === undefined ? '' : ` (${PROTOCOL_NAMES[first.protocol] ?? first.protocol})`;
    const application = new Set(rows.map((entry) => entry.application ?? '')).size > 1 ? ` · ${code(label(first))}` : '';
    const path = connectionPath(first);
    body += section(`${path === '' ? '_connection path unknown_' : code(path)}${protocol}${application}`, table(columns, ordered), 3);
  }
  return section(
    `WebSocket and realtime (${connections} connection${connections === 1 ? '' : 's'}, ${events} event${events === 1 ? '' : 's'})`,
    body,
  );
}
