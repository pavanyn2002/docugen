import path from 'node:path';
import { compareStrings } from '../../util/sort.js';
import type { ImplementationHints } from './implementation.js';
import type { ProtoModel } from './model.js';
import type { ProtoFile, ProtoService } from './types.js';
import { fileOption } from './types.js';

/**
 * Which `.proto` service an implementation serves.
 *
 * A service is identified by its full name (`helloworld.Greeter`). Code names
 * it by its simple name, so when several full names share it the code's own
 * facts decide: the Go import path against `go_package`, the Java package
 * against `java_package`, the C# namespace against `csharp_namespace`, the
 * `.proto` file a Python module or Node loader names, or the package a NestJS
 * microservice loads. A fact that would rule out every candidate is ignored
 * rather than trusted. What is still undecided goes to the candidate whose
 * file shares the longest directory prefix with the code, and only when that
 * is a unique winner; otherwise the binding is ambiguous and reported.
 *
 * Several files may declare the same full name: microservice repositories copy
 * one `demo.proto` into every service. They are one contract; the copy
 * nearest the implementation is the one documented for it.
 */

export type ServiceMatch =
  | { readonly kind: 'found'; readonly service: ProtoService }
  | { readonly kind: 'missing' }
  | { readonly kind: 'ambiguous'; readonly fullNames: readonly string[] };

export function matchService(
  model: ProtoModel,
  simpleName: string,
  hints: ImplementationHints,
  fromFile: string,
  options: { readonly allowServiceSuffix?: boolean } = {},
): ServiceMatch {
  let candidates = model.services.filter((service) => service.name === simpleName);
  if (candidates.length === 0 && options.allowServiceSuffix === true && simpleName.endsWith('Service')) {
    // grpc-js static code generation exports `GreeterService` for `service Greeter`.
    candidates = model.services.filter((service) => service.name === simpleName.slice(0, -'Service'.length));
  }
  if (candidates.length === 0) return { kind: 'missing' };

  const fileOf = new Map(model.files.map((file) => [file.file, file]));
  const protoOf = (service: ProtoService): ProtoFile | undefined => fileOf.get(service.file);
  const tests: ((service: ProtoService) => boolean)[] = [];
  if (hints.goImport !== undefined) {
    const wanted = hints.goImport;
    tests.push((service) => (fileOption(protoOf(service) as ProtoFile, 'go_package') ?? '').split(';')[0] === wanted);
  }
  if (hints.javaPackage !== undefined) {
    const wanted = hints.javaPackage;
    tests.push((service) => {
      const file = protoOf(service) as ProtoFile;
      return (fileOption(file, 'java_package') ?? file.packageName) === wanted;
    });
  }
  if (hints.csharpNamespaces !== undefined) {
    const wanted = new Set(hints.csharpNamespaces);
    tests.push((service) => wanted.has(csharpNamespace(protoOf(service) as ProtoFile)));
  }
  if (hints.protoFiles !== undefined) {
    const wanted = new Set(hints.protoFiles);
    tests.push((service) => wanted.has(path.posix.basename(service.file)));
  }
  if (hints.packages !== undefined) {
    const wanted = hints.packages;
    tests.push((service) => {
      const pkg = packageOf(service);
      return wanted.some((item) => pkg === item || pkg.endsWith(`.${item}`));
    });
  }

  let remaining: readonly ProtoService[] = candidates;
  for (const test of tests) {
    if (new Set(remaining.map((service) => service.fullName)).size <= 1) break;
    const kept = remaining.filter(test);
    if (kept.length > 0) remaining = kept;
  }
  const fullNames = [...new Set(remaining.map((service) => service.fullName))].sort(compareStrings);
  if (fullNames.length > 1) {
    const nearest = nearestServices(remaining, fromFile);
    const nearestNames = [...new Set(nearest.map((service) => service.fullName))];
    if (nearestNames.length !== 1) return { kind: 'ambiguous', fullNames };
    remaining = nearest;
  }
  const copies = remaining.filter((service) => service.fullName === remaining[0]?.fullName);
  return { kind: 'found', service: nearestServices(copies, fromFile)[0] as ProtoService };
}

/** The package part of a service's full name. */
export function packageOf(service: ProtoService): string {
  const dot = service.fullName.lastIndexOf('.');
  return dot === -1 ? '' : service.fullName.slice(0, dot);
}

/**
 * The C# namespace protoc generates for a file: `csharp_namespace`, or the
 * package with each segment in PascalCase (`greet.v1` → `Greet.V1`).
 */
export function csharpNamespace(file: ProtoFile): string {
  const declared = fileOption(file, 'csharp_namespace');
  if (declared !== undefined) return declared;
  return file.packageName.split('.').filter(Boolean).map((segment) =>
    segment.split('_').map((part) => (part === '' ? '' : `${(part[0] as string).toUpperCase()}${part.slice(1)}`)).join('')).join('.');
}

/** The candidates sharing the longest directory prefix with `fromFile`, in path order. */
function nearestServices(services: readonly ProtoService[], fromFile: string): readonly ProtoService[] {
  const from = path.posix.dirname(fromFile).split('/');
  const score = (service: ProtoService): number => {
    const dir = path.posix.dirname(service.file).split('/');
    let shared = 0;
    while (shared < from.length && shared < dir.length && from[shared] === dir[shared]) shared += 1;
    return shared;
  };
  const best = Math.max(...services.map(score));
  return services.filter((service) => score(service) === best).sort((a, b) => compareStrings(a.file, b.file));
}
