# gRPC, WebSocket and realtime endpoints (branch `v2/protocols`)

docgen now reads `.proto` contracts and the servers that implement them in Go,
Node (grpc-js and NestJS), Python, Java, Kotlin and C# (reconciled with the
ASP.NET reader). It also reads WebSocket and socket.io endpoints in JavaScript,
TypeScript and Python. Non-HTTP endpoints have their own sections in `api.md`.
The snapshot records their protocol and streaming mode. `docgen diff` and
`docgen traffic` understand both.

## Proposed CHANGELOG entries (2.0.0)

### Added

- **`.proto` contracts.** A hand-written tokenizer and parser
  (`src/extract/proto/`) reads proto2, proto3 and editions files: packages,
  options, imports, nested messages, oneofs, maps, groups, enums and services.
  Each rpc is an `RPC` endpoint at `/<package>.<Service>/<Method>` with
  `protocol: 'grpc'`, `streaming` (`client`, `server`, `bidi`; absent for
  unary), and request and response shapes of `kind: 'protobuf'` with their
  fields filled in. A field is optional when it is `optional` or in a oneof, a
  list when it is `repeated` or a map, and carries a nested shape for message
  types. `fieldsComplete` is false for a message with extension ranges or a
  parse error.
- **gRPC-to-HTTP transcoding.** `google.api.http` annotations give HTTP
  endpoints: get, put, post, delete, patch, `custom`, `additional_bindings`
  (block and list forms), and the field form `option (google.api.http).get`.
  The path template is kept verbatim (`/v1/{name=people/*}`) and its
  variables are the params. The handler and middleware are the rpc's. These
  entries have no `protocol`: they are plain HTTP. When a grpc-gateway
  `Register<Service>Handler...` call is found, the application is taken from
  the file that serves it.
- **gRPC server registrations.** These tie a service to its implementation,
  handlers and interceptors:
  - **Go:** `Register<X>Server` and `RegisterService(&X_ServiceDesc, ...)`.
    Methods come from the implementing type's package, including a
    constructor typed as the generated interface (`func newX() pb.XServer {
    return new(x) }`). Interceptors come from `grpc.NewServer` options
    (`UnaryInterceptor`, `ChainUnaryInterceptor`, the stream forms, and
    go-grpc-middleware chains).
  - **Node:** grpc-js `server.addService(...)`, with the implementation object
    or class and `new grpc.Server({ interceptors })`.
  - **NestJS:** `@GrpcMethod`, `@GrpcStreamMethod`, `@GrpcStreamCall`, with
    `@UseGuards` and `@UseInterceptors`.
  - **Python:** `add_<X>Servicer_to_server(...)`, with the servicer class
    passed directly or through a variable assigned once, and
    `grpc.server(interceptors=[...])`.
  - **Java and Kotlin:** subclasses of `<X>Grpc.<X>ImplBase` and
    `<X>GrpcKt.<X>CoroutineImplBase`, with `@GrpcService(interceptors=...)`.
  - **C#:** the ASP.NET reader's `MapGrpcService<T>` rows are reconciled with
    the contract (see "Changed").
- **WebSocket and realtime endpoints in JavaScript and TypeScript.** These
  produce `WS` connection rows and `EVENT` rows at `<connection>#<event>`:
  - **NestJS:** `@WebSocketGateway` and `@SubscribeMessage`. socket.io by
    default; ws when the gateway's own workspace installs `WsAdapter`.
  - **socket.io:** servers with namespaces (`io.of`), `io.use` and
    `socket.use` middleware, and `socket.on` events, including handlers
    registered in functions the socket is passed to (same file or relative
    imports).
  - **ws:** `WebSocketServer` and `WebSocket.Server` (`path`, `verifyClient` as
    a guard).
  - **Others:** uWebSockets.js `App().ws`, express-ws `app.ws`, Fastify
    `{ websocket: true }` routes, and Hono `upgradeWebSocket` routes.
