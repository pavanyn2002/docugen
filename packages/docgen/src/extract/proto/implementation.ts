import type { SourceRef } from '../../types/core.js';

/**
 * A gRPC service a repository serves, as one server scanner found it.
 *
 * The `.proto` file says what a service is; an implementation says that this
 * repository serves it, from which file (and so in which application), with
 * which handler per method and behind which interceptors.
 */

export type GrpcLanguage = 'go' | 'node' | 'nest' | 'python' | 'java' | 'kotlin' | 'csharp';

/** Facts that tell apart two proto services of the same simple name. */
export interface ImplementationHints {
  /** Go import path of the generated package (`github.com/x/y/pb`). */
  readonly goImport?: string;
  /** Basenames of `.proto` files the code names (`helloworld.proto`, Python `helloworld_pb2_grpc`). */
  readonly protoFiles?: readonly string[];
  /** Proto packages the code names (NestJS `package: 'hero'`, a grpc-js `proto.helloworld.Greeter`). */
  readonly packages?: readonly string[];
  /** Java package of the generated `<Service>Grpc` class. */
  readonly javaPackage?: string;
  /** C# namespaces in scope where the generated `<Service>.<Service>Base` is used. */
  readonly csharpNamespaces?: readonly string[];
}

export interface GrpcImplementation {
  readonly language: GrpcLanguage;
  /** Service name as the code names it (`Greeter`). */
  readonly service: string;
  readonly hints: ImplementationHints;
  /** The registration (or the implementing class when registration is implicit). */
  readonly site: SourceRef & { readonly line: number };
  /** Handler location per method, keyed by `methodKey(name)`. */
  readonly handlers: ReadonlyMap<string, SourceRef>;
  /**
   * When set, only these methods (by `methodKey`) are implemented: NestJS
   * binds one `@GrpcMethod` at a time. Absent means the whole service.
   */
  readonly only?: ReadonlySet<string>;
  /** Interceptors and guards that run before the handler, in order. */
  readonly guards: readonly string[];
}

/** A grpc-gateway handler registration (`RegisterGreeterHandlerFromEndpoint`): transcoded HTTP is served here. */
export interface GatewayRegistration {
  readonly service: string;
  readonly hints: ImplementationHints;
  readonly site: SourceRef & { readonly line: number };
}

/** A registration that names a service no `.proto` in the repository declares. */
export interface UnmatchedRegistration {
  readonly language: GrpcLanguage;
  readonly service: string;
  readonly site: SourceRef & { readonly line: number };
  /** Where the generated code comes from, when the code says (a Go import path). */
  readonly origin?: string;
}

export interface ScanResult {
  readonly implementations: readonly GrpcImplementation[];
  readonly gateways: readonly GatewayRegistration[];
}
