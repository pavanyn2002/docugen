import type { Gap } from '../../types/core.js';
import type { StreamingMode } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import type { Authorization } from './aspnet-auth.js';
import { withAnonymousOverride } from './aspnet-auth.js';
import { nearest } from './aspnet-model.js';
import type { Model, ProtoFile } from './aspnet-model.js';
import { chainMethods, classChain, guardLabels, mappedGap } from './aspnet-mapped.js';
import type { MappedEndpoint, MappedResult } from './aspnet-mapped.js';
import { genericParts } from './aspnet-syntax.js';

/**
 * gRPC services: `app.MapGrpcService<GreeterService>()`.
 *
 * A service implementation derives from the base class protoc generates,
 * `Greeter.GreeterBase`, and overrides one method per RPC it implements. Each
 * override is an `RPC` endpoint at the path gRPC itself uses,
 * `/<package>.<Service>/<Method>`. The package comes from the `.proto` file
 * that declares the service, found by a deliberately small scan (`package x;`
 * and `service Greeter {`); when no such file is in the repository the RPC is
 * listed at `/<Service>/<Method>` with a gap. A full `.proto` reader is
 * expected to replace the scan; keep this file self-contained so it can be.
 */

export function grpcEndpoints(
  model: Model,
  serviceClass: string,
  site: { readonly file: string; readonly line: number },
  auth: Authorization,
): MappedResult {
  const resolved = model.resolveType(serviceClass, site.file);
  if (resolved.kind !== 'found') {
    return {
      endpoints: [],
      gaps: [
        mappedGap(
          'aspnet-grpc-service-unresolved',
          resolved.kind === 'missing'
            ? `The gRPC service '${serviceClass}' mapped here is not declared in this repository, so its methods are not documented.`
            : `The gRPC service '${serviceClass}' mapped here is declared ${resolved.count} times in this repository, so which one is served is not established and its methods are not documented.`,
          site.file,
          site.line,
        ),
      ],
    };
  }
  const type = resolved.type;
  const { chain, reached, base } = classChain(model, type, (candidate) => candidate.qualifier !== undefined && candidate.simple === `${candidate.qualifier}Base`);
  const service = reached ? base?.qualifier : undefined;
  if (service === undefined) {
    return {
      endpoints: [],
      gaps: [
        mappedGap(
          'aspnet-grpc-service-unresolved',
          `'${type.name}' is mapped as a gRPC service but does not derive from a generated '<Service>.<Service>Base' class docgen can see (code-first gRPC is not read). Its methods are not documented.`,
          type.file,
          type.line,
        ),
      ],
      type,
    };
  }

  const gaps: Gap[] = [];
  const pkg = protoPackage(model, service, type.file);
  if (pkg.kind !== 'found') {
    gaps.push(
      mappedGap(
        'aspnet-grpc-package-unknown',
        pkg.kind === 'missing'
          ? `No .proto file in this repository declares 'service ${service}', so the package part of its RPC paths is unknown. They are listed as /${service}/<Method>.`
          : `Several .proto files declare 'service ${service}' with different packages (${pkg.packages.join(', ')}), so the package part of its RPC paths is not established. They are listed as /${service}/<Method>.`,
        type.file,
        type.line,
      ),
    );
  }
  const prefix = pkg.kind === 'found' && pkg.packageName !== '' ? `${pkg.packageName}.${service}` : service;
  const classGuards = guardLabels(chain.flatMap((parts) => parts.flatMap((part) => part.attributes)), type.file, model, auth);
  const endpoints: MappedEndpoint[] = chainMethods(chain, (fn) => fn.modifiers.includes('override')).map(({ fn }) => {
    const streaming = streamingOf(fn.params.map((param) => param.type));
    const requestParam = fn.params.find((param) => !['IServerStreamWriter', 'ServerCallContext'].includes(genericParts(param.type).name));
    const requestParts = requestParam === undefined ? undefined : genericParts(requestParam.type);
    const requestType = requestParts?.name === 'IAsyncStreamReader' ? requestParts.args[0] : requestParam?.type;
    const responseType = responseOf(fn.returnType, fn.params.map((param) => param.type));
    return {
      method: 'RPC',
      path: `/${prefix}/${fn.name}`,
      absolute: true,
      protocol: 'grpc',
      ...(streaming === undefined ? {} : { streaming }),
      file: fn.file,
      line: fn.line,
      handler: { file: fn.file, line: fn.line },
      middleware: withAnonymousOverride([...classGuards, ...guardLabels(fn.attributes, fn.file, model, auth)]),
      ...(requestType === undefined ? {} : { requestShape: { name: requestType, kind: 'protobuf' } }),
      ...(responseType === undefined ? {} : { responseShape: { name: responseType, kind: 'protobuf' } }),
    };
  });
  return { endpoints, gaps, type };
}

function streamingOf(paramTypes: readonly string[]): StreamingMode | undefined {
  const client = paramTypes.some((type) => genericParts(type).name === 'IAsyncStreamReader');
  const server = paramTypes.some((type) => genericParts(type).name === 'IServerStreamWriter');
  return client && server ? 'bidi' : client ? 'client' : server ? 'server' : undefined;
}

function responseOf(returnType: string, paramTypes: readonly string[]): string | undefined {
  const writer = paramTypes.map((type) => genericParts(type)).find((type) => type.name === 'IServerStreamWriter');
  if (writer !== undefined) return writer.args[0];
  const { name, args } = genericParts(returnType);
  return name === 'Task' && args.length === 1 ? args[0] : undefined;
}

type PackageResolution =
  | { readonly kind: 'found'; readonly packageName: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous'; readonly packages: readonly string[] };

interface ProtoService {
  readonly file: string;
  readonly packageName: string;
}

const servicesCache = new WeakMap<readonly ProtoFile[], ReadonlyMap<string, readonly ProtoService[]>>();

/** `service X` declarations of every `.proto` file, with the file's package ('' when it declares none). */
function protoServices(protos: readonly ProtoFile[]): ReadonlyMap<string, readonly ProtoService[]> {
  const cached = servicesCache.get(protos);
  if (cached !== undefined) return cached;
  const services = new Map<string, ProtoService[]>();
  for (const proto of protos) {
    const text = proto.text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    const packageName = /(?:^|[;\s])package\s+([A-Za-z_][\w.]*)\s*;/.exec(text)?.[1] ?? '';
    for (const match of text.matchAll(/(?:^|[;}\s])service\s+([A-Za-z_]\w*)\s*\{/g)) {
      const name = match[1] as string;
      services.set(name, [...(services.get(name) ?? []), { file: proto.file, packageName }]);
    }
  }
  servicesCache.set(protos, services);
  return services;
}

function protoPackage(model: Model, service: string, fromFile: string): PackageResolution {
  const declared = protoServices(model.protos).get(service) ?? [];
  if (declared.length === 0) return { kind: 'missing' };
  const packages = [...new Set(declared.map((item) => item.packageName))].sort(compareStrings);
  if (packages.length === 1) return { kind: 'found', packageName: packages[0] as string };
  const closest = nearest(declared, fromFile, model.projectOf);
  const closestPackages = [...new Set(closest.map((item) => item.packageName))];
  return closestPackages.length === 1 ? { kind: 'found', packageName: closestPackages[0] as string } : { kind: 'ambiguous', packages };
}