- **WebSocket and realtime endpoints in Python:**
  - FastAPI `@router.websocket` and `add_api_websocket_route`, through the same
    `include_router` prefix and dependency machinery as HTTP routes.
  - Starlette `WebSocketRoute` inside `Mount`.
  - Django Channels `ProtocolTypeRouter({"websocket": ...})`, followed through
    middleware wrappers (`AuthMiddlewareStack`,
    `AllowedHostsOriginValidator`, ... become guards, outermost first) and
    nested `URLRouter` lists across modules.
  - python-socketio and Flask-SocketIO events, namespaces and class-based
    namespaces.
- **`api.md` sections.** "gRPC services (N methods)" has one table per
  service: method, streaming, request, response, middleware and source.
  Methods with no implementation are marked _declared only_. "WebSocket and
  realtime (N connections, M events)" is grouped by connection. The
  `Endpoints` table and the shared-middleware summary cover HTTP only. The
  gateway section is unchanged.
- **Snapshot, diff, traffic.**
  - The snapshot records `protocol` and `streaming` only when present, so
    snapshots of HTTP-only repositories are byte-identical.
  - `docgen diff`:
    - a removed RPC, WS or EVENT is breaking ("gRPC method ... was removed");
    - an added one is additive;
    - a protocol or streaming change is breaking;
    - guard changes follow the HTTP rules.
  - `docgen traffic` matches a gRPC call (`POST /pkg.Svc/Method`) to its RPC
    and a WebSocket upgrade (`GET`) to its WS row. It never reports EVENT rows
    as unreached, and treats socket.io's engine path (`/socket.io/...`) as
    served.
- **Stack detection.** gRPC (`*.proto` files or a gRPC library), socket.io,
  ws and Django Channels are recognised as readable stacks.
- **Completeness gaps:**
  - `proto-syntax-error`: the file and line where parsing stopped. The rest of
    the block is skipped and the file is still read.
  - `grpc-registration-unmatched`: a registration that no `.proto` in the
    repository declares.
  - `grpc-service-ambiguous`: two candidate contracts and nothing to choose
    between them.
  - `grpc-contract-only`, `grpc-service-not-implemented` and
    `grpc-method-not-implemented`: see the rule below.
  - `proto-service-copies-differ`: copies of a service whose rpcs differ.
  - `grpc-http-method-unsupported`: a custom HTTP verb such as TRACE.
  - `grpc-http-rule-unreadable`.
  - `grpc-method-name-computed`: a NestJS decorator whose argument is not a
    literal.
  - `grpc-service-config-not-read`: a `google.api.Service` YAML with HTTP
    rules.
  - `realtime-event-name-computed`.
  - `realtime-path-computed`.
  - `realtime-path-unresolved`: ws with `noServer`.
  - `realtime-mount-unresolved`: an express-ws router docgen cannot place.
  - `channels-routes-unresolved` and `channels-routes-not-mounted`.

### Changed

- **ASP.NET gRPC rows are reconciled with the `.proto` reader.** There is one
  entry per rpc. The `.proto` contract is authoritative for the path, the
  streaming mode and the shapes. The ASP.NET reader supplies the application,
  handler and guards.
  - Services of the same name are told apart by `option csharp_namespace` (or
    the package in PascalCase) against the handler file's `namespace` and
    `using` directives, then by the nearest directory.
  - This fixes grpc-dotnet listing `/Counter/IncrementCount` twice: it is now
    `/count.Counter/IncrementCount` and
    `/singleton_count.Counter/IncrementCount`.
  - Rpcs the service class does not override are listed as declared only with
    `grpc-method-not-implemented`.
  - Request and response shapes are now named by their full proto name
    (`greet.HelloRequest`).
  - The row's source is the rpc's line in the `.proto` file; the handler is
    still the C# method.
  - `aspnet-grpc-package-unknown` is no longer raised for a service the
    reconciliation resolved.
- **`docgen diff` treats a shape that gains or drops a package qualifier**
  (`HelloRequest` → `greet.HelloRequest`) as info, not breaking. Against a
  baseline written before protocol was recorded, an RPC, WS or EVENT row
  reports no protocol or streaming change.
- RPC, WS and EVENT rows are not cross-checked against a committed OpenAPI
  document.

### Rules (documented behaviour)

