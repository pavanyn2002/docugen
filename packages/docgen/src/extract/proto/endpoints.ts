import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, StreamingMode } from '../../types/entries.js';
import type { Workspace } from '../../detect/workspaces.js';
import { applicationScope, owningWorkspace } from '../../detect/ownership.js';
import { compareStrings } from '../../util/sort.js';
import type { GrpcExtraction } from './index.js';
import type { GrpcImplementation } from './implementation.js';
import { matchService } from './match.js';
import { packageOf } from './match.js';
import { messageShape } from './model.js';
import type { ProtoModel } from './model.js';
import { methodKey } from './source-text.js';
import type { HttpBinding, ProtoRpc, ProtoService } from './types.js';

/**
 * Endpoint entries for gRPC services, and their reconciliation with RPC
 * entries other readers emit (the ASP.NET reader's `MapGrpcService<T>()`).
 *
 * One entry per rpc and implementation: the `.proto` file is authoritative for
 * the path (`/<package>.<Service>/<Method>`), streaming mode and message
 * shapes; the implementation for the application, handler and guards.
 *
 * **Declared but not served.** An rpc of the repository's own `.proto` files
 * that no server in the repository implements is still listed: it is the
 * declared contract. It is marked `finalPathResolved: false` (as an unmounted
 * tRPC router is), has no handler, and is reported: per service when the
 * repository serves other gRPC services (`grpc-service-not-implemented`),
 * once when it serves none (`grpc-contract-only`; an API-definitions
 * repository). Services of foreign files (vendored, Google's include files)
 * are listed only when implemented.
 *
 * **HTTP transcoding.** `option (google.api.http)` makes an rpc reachable as
 * plain HTTP through grpc-gateway, Envoy's transcoder or Google ESP. Each
 * binding is an HTTP entry (no `protocol`) with the rpc's handler, guards and
 * shapes, in the application that registers the grpc-gateway handler when one
 * does, otherwise the rpc's.
 */

