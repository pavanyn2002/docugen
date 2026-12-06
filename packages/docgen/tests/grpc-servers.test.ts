import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { endpointsExtractor } from '../src/extract/endpoints/index.js';
import { loadConfig } from '../src/config/load.js';
import type { EndpointEntry, EndpointsResult } from '../src/types/entries.js';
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
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-grpc-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  const config = await loadConfig({ root });
  return (await endpointsExtractor.run({ root: config.root, config, logger: silent })) as EndpointsResult;
}

const rows = (result: EndpointsResult): string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}${entry.streaming === undefined ? '' : ` [${entry.streaming}]`}`);
const find = (result: EndpointsResult, method: string, routePath: string): EndpointEntry | undefined =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);
const gapKinds = (result: EndpointsResult): string[] => result.gaps.map((gap) => gap.kind);

const GREETER_PROTO = `syntax = "proto3";
package helloworld;
option go_package = "example.com/greeter/pb";
option java_package = "io.grpc.examples.helloworld";
import "google/api/annotations.proto";
service Greeter {
  rpc SayHello (HelloRequest) returns (HelloReply) { option (google.api.http) = { get: "/v1/hello/{name}" }; }
  rpc Chat (stream HelloRequest) returns (stream HelloReply);
}
message HelloRequest { string name = 1; }
message HelloReply { string message = 1; }
`;

describe('gRPC services in Go', () => {
  it('ties RegisterGreeterServer to the proto, with handlers, interceptors and the gateway', async () => {
    const result = await run({
      'go.mod': 'module example.com/greeter\n\ngo 1.22\n',
      'proto/helloworld.proto': GREETER_PROTO,
      'pb/helloworld_grpc.pb.go': 'package pb\nfunc RegisterGreeterServer(s grpc.ServiceRegistrar, srv GreeterServer) {}\n',
      'cmd/server/main.go': [
        'package main',
        'import (',
        '  "google.golang.org/grpc"',
        '  pb "example.com/greeter/pb"',
        '  "example.com/greeter/internal/auth"',
        ')',
        'func main() {',
        '  s := grpc.NewServer(grpc.ChainUnaryInterceptor(auth.Unary(), logging), grpc.StreamInterceptor(auth.Stream()))',
        '  // pb.RegisterGreeterServer(s, &old{})',
        '  pb.RegisterGreeterServer(s, &server{})',
        '}',
        'type server struct{ pb.UnimplementedGreeterServer }',
        'func (s *server) SayHello(ctx context.Context, in *pb.HelloRequest) (*pb.HelloReply, error) { return nil, nil }',
      ].join('\n'),
      'cmd/server/chat.go': 'package main\nfunc (s *server) Chat(stream pb.Greeter_ChatServer) error { return nil }\n',
      'cmd/gateway/main.go': [
        'package main',
        'import gw "example.com/greeter/pb"',
        'import "github.com/grpc-ecosystem/grpc-gateway/v2/runtime"',
        'func main() { mux := runtime.NewServeMux(); gw.RegisterGreeterHandlerFromEndpoint(ctx, mux, "localhost:9090", opts) }',
      ].join('\n'),
    });
    expect(rows(result)).toEqual(['RPC /helloworld.Greeter/Chat [bidi]', 'RPC /helloworld.Greeter/SayHello', 'GET /v1/hello/{name}']);
    const sayHello = find(result, 'RPC', '/helloworld.Greeter/SayHello');
    expect(sayHello).toMatchObject({
      protocol: 'grpc',
      extractionMethod: 'ast',
      source: { file: 'proto/helloworld.proto', line: 7 },
      handler: { file: 'cmd/server/main.go', line: 13 },
      middleware: ['auth.Unary()', 'logging', 'auth.Stream()'],
      finalPathResolved: true,
    });
    expect(sayHello?.requestShape).toMatchObject({ name: 'helloworld.HelloRequest', kind: 'protobuf', fields: [{ name: 'name', type: 'string' }], fieldsComplete: true });
    expect(find(result, 'RPC', '/helloworld.Greeter/Chat')?.handler).toEqual({ file: 'cmd/server/chat.go', line: 2 });
    const http = find(result, 'GET', '/v1/hello/{name}');
    expect(http).toMatchObject({ params: ['name'], handler: { file: 'cmd/server/main.go', line: 13 }, middleware: ['auth.Unary()', 'logging', 'auth.Stream()'] });
    expect(http?.protocol).toBeUndefined();
    expect(result.detected).toContain('grpc');
    expect(gapKinds(result)).toEqual([]);
  });

  it('tells two services of the same name apart by go_package, and reports a registration with no proto', async () => {
    const result = await run({
      'go.mod': 'module example.com/m\n',
      'a/v1/a.proto': 'syntax="proto3"; package a.v1; option go_package = "example.com/m/gen/a/v1;av1"; service Store { rpc Get(R) returns (R); } message R {}',
      'b/v1/b.proto': 'syntax="proto3"; package b.v1; option go_package = "example.com/m/gen/b/v1;bv1"; service Store { rpc Put(R) returns (R); } message R {}',
      'server/main.go': [
        'package main',
        'import (\n  "google.golang.org/grpc"\n  bv1 "example.com/m/gen/b/v1"\n  healthpb "google.golang.org/grpc/health/grpc_health_v1"\n)',
        'func main() { s := grpc.NewServer(); bv1.RegisterStoreServer(s, &store{}); healthpb.RegisterHealthServer(s, health.NewServer()) }',
      ].join('\n'),
    });
    expect(find(result, 'RPC', '/b.v1.Store/Put')?.finalPathResolved).toBe(true);
    // a.v1.Store is declared but nothing serves it.
    expect(find(result, 'RPC', '/a.v1.Store/Get')?.finalPathResolved).toBe(false);
    expect(find(result, 'RPC', '/a.v1.Store/Get')?.handler).toBeUndefined();
    expect(gapKinds(result).sort()).toEqual(['grpc-registration-unmatched', 'grpc-service-not-implemented']);
    expect(result.gaps.find((gap) => gap.kind === 'grpc-registration-unmatched')?.message).toContain('google.golang.org/grpc/health/grpc_health_v1');
  });

  it('looks for servers without a .proto only when a manifest declares a gRPC library', async () => {
    const server = 'package main\nimport pb "example.com/x/pb"\nfunc main() { s := grpc.NewServer(); pb.RegisterStoreServer(s, &store{}) }\n';
    const without = await run({ 'go.mod': 'module example.com/x\n', 'main.go': server });
    expect(without.gaps.filter((gap) => gap.kind.startsWith('grpc-'))).toEqual([]);
    expect(without.detected).not.toContain('grpc');
    const declared = await run({ 'go.mod': 'module example.com/x\n\nrequire google.golang.org/grpc v1.64.0\n', 'main.go': server });
    expect(gapKinds(declared)).toContain('grpc-registration-unmatched');
  });

  it('follows a constructor typed as the generated interface to the struct it returns', async () => {
    const result = await run({
      'go.mod': 'module example.com/greeter\n',
      'proto/helloworld.proto': GREETER_PROTO,
      'server/main.go': [
        'package main',
        'import pb "example.com/greeter/pb"',
        'func main() {',
        '  s := grpc.NewServer()',
        '  impl := newGreeter()',
        '  pb.RegisterGreeterServer(s, impl)',
        '}',
      ].join('\n'),
      'server/greeter.go': [
        'package main',
        'type greeter struct{}',
        'func newGreeter() pb.GreeterServer {',
        '  return new(greeter)',
        '}',
        'func (g *greeter) SayHello(ctx context.Context, in *pb.HelloRequest) (*pb.HelloReply, error) { return nil, nil }',
      ].join('\n'),
    });
    expect(find(result, 'RPC', '/helloworld.Greeter/SayHello')?.handler).toEqual({ file: 'server/greeter.go', line: 6 });
  });
});

describe('gRPC services in Python, Java, Kotlin and Node', () => {
  it('reads add_*Servicer_to_server with interceptors and servicer methods', async () => {
    const result = await run({
      'protos/helloworld.proto': GREETER_PROTO,
      'server/greeter_server.py': [
        'import grpc',
        'from protos import helloworld_pb2_grpc',
        'class Greeter(helloworld_pb2_grpc.GreeterServicer):',
        '    """Example: helloworld_pb2_grpc.add_OtherServicer_to_server(x, y)"""',
        '    def SayHello(self, request, context):',
        '        return None',
        'def serve():',
        '    server = grpc.server(futures.ThreadPoolExecutor(max_workers=10), interceptors=[AuthInterceptor(), audit])',
        '    service = Greeter()',
        '    helloworld_pb2_grpc.add_GreeterServicer_to_server(service, server)',
      ].join('\n'),
      // grpcio-tools output: defines the registration function, registers nothing.
      'server/helloworld_pb2_grpc.py': [
        'class GreeterServicer(object):',
        '    def SayHello(self, request, context):',
        '        raise NotImplementedError()',
        'def add_GreeterServicer_to_server(servicer, server):',
        '    rpc_method_handlers = {}',
      ].join('\n'),
      'client/tools.py': 'def add_GreeterServicer_to_server(servicer, server):\n    pass\n',
    });
    expect(result.entries.filter((entry) => entry.path === '/helloworld.Greeter/SayHello')).toHaveLength(1);
    expect(find(result, 'RPC', '/helloworld.Greeter/SayHello')).toMatchObject({
      handler: { file: 'server/greeter_server.py', line: 5 },
      middleware: ['AuthInterceptor()', 'audit'],
      finalPathResolved: true,
    });
    expect(find(result, 'RPC', '/helloworld.Greeter/Chat')?.handler).toEqual({ file: 'server/greeter_server.py', line: 10 });
    expect(gapKinds(result)).toEqual([]);
  });

  it('reads Java ImplBase subclasses with @GrpcService interceptors, and Kotlin coroutine stubs', async () => {
    const result = await run({
      'src/main/proto/helloworld.proto': GREETER_PROTO,
      'other/proto/route.proto': 'syntax = "proto3"; package routeguide; option java_package = "io.grpc.examples.routeguide"; service RouteGuide { rpc GetFeature(Point) returns (Point); } message Point {}',
      'src/main/java/io/grpc/examples/GreeterImpl.java': [
        'package io.grpc.examples;',
        'import io.grpc.examples.helloworld.GreeterGrpc;',
        '@GrpcService(interceptors = { AuthInterceptor.class })',
        'public class GreeterImpl extends GreeterGrpc.GreeterImplBase {',
        '  @Override',
        '  public void sayHello(HelloRequest req, StreamObserver<HelloReply> observer) {}',
        '}',
        'abstract class Base extends GreeterGrpc.GreeterImplBase {}',
      ].join('\n'),
      'src/main/kotlin/RouteGuideService.kt': [
        'package io.grpc.examples.routeguide',
        'class RouteGuideService(private val db: Db) : RouteGuideGrpcKt.RouteGuideCoroutineImplBase() {',
        '  override suspend fun getFeature(request: Point): Point = request',
        '}',
      ].join('\n'),
    });
    expect(find(result, 'RPC', '/helloworld.Greeter/SayHello')).toMatchObject({
      handler: { file: 'src/main/java/io/grpc/examples/GreeterImpl.java', line: 6 },
      middleware: ['AuthInterceptor'],
    });
    expect(find(result, 'RPC', '/routeguide.RouteGuide/GetFeature')).toMatchObject({
      handler: { file: 'src/main/kotlin/RouteGuideService.kt', line: 3 },
      finalPathResolved: true,
    });
    // Only one implementation of Greeter: the abstract base is not served.
    expect(result.entries.filter((entry) => entry.path === '/helloworld.Greeter/SayHello')).toHaveLength(1);
  });

  it('reads grpc-js addService with a loaded package, and NestJS @GrpcMethod with guards', async () => {
    const result = await run({
      'package.json': '{"dependencies":{"@grpc/grpc-js":"^1","@nestjs/microservices":"^10"}}',
      'protos/helloworld.proto': GREETER_PROTO,
      'protos/hero.proto': 'syntax = "proto3"; package hero; service HeroesService { rpc FindOne (HeroById) returns (Hero); rpc FindMany (stream HeroById) returns (stream Hero); rpc Remove (HeroById) returns (Hero); } message HeroById { int32 id = 1; } message Hero { int32 id = 1; string name = 2; }',
      'node/server.js': [
        "const grpc = require('@grpc/grpc-js');",
        "const def = protoLoader.loadSync(__dirname + '/../protos/helloworld.proto');",
        'const helloProto = grpc.loadPackageDefinition(def).helloworld;',
        'function sayHello(call, callback) {}',
        'const server = new grpc.Server({ interceptors: [authInterceptor] });',
        'server.addService(helloProto.Greeter.service, { sayHello: sayHello, chat });',
      ].join('\n'),
      'nest/main.ts': "NestFactory.createMicroservice(AppModule, { transport: Transport.GRPC, options: { package: 'hero', protoPath: join(__dirname, 'hero/hero.proto') } });\n",
      'nest/hero.controller.ts': [
        "import { Controller, UseGuards } from '@nestjs/common';",
        "import { GrpcMethod, GrpcStreamMethod } from '@nestjs/microservices';",
        '@Controller()',
        '@UseGuards(AuthGuard)',
        'export class HeroController {',
        "  @GrpcMethod('HeroesService', 'FindOne')",
        '  findOne(data: HeroById) {}',
        "  @GrpcStreamMethod('HeroesService')",
        '  @UseGuards(AdminGuard)',
        '  findMany(messages: Observable<HeroById>) {}',
        '  @GrpcMethod(SERVICE_NAME)',
        '  computed() {}',
        '}',
      ].join('\n'),
    });
    expect(find(result, 'RPC', '/helloworld.Greeter/SayHello')).toMatchObject({ handler: { file: 'node/server.js', line: 4 }, middleware: ['authInterceptor'] });
    expect(find(result, 'RPC', '/helloworld.Greeter/Chat')?.handler?.file).toBe('node/server.js');
    expect(find(result, 'RPC', '/hero.HeroesService/FindOne')).toMatchObject({ handler: { file: 'nest/hero.controller.ts', line: 6 }, middleware: ['AuthGuard'], finalPathResolved: true });
    expect(find(result, 'RPC', '/hero.HeroesService/FindMany')).toMatchObject({ middleware: ['AuthGuard', 'AdminGuard'], streaming: 'bidi' });
    // Declared, but no @GrpcMethod implements it.
    expect(find(result, 'RPC', '/hero.HeroesService/Remove')?.finalPathResolved).toBe(false);
    expect(gapKinds(result).sort()).toEqual(['grpc-method-name-computed', 'grpc-method-not-implemented']);
  });
});

describe('gRPC contracts without servers', () => {
  it('lists the declared rpcs once, unresolved, with one gap, and skips vendored protos', async () => {
    const result = await run({
      'api/v1/a.proto': GREETER_PROTO,
      'copy/a.proto': GREETER_PROTO,
      'third_party/google/longrunning/operations.proto': 'syntax = "proto3"; package google.longrunning; service Operations { rpc GetOperation(GetOperationRequest) returns (Operation); }',
      'api/v1/broken.proto': 'syntax = "proto3";\npackage b;\nservice B {\n  rpc X(Y) returns Y;\n}\n',
      'api/v1/greeter_api.yaml': 'type: google.api.Service\nconfig_version: 3\nname: greeter.example.com\nhttp:\n  rules:\n  - selector: helloworld.Greeter.Chat\n    post: /v1/chat\n',
    });
    expect(rows(result)).toEqual(['RPC /helloworld.Greeter/Chat [bidi]', 'RPC /helloworld.Greeter/SayHello', 'GET /v1/hello/{name}']);
    expect(result.entries.every((entry) => entry.finalPathResolved === false && entry.source.file === 'api/v1/a.proto')).toBe(true);
    expect(gapKinds(result).sort()).toEqual(['grpc-contract-only', 'grpc-service-config-not-read', 'proto-syntax-error']);
    expect(result.gaps.find((gap) => gap.kind === 'grpc-service-config-not-read')?.source).toMatchObject({ file: 'api/v1/greeter_api.yaml', line: 4 });
    expect(result.gaps.find((gap) => gap.kind === 'proto-syntax-error')?.source).toMatchObject({ file: 'api/v1/broken.proto', line: 4 });
  });
});