- **Own and foreign `.proto` files.** A file belongs to the repository's
  contract unless one of these applies:
  - it sits under a vendored directory (`vendor/`, `vendored/`,
    `third_party/`, `third-party/`, `thirdparty/`, `node_modules/`,
    `bower_components/`, `external/`, `extern/` or `.buf/`);
  - it is one of Google's include files (package `google.*` in a directory
    named `google`) and the repository has protos of its own elsewhere;
  - it is a test fixture (`test/`, `tests/`, `testdata/`, `__tests__/` or
    `fixtures/`).

  Foreign files are parsed so their messages resolve. Their services are
  listed only when the repository implements them. A repository made only of
  Google files (googleapis) documents them.
- **Service identity.** A service is its full name. Copies of the same
  `.proto` are one contract, and the copy nearest the implementation is the
  one documented. A registration is tied to a contract by the language's
  hint, then the nearest directory:
  - Go: the import path against `go_package`;
  - Java and Kotlin: the package against `java_package`;
  - C#: the namespace against `csharp_namespace`;
  - Python: the `*_pb2_grpc` module against the file name;
  - Node: the proto file name;
  - NestJS: the `package` option.

  If no hint decides, the registration gets `grpc-service-ambiguous`.
- **Unimplemented rpcs.** Every declared rpc of the repository's own contract
  is listed. An rpc with no implementation has `finalPathResolved: false` and
  no handler, and is shown as _declared only_. The gap depends on what else
  the repository has:
  - when the repository implements some services but not this one, there is
    one `grpc-service-not-implemented` gap per service;
  - when it implements none (a contracts-only repository), there is one
    `grpc-contract-only` gap.

  Registrations that implement a whole service (Go, Python, Java, Kotlin,
  grpc-js) count every rpc as served. The generated base or `Unimplemented...`
  struct may supply a method docgen does not see, so a method missing from
  the class keeps the registration as its handler.

  Method-level implementations (NestJS decorators, ASP.NET overrides) mark
  the rpcs they do not cover as declared only, with
  `grpc-method-not-implemented`.
- **When sources are scanned.** gRPC servers are looked for only when the
  repository has a `.proto` file or a manifest declares a gRPC library:
  - `google.golang.org/grpc` in `go.mod`;
  - `grpcio` in requirements, pyproject, setup or Pipfile;
  - `io.grpc` or `grpc-*` in Maven or Gradle files;
  - `grpc` or `@grpc/*` in package.json.

  JavaScript realtime servers are looked for when a `package.json` declares
  `socket.io`, `ws`, `uWebSockets.js`, `express-ws`, `@nestjs/websockets`,
  `@nestjs/platform-ws` or `@nestjs/platform-socket.io`, or when the
  repository has no `package.json` at all.

## Proposed `docs/supported-stacks.md` changes

Line 20, the "Persistent connections and RPC" row (marked
`<!-- TODO(integrator): protocols -->`), append to the row's cell:

> **gRPC (any language):** `.proto` services, with `google.api.http`
> transcoding to HTTP routes, and the Go, Node (grpc-js, NestJS), Python,
> Java, Kotlin and C# servers that implement them. **JavaScript /
> TypeScript:** NestJS gateways, socket.io, `ws`, uWebSockets.js, express-ws,
> Fastify and Hono websocket routes. **Python:** FastAPI and Starlette
> websockets, Django Channels, python-socketio and Flask-SocketIO.

In the per-language table (lines 78-87), add to the realtime column:
"socket.io, ws, NestJS gateways, gRPC" for Node / TypeScript;
"FastAPI / Starlette websockets, Channels, python-socketio, gRPC" for Python;
"gRPC" for Go and for Java / Kotlin.

The "Endpoints, 1.x reader → 2.0 reader" table (line 376), grpc/grpc-dotnet
row: `5 → 128`, with "121 RPCs (8 declared only), 2 transcoded HTTP routes,
previously 60 gaps".

Auth / guards row, add:

> gRPC interceptors (Go server options, grpc-js, Python `grpc.server`,
> `@GrpcService(interceptors=...)`, NestJS `@UseGuards` / `@UseInterceptors`),
> Django Channels middleware stacks (`AuthMiddlewareStack`), socket.io
> `io.use` / `socket.use`, ws `verifyClient`.

Under "How each language is read", add:

> - **`.proto`:** a hand-written tokenizer and recursive-descent parser. A
>   syntax error gives a `proto-syntax-error` gap at its line; the rest of the
>   block is skipped and parsing resumes.
> - **gRPC server registrations:**
>   - Go, Python, Java, Kotlin: text level, with comments and strings blanked.
>   - grpc-js, NestJS: the TypeScript syntax tree.
>   - C#: from the ASP.NET syntax-tree reader.
> - **Realtime:**
>   - JavaScript and TypeScript: the TypeScript syntax tree.
>   - Python: text level, the same as the FastAPI and Django readers
>     (`~heuristic`).

## Proposed `docs/engineering/KNOWN-LIMITATIONS.md` changes

These target the 2.0.0 text merged from v2/docs, at the two rows marked
`<!-- TODO(integrator): protocols -->` (lines 25 and 26).

In line 25 ("Persistent connections and RPC are read for some stacks
only"), replace "ASP.NET Core SignalR hubs and gRPC services, ... Other gRPC
servers, socket.io, plain `ws` servers and code-first gRPC are not." with:

> ASP.NET Core SignalR hubs, gRPC services from `.proto` contracts (Go, Node,
> NestJS, Python, Java, Kotlin and ASP.NET servers), Go WebSocket upgrades,
> Spring STOMP and WebSocket endpoints, Ktor `webSocket`, Rails ActionCable,
> NestJS gateways, socket.io, `ws`, uWebSockets.js, express-ws, Fastify and
> Hono websocket routes, FastAPI / Starlette websockets, Django Channels,
> python-socketio and Flask-SocketIO are read. Code-first gRPC is not.

Delete line 26 ("ASP.NET gRPC packages come from a small `.proto` scan"):
the reconciliation tells such services apart by `csharp_namespace`, and
`aspnet-grpc-package-unknown` is raised only when the repository has no
`.proto` the full reader can match.

Add these rows:

| Limitation | Reported? |
|---|---|
| **gRPC server registrations are read at text level in Go, Python, Java and Kotlin.** Each registration is matched to the call, its implementation type and its methods by pattern. Go handlers are searched in the implementing type's package only. Python servicer methods inherited from a base class are not followed. A servicer variable assigned from more than one class is not resolved. | Partly: an unmatched registration gives `grpc-registration-unmatched`. A method docgen cannot find keeps the registration line as its handler. |
| **Implementations from libraries are not read.** Examples are `health.NewServer()`, grpc-dotnet `MapGrpcReflectionService()`, and code-first gRPC. | Yes: the service is listed from its contract, or the registration gives `grpc-registration-unmatched` / `aspnet-grpc-service-unresolved`. |
| **gRPC API configuration YAML is not read.** HTTP rules in a `type: google.api.Service` file are not read; grpc-gateway's `grpc_api_configuration` and Cloud Endpoints use this format. Generator flags such as `generate_unbound_methods` are not read either. | Yes for the YAML (`grpc-service-config-not-read`); no for generator flags. |
| **NestJS gateway connections carry no guards.** `@UseGuards` on a gateway runs per message, so it labels the `EVENT` rows only. Connection-time authentication in `handleConnection` or adapter middleware is not interpreted. | No. |
| **A socket.io connection is listed at its namespace, not its engine path.** The HTTP path a client connects to is `/socket.io/` unless the server sets `path`. That path is not read. Traffic treats every `/socket.io/...` request as served. | No. |
| **ws servers with `noServer: true` have no path.** The application routes upgrades in its own `upgrade` handler, which docgen does not interpret. | Yes: `realtime-path-unresolved`; the row is unresolved. |
| **express-ws routers are not followed.** `router.ws(...)` on anything other than the application is listed at its own path, unresolved. | Yes: `realtime-mount-unresolved`. |
| **Django Channels consumers have no events.** A consumer receives messages in `receive` / `receive_json`, which are not split into event rows. Only the connection (`WS`) row is listed. | No. |
| **Python socket.io and Channels readers are text level** (`~heuristic`), like the other Python readers. | Rows are marked heuristic. |

## Benchmark (ground truth)

New `bench/manifest.json` entry **grpc-gateway** (grpc-ecosystem/grpc-gateway
@ `5edf4e6823adf9d96e52bd4351ce694cade225b0`). It is the largest small
repository with many services: 121 rpcs in 40 services and 274 endpoints in
total. Two checks:

| Check | Truth | Truth / extracted / matched | Precision | Recall | Minimum |
|---|---|---|---|---|---|
| `grpc-rpcs` | `bench/truth/proto_rpcs.py`: a separate text-level listing of `service` and `rpc` declarations with the same own/foreign rule | 121 / 121 / 121 | 1 | 1 | 1 / 1 |
| `grpc-http-bindings` | `bench/truth/swagger_operations.py`: the union of the committed `*.swagger.json` files that protoc-gen-openapiv2 generated from these protos | 138 / 134 / 134 | 1 | 0.971 | precision 1, recall 0.97 |

Bench extraction took 6.9 s.

The four missing operations come from generator settings, not the `.proto`
files:

- three `POST /<service>/<method>` routes from `generate_unbound_methods=true`
  (`generate_unbound_methods.buf.gen.yaml`);
- `PUT /v1/example/echo_nested` from the gRPC API configuration
  `unannotated_echo_service.yaml`, which docgen now reports with
  `grpc-service-config-not-read`.

Both reasons are explained in the entry's `$comment`.

**Caveat:** the other YAML-defined routes of `UnannotatedEchoService` match
only because `echo_service.proto` annotates the same paths, so recall on
YAML-configured services is overstated.

`bench/run.mjs` changes:

- two check kinds, `grpc-rpcs` and `grpc-http-bindings`, each scoring only RPC
  rows or only HTTP rows whose source is a `.proto` file;
- existing kinds are unchanged;
- the new truth scripts take the repository directory first, like
  `fastapi_routes.py`.

The same text-level truth also scores 1 / 1 on these repositories:

- grpc-dotnet: 87 rpcs;
- GoogleCloudPlatform/microservices-demo: 16;
- the NestJS samples: 2;
- dotnet/eShop: 3.

## Differential (release/2.0.0 at 7c3a6c8 → this branch)

Method:

- Both builds run the endpoints extractor in-process: `loadConfig`,
  `runExtraction({ only: ['endpoints'] })`, `buildSnapshot`, `renderAll`.
  Nothing is written into the clones.
- Runs used `--max-old-space-size=3072`, one at a time.
- Snapshots were compared with `docgen diff --from old.json --to new.json`
  using the new build, plus a per-key entry and gap comparison.
- Wall time is the extraction alone.

| Repository (commit) | Entries old → new | Gaps old → new | Seconds old → new | `docgen diff` |
|---|---|---|---|---|
| grpc/grpc-dotnet (existing clone) | 118 → 128 | 16 → 23 | 2.4 → 2.6 | 4 breaking, 13 additive, 334 info |
| dotnet/eShop (existing clone) | 53 → 53 | 3 → 3 | 1.8 → 1.9 | 9 info |
| gr-microservices-demo (`c7cb6d5`) | 5 → 24 | 27 → 27 | 1.5 → 1.7 | 19 additive, 9 info |
| gr-grpc-gateway (`5edf4e6`) | 5 → 274 | 45 → 70 | 3.6 → 4.3 | 269 additive, 5 security, 5 info |
| ws-excalidraw-room (`03ff435`) | 1 → 6 | 0 → 0 | 0.5 → 0.5 | 5 additive |
| ws-fastapi-chat (`e8a7d84`) | 12 → 13 | 1 → 1 | 0.8 → 0.8 | 1 additive |
| ws-django-channels-chat (`bc55dc5`) | 16 → 17 | 4 → 4 | 0.5 → 0.5 | 1 additive |
| ws-nest-samples (nestjs/nest `83d65dc`, sparse: `sample/02-gateways`, `03-microservices`, `04-grpc`, `16-gateways-ws`) | 3 → 10 | 0 → 0 | 0.9 → 1.0 | 7 additive |

Regression runs on repositories with no gRPC or realtime code of these kinds
showed identical entries and gaps (`docgen diff`: 0 changes), except mastodon:

| Repository | Entries | Seconds old → new |
|---|---|---|
| netbox | 1205 | 9.1 → 9.5 |
| lndg | 119 | 12.8 → 12.8 |
| django-realworld | 20 | 0.6 → 0.6 |
| jellyfin | 428 | 5.0 → 5.3 |
| bitwarden/server | 810 | 8.7 → 8.8 |
| gitea | 7 | 9.3 → 10.2 |
| portainer | 297 | 23.9 → 26.7 |
| photoprism | 202 | 7.1 → 7.2 |
| jiotv_go | 33 | 1.7 → 1.7 |
| cal.com | 439 | 41.8 → 42.5 |
| forem | 1038 | 8.4 → 9.1 |
| chatwoot | 822 | 11.6 → 12.3 |

mastodon (783 → 784 entries, 8.8 → 9.5 s) differs by one row, explained
below. gitea and portainer declare `google.golang.org/grpc` in `go.mod`, so
their Go files are scanned for registrations: about 1 to 3 s and no rows. A
first version without the manifest gate cost cal.com 8 s; it is now 0.7 s.

Every difference is explained below.

### grpc-dotnet (118 → 128)

- **Fixed (coordinator's known issue).** The old reader listed
  `RPC /Counter/IncrementCount` twice and `RPC /Counter/AccumulateCount` once,
  both from `testassets/FunctionalTestsWebsite`. Its `.proto` scan found
  `service Counter` in both `testassets/Proto/count.proto` (`package count;`)
  and `testassets/Proto/singleton.proto` (`package singleton_count;`), so it
  dropped the package and raised `aspnet-grpc-package-unknown` (2) and
  `duplicate-endpoint` (1). They are now:
  - `/count.Counter/IncrementCount` and `/count.Counter/AccumulateCount`
    (`CounterService.cs`, namespace `Count` = `csharp_namespace` of
    count.proto);
  - `/singleton_count.Counter/IncrementCount` (`SingletonCounterService.cs`).

  These are the 3 breaking "removed" and 3 of the additive changes.
- **Added: declared-only rpcs** (each verified against the source):
  - `grpc.testing.TestService/CacheableUnaryCall` and `UnimplementedCall`:
    `testassets/InteropTestsWebsite/TestServiceImpl.cs` overrides neither, so
    there are 2 `grpc-method-not-implemented` gaps.
  - `grpc.testing.UnimplementedService` and
    `unimplemented.UnimplementedService`: only clients exist
    (`InteropClient.cs:682`, `StreamingTests.cs:198`), which call them to get
    UNIMPLEMENTED.
  - `grpc.testing.ReconnectService`: no implementation.
  - `grpc.reflection.v1(alpha).ServerReflection`: implemented by library
    classes `ReflectionServiceImpl` / `ReflectionV1ServiceImpl` and mapped by
    the `MapGrpcReflectionService()` extension, not `MapGrpcService<T>`.
    Listed from the contract (see limitations).

  Together these give 5 `grpc-service-not-implemented` gaps.
- **Added transcoded HTTP:** `GET /v1/greeter/{name}` and `POST /v1/greeter`
  from `examples/Transcoder/Proto/greet.proto` (`google.api.http`), handled by
  `examples/Transcoder/Server/Services/GreeterService.cs`.
- **`proto-service-copies-differ` (3):** `count.Counter` (5 copies),
  `greet.Greeter` (14 copies) and `test.Tester` (2 copies) are declared in
  example folders whose rpcs differ. Each implementation is matched to its
  nearest copy.
- **Breaking 4th:** `RPC /any.AnyService/DoAny` request
  `AnyMessage → google.protobuf.Any`. `testassets/Proto/any.proto:22` declares
  `rpc DoAny (google.protobuf.Any)`; `AnyMessage` is the C# name the handler
  uses. The new value is right.
- **Info (334):**
  - 219 shape names requalified, e.g. `HelloRequest → greet.HelloRequest`;
  - 110 "handler moved", because the snapshot's `file` is now the `.proto`
    declaration (the C# handler is unchanged in `handler`);
  - 5 gap-count lines (the gap changes above).

  This happens once on upgrade.

### dotnet/eShop (53 → 53)

- 9 info changes on the three `BasketApi.Basket` rpcs: 6 shape names
  requalified and 3 snapshot files moving from
  `src/Basket.API/Grpc/BasketService.cs` to `src/Basket.API/Proto/basket.proto`.
- Handlers and guards are unchanged (`[AllowAnonymous]` on `GetBasket` is
  kept).

### microservices-demo (5 → 24)

- **Before:** the 3 `hipstershop.CartService` rpcs (C#) only.
- **After:**
  - all 15 demo rpcs, each once: Go checkout, productcatalog and shipping;
    Node currency and payment; Python email and recommendation; Java ad; C#
    cart;
  - `grpc.health.v1.Health/Check` in the 7 services that register it. The
    repository's `health.proto` copies declare only `Check`.

  This matches the text-level truth (16 of 16 distinct methods).
- **Fixed during the differential:** a first run listed 30 extra rows from
  the generated `demo_pb2_grpc.py` copies. That module *defines*
  `add_XServicer_to_server`. Generated `*_pb2(_grpc).py` files and `def`
  lines are now skipped (test added).
- **Known limitation:** the email service's servicer variable is assigned
  `EmailService` or `DummyEmailService`, so its handler stays the
  registration line.
- **Not read (pre-existing gap):** the C# `HealthCheckService`
  (`aspnet-grpc-service-unresolved`).
- **Info (9):** the cart rows' shapes requalified and their files moved to
  `Cart.proto`.

### grpc-gateway (5 → 274)

- **Added:**
  - 121 rpcs (40 services). 20 services have no server in the repository (the
    example server registers 8). They are declared only, with 20
    `grpc-service-not-implemented` gaps.
  - 148 transcoded HTTP routes, scored against the committed swagger
    documents (see Benchmark).
- **New gaps:**
  - one `grpc-http-method-unsupported`: `TraceRequest` uses
    `custom { kind: "TRACE" }`;
  - two `grpc-service-config-not-read`: `unannotated_echo_service.yaml` and
    `standalone_echo_service.yaml`.
- **Fixed during the differential:**
  - `additional_bindings: [ {...}, {...} ]` (list form) was ignored without a
    gap. It is now read (`UpdateV2` gains two PATCH routes; test added).
  - Go handlers resolved to the registration line because `newEchoServer()`
    is typed `examples.EchoServiceServer`. The constructor's `return
    new(echoServer)` is now followed (test added).
- **5 security changes and 44 `gateway-route-unmatched` → 46
  `gateway-route-unmapped`.** The gateway reader treats
  `a_bit_of_everything.swagger.json` as an AWS API Gateway definition because
  it carries `x-amazon-apigateway-*` extensions. Its rule:
  - with one application serving HTTP, it attached those authorizers to it
    (`examples:go:examples`, five ALL routes in
    `examples/internal/gateway/main.go`);
  - now that the transcoded routes form a second HTTP application
    (`examples:grpc:examples`), it cannot tell the upstream and records
    `gateway-route-unmapped` instead.

  This follows the gateway reader's own no-guess rule. The earlier attachment
  was not proven by the code either.

### Realtime repositories

- **excalidraw-room:**
  - `WS /` (socket.io) and `join-room`, `server-broadcast`,
    `server-volatile-broadcast` and `user-follow` (`src/index.ts:55-90`).
  - `disconnecting` and `disconnect` are lifecycle events and excluded.
  - Complete against the source.
- **fastapi-chat:** `WS /ws` from `@websocket_router.websocket("/ws/")`
  (`src/websocket/router.py:29`).
- **django-channels-chat:** `WS /ws` with guard `AuthMiddlewareStack`, from
  `ProtocolTypeRouter` in `chat/routing.py` and `url(r'^ws$',
  consumers.ChatConsumer)` in `core/routing.py`. `ASGI_APPLICATION =
  'chat.routing.application'` confirms the router.
- **nest samples:**
  - `04-grpc`: `HeroesService/FindOne` (unary) and `FindMany` (bidi), with
    handlers in `hero.controller.ts`.
  - `02-gateways`: socket.io `WS /` with `events` and `identity`.
  - `16-gateways-ws`: ws `WS /` with `events`.
  - **Fixed during the differential:** `02-gateways` was first marked ws
    because the nearest `WsAdapter` was in the other sample. Adapters now
    apply within their own workspace, and commented-out calls are ignored
    (test added).
- **mastodon (783 → 784):** `streaming/index.js:136` `new WebSocketServer({
  noServer: true })` is one unresolved `WS` row with `realtime-path-unresolved`.
  The path is chosen in the `upgrade` handler, which docgen does not
  interpret.

## Integrator notes

- **Dispatcher** (`src/extract/endpoints/index.ts`) has three blocks:
  - JS realtime after the fastify/koa/hono loop. Nest gateways use owner kind
    `nestjs`; servers use `realtime`.
  - Python realtime before django (`python-realtime`).
  - gRPC before the inapplicable check. It replaces consumed ASP.NET RPC rows
    and superseded `aspnet-grpc-package-unknown` gaps.

  The cross-check receives HTTP rows only. New `detected` names:
  `grpc`, `nestjs-websockets`, `node-realtime`, `python-realtime`.
- **Files outside the strict protocol area:**
  - `js-routers.ts`: `RouteFact.protocol`, optional.
  - `fastify.ts`: `{ websocket: true }`.
  - `hono.ts`: `upgradeWebSocket`.
  - `fastapi.ts`: websocket decorators and `add_api_websocket_route`.
  - `src/detect/signatures.ts`: grpc, socket.io, websocket and
    django-channels signatures.
  - `src/render/pages/api.ts`: the HTTP/protocol split. The new sections are
    in `api-protocols.ts`.
  - `src/drift/snapshot.ts`, `diff.ts` and `traffic.ts`: protocol functions
    kept separate (`protocolFacts`, `compareProtocol`, `endpointNoun`,
    `protobufRequalified`, `observable`, `requestMethodMatches`) for the
    shapes work.
  - `bench/run.mjs` and `bench/manifest.json`.

  `src/types/` is unchanged.
- **ASP.NET:** `aspnet-grpc.ts` is unchanged. Its rows are converted to C#
  implementations in `src/extract/proto/endpoints.ts`
  (`buildGrpcEndpoints`). The small proto scan in `aspnet-grpc.ts` is still
  used when the repository has no `.proto` the full reader can match; it can
  be removed later.
- **Application ids:** rows from proto servers use owner kind `grpc`
  (`<workspace>:grpc:<workspace>`), computed from the serving file. A Go
  workspace with HTTP routes and a gRPC server therefore has two
  applications. The gateway reader's single-application fallback sees this;
  see grpc-gateway above.
- **Old helpers:** none deleted, and none imported by the new code.

## Existing tests changed

None of the pre-existing test files changed. Within this branch's own new
tests, two fixtures changed with the behaviour, before any commit of the
change:

- the uWS / express-ws fixture now declares those packages, because of the
  manifest gate;
- the Python servicer fixture registers through a variable.

## Not done

- **gRPC service config YAML** (`google.api.Service` HTTP rules) and
  **generator flags** (`generate_unbound_methods`) are reported, not read.
- **Python servicers assigned from several classes** and inherited servicer
  methods are not resolved; the registration line stays the handler.
- **socket.io engine `path` option, ws `noServer` upgrade routing, and
  express-ws routers** are not followed. Each gives a gap, except the engine
  path, which is listed as a limitation.
- **Channels consumers are not split into events**, and Nest gateway
  connection-time auth (`handleConnection`) is not read.
- **No Java, Kotlin or grpc-js real-repository run other than
  microservices-demo** (one Java and two Node services). Kotlin is covered by
  unit tests only.