const HTTP_METHODS = new Set<HttpMethod>(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

interface Binding {
  readonly impl: GrpcImplementation;
  readonly service: ProtoService;
  /** Set for implementations found by another reader: their entry's application and workspace. */
  readonly origin?: EndpointEntry;
}

export interface GrpcBuild {
  readonly entries: readonly EndpointEntry[];
  /** Entries of other readers this replaced. */
  readonly consumed: ReadonlySet<EndpointEntry>;
  readonly gaps: readonly Gap[];
  /** Gaps of other readers this answered (an ASP.NET service whose package is now known). */
  readonly superseded: (gap: Gap) => boolean;
}

export async function buildGrpcEndpoints(
  root: string,
  grpc: GrpcExtraction,
  others: readonly EndpointEntry[],
  workspaces: readonly Workspace[],
): Promise<GrpcBuild> {
  const { model } = grpc;
  const gaps: Gap[] = [...grpc.gaps];
  const bindings: Binding[] = [];

  for (const impl of grpc.implementations) {
    const match = matchService(model, impl.service, impl.hints, impl.site.file, { allowServiceSuffix: impl.language === 'node' });
    if (match.kind === 'found') {
      bindings.push({ impl, service: match.service });
      continue;
    }
    gaps.push(unmatchedGap(impl, match.kind === 'ambiguous' ? match.fullNames : undefined));
  }

  // RPC entries of other readers become implementations of the same contracts.
  const consumed = new Set<EndpointEntry>();
  const reconciledFiles = new Set<string>();
  for (const entry of others) {
    if (entry.method !== 'RPC' || entry.protocol !== 'grpc') continue;
    const segments = entry.path.split('/');
    const service = segments[1]?.split('.').pop();
    const method = segments[2];
    if (service === undefined || method === undefined || segments.length !== 3) continue;
    const file = entry.handler?.file ?? entry.source.file;
    const pkg = segments[1]?.includes('.') === true ? segments[1].slice(0, segments[1].lastIndexOf('.')) : undefined;
    const impl: GrpcImplementation = {
      language: 'csharp',
      service,
      // The package the ASP.NET reader found, when it found one, then the namespaces in scope.
      hints: { ...(pkg === undefined ? {} : { packages: [pkg] }), csharpNamespaces: await csharpNamespacesOf(root, file) },
      site: { file, line: entry.handler?.line ?? entry.source.line ?? 1 },
      handlers: new Map([[methodKey(method), entry.handler ?? entry.source]]),
      only: new Set([methodKey(method)]),
      guards: entry.middleware,
    };
    const match = matchService(model, service, impl.hints, file);
    if (match.kind !== 'found' || !match.service.rpcs.some((rpc) => rpc.name === method)) continue;
    bindings.push({ impl, service: match.service, origin: entry });
    consumed.add(entry);
    reconciledFiles.add(file);
  }

  const ownership = new Ownership(workspaces);
  const entries: EndpointEntry[] = [];
  const anyImplementation = bindings.length > 0;
  const byFullName = new Map<string, Binding[]>();
  for (const binding of bindings) byFullName.set(binding.service.fullName, [...(byFullName.get(binding.service.fullName) ?? []), binding]);

  for (const binding of bindings) {
    const { impl, service } = binding;
    for (const rpc of service.rpcs) {
      if (impl.only !== undefined && !impl.only.has(methodKey(rpc.name))) continue;
      const handler = impl.handlers.get(methodKey(rpc.name)) ?? impl.site;
      const rpcEntry = makeRpcEntry(model, service, rpc, { handler, guards: impl.guards });
      const owned = binding.origin === undefined ? ownership.own(rpcEntry, impl.site.file) : fromOrigin(rpcEntry, binding.origin);
      entries.push(owned);
      const gatewayFile = gatewaySite(grpc, model, service)?.file;
      for (const http of httpEntries(service, rpc, owned, gaps)) {
        entries.push(binding.origin === undefined ? ownership.own(http, gatewayFile ?? impl.site.file) : fromOrigin(http, binding.origin));
      }
    }
  }

  // rpcs of a service bound method by method (NestJS, ASP.NET overrides) that no method implements.
  for (const [fullName, group] of byFullName) {
    if (group.some((binding) => binding.impl.only === undefined)) continue;
    const implemented = new Set(group.flatMap((binding) => [...(binding.impl.only ?? [])]));
    const service = group[0]?.service as ProtoService;
    for (const rpc of service.rpcs) {
      if (implemented.has(methodKey(rpc.name))) continue;
      const entry = { ...makeRpcEntry(model, service, rpc, { guards: [] }), finalPathResolved: false };
      entries.push(group[0]?.origin === undefined ? ownership.own(entry, service.file) : fromOrigin(entry, group[0].origin));
      gaps.push({
        extractor: 'endpoints',
        kind: 'grpc-method-not-implemented',
        message:
          `${fullName}/${rpc.name} is declared in ${service.file}, but the server that implements ${fullName} ` +
          `(${group[0]?.impl.site.file ?? '?'}) has no handler for it, so a call returns UNIMPLEMENTED.`,
        source: { file: service.file, line: rpc.line },
      });
    }
  }

  // Declared contracts nothing in the repository serves.
  const unserved = new Map<string, ProtoService[]>();
  for (const service of model.services) {
    if (model.foreign.has(service.file) || byFullName.has(service.fullName)) continue;
    unserved.set(service.fullName, [...(unserved.get(service.fullName) ?? []), service]);
  }
  for (const [fullName, copies] of [...unserved].sort(([a], [b]) => compareStrings(a, b))) {
    const service = [...copies].sort((a, b) => compareStrings(a.file, b.file))[0] as ProtoService;
    for (const rpc of service.rpcs) {
      const entry = { ...makeRpcEntry(model, service, rpc, { guards: [] }), finalPathResolved: false };
      const owned = ownership.own(entry, service.file);
      entries.push(owned);
      entries.push(...httpEntries(service, rpc, owned, gaps).map((http) => ownership.own(http, service.file)));
    }
    if (anyImplementation) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'grpc-service-not-implemented',
        message:
          `gRPC service ${fullName} is declared in ${service.file}, but no server in this repository registers an ` +
          'implementation of it. Its rpcs are listed as the declared contract, not as served endpoints.',
        source: { file: service.file, line: service.line },
      });
    }
  }
  if (!anyImplementation && unserved.size > 0) {
    const first = [...unserved.values()].flat().sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line)[0] as ProtoService;
    gaps.push({
      extractor: 'endpoints',
      kind: 'grpc-contract-only',
      message:
        `${unserved.size} gRPC service(s) are declared in this repository's .proto files, but no gRPC server registration ` +
        '(Go, Node, NestJS, Python, Java, Kotlin or ASP.NET) was found. Their rpcs are listed as declared contracts, not as served endpoints.',
      source: { file: first.file, line: first.line },
    });
  }

  gaps.push(...copiesDiffer(model));
  return {
    entries,
    consumed,
    gaps,
    superseded: (gap) => gap.kind === 'aspnet-grpc-package-unknown' && gap.source !== undefined && reconciledFiles.has(gap.source.file),
  };
}

