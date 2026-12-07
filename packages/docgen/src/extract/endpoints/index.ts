import { createHash } from 'node:crypto';
import type { Gap, Skip } from '../../types/core.js';
import type { EndpointEntry, EndpointsResult, ShapeRef } from '../../types/entries.js';
import type { Extractor, ExtractorContext } from '../types.js';
import type { Workspace } from '../../detect/workspaces.js';
import { inapplicable, skip } from '../types.js';
import { extractExpressEndpoints } from './express.js';
import { extractVercelEndpoints } from './vercel.js';
import { extractNextApiEndpoints } from './next-api.js';
import { extractNestEndpoints } from './nest.js';
import { extractFastApiEndpoints } from './fastapi.js';
import { extractDjangoEndpoints } from './django.js';
import { extractFlaskEndpoints } from './flask.js';
import { extractSpringEndpoints } from './spring.js';
import { extractGoEndpoints } from './go-http.js';
import { extractFastifyEndpoints } from './fastify.js';
import { extractKoaEndpoints } from './koa.js';
import { extractHonoEndpoints } from './hono.js';
import { extractRubyEndpoints } from './ruby.js';
import { extractLaravelEndpoints } from './laravel.js';
import { extractSymfonyEndpoints } from './symfony.js';
import { extractAspNetEndpoints } from './aspnet.js';
import { extractTrpcEndpoints } from './trpc.js';
import { extractGraphqlOperations } from './graphql.js';
import { crossCheckAgainstSpec } from './openapi.js';
import { applyGatewayPolicies } from '../gateway/index.js';
import { extractJsRealtime } from './realtime-js.js';
import { extractPythonRealtime } from './python-realtime.js';
import { extractGrpc } from '../proto/index.js';
import { buildGrpcEndpoints } from '../proto/endpoints.js';
import { resolveEndpointShapes } from '../shapes/index.js';
import { mergeShapes } from '../shapes/common.js';
import { compareStrings } from '../../util/sort.js';
import { applicationScope, owningWorkspace, workspaceLabel } from '../../detect/ownership.js';
import { findWorkspaces } from '../../detect/workspaces.js';

/** Methods of endpoints that are not HTTP operations (gRPC, WebSocket connections and their events). */
const NON_HTTP_METHODS: ReadonlySet<string> = new Set(['RPC', 'WS', 'EVENT']);

/**
 * Every API endpoint the repo serves.
 *
 * Providers are additive: a repo can serve Next route handlers from its web app
 * and Express routes from a service in the same monorepo.
 */
