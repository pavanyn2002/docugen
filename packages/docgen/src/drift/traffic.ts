import type { EndpointEntry } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';
import { redactSecrets } from '../privacy/redact.js';

/**
 * Compare routes seen in real traffic with the routes the code declares.
 *
 * Static analysis cannot see a route registered at runtime, served by a
 * gateway, or left behind by an old deployment. Traffic can. The user supplies
 * what they already have, offline: an access log, a HAR export, or a list of
 * `METHOD /path` lines. Nothing is fetched and nothing is sent anywhere.
 *
 * Logs carry personal data. Query strings are dropped, and a path segment that
 * looks like an identifier, email address or token is replaced before a path
 * is ever printed.
 */

export interface ObservedRoute {
  readonly method: string;
  /** Normalised: no query string or fragment, no trailing slash, identifier-like segments masked. */
  readonly path: string;
  readonly count: number;
}

export interface TrafficComparison {
  /** Requests read from the input, and lines that were not requests. */
  readonly requests: number;
  readonly skippedLines: number;
  /** Seen in traffic, matched by no route in the code: served by something docgen did not read. */
  readonly unknown: readonly ObservedRoute[];
  /** Declared in the code, never seen in this traffic. */
  readonly unexercised: readonly { readonly method: string; readonly path: string; readonly file: string; readonly line?: number }[];
  /** Declared routes that traffic reached. */
  readonly matched: number;
  /** HTTP routes the comparison considered (operations such as GraphQL fields are not HTTP paths). */
  readonly declared: number;
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'SEARCH']);

/** Read requests from an access log (combined / common format), a HAR file, or `METHOD /path` lines. */
export function parseTraffic(text: string): { requests: { method: string; path: string }[]; skippedLines: number } {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{')) {
    try {
      const har = JSON.parse(text) as { log?: { entries?: { request?: { method?: string; url?: string } }[] } };
      const requests = (har.log?.entries ?? []).flatMap((entry) => {
        const method = entry.request?.method?.toUpperCase();
        const url = entry.request?.url;
        if (method === undefined || url === undefined || !HTTP_METHODS.has(method)) return [];
        try {
          return [{ method, path: new URL(url).pathname }];
        } catch {
          return [];
        }
      });
      return { requests, skippedLines: 0 };
    } catch {
      // Not HAR after all; read it line by line.
    }
  }
  const requests: { method: string; path: string }[] = [];
  let skippedLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    // `"GET /orders/12?x=1 HTTP/1.1"` inside a combined/common log line, or a bare `GET /orders/12`.
    const match = /"([A-Z]+) (\S+)(?: HTTP\/[\d.]+)?"/.exec(line) ?? /^\s*([A-Z]+)\s+(\S+)/.exec(line);
    if (match === null || !HTTP_METHODS.has(match[1] as string)) {
      skippedLines += 1;
      continue;
    }
    let target = match[2] as string;
    if (/^https?:\/\//.test(target)) {
      try {
        target = new URL(target).pathname;
      } catch {
        skippedLines += 1;
        continue;
      }
    }
    requests.push({ method: match[1] as string, path: target });
  }
  return { requests, skippedLines };
}