function makeRpcEntry(
  model: ProtoModel,
  service: ProtoService,
  rpc: ProtoRpc,
  served: { readonly handler?: SourceRef; readonly guards: readonly string[] },
): EndpointEntry {
  const routePath = `/${service.fullName}/${rpc.name}`;
  const scope = packageOf(service);
  const streaming: StreamingMode | undefined = rpc.requestStream && rpc.responseStream
    ? 'bidi'
    : rpc.requestStream ? 'client' : rpc.responseStream ? 'server' : undefined;
  return {
    id: `endpoint:RPC:${routePath}`,
    source: { file: service.file, line: rpc.line, column: rpc.column },
    extractionMethod: 'ast',
    certainty: 'high',
    method: 'RPC',
    path: routePath,
    params: [],
    ...(served.handler === undefined ? {} : { handler: served.handler }),
    middleware: [...new Set(served.guards)],
    requestShape: messageShape(model, rpc.requestType, scope),
    responseShape: messageShape(model, rpc.responseType, scope),
    protocol: 'grpc',
    ...(streaming === undefined ? {} : { streaming }),
  };
}

/** The HTTP routes `google.api.http` maps to an rpc. */
function httpEntries(service: ProtoService, rpc: ProtoRpc, rpcEntry: EndpointEntry, gaps: Gap[]): readonly EndpointEntry[] {
  if (rpc.httpUnreadable !== undefined) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'grpc-http-rule-unreadable',
      message: `The google.api.http option of ${service.fullName}/${rpc.name} could not be read (${rpc.httpUnreadable}), so the HTTP route it transcodes may be missing.`,
      source: { file: service.file, line: rpc.line },
    });
  }
  return rpc.http.flatMap((binding: HttpBinding) => {
    const method = binding.method as HttpMethod;
    if (!HTTP_METHODS.has(method)) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'grpc-http-method-unsupported',
        message: `${service.fullName}/${rpc.name} is transcoded with the custom HTTP method ${binding.method} ${binding.path}, which docgen does not document.`,
        source: { file: service.file, line: binding.line },
      });
      return [];
    }
    const { protocol: _protocol, streaming: _streaming, ...rest } = rpcEntry;
    void _protocol;
    void _streaming;
    return [{
      ...rest,
      id: `endpoint:${method}:${binding.path}`,
      source: { file: service.file, line: binding.line },
      method,
      path: binding.path,
      params: templateParams(binding.path),
    }];
  });
}

/** Variables of a path template: `/v1/{name=shelves/*}/books/{book.id}` → `name`, `book.id`. */
export function templateParams(template: string): readonly string[] {
  return [...template.matchAll(/\{([^}=]+)(?:=[^}]*)?\}/g)].map((match) => (match[1] as string).trim());
}

function gatewaySite(grpc: GrpcExtraction, model: ProtoModel, service: ProtoService): SourceRef | undefined {
  for (const gateway of grpc.gateways) {
    if (gateway.service !== service.name) continue;
    const match = matchService(model, gateway.service, gateway.hints, gateway.site.file);
    if (match.kind === 'found' && match.service.fullName === service.fullName) return gateway.site;
  }
  return undefined;
}