export const endpointsExtractor: Extractor<EndpointEntry> = {
  id: 'endpoints',
  title: 'API endpoints',

  async run(context: ExtractorContext): Promise<EndpointsResult> {
    const startedAt = Date.now();
    const exclude = context.config.effectiveExclude;
    // Discovered here when the caller did not supply them. Defaulting to the
    // repo root alone made every sub-project invisible to the Next.js provider,
    // which resolves its directories relative to the workspace that owns them.
    const workspaces = context.workspaces ?? (await findWorkspaces(context.root, exclude));

    const entries: EndpointEntry[] = [];
    const gaps: Gap[] = [];
    // Types only the fields of the JVM, Go, PHP and C# readers' shapes name.
    const nested: (readonly ShapeRef[] | undefined)[] = [];
    const skips: Skip[] = [];
    const detected: string[] = [];

    const nextApi = await extractNextApiEndpoints({
      root: context.root,
      exclude,
      workspaces: workspaces.map((workspace) => workspace.dir),
    });
    if (nextApi.found) {
      detected.push('next-api');
      entries.push(...withOwnership(nextApi.entries, 'next-api', workspaces));
      gaps.push(...nextApi.gaps);
    }

    const vercel = await extractVercelEndpoints({ root: context.root, exclude, workspaces: workspaces.map(workspace => workspace.dir) });
    if (vercel.found) {
      detected.push('vercel');
      entries.push(...withOwnership(vercel.entries, 'vercel', workspaces));
    }
    // Unconfirmed function directories are reported even when none are documented.
    gaps.push(...vercel.gaps);

    const nest = await extractNestEndpoints({ root: context.root, exclude });
    if (nest.found) {
      detected.push('nestjs');
      entries.push(...withOwnership(nest.entries, 'nestjs', workspaces));
      gaps.push(...nest.gaps);
    }

    // Nest is built on Express. In a monorepo, however, a Nest workspace must
    // not suppress independent Express services elsewhere.
    const express = await extractExpressEndpoints({ root: context.root, exclude, workspaces });
    if (express.found) {
      const nestWorkspaces = new Set(nest.entries.map((entry) => owningWorkspace(entry.source.file, workspaces)));
      const expressEntries = nest.found
        ? express.entries.filter((entry) => !nestWorkspaces.has(owningWorkspace(entry.source.file, workspaces)))
        : express.entries;
      const expressGaps = nest.found
        ? express.gaps.filter((gap) => gap.source === undefined || !nestWorkspaces.has(owningWorkspace(gap.source.file, workspaces)))
        : express.gaps;
      if (expressEntries.length > 0 || expressGaps.length > 0) detected.push('express');
      entries.push(...expressEntries);
      gaps.push(...expressGaps);
    }

    for (const [kind, extractJs] of [
      ['fastify', extractFastifyEndpoints],
      ['koa', extractKoaEndpoints],
      ['hono', extractHonoEndpoints],
    ] as const) {
      const result = await extractJs({ root: context.root, exclude });
      if (!result.found) continue;
      detected.push(kind);
      entries.push(...withOwnership(result.entries, kind, workspaces));
      gaps.push(...result.gaps);
    }

    // NestJS gateways, socket.io and plain WebSocket servers.
    const realtime = await extractJsRealtime({ root: context.root, exclude, workspaces: workspaces.map((workspace) => workspace.dir) });
    if (realtime.found) {
      if (realtime.nest.entries.length > 0) detected.push('nestjs-websockets');
      if (realtime.servers.entries.length > 0) detected.push('node-realtime');
      entries.push(...withOwnership(realtime.nest.entries, 'nestjs', workspaces), ...withOwnership(realtime.servers.entries, 'realtime', workspaces));
      gaps.push(...realtime.nest.gaps, ...realtime.servers.gaps);
    }

    // Rails, Grape, Sinatra and ActionCable are read together: they mount one another.
    const ruby = await extractRubyEndpoints({ root: context.root, exclude });
    if (ruby.found) {
      detected.push(...ruby.frameworks);
      entries.push(...withOwnership(ruby.entries, 'rails', workspaces));
      gaps.push(...ruby.gaps);
    }

    for (const [kind, extractOther] of [
      ['laravel', extractLaravelEndpoints],
      ['symfony', extractSymfonyEndpoints],
      ['aspnet', extractAspNetEndpoints],
    ] as const) {
      const result = await extractOther({ root: context.root, exclude });
      if (!result.found) continue;
      detected.push(kind);
      entries.push(...withOwnership(result.entries, kind, workspaces));
      gaps.push(...result.gaps);
      nested.push(result.shapes);
    }

    const fastapi = await extractFastApiEndpoints({ root: context.root, exclude });
    if (fastapi.found) {
      detected.push('fastapi');
      entries.push(...withOwnership(fastapi.entries, 'fastapi', workspaces));
      gaps.push(...fastapi.gaps);
    }

    // Starlette WebSocketRoute, Django Channels, python-socketio and Flask-SocketIO.
    const pythonRealtime = await extractPythonRealtime({ root: context.root, exclude, workspaces: workspaces.map((workspace) => workspace.dir) });
    if (pythonRealtime.found) {
      detected.push('python-realtime');
      entries.push(...withOwnership(pythonRealtime.entries, 'python-realtime', workspaces));
      gaps.push(...pythonRealtime.gaps);
    }

    const django = await extractDjangoEndpoints({ root: context.root, exclude });
    if (django.found) {
      detected.push('django');
      entries.push(...withOwnership(django.entries, 'django', workspaces));
      gaps.push(...django.gaps);
    }

    const flask = await extractFlaskEndpoints({ root: context.root, exclude });
    if (flask.found) {
      detected.push('flask');
      entries.push(...withOwnership(flask.entries, 'flask', workspaces));
      gaps.push(...flask.gaps);
    }

    const spring = await extractSpringEndpoints({ root: context.root, exclude });
    if (spring.found) {
      detected.push(...(spring.frameworks !== undefined && spring.frameworks.length > 0 ? spring.frameworks : ['spring']));
      entries.push(...withOwnership(spring.entries, 'spring', workspaces));
      gaps.push(...spring.gaps);
      nested.push(spring.shapes);
    }

    const go = await extractGoEndpoints({ root: context.root, exclude });
    if (go.found) {
      detected.push(...go.frameworks);
      entries.push(...withOwnership(go.entries, 'go', workspaces));
      gaps.push(...go.gaps);
      nested.push(go.shapes);
    }

    // GraphQL fields and tRPC procedures are operations, not URL routes. They
    // are documented and diffed like endpoints, but kept out of duplicate-path
    // resolution and the OpenAPI comparison, which are about HTTP paths.
    const operations: EndpointEntry[] = [];
    const trpc = await extractTrpcEndpoints({ root: context.root, exclude });
    if (trpc.found) {
      detected.push('trpc');
      operations.push(...withOwnership(trpc.entries, 'trpc', workspaces));
      gaps.push(...trpc.gaps);
    }
    const graphql = await extractGraphqlOperations({ root: context.root, exclude });
    if (graphql.found) {
      detected.push('graphql');
      operations.push(...withOwnership(graphql.entries, 'graphql', workspaces));
      gaps.push(...graphql.gaps);
    }

    // gRPC services from .proto contracts and the servers that implement them; RPC
    // entries another reader found (ASP.NET MapGrpcService) are reconciled with them.
    const grpc = await extractGrpc({ root: context.root, exclude });
    if (grpc.found) {
      const built = await buildGrpcEndpoints(context.root, grpc, entries, workspaces);
      entries.splice(0, entries.length, ...entries.filter((entry) => !built.consumed.has(entry)), ...built.entries);
      gaps.splice(0, gaps.length, ...gaps.filter((gap) => !built.superseded(gap)), ...built.gaps);
      detected.push('grpc');
    }

    if (detected.length === 0) {
      return inapplicable<EndpointEntry>(
        'endpoints',
        [
          skip(
            'endpoints',
            'no-endpoint-source-detected',
            'No Express, Fastify, Koa or Hono router, NestJS controller, Next.js API handler, Vercel function, FastAPI route, ' +
              'Flask route, Django urlconf, Spring, JAX-RS, Micronaut or Ktor route, Go router (Gin, Echo, Fiber, chi), Rails, Grape, ' +
              'Sinatra, Laravel or Symfony route file, ASP.NET controller or minimal API, tRPC router, GraphQL schema, ' +
              'gRPC .proto service or WebSocket server was found.',
          ),
        ],
        Date.now() - startedAt,
      );
    }

    const { deduped, duplicateGaps } = resolveDuplicates(entries);
    // Guards applied by gateways and proxies in front of the code (src/extract/gateway).
    const gateway = await applyGatewayPolicies({ root: context.root, exclude, config: context.config, entries: deduped, workspaces: workspaces.map((workspace) => workspace.dir) });
    detected.push(...gateway.detected);

    // Code first, spec second — the spec annotates, it never overrides. gRPC methods and
    // WebSocket connections and events are not HTTP operations an OpenAPI document lists.
    const persistent = gateway.entries.filter((entry) => NON_HTTP_METHODS.has(entry.method));
    const crossCheck = await crossCheckAgainstSpec({
      root: context.root,
      exclude,
      entries: gateway.entries.filter((entry) => !NON_HTTP_METHODS.has(entry.method)),
      workspaces,
      expressOwnership: express.sourceOwnership,
    });
    if (crossCheck.specFound) detected.push('openapi-spec');
    // Fields of the request and response shapes the readers named (src/extract/shapes).
    const shaped = await resolveEndpointShapes({ root: context.root, exclude, entries: [...crossCheck.annotated, ...persistent, ...operations] });
    const readerShapes = mergeShapes(...nested);
    const shapes =
      readerShapes.length === 0
        ? shaped.shapes
        : [...shaped.shapes, ...readerShapes].sort(
            (a, b) => compareStrings(a.kind, b.kind) || compareStrings(a.name, b.name) || compareStrings(a.source?.file ?? '', b.source?.file ?? ''),
          );

    return {
      extractor: 'endpoints',
      applicable: true,
      detected: [...detected].sort(),
      entries: [...shaped.entries].sort(
        (a, b) =>
          compareStrings(a.workspace ?? '', b.workspace ?? '') ||
          compareStrings(a.application ?? '', b.application ?? '') ||
          compareStrings(a.path, b.path) || compareStrings(a.method, b.method) ||
          compareStrings(a.id, b.id),
      ),
      gaps: [...gaps, ...duplicateGaps, ...gateway.gaps, ...crossCheck.gaps, ...shaped.gaps].sort(
        (a, b) =>
          compareStrings(a.kind, b.kind) ||
          compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
          compareStrings(a.message, b.message) ||
          (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
          (a.source?.column ?? 0) - (b.source?.column ?? 0),
      ),
      skips,
      ...(crossCheck.summary === undefined ? {} : { openapi: crossCheck.summary }),
      ...(gateway.summary.length === 0 ? {} : { gateways: gateway.summary }),
      ...(shapes.length === 0 ? {} : { shapes }),
      durationMs: Date.now() - startedAt,
    };
  },
};

/**
 * Registrations that cannot shadow one another: all are gated by a request
 * condition, or every one but the last in declaration order is, so a request
 * it rejects falls through to the next. Order is only known within one file; across files
 * the conflict is still reported.
 */
function fallsThrough(bucket: readonly EndpointEntry[]): boolean {
  // Every registration is gated (a Nest API version, a Rails constraint), so none is a catch-all.
  if (bucket.every((entry) => entry.requestConstrained === true)) return true;
  const file = bucket[0]?.source.file;
  if (bucket.some((entry) => entry.source.file !== file || entry.source.line === undefined)) return false;
  const ordered = [...bucket].sort((a, b) => (a.source.line ?? 0) - (b.source.line ?? 0));
  return ordered.slice(0, -1).every((entry) => entry.requestConstrained === true);
}

/** True when the two registrations sit in different branches of the same if/else chain. */
function exclusive(a: EndpointEntry, b: EndpointEntry): boolean {
  const chainOf = (key: string): string => key.slice(0, key.lastIndexOf('#'));
  return (a.exclusiveBranches ?? []).some((left) =>
    (b.exclusiveBranches ?? []).some((right) => left !== right && chainOf(left) === chainOf(right)),
  );
}

/**
 * Two handlers for the same method and final path inside one runtime can
 * compete. Registration order and middleware flow determine what executes.
 */
export function resolveDuplicates(entries: readonly EndpointEntry[]): {
  deduped: readonly EndpointEntry[];
  duplicateGaps: readonly Gap[];
} {
  const byConflict = new Map<string, EndpointEntry[]>();
  for (const entry of entries) {
    if (entry.finalPathResolved === false || entry.application === undefined) continue;
    const identity = `${entry.application}\u0000${entry.method}\u0000${entry.path}`;
    const bucket = byConflict.get(identity);
    if (bucket === undefined) byConflict.set(identity, [entry]);
    else bucket.push(entry);
  }
  const duplicateGaps: Gap[] = [];
  for (const all of byConflict.values()) {
    // Registrations that cannot both run (different branches of one if/else) do not compete.
    const bucket = all.filter((entry) => all.some((other) => other !== entry && !exclusive(entry, other)));
    if (bucket.length < 2 || fallsThrough(bucket)) continue;
    const first = bucket[0] as EndpointEntry;
    const sites = bucket
      .map((entry) => `${entry.source.file}:${entry.source.line ?? 1}`)
      .sort();
    duplicateGaps.push({
      extractor: 'endpoints',
      kind: 'duplicate-endpoint',
      message:
        `${first.method} ${first.path} is registered ${bucket.length} times in the same runtime application ` +
        `(${workspaceLabel(first.workspace ?? '')}): ${sites.join(', ')}. ` +
        'These handlers can compete at runtime; registration order determines which handles the request.',
      source: first.source,
    });
  }

  const byId = new Map<string, EndpointEntry[]>();
  for (const entry of entries) byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry]);
  const deduped: EndpointEntry[] = [];
  for (const bucket of byId.values()) {
    if (bucket.length === 1) {
      deduped.push(bucket[0] as EndpointEntry);
      continue;
    }
    const suffixCounts = new Map<string, number>();
    for (const entry of [...bucket].sort((a, b) =>
      compareStrings(a.application ?? '', b.application ?? '') ||
      compareStrings(a.source.file, b.source.file) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      (a.source.column ?? 0) - (b.source.column ?? 0))) {
      const suffixBase = createHash('sha256')
        .update(`${entry.application ?? 'unmounted'}:${entry.source.file}:${entry.source.line ?? 0}:${entry.source.column ?? 0}`)
        .digest('hex')
        .slice(0, 8);
      const occurrence = (suffixCounts.get(suffixBase) ?? 0) + 1;
      suffixCounts.set(suffixBase, occurrence);
      const suffix = occurrence === 1 ? suffixBase : `${suffixBase}-${occurrence}`;
      deduped.push({ ...entry, id: `${entry.id}#${suffix}` });
    }
  }
  return { deduped, duplicateGaps };
}

function withOwnership(
  entries: readonly EndpointEntry[],
  kind: string,
  workspaces: readonly Workspace[],
): readonly EndpointEntry[] {
  return entries.map((entry) => {
    const workspace = owningWorkspace(entry.source.file, workspaces);
    return {
      ...entry,
      ...(workspaces.length > 1 ? { workspace } : {}),
      // A provider may already know the runtime application within the
      // workspace (a Nest root module booted by NestFactory.create); keep it.
      application: applicationScope(
        workspace,
        kind,
        entry.application === undefined ? workspace || '.' : `${workspace || '.'} (${entry.application})`,
      ),
      // A provider that could not establish where a router is mounted says so;
      // overwriting that would make an orphan route look resolved.
      finalPathResolved: entry.finalPathResolved ?? true,
    };
  });
}