/** Drop the query and fragment, collapse slashes, and mask segments that identify a person or record. */
export function normaliseObservedPath(raw: string): string {
  const withoutQuery = raw.split(/[?#]/)[0] ?? '';
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  const segments = decoded.split('/').filter((segment) => segment !== '').map((segment) => {
    if (/^\d+$/.test(segment)) return '{id}';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return '{uuid}';
    if (/^[0-9a-f]{16,}$/i.test(segment)) return '{hex}';
    if (/@/.test(segment)) return '{email}';
    if (segment.length >= 24 && /[A-Za-z]/.test(segment) && /\d/.test(segment)) return '{token}';
    return segment;
  });
  const joined = `/${segments.join('/')}`;
  return redactSecrets(joined, { mode: 'prose' }).text;
}

/** A declared route as a matcher: `:id`, `{id}`, `<int:pk>` and `*` match any one segment; a catch-all matches the rest. */
function matcher(routePath: string): (path: string) => boolean {
  const segments = routePath.split('/').filter((segment) => segment !== '');
  return (path: string) => {
    const parts = path.split('/').filter((part) => part !== '');
    for (let index = 0; index < segments.length; index += 1) {
      const pattern = segments[index] as string;
      if (/^\*|^\[\.\.\.|^:\w+\*$|\{\w+:path\}|<path:\w+>|\*\w*$/.test(pattern)) return parts.length >= index;
      const part = parts[index];
      if (part === undefined) return /^:\w+\?$/.test(pattern) && index === segments.length - 1;
      if (/^:\w+\??$|^\{[^}]+\}$|^<[^>]+>$|^\[[^\]]+\]$/.test(pattern)) continue;
      if (pattern !== part) return false;
    }
    return parts.length === segments.length;
  };
}

/**
 * Which declared endpoints an access log can see.
 *
 * GraphQL fields and tRPC procedures share one URL. Messages on a persistent
 * connection (EVENT) never appear in an access log, and socket.io namespaces
 * share the one engine path, so none of these is reported as never reached.
 * gRPC methods appear as `POST /<package>.<Service>/<Method>` and WebSocket
 * upgrades as `GET <path>`, so RPC and WS entries are compared.
 */
function observable(entry: EndpointEntry): boolean {
  if (!entry.path.startsWith('/')) return false;
  if (['QUERY', 'MUTATION', 'SUBSCRIPTION', 'EVENT'].includes(entry.method)) return false;
  return !(entry.method === 'WS' && entry.protocol === 'socket.io');
}

/** The HTTP request method a declared method is reached with. */
function requestMethodMatches(declared: string, observed: string): boolean {
  if (declared === observed || declared === 'ALL') return true;
  if (declared === 'GET' && observed === 'HEAD') return true;
  if (declared === 'RPC') return observed === 'POST';
  if (declared === 'WS') return observed === 'GET';
  return false;
}

/**
 * A google.api.http path template as a route: `{name=shelves/*}` covers the
 * segments of its pattern, where `*` is one segment and `**` the rest.
 */
function expandTemplate(routePath: string): string {
  return routePath.replace(/\{([^}=]+)=([^}]*)\}/g, (_match, _name: string, pattern: string) =>
    pattern.split('/').map((segment) => (segment === '**' ? '*' : segment === '*' ? '{_}' : segment)).join('/'));
}

/** Default engine path of socket.io; requests to it reach the server's namespaces. */
const SOCKET_IO_PATH = /^\/socket\.io(?:\/|$)/;

export function compareTraffic(
  endpoints: readonly EndpointEntry[],
  traffic: { requests: readonly { method: string; path: string }[]; skippedLines: number },
  options: { readonly basePath?: string } = {},
): TrafficComparison {
  const http = endpoints.filter(observable);
  const servesSocketIo = endpoints.some((entry) => entry.protocol === 'socket.io');
  const base = (options.basePath ?? '').replace(/\/+$/, '');
  const routes = http.map((entry) => ({ entry, matches: matcher(expandTemplate(`${base}${entry.path}`)) }));
  const exercised = new Set<EndpointEntry>();
  const unknown = new Map<string, ObservedRoute>();

  for (const request of traffic.requests) {
    const rawPath = (request.path.split(/[?#]/)[0] ?? '').replace(/\/+$/, '') || '/';
    const hits = routes.filter((route) => requestMethodMatches(route.entry.method, request.method) && route.matches(rawPath));
    if (hits.length > 0) {
      for (const hit of hits) exercised.add(hit.entry);
      continue;
    }
    // socket.io's polling and upgrade requests: served by the declared socket.io server.
    if (servesSocketIo && SOCKET_IO_PATH.test(rawPath.slice(base.length))) continue;
    const path = normaliseObservedPath(rawPath);
    const key = `${request.method} ${path}`;
    const seen = unknown.get(key);
    unknown.set(key, { method: request.method, path, count: (seen?.count ?? 0) + 1 });
  }

  return {
    requests: traffic.requests.length,
    skippedLines: traffic.skippedLines,
    unknown: [...unknown.values()].sort((a, b) => b.count - a.count || compareStrings(a.path, b.path) || compareStrings(a.method, b.method)),
    unexercised: http.filter((entry) => !exercised.has(entry))
      .map((entry) => ({ method: entry.method, path: entry.path, file: entry.source.file, ...(entry.source.line === undefined ? {} : { line: entry.source.line }) }))
      .sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.method, b.method)),
    matched: exercised.size,
    declared: http.length,
  };
}