function unmatchedGap(impl: GrpcImplementation, ambiguous: readonly string[] | undefined): Gap {
  const origin = impl.hints.goImport === undefined ? '' : ` (generated code imported from ${impl.hints.goImport})`;
  return {
    extractor: 'endpoints',
    kind: ambiguous === undefined ? 'grpc-registration-unmatched' : 'grpc-service-ambiguous',
    message: ambiguous === undefined
      ? `This ${impl.language} code serves gRPC service '${impl.service}'${origin}, but no .proto file in this repository declares it, ` +
        'so its methods are not documented.'
      : `This ${impl.language} code serves gRPC service '${impl.service}', which several .proto files declare (${ambiguous.join(', ')}); ` +
        'which one it implements is not established, so its methods are not documented.',
    source: impl.site,
  };
}

/** Copies of one service (same full name) whose rpc lists differ: clients built from one copy may break. */
function copiesDiffer(model: ProtoModel): readonly Gap[] {
  const groups = new Map<string, ProtoService[]>();
  for (const service of model.services) {
    if (model.foreign.has(service.file)) continue;
    groups.set(service.fullName, [...(groups.get(service.fullName) ?? []), service]);
  }
  const gaps: Gap[] = [];
  for (const [fullName, copies] of [...groups].sort(([a], [b]) => compareStrings(a, b))) {
    if (copies.length < 2) continue;
    const signature = (service: ProtoService): string => service.rpcs
      .map((rpc) => `${rpc.name}(${rpc.requestStream ? 'stream ' : ''}${rpc.requestType})${rpc.responseStream ? 'stream ' : ''}${rpc.responseType}`)
      .sort(compareStrings).join(';');
    const distinct = new Set(copies.map(signature));
    if (distinct.size < 2) continue;
    const sorted = [...copies].sort((a, b) => compareStrings(a.file, b.file));
    gaps.push({
      extractor: 'endpoints',
      kind: 'proto-service-copies-differ',
      message: `gRPC service ${fullName} is declared in ${copies.length} files whose rpcs differ: ${sorted.map((service) => service.file).join(', ')}.`,
      source: { file: (sorted[0] as ProtoService).file, line: (sorted[0] as ProtoService).line },
    });
  }
  return gaps;
}

/** Workspace and application of a gRPC entry, from the file that serves it. */
class Ownership {
  constructor(private readonly workspaces: readonly Workspace[]) {}

  own(entry: EndpointEntry, servingFile: string): EndpointEntry {
    const workspace = owningWorkspace(servingFile, this.workspaces);
    return {
      ...entry,
      ...(this.workspaces.length > 1 ? { workspace } : {}),
      application: applicationScope(workspace, 'grpc', workspace || '.'),
      finalPathResolved: entry.finalPathResolved ?? true,
    };
  }
}

function fromOrigin(entry: EndpointEntry, origin: EndpointEntry): EndpointEntry {
  return {
    ...entry,
    ...(origin.workspace === undefined ? {} : { workspace: origin.workspace }),
    ...(origin.application === undefined ? {} : { application: origin.application }),
    finalPathResolved: entry.finalPathResolved ?? origin.finalPathResolved ?? true,
    ...(origin.exclusiveBranches === undefined ? {} : { exclusiveBranches: origin.exclusiveBranches }),
  };
}

/** `using X;` directives and the file's own namespace, where generated C# gRPC types are referenced. */
async function csharpNamespacesOf(root: string, file: string): Promise<readonly string[]> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, file), 'utf8');
  } catch {
    return [];
  }
  const namespaces = new Set<string>();
  for (const match of text.matchAll(/^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*;/gm)) namespaces.add(match[1] as string);
  for (const match of text.matchAll(/^\s*namespace\s+([\w.]+)/gm)) {
    // A type is visible from its own namespace and every enclosing one.
    const parts = (match[1] as string).split('.');
    for (let length = parts.length; length > 0; length -= 1) namespaces.add(parts.slice(0, length).join('.'));
  }
  return [...namespaces].sort(compareStrings);
}
