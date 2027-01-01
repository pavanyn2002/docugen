# Changelog

All notable changes to Docugen are documented here.

## 2.2.0 — 2027-01-01

Fixes from a review of 2.1.0 on repositories it had not seen. **Two are security
fixes: upgrade before running Docugen on code you do not trust.** Generated pages
change once: run `docgen sync` and commit the result.

### Security

- **A program in the repository could run on Windows.** `git` and the coding CLIs
  were started by name, and Windows looks in the current folder first, so a
  committed `git.exe` ran on a plain `extract`. Programs are now found on PATH
  only, never inside the repository.
- **AI mode loaded the repository's own agent settings.** Claude Code was started
  in the repository without asking for trust, so a committed hook ran. Every CLI
  now runs in an empty folder in your home folder. Claude Code gets no tools, no
  MCP servers and only your own settings; Codex gets no shell and a read-only
  sandbox. **Cursor Agent users** have to trust that folder once.
- Links that lead out of the repository are no longer followed.
- Git no longer starts an `fsmonitor` program named in a repository's config.

### Changed

- **`bootstrap` prints an estimate**, as `document` does, and stops above
  `document.confirmAboveTokens` unless `--yes` is passed. Scripts that run it on a
  large repository need the flag.
- A page that lists nothing is marked `confidence: unknown`, not `verified`, and
  says that finding nothing is not proof.
- An endpoint whose prefix could not be read says `path unresolved` on its row.

### Added

- NestJS queue consumers and schedules: `@Processor`, `@Cron`, `@Interval`,
  `@Timeout`.
- Environment variables read in Ruby, Go, Java, Kotlin, PHP, C# and Rust.
- FastAPI prefixes kept in a pydantic settings class (`settings.API_V1_STR`). The
  default is used, with a gap saying the environment can change it.
- Kysely is named as not read, and its migrations are reported.
- [Security policy](SECURITY.md) and [privacy](docs/privacy.md) pages.

### Fixed

- Express apps are found whatever the import is called, and with
  `require('express')()`.
- One file nested thousands of levels deep no longer ends the run, in any language.
- `$&` and `$$` in source code reached the model altered in `bootstrap` prompts.

## 2.1.0 — 2026-12-31

Docgen now reports a change in what a handler does, not only in its route, and
says which written descriptions may no longer be right. Paths, guards,
relationships and module dependencies that 2.0 got wrong or left out are fixed.
Read [Upgrading to 2.1](docs/upgrading-to-2-1.md): committed pages change once.

### Added

- **Changed logic.** `sync` writes `evidence.json`, a digest of the logic behind
  each endpoint and job. `check` and `diff` report a changed threshold, status
  code, comparison, validation rule or helper as `behaviour`, with the endpoints
  that use it. `diff --fail-on` accepts `behaviour`. Static; no model. Turn it off
  with `evidence.enabled: false`. See
  [Changed logic and outdated descriptions](docs/behaviour-drift.md).
- **Outdated descriptions.** Feature cards record the code each statement cites.
  `sync`, `check`, `status` and `report` mark statements whose code has changed,
  and list developer answers to review. Nothing rewrites a card or an answer.
- **`rules.md`**: the decisions handlers make, in words, with a link to each line.
- **`modules.md` and one diagram per area**, for Python, Java, Kotlin, Go and .NET
  as well as JavaScript and TypeScript.
- **Statements are checked against the code they cite before they are kept**,
  without a model: numbers, limits, status codes, messages, names, and which side
  of a condition a value falls on. See
  [How written descriptions are verified](docs/ai-verification.md).
- **Who may call an endpoint.** `api.md` and `snapshot.json` (`access`) say
  `guarded`, `optional`, `unresolved` or `none-found` where the reader determines
  it (FastAPI).
- **`extractionCoverage`** in `check --json`, `status` and `report`: how much was
  read and what could not be. Counts, not accuracy.
- **Gaps say more**: framework, the source expression, the affected endpoints or
  tables, and certainty.
- `bootstrap --only <surfaces>`.
- ASP.NET custom authorization attributes, DRF nested routers and router-class
  mappings, FastAPI mounted applications, and Echo groups.

### Fixed

- **NestJS** controller and route paths given by an enum, constant or namespace
  behind a `baseUrl`, a barrel file or a workspace package.
- **FastAPI** authentication declared as a handler parameter
  (`user = Depends(get_admin_user)`, `Annotated`, class dependencies, `Security`)
  was not listed. On open-webui 307 of 327 endpoints have one; all were missing.
- **Go** routes matched by hand inside a wrapper's catch-all group (gitea's
  `PathGroup`/`MatchPath`).
- **Entity diagrams** drew a foreign key, its navigation property and the inverse
  as separate lines, each with a guessed cardinality. Each relationship is now one
  line with the nullability of its key. On mealie, 277 lines became 112.
- **Module diagrams** grouped by the first two directories, which left most
  repositories without a single arrow.
- `impact` treated the files a changed file imports as changed.
- `traffic` did not match a wildcard in the middle of a path.
- Crashes on a generated file that joins thousands of strings (coder) and on a multi-line generic type
  name in the graph (nocodb).
- Committed bundles of several megabytes made a run take minutes. Scripts over
  5 MB are skipped and reported as `source-file-too-large` (invoiceninja: 100 s to
  18 s).

### Changed

- `docgen check --strict` also fails while a description may no longer match the
  code. Cards written before this version count until they are written again.
- `docgen diff --fail-on any` includes `behaviour`.
- `docgen diff` reports a guard that lost a role or scope as `security`.
- A first run, or a run after an edit, takes 1.5 to 2.5 times as long, because
  handler code is read. A run with nothing changed takes 0.3 to 0.9 s longer.
  Measured on four repositories; see
  [BENCHMARKS.md](docs/engineering/BENCHMARKS.md).

### Known limits

- Flask-AppBuilder routes (Superset) are reported as gaps, not read.
- Routes computed in ways no reader follows are reported or marked unresolved.
  Results on 17 repositories docgen had not been tuned on are in
  [BENCHMARKS.md](docs/engineering/BENCHMARKS.md), including the first run.

## 2.0.0 — 2026-12-07

The Java, Kotlin, Go, Ruby, PHP and C# readers (endpoints, database schema and
background jobs) are no longer pattern matchers. They read tree-sitter syntax
trees, so their rows are `ast` with high certainty instead of `~heuristic`. A
file that does not parse completely is reported, and whatever did parse is still
read. Python endpoints, models and jobs are still read by pattern matching and
stay `~heuristic`.

Docgen also stops executing a repository's config file by default. Read
[Upgrading to 2.0](docs/upgrading-to-2.md) before you upgrade a CI gate: the
first `sync` rewrites `snapshot.json`, and the first `docgen diff` against a
1.x snapshot lists many changes.

### Breaking changes

- **A `docgen.config.{ts,mts,mjs,js,cjs}` is no longer executed by default.**
  It is read from its syntax tree (`src/config/static-config.ts`), and nothing
  in it runs. The form almost every config uses still works unchanged: an
  object literal, `defineConfig({...})`, `satisfies` / `as`, top-level `const`s
  that hold literals, and spreads of them, as `export default` or
  `module.exports =`. A config whose value needs code to compute (a function
  call, an import, `process.env`, a template with expressions) is refused with
  `config-exec-refused`. The message names the line. Three ways out: make the
  value a plain literal, move the settings to `docgen.config.json`, or rerun with
  `--allow-config-exec` (`DOCGEN_ALLOW_CONFIG_EXEC=1`) on a repository you
  trust. `--no-config-exec` (`DOCGEN_NO_CONFIG_EXEC=1`) still forbids execution
  and overrides the opt-in.
- **Certainty changes for every Java, Kotlin, Go, Ruby, PHP and C# row.** Each
  goes from `regex` / low to `ast` / high, and the `~heuristic` mark goes away.
  `snapshot.json` records each endpoint's certainty, so `docgen check` reports
  the pages and snapshot as stale until you run `docgen sync` once.
- **Ids that change.**
  - Quarkus `@Scheduled` jobs are `job:quarkus:<Class.method>`, with runtime
    `quarkus-scheduler`. They were `job:spring:`. `docgen diff` shows each as
    one job removed and one added.
  - When a route gains a duplicate, its id is qualified with its application.
    This happens when a newly read JAX-RS module also serves `GET /greeting`
    in quarkus-quickstarts. `docgen diff` shows the old id as removed and the
    qualified one as added.
  - Routes that 1.x placed at the wrong path move to the path the framework
    serves. They show as removed plus added. Examples: Rails `resources`
    inside a `collection` block, canonical actions in `collection` / `member`
    blocks, Discourse's 33 PATCH routes that `def patch(*) end` disables, and
    photoprism's 169 routes now resolved under `/api/v1`.
- **Guard labels that change text.** A label that gains detail is a different
  string, so `docgen diff` reports the old label as lost (`security`) and the
  new one as added (`breaking`). This covers an ASP.NET `[Authorize]` policy
  label with the policy's requirements appended (jellyfin: 81 endpoints,
  bitwarden: 460). It also covers guards that are listed for the first time:
  Spring Security rules, Laravel controller middleware, Rails filters the
  pattern reader dropped, Echo root middleware, Go handler wrappers and
  gateway guards. Re-baseline the snapshot in the upgrade pull request.
- **Programmatic API.** `HttpMethod` adds `'RPC'`, `'WS'` and `'EVENT'`.
  `EndpointEntry` adds the optional `protocol`, `streaming` and `specExcluded`
  fields, and `ShapeRef` adds the optional `fields` and `fieldsComplete`. Code
  that switches over `HttpMethod` exhaustively needs the new cases.
  `loadConfig` reads JS/TS configs statically, as described above.

### Added

- **Java and Kotlin endpoints from syntax trees.**
  - Spring MVC and WebFlux controllers, with mappings inherited from base
    classes and interfaces in the repository, constants and `${...}`
    placeholders, and request and response shape names. `ResponseEntity`,
    `Mono`, `CompletableFuture`, `Uni` and `HttpResponse` are unwrapped.
  - New readers:
    - Spring functional routes (`RouterFunctions`, the Kotlin `router { }` /
      `coRouter { }` DSLs);
    - JAX-RS resources (Jersey, RESTEasy, Quarkus), with `@ApplicationPath`
      per module;
    - Micronaut controllers;
    - Ktor routing, with `authenticate("name") { }` as a guard, `Route.x()`
      extension functions and typed `@Resource` routes.
  - `@PreAuthorize`, `@Secured`, `@RolesAllowed`, `@PermitAll`, `@DenyAll` and
    Quarkus `@Authenticated` are shown as guards. `@FeignClient`,
    `@HttpExchange`, `@RegisterRestClient` and Micronaut `@Client` interfaces
    are not endpoints and are skipped.
  - Stack detection lists Quarkus / Micronaut, Ktor and JAX-RS as read.
- **Spring Security rules are applied to endpoints.**
  - Sources: `SecurityFilterChain`, `SecurityWebFilterChain`,
    `WebSecurityConfigurerAdapter`, the lambda, chained and Kotlin DSLs, and
    helper methods a chain passes its `HttpSecurity` to.
  - Rules are applied first-match, by Ant / PathPattern, with several chains
    ordered by `securityMatcher` and `@Order`, and each becomes a label such as
    `spring-security: hasRole('ADMIN')`.
  - What is uncertain is written into the label:
    - `(only GET /orders/42)` when a rule covers part of an endpoint;
    - `(unless the rule at SecurityConfig.java:44 matches first)` when an
      earlier rule cannot be evaluated;
    - `[when @ConditionalOnProperty(...)]` for a conditional chain.
  - In a multi-module build, a chain applies only to the modules that depend
    on its module.
- **Go endpoints from syntax trees, plus gorilla/mux and httprouter.**
  - Gin, Echo, Fiber, chi and `net/http` (Go 1.22 method patterns included)
    are read through the functions, methods and packages a router is passed
    to. A router is proven by its constructor or its type.
  - New: gorilla/mux (`Methods`, `PathPrefix(...).Subrouter()`, matchers as
    request constraints, routers embedded in structs) and httprouter. Gin
    `Static*` serves GET and HEAD. `path.Join` of known strings is computed:
    listmonk's 52 admin pages were gaps.
  - Handler wrappers (`auth(h)`) are listed as middleware. Request and
    response shapes are named when the handler shows one type.
  - A registration-shaped call on a receiver docgen cannot prove is a router
    is a `go-route-group-unresolved` gap. It no longer disappears.
  - **Router wrapper types.** A repository struct that holds one router in a
    named field is read as a wrapper when its methods are proven, from their
    own source, to forward to that router: prefix-stack groups
    (`m.Group("/repos", func() {...}, reqToken())`), child groups, `Mount`,
    `Any`, `Methods("GET, HEAD", ...)`, combos (`m.Combo("/x").Get(h).Post(h)`)
    and `Use`-style methods. Files that only import the wrapper's package are
    read too. A group method not proven to apply its middleware gives the new
    gap `go-route-middleware-unproven`. Gitea: 7 → 1,634 endpoints and
    1,027 → 7 Go gaps; against its generated Swagger document, API precision
    0.94 and recall 0.96.
- **Ruby endpoints from syntax trees, plus Grape and Sinatra.**
  - Rails routes follow ActionDispatch's scoping rules: `shallow`, `concern`,
    `with_options`, `constraints`, `draw`, loops over literal arrays and
    hashes, and routes passed as procs. An engine in the repository is read
    under its mount. A gem's engine or Rack app (`mount Sidekiq::Web =>
    '/sidekiq'`) is one `ALL` route with a gap.
  - Controller guards read `before_action` chains across files and concerns,
    `prepend_*`, `skip_*`, lambda and block filters, Pundit, CanCanCan and
    `http_basic_authenticate_with`.
  - The request shape is named after the strong-parameters helper an action
    calls (`user_params`).
  - Grape APIs (`prefix`, `version`, `namespace`, `route_param`, `mount`,
    `before` and auth helpers) and Sinatra applications (classic and modular,
    `namespace`, `before` filters, `config.ru` maps) are read, including
    when Rails or `config.ru` mounts them. Hanami is recognised and reported
    as not read.
- **PHP: Laravel from syntax trees, and Symfony.**
  - Laravel routes keep everything 1.x read and add the following:
    `withRouting(using:)` and other static calls into the application's
    route methods (koel: 217 mount paths resolved), `loadRoutesFrom`,
    `singleton`, `shallow()`, and the `/up` and `/broadcasting/auth` routes
    the framework registers.
  - Controller middleware becomes guards: constructor `middleware()`,
    `HasMiddleware`, `#[Middleware]` and `authorizeResource()`.
  - `FormRequest` type hints name the request shape, and a returned
    `JsonResource` names the response shape.
  - Symfony routes come from what the route configuration loads: YAML, XML
    and PHP route files and the `#[Route]` / `@Route` attributes of the
    controllers they import.
  - Symfony guards come from `#[IsGranted]` / `#[Security]`, an unconditional
    `denyAccessUnlessGranted()`, and the firewall and first matching
    `access_control` rule of `security.yaml`. `#[MapRequestPayload]` names the
    request shape.
- **ASP.NET Core endpoints from syntax trees.**
  - Conventional MVC routes (`MapControllerRoute`,
    `MapDefaultControllerRoute`, areas) are expanded for controllers without
    route attributes.
  - Route groups, registrars across files, constants, `nameof`, base classes
    and `#if` regions are followed.
  - An authorization policy's requirements are appended to its label, such as
    `Authorize(Policy = "admin") [RequireRole Admin]`. The fallback policy and
    `MapControllers().RequireAuthorization()` are applied too.
  - Routes of API-versioned groups are request-constrained, so v1 and v2 of a
    path are not duplicates.
  - Shapes are read from nested generics, `Results<...>`, `TypedResults`,
    `ProducesResponseType`, `Produces<T>` / `Accepts<T>` and implicit bodies.
- **Persistent connections and RPC as endpoints.** New methods `WS`, `EVENT`
  and `RPC`, with a `protocol` field:
  - ASP.NET SignalR hubs: `MapHub<T>` is a `WS` row and each public hub method
    is an `EVENT` at `/hub#Method`.
  - ASP.NET gRPC services: `MapGrpcService<T>` gives one `RPC` per method at
    `/<package>.<Service>/<Method>`, with `streaming`, reconciled with the
    `.proto` contract (see Changed). grpc-dotnet: 5 → 128 endpoints.
  - Go WebSocket upgrades (gorilla/websocket, nhooyr / coder, Fiber, x/net) in
    the handler's own body.
  - Spring STOMP `@MessageMapping` / `@SubscribeMapping` (`EVENT`, protocol
    `stomp`), `addEndpoint`, `addHandler` and `@ServerEndpoint` (`WS`), and
    Ktor `webSocket`.
  - Rails ActionCable: the mount is a `WS` row and each public channel action
    is an `EVENT` at `<mount>#Channel.action`. `reject_unauthorized_connection`
    and `reject` are shown as guards.
- **gRPC contracts and servers in every language.**
  - **`.proto` files** (proto2, proto3, editions) are read by a hand-written
    parser. Each rpc is an `RPC` endpoint at `/<package>.<Service>/<Method>`
    with `streaming` (`client`, `server`, `bidi`) and request and response
    shapes of kind `protobuf` with their fields: `optional` and oneof fields
    are optional, `repeated` and map fields are lists.
  - **`google.api.http` transcoding** gives plain HTTP endpoints (get, put,
    post, delete, patch, `custom`, `additional_bindings` in both forms). The
    path template is kept verbatim (`/v1/{name=people/*}`).
  - **Server registrations** tie each service to its handlers and
    interceptors: Go `Register<X>Server` / `RegisterService` with
    `grpc.NewServer` interceptors; grpc-js `addService`; NestJS
    `@GrpcMethod` / `@GrpcStreamMethod` with `@UseGuards`; Python
    `add_<X>Servicer_to_server` with `grpc.server(interceptors=...)`;
    Java / Kotlin `<X>ImplBase` subclasses with `@GrpcService`.
  - **Every declared rpc is listed.** One with no implementation is shown as
    _declared only_, with `grpc-service-not-implemented`,
    `grpc-method-not-implemented` or, for a contracts-only repository,
    `grpc-contract-only`.
  - Vendored, test and Google include `.proto` files are parsed so messages
    resolve, but their services are listed only when the repository
    implements them.
  - Servers are looked for only when the repository has a `.proto` file or a
    manifest declares a gRPC library.
  - Measured on grpc-ecosystem/grpc-gateway: 121 of 121 rpcs (precision 1,
    recall 1) and 134 of 138 HTTP bindings against its committed
    protoc-gen-openapiv2 files (precision 1, recall 0.97).
- **WebSocket and realtime endpoints in JavaScript, TypeScript and Python.**
  `WS` connection rows and `EVENT` rows at `<connection>#<event>`:
  - NestJS `@WebSocketGateway` / `@SubscribeMessage` (socket.io by default,
    ws when the workspace installs `WsAdapter`); socket.io namespaces,
    `io.use` / `socket.use` middleware and events, including handlers in
    functions the socket is passed to; `ws` servers (`verifyClient` is a
    guard); uWebSockets.js, express-ws, Fastify `{ websocket: true }` and Hono
    `upgradeWebSocket` routes.
  - FastAPI websocket routes through the same prefix and dependency machinery
    as HTTP routes; Starlette `WebSocketRoute` in `Mount`; Django Channels
    `ProtocolTypeRouter`, with middleware stacks such as
    `AuthMiddlewareStack` shown as guards; python-socketio and Flask-SocketIO.
- **`api.md` has "gRPC services" and "WebSocket and realtime" sections.** The
  `Endpoints` table covers HTTP only. The snapshot records `protocol` and
  `streaming` only when present, so snapshots of HTTP-only repositories are
  unchanged.
- **`docgen diff` and `docgen traffic` know the new methods.** A removed RPC,
  WS or EVENT is breaking, an added one additive, and a protocol or streaming
  change breaking. Traffic matches a gRPC `POST /pkg.Svc/Method` to its RPC
  and a WebSocket upgrade to its WS row, and never reports EVENT rows as
  unreached.
- **New gaps for what cannot be read:** `proto-syntax-error`,
  `grpc-registration-unmatched`, `grpc-service-ambiguous`,
  `proto-service-copies-differ`, `grpc-service-config-not-read`,
  `grpc-method-name-computed`, `realtime-event-name-computed`,
  `realtime-path-computed`, `realtime-path-unresolved` (ws with `noServer`),
  `realtime-mount-unresolved`, `channels-routes-unresolved` and
  `channels-routes-not-mounted`.
- **Schema readers from syntax trees.**
  - JPA flattens `@Embedded` / `@EmbeddedId` values into the owning table. It
    lists join tables (`@ManyToMany`, `@JoinTable`, unidirectional
    `@OneToMany`) and unnamed to-one join columns, folds `SINGLE_TABLE`
    subclasses into the root table, reads Kotlin constructor properties, and
    gives Quarkus Panache entities their `id`.
  - EF Core reads record parameters, `DbSet` fields and constant table names,
    and applies the project's nullable reference type setting.
  - GORM reads `type ( ... )` groups and generic structs, and Rails
    `schema.rb` lists Scenic views (without columns, with a gap).
  - New: Doctrine ORM entities (attributes and annotations, inheritance,
    embeddables, join tables, the configured naming strategy) and Go ent
    schemas.
- **Job readers from syntax trees.**
  - New: Quartz jobs with their triggers for Java and Kotlin, and Quartz.NET
    `IJob` classes with their schedules (bitwarden: 19 → 47 jobs).
  - New: Symfony Messenger handlers and Scheduler tasks, robfig/cron and
    go-co-op/gocron schedules, and Solid Queue `config/recurring.yml`.
  - Quarkus `@Scheduled(every = ...)` is read.
- **Gateway and reverse-proxy guards.** Guards applied in front of the code are
  read from configuration committed in the repository. They are added to the
  endpoints they reach, labelled `<guard> (gateway: <kind>)`. A route the
  gateway opens explicitly is `public (gateway: <kind>)`. Readers cover Kong
  (decK and the Ingress Controller), Kubernetes Ingress with ingress-nginx
  annotations, Gateway API with Envoy Gateway `SecurityPolicy`, Traefik,
  nginx (a real parser with `include` and nginx's location selection), Envoy,
  Istio, AWS API Gateway (SAM, CloudFormation, Serverless Framework, OpenAPI
  extensions) and Azure API Management APIOps files. `gateways` in
  `docgen.config.json` maps upstreams to applications and declares guards of
  gateways docgen cannot read. `api.md` gains a "Gateway and proxy policies"
  section. A route that cannot be mapped to code is a `gateway-*` gap.
- **Routes hidden from the API spec are marked, not reported as missing.**
  `snapshot.json` marks such routes `specExcluded`, `api.md` shows `_hidden_` in
  the spec column, and they are no longer listed as undeclared in the spec.
  Read from:
  - NestJS `@ApiExcludeEndpoint()` / `@ApiExcludeController()`;
  - FastAPI `include_in_schema=False`;
  - Spring `@Hidden`, `@Operation(hidden = true)` and `@ApiIgnore`;
  - ASP.NET `[ApiExplorerSettings(IgnoreApi = true)]` and
    `.ExcludeFromDescription()`.
- **Completeness audits.** Each reader reports what looks like a declaration
  but cannot be read, so it is not missed in silence. Examples: a controller
  outside any served module, a hub or gRPC service that nothing maps, an
  unresolvable Ktor or functional route, a Symfony controller that no import
  loads, and a Laravel `$router->get(...)` call.

- **Request and response shapes with their fields.** A shape an endpoint
  names now lists its fields where the declaration is in the repository:
  wire name, type as written, optional, nullable, list, and the nested shape
  where it resolves. Nothing is executed.
  - TypeScript, through the compiler API following imports, barrels, tsconfig
    aliases and workspace packages: NestJS DTOs (class-validator, Swagger,
    class-transformer, mapped types, `createZodDto`), interfaces and type
    aliases, zod 3 and 4, tRPC `.input`, Joi, and Fastify JSON schemas.
    NestJS handler return types are named as response shapes.
  - Python: FastAPI pydantic bodies and `response_model`, and Django REST
    framework ViewSet serializers.
  - Java and Kotlin: Jackson names and inclusion, Bean Validation, Kotlin
    nullability, superclasses in the repository.
  - Go: `encoding/json` tags, `binding` / `validate` required, `omitempty`,
    pointers and embedded structs.
  - C#: System.Text.Json and Newtonsoft names, data annotations, `required`,
    the project's nullable context, partial classes and base classes.
  - PHP: Laravel FormRequest `rules()` and JsonResource `toArray()`, read
    without running them, and Symfony `#[MapRequestPayload]` classes.
  - Ruby: the keys a Rails `permit` or `expect` call allows.
  - A field that cannot be read (a base outside the repository, a spread, a
    custom serializer) marks the shape incomplete instead of being guessed.
    A field whose optionality depends on direction (a Go field a request may
    leave out but a response always writes) is optional if it may be absent
    either way.
  - Shapes with fields on real repositories: calcom 440 of 452, immich 256 of
    295, mealie 198 of 234, netbox 168 of 168 (mostly incomplete: model
    fields are listed by name only), bitwarden-server 374 of 395, mall 114 of
    122, klaw 79 of 117, koel 116 of 131, chatwoot 49 of 52, mastodon 40 of
    41, firefly-iii 58 of 66, photoprism 26 of 27, eShop 13 of 21.
- **Shapes in `snapshot.json`, `docgen diff` and `check`.** `snapshot.json`
  gains a `shapes` section: one line per shape, keyed `kind:name` (with
  ` @ <file>` when two share it), with its fields and whether every field was
  read. Endpoints refer to shapes by key. `docgen diff`, `docgen check` and
  `--fail-on` compare fields:
  - A new required request field, an optional request field becoming
    required, or a nullable request field becoming non-null is `breaking`.
  - A removed response field, a required response field becoming optional,
    or a response field becoming nullable is `breaking`.
  - A changed type, or a change between a list and a single value, is
    `breaking` either way.
  - A removed request field is `info`: docgen does not read whether the
    server rejects unknown fields.
  - A shape used both ways takes the stricter outcome. A change in a nested
    shape is reported once, with the endpoints it reaches.
  - Nothing is claimed `breaking` when either side's fields were not all
    read.
  - A snapshot written before 2.0 has no `shapes` section, and upgrading
    reports only `info`. On calcom, immich, mealie and netbox: 0 breaking,
    0 additive.
- **`api.md` lists shapes.** A "Request and response shapes" section lists
  each read shape once, with a field table and a source link. Endpoint rows,
  and gRPC rows, link to their shapes. A Response column appears when any
  response shape is known.

### Changed

- **No native dependencies.** The Python symbol graph (`docgen index`) and
  Django `@api_view` reading use the vendored WebAssembly Python grammar, like
  every other language. `tree-sitter` and `tree-sitter-python` are no longer
  dependencies. Installing docgen needs no C++ toolchain or prebuilt binary,
  and their npm peer-range conflicts cannot occur. Output is byte-identical on
  five Django and Python repositories.
- **Grammars are vendored and pinned.** Seven tree-sitter grammars (Java,
  Kotlin, Go, Ruby, PHP, C#, Python) ship as WebAssembly in
  `packages/docgen/grammars/`, loaded through `web-tree-sitter` 0.25.10. Each
  has an exact version, a SHA-256 and its licence in `grammars/MANIFEST.json`.
- **`docgen diff`: a shape that becomes visible is `info`.** A request or
  response shape going from undeclared to declared, or back, is `info`. Before,
  it was `breaking`. Newer readers name shapes older ones could not see. One
  named shape replacing another is still `breaking`. A change of `specExcluded`
  is `info` too.
- **`docgen index` on large Python repositories** holds one syntax tree at a
  time instead of all of them, and is faster (netbox: 59 s → 35 s).
- **ASP.NET gRPC rows are reconciled with the `.proto` contract.** There is one
  entry per rpc: the contract decides the path, streaming mode and shapes
  (now named by their full proto name, `greet.HelloRequest`), and the ASP.NET
  reader supplies the application, handler and guards. Services of the same
  name are told apart by `option csharp_namespace`, which fixes grpc-dotnet
  listing `/Counter/IncrementCount` twice: it is now
  `/count.Counter/IncrementCount` and `/singleton_count.Counter/IncrementCount`.
  In `docgen diff`, a shape that gains or drops a package qualifier is `info`.

- **Faster runs on large repositories.** A run walks the tree once and reads
  each file once; every reader's glob is answered from that one walk with
  fast-glob's own matching. Uncached `sync`: cal.com 94.7 s → 15.7 s,
  discourse 105.9 s → 43.5 s, bitwarden-server 25.6 s → 13.5 s. sentry
  `extract`: 215.3 s → 80.5 s. Output is byte-identical to before.
- **`extract`, `sync` and `check` reuse unchanged results.** Each extractor's
  result is cached in `.docgen/cache/extract/` (git-ignored) and reused only
  when the docgen build, its installed dependencies, the Node version, the
  configuration, the scanned file list and every file the extractor read,
  listed or probed are unchanged. Anything that cannot be traced, and any
  result whose inputs changed while it was being computed, is not cached. A warm `sync`: cal.com 7.1 s, discourse
  25.0 s, netbox 3.2 s; sentry `extract` 23.7 s with a 567 MB peak heap.
  `--no-cache` turns it off; `--dry-run` reads the cache but never writes it.
  The cache holds results and, per input, its path, size, modification time
  and sha256, never file contents or configuration values.

### Fixed

- **Rails.** Routes now match `rails routes`:
  - `resources` inside a `collection` block is not nested under the parent's
    id;
  - canonical actions in `collection` / `member` blocks carry no action
    segment;
  - a draw-level `def patch(*) end` disables PATCH (Discourse: 33 routes that
    Rails does not serve);
  - `scope path: nil` is no prefix (Discourse: unresolved routes 1,712 → 4).

  Inherited controller chains are found through acronym inflections
  (`ActivityPub`). Forem's false duplicate-endpoint warnings fall from 70 to 1.
- **Rails jobs that inherit `perform` from an application base class** are
  listed (Discourse: 2 → 417 jobs; Mastodon: +15). So are jobs after a one-line
  nested class, and jobs under engine and plugin directories. YAML merge keys in
  `sidekiq.yml` are honoured.
- **Go.** Echo's root `Pre` / `Use` middleware now appears on every route, as
  Echo runs it. `json.Unmarshal` into a variable is no longer read as the
  request body. A framework subpackage's `New` (`fiber/v2/middleware/recover`)
  is no longer taken for a router.
- **ASP.NET.**
  - A public method without a route attribute on an attribute-routed
    controller is listed as `ALL <prefix>`.
  - A convention after a registrar applies to the builder the registrar
    returns. eShop's four webhook endpoints now show `RequireAuthorization`.
  - Request shapes no longer include a query `Dictionary` cut to `string>`,
    and `[]` is kept.
- **Schema.** spring-petclinic-rest's `vet_specialties` join table is read from
  the entity. eShop's `HasIndex("IdentityGuid").IsUnique()` gives its unique
  index.
- **A knex `createTable` mentioned in a comment or string** is no longer
  reported as a table created outside a migration.
- **Claude Code worktrees** (`.claude/worktrees/**`) are always excluded. They
  are full checkouts of the same repository and listed every route and table
  again.

### Security

- **Analyzed code is never executed, config included.** 2.0 makes this the
  default for config files too (see Breaking changes). Running docgen on a
  repository you do not trust no longer needs a flag.
- **Releases use npm trusted publishing.** The release workflow exchanges the
  job's GitHub OIDC token for a short-lived credential. There is no long-lived
  npm token, and npm attaches provenance. The GitHub release notes are this
  version's CHANGELOG section.
- **Vendored grammars are verified.** CI and the release check every `.wasm`
  against its pinned SHA-256 (`npm run grammars:check`). The packed-package
  smoke test reads a Spring controller with the bundled grammars from an
  installed copy.

### Measured

New entries in the accuracy suite (`bench/manifest.json`), each against a truth
docgen did not produce. Details are in
[BENCHMARKS.md](docs/engineering/BENCHMARKS.md).

| Repository | Stack | Truth | Result |
|---|---|---|---|
| immich | NestJS | its generated OpenAPI spec | precision 0.945 → 1 (291 of 291) after the `specExcluded` fix |
| dotnet/eShop | ASP.NET minimal APIs | Catalog.API's generated OpenAPI documents | 16 of 16, precision 1, recall 1 |
| firefly-iii | Laravel | its hand-maintained API documentation | 244 of 244 (recall 1), precision 0.988 |
| photoprism | Gin | swag-generated `swagger.json` | precision 0.840, recall 0.980 at the exact path (1.6.0: 0.029 / 0.033, because it listed 169 routes without their `/api/v1` prefix) |
| portainer | gorilla/mux | swag `@router` comments | precision 0.861, recall 0.855 (1.6.0: 0 / 0) |
| klaw | Spring MVC | springdoc-generated OpenAPI | recall 1, precision 0.69 (springdoc leaves out plain `@Controller` pages) |
| forem | Rails | rswag OpenAPI for `/api` | recall 0.93 (151 of 163), precision 0.79 |
| spring-petclinic-rest | JPA | hand-written SQL schema | 9 of 9 tables, columns 1 / 1 |
| symfony/demo | Doctrine | committed SQLite database | 5 of 5 tables, 22 of 22 columns |
| jellyfin | EF Core | model snapshot | 30 of 31 tables, columns 1 / 0.987 |
| bitwarden/server | EF Core | model snapshot | 72 of 73 tables, columns 1 / 0.990 |
| mastodon | Rails `schema.rb` | annotate comments | 118 of 118 tables, columns 0.999 / 0.995 |
| chatwoot | Rails `schema.rb` | annotate comments | 68 of 68 tables, columns 0.994 / 1 |

Old and new readers were run side by side on real repositories, and every
difference was checked against the source. Endpoints, 1.6.0 → 2.0.0:

| Repository | Endpoints |
|---|---|
| eShop | 31 → 53 |
| bitwarden/server | 750 → 810 |
| listmonk | 140 → 192 |
| portainer | 0 → 297 |
| ktor-samples | 0 → 76 |
| quarkus-quickstarts | 2 → 343 |
| spring-reactive-sample | 308 → 385 |
| kimai | 0 → 366 |
| symfony/demo | 0 → 20 |
| Discourse | 1,712 → 2,098 |
| peatio (Grape) | 1 → 156 |
| jekyll-admin (Sinatra) | 0 → 28 |

No endpoint the old ASP.NET reader listed is missing from the new output on
eShop, grpc-dotnet, jellyfin or bitwarden. Gateway configuration changed no
endpoint on nine repositories whose gateway files apply no guard. About 60
gateway routes were checked by hand against their source files, since no
independent truth exists for gateway guards.

## 1.6.0 — 2026-11-30

### Added

- **GraphQL and tRPC operations are documented.** They are listed in
  `api.md`, `snapshot.json` and `docgen diff` as method `QUERY`, `MUTATION`
  or `SUBSCRIPTION`. The path is the operation's name: `deleteUser`, or a tRPC
  path such as `viewer.bookings.get`. Guards are read where the code declares
  them. A removed mutation is `breaking`, and one that loses its guard is
  `security`.
  - **tRPC:** router trees across files, `mergeRouters`, procedures declared in
    their own file, guards from the procedure builder and `.use(...)`, and
    `.input(schema)`.
  - **GraphQL:**
    - schema files and `gql` literals, with directives as guards;
    - NestJS / type-graphql resolvers, with `@UseGuards` / `@Authorized`;
    - Strawberry and Graphene, with `permission_classes` and resolver
      decorators.
  - **Measured:**
    - cal.com: 177 of 177 reachable tRPC procedures.
    - netbox: 260 of 260 GraphQL query fields.

- **Semantic drift detection.** `docgen check` used to say only which files
  would change. Every page carries the fingerprint of the whole evidence
  graph, so removing a guard from one endpoint marked all seven pages stale,
  `jobs.md` included, and nothing said what had happened. There are three
  parts to the fix:
  - **`docs/generated/snapshot.json`.** `sync` now writes the normalized model
    the pages are rendered from:
    - endpoints with their parameters, middleware and shape names;
    - page routes and their guards;
    - tables with columns, keys, defaults, indexes and relations;
    - configuration names with safe code defaults;
    - jobs, external packages, and gap counts.

    It has one entity per line, so the pull-request diff reads as a list. It
    has no line numbers, so moving code is not a change, and it never holds
    configuration values.
  - **`docgen check`** now lists the semantic changes when pages are stale,
    for example "DELETE /orders/:orderId lost `auth` and now has no guard or
    middleware". `--json` reports them under `semantic`.
  - **New `docgen diff`** compares the working tree with the snapshot committed
    at `--base <ref>` (default `HEAD`), or two snapshot files. Each change is
    classified as `breaking`, `security`, `additive` or `info` by fixed rules,
    and `--fail-on breaking,security` turns that into a CI gate.

  Static only: no model, no network, nothing in the repository executed.
- **Engineering documentation** in `docs/engineering/`: a measured baseline,
  architecture, a ranked roadmap, framework compatibility, test strategy,
  benchmarks and known limitations.

- **`docugen` is now also a command name**, alongside `docgen`. The unscoped
  npm name `docugen` belongs to an unrelated package, so `npx docugen` used to
  fetch and run that package even inside a project that had this one
  installed. Installed, both names now run this CLI. Without an install, use
  `npx @pavanyn/docugen`; the README explains why.

- **`--no-config-exec`** (or `DOCGEN_NO_CONFIG_EXEC=1`). A
  `docgen.config.{ts,js,…}` is imported as a module, so running docgen on a
  repository runs that file's code. With the switch set, docgen refuses such a
  file before evaluating it (`config-exec-refused`) and still reads
  `docgen.config.json`. Use it on repositories you do not trust. The default is
  unchanged, so existing typed configs keep working.

- **Accuracy suite** (`bench/`). `node bench/run.mjs` clones public
  repositories at pinned commits and compares docgen's `snapshot.json` with
  independent ground truth: syntax-tree walks for mealie, and immich's own
  generated OpenAPI spec. It reports precision and recall and fails below the
  recorded minimum. It never builds or runs the targets.

- **`docgen traffic <file>`.** Compares routes seen in an access log, a HAR
  export or a `METHOD /path` list with the routes the code declares. It
  reports routes traffic reached that no code declares (runtime-registered,
  gateway-served or stale) and declared routes the traffic never reached.
  `--fail-on-unknown` makes it a gate. Offline. Query strings are dropped, and
  identifier-, email- and token-like path segments are masked before printing.

### Fixed

- **Express routes registered from a table were skipped without a trace.**
  `routes.forEach((r) => router[r.method](r.path, ...r.middleware, r.handler))`
  and `for (const { method, path } of [...]) app[method](path, h)` are now
  read row by row when the table is a literal in the file, with each row's
  middleware and line. `app['get'](...)` is read like `app.get(...)`. A
  registration computed from anything else is reported as a
  `route-registered-dynamically` gap.

- **`docgen index` ran out of memory on reruns of large repositories.** On
  getsentry/sentry, a fresh index fit within a 3 GB heap, but any incremental
  rerun did not, even one with no changes. The partition planner materialized
  every (file, file) dependency pair: 46 s and about 3.8 GB to plan a
  2-partition rebuild. It now takes 0.38 s and about 63 MB. The cache check no
  longer parses the previous graph. A no-change rerun is a 10 s cache hit.

- **Express middleware applied with `use()` was not shown on routes.**
  `app.use(authenticate)`, `router.use(audit)` and
  `app.use('/admin', requireAuth, adminRouter)` are the usual ways an Express
  app protects routes, and every route protected that way showed no guard.
  Middleware now reaches the routes it runs before: in registration order, by
  path prefix, and through nested mounts. Request plumbing (body parsers,
  `cors`, `helmet`, `morgan`, `compression`, `cookie-parser`, static files) is
  not listed. A router built inline,
  `app.use('/admin', auth, express.Router().get(...))`, is now read too.

- **Laravel route files outside an application were skipped silently.** A
  repository requiring `laravel/framework` with `routes/*.php` but no
  `artisan` file now gets a `laravel-app-root-not-found` gap. Before, the
  routes page was simply empty.

- **Django access control was invisible.** `@login_required`,
  `@permission_required(...)`, `@staff_member_required`,
  `@user_passes_test(...)` and custom `*_required` decorators on function
  views, and `LoginRequiredMixin`-style bases or `@method_decorator(...)` on
  class views, are now shown as each endpoint's guards. On netbox, 37
  endpoints gained their mixin; on sentry, 21 gained `login_required`.
  `require_GET` and similar decorators limit verbs, not callers, and are not
  listed.
- **Express `router.route(path).get(...).put(...)` chains were dropped.**
  They are now read with their middleware, and `app.get(['/a', '/b'], h)` is
  served at each path. Django `path("v2/" "items/", view)` (adjacent
  literals) no longer loses the route.
- **FastAPI `api_route`**: on polar, 135 backoffice endpoints declared with
  `api_route(..., methods=["GET", "POST"])` are now documented.

- **FastAPI `api_route` and `add_api_route` were dropped without a trace.**
  Both are now read, with their `methods=` (GET when absent, as in FastAPI). A
  `methods=` that cannot be evaluated is reported as a gap. Adjacent string
  literals (`"/v1" "/health"`) now evaluate to one path instead of a gap.
- **The same commit could give two different evidence graphs.** Gaps that
  shared a message (two files reporting the same unresolved relation) kept
  the order extraction finished in. Gaps now sort by their source location
  too.

- **NestJS routes no longer look protected when the global guard lets them
  through.** A global guard that injects a `Reflector` decides per route from
  metadata. immich's `POST /api/auth/login` carries
  `@Authenticated({ public: true })`, yet showed only `AuthGuard (global)`.
  Decorators that call `SetMetadata` are now listed for each route as written,
  and such a guard is labelled `(global, reads route metadata)`.
- **Spring Security configuration is reported, not ignored.** Access rules in
  `HttpSecurity` / `SecurityFilterChain` are not interpreted, and endpoints they
  protected showed an empty guard column without explanation. A
  `spring-security-config-not-read` gap now points at the configuration.

### Changed

- **`api.md` lists middleware shared by every route once.** Rows then show
  `_shared_` followed by what differs, or `_shared only_`. On directus, the
  same names used to repeat on all 302 rows. `snapshot.json` keeps the full
  list for each endpoint.

- **Faster on large repositories.** The graph builder re-sorted a node's whole
  evidence list every time the node was added again, which is quadratic for
  packages imported by thousands of files. On getsentry/sentry, `extract` went
  from about 104 s to 88 s and `index --no-symbols` from 223 s to 149 s, with
  identical output.
- **Progress on a terminal.** Long runs report each phase and extractor
  ("endpoints: 1186 entries, 240 gaps, 41.2s") on stderr. Nothing changes in
  CI logs, with `--quiet`, or for `--json` consumers. Use `DOCGEN_PROGRESS=1`
  or `0` to force it on or off.

- **`docgen --help` is grouped.** The 31 commands are listed under four
  headings: Core (no model, no network, no cost), AI mode, Evidence graph and
  coding agents, and Advanced. `extract`, `sync`, `check` and `diff` come
  first. No command was removed or renamed.

- **A change rewrites only the pages it affects.** Every page's
  `evidence_fingerprint` used to be the hash of the whole evidence graph, so
  any change rewrote every generated page, and pull requests carried noise
  diffs in `jobs.md` and `schema.md` for a route change. The fingerprint is now
  the SHA-256 of the page's own content (with that line left out). It is still a
  content hash, never a commit hash.

### Upgrade note

The first `docgen check` after upgrading reports
`missing docs/generated/snapshot.json`, and every page as changed (its
fingerprint is now per page), and fails. Run `docgen sync` once and
commit the result. Until a snapshot is committed on the base branch,
`docgen diff --base <branch>` stops with `snapshot-missing-at-base` and says
so. It does not report an empty comparison.

## 1.5.3 — 2026-11-29

Found by running `docgen document` live on a FastAPI and an Express fixture
and checking every statement against the source. The Express fixture was
built with traps: `auth` only checks that an `Authorization` header exists,
and `validate(CreateOrderSchema)` is a no-op that calls `next()`. Nothing
untrue was published on either, and Claude Code and Codex both described the
FastAPI endpoints correctly. Two defects made the guide worse than the code
allowed.

### Fixed

- **The fact-check deleted true statements about validation.** Its wording
  rule for "access is not restricted" matched any "does not check/enforce/need
  …", so "`validate` does not check the request, so `POST /orders` input is
  not validated by it" was removed as "says POST /orders needs no
  authentication". That was the most useful sentence on the security page. The
  rule stays broad, because missing a real "needs no authentication" claim is
  the dangerous direction, and now makes one exception: a sentence whose object
  is plainly the request itself (request, body, payload, schema, argument,
  input) and that names no access word anywhere ("does not check the request
  body"). "Does not check the request for authentication" and every passive
  form ("Authentication is not required") are still caught; more than thirty
  such phrasings are pinned by tests. On the same fixture the checks removed 2 statements
  instead of 10, and the page now says that `auth` calls `next()` without
  examining the header's value and that `validate` performs no validation.
- **The overview was shown one router file.** It described one endpoint group
  and asked what the others were, which the extracted facts already list. It is
  now shown up to three, as the architecture page is. On the FastAPI fixture
  the overview now covers `/health`, the items endpoints with their mounted
  paths and `/users/me`, and its open questions are only about intent.
  Cached overview units are regenerated once.

## 1.5.2 — 2026-11-29

Found by running `bootstrap --limit 1` live against Claude Code, Codex CLI and
Cursor Agent on a small FastAPI fixture. Claude Code and Codex wrote accurate
cards; every claim and cited line matched the source. The Cursor Agent run
exposed the first two problems below, and the config file the test needed
exposed the third.

### Fixed

- **`bootstrap` and `document` no longer exit 0 when nothing worked.** If every
  surface (or unit) the run attempted failed, for example because the backend
  was signed out, out of quota or untrusted, the failures were listed and the
  command still exited 0, so a CI job passed with no documentation. It now
  exits 1 (`inference-failed`) after listing the failures and keeping whatever
  was already stored. Some failing and some succeeding still exits 0.
- **Cursor Agent's workspace-trust refusal now says what to do.** In a
  directory Cursor has not trusted, `cursor-agent -p` stops at "Workspace Trust
  Required", and docugen reported only the start of that message. The failure
  now says to run `agent` once in the repository and trust it. docgen still
  never passes `--trust`, because that lets Cursor Agent execute code in the
  repository.
- **A byte-order mark no longer breaks `docgen.config.json`.** Windows
  PowerShell 5.1 and some editors write one, and the file was rejected as
  invalid JSON.

## 1.5.1 — 2026-11-29

### Fixed

- **AI mode no longer turns one example into a rule** (prompt packs v4).
  An independent review of mealie's cross-cutting guide pages found
  statements such as "Handlers are methods on controller classes", true of
  one controller only, and branches summarised with a loose "otherwise".
  The writing prompts forbid both, and the checker rejects them. On the
  regenerated architecture, overview and security pages, 55 of 57 statements
  were judged supported, up from 33 of 36 across the cross-cutting pages.
  Cached cards and guide units are regenerated once.

## 1.5.0 — 2026-11-29

Found by running the published 1.4.1 on large codebases and checking it
against ground truth that docugen did not produce: immich's OpenAPI spec,
generated from its running server; mealie's syntax tree, read by a separate
program; and an independent reviewer reading AI statements against the code.

### Changed

- **`bootstrap` verifies every feature card statement** with the same second
  pass `document` uses: unconfirmed statements are removed, and a card whose
  check cannot run is not published. This doubles bootstrap's model calls;
  `bootstrap --no-verify` skips it. On a full mealie bootstrap the check
  removed 92 of 352 statements, and an independent review of 40 published
  statements found all 40 supported, up from 35 of 40 without it.
- **Prompt packs v3** (`feature-card.v3`, `doc-unit.v3`, `doc-verify.v3`):
  endpoints are named by their full mounted path (88 of 179 mentions used the
  router file's relative path before; 0 of 217 after); literals are quoted,
  not paraphrased; wire formats the code shown does not decide are not
  described; partial lists are not presented as complete. Cached cards and
  guide units are regenerated once.
- **NestJS global guards** (`APP_GUARD` providers, `useGlobalGuards`) appear
  on every route of their application as `<Guard> (global)`.
- New gap kinds: `nest-global-prefix-unresolved`,
  `nest-global-prefix-exclude-unresolved`, `sql-migration-template-interpolated`,
  `deps-component-files-not-read`.

### Fixed

**NestJS** (immich: 249 → 291 of 291 spec operations, 0 gaps)

- `app.setGlobalPrefix('api', { exclude })` was never read, so every
  endpoint of a Nest app with a global prefix lacked its first segment.
- `@Controller(RouteKey.Asset)` and other enum or constant prefixes are
  evaluated; the static evaluator reads enum members.
- Controllers are scoped to the root module that boots them, so a
  maintenance-mode application's routes no longer read as duplicates.
- tsconfig `paths` in a package's own tsconfig apply to that package.

**SQL and schema**

- Raw SQL in TypeScript and JavaScript migrations (Kysely `sql\`...\``,
  `sql.raw`) is read from the up step, with loops over literal arrays
  expanded. immich went from 0 tables to all 72.

**FastAPI, Express, Go, ASP.NET, Laravel**

- FastAPI: a parameter `Depends(get_current_user)` counts as a guard when the
  same callable guards something elsewhere; version-gated handler twins
  (polar's `@version`) no longer read as duplicates (24 → 0).
- Express: routers built by factory functions hang under their mount, and a
  terminal `use(path, handler)` is documented (directus: 7 false mount gaps
  → 0, `/graphql` found).
- Go: Gin and Echo `Any`, Fiber `All` and method-less `HandleFunc` routes are
  documented as `ALL` instead of only a gap (photoprism +9 endpoints).
- ASP.NET: routes registered in different branches of one if/else chain are
  not duplicates.
- Laravel: routes in a `foreach` over a literal array are expanded (koel +102
  endpoints).
- Module graph: imports of `.vue`, `.svelte` and `.astro` components are no
  longer counted as unresolved imports.

## 1.4.1 — 2026-11-29

Found by testing the published 1.4.0 on mealie-recipes/mealie, a FastAPI and
SQLAlchemy application not used while fixing 1.4.0. Every count was checked
against an independent reading of mealie's syntax tree. 1.4.0 had found all
292 endpoints but put 37 at the wrong path without a gap, and showed no
guard on any of them. 1.4.1 matches on all 292 paths, all 292 guards, all
69 tables and all 488 model columns.

### Fixed

- **FastAPI prefixes built from expressions.** `prefix=user_prefix` (a module
  constant), `prefix=f"{base_prefix}/categories"`, and concatenations are
  evaluated, for router declarations, `include_router` and decorator paths.
  Only quoted literals were read; anything else was dropped without a gap. A
  prefix or path that still cannot be evaluated is now reported
  (`fastapi-prefix-unresolved`, `route-path-unresolved`), and the endpoints
  beneath it are marked as not fully resolved.
- **FastAPI routers included in the same file** were also listed at the
  origin, a phantom copy of each endpoint, when the including router's mount
  was not yet known.
- **FastAPI guards.** `dependencies=[...]` on a router, on a router class's
  constructor (mealie's `UserAPIRouter` and `AdminAPIRouter`), on
  `include_router`, or on a route decorator, and `Security(...)` parameters,
  are recorded as the endpoint's middleware and inherited down the include
  chain, as FastAPI applies them. No FastAPI guard was read before: on polar,
  67 admin-only endpoints showed none. A parameter `Depends(...)` is not taken
  for a guard, since database sessions are declared the same way.
- **Alembic revision files** are no longer read as models. Their frozen
  stand-in classes listed 33 extra copies of mealie's tables, sometimes ahead
  of the real model.
- **Next.js route handlers** are read only in workspaces whose package.json
  declares `next` (or that have none). A Nuxt client file named `route.ts`
  was reported as a Next.js handler.

## 1.4.0 — 2026-11-29

Found by running 1.3.2 on eleven large public repositories, one or more per
supported stack, and checking every count against the source: getsentry/sentry
(23k files), mastodon/mastodon, calcom/cal.com (113 workspaces),
netbox-community/netbox, polarsource/polar, bitwarden/server,
photoprism/photoprism, koel/koel, dubinc/dub, directus/directus and
macrozheng/mall. [Supported stacks](docs/supported-stacks.md#measured-on-large-repositories)
has the before and after numbers.

### Changed

- **Output contract.** Endpoints may now have the method `SEARCH`, and carry
  `requestConstrained: true` when a request condition gates them. Schema
  entries may have kind `view` from Prisma. Each ASP.NET project using
  `Microsoft.NET.Sdk.Web` is its own workspace. Consumers that enumerate
  methods, entry kinds or workspaces should expect these values.
- **New gap kinds:** `drf-custom-router`, `efcore-entity-no-columns`,
  `go-route-path-helper`, `go-route-method-unresolved`,
  `go-route-method-unlisted`, `laravel-migration-conditional`,
  `laravel-migration-column-unknown`, `route-handler-reexport-unresolved`,
  `route-path-unresolved` and `vercel-functions-unconfirmed`.

### Fixed

- **`npx @pavanyn/docugen` did nothing on Linux and macOS.** npm installs the
  binary as a symlink; the CLI compared that link with its own real path,
  decided it was being imported rather than run, and exited 0 without output.
  It now compares real paths, and CI asserts the packed binary prints its
  version instead of only checking the exit code. Running `dist/cli.js`
  directly, as from a clone, was not affected.

**Python, Django and FastAPI**

- **Imports wrapped in parentheses.** `from x import (` followed by one name
  per line, the layout Black and Ruff produce, bound no names. On Sentry the
  endpoints recorded as `ALL` fell from 540 to 226. Most of the rest are
  catch-all and function views that really do accept every method.
- **Class headers that span lines** are read. Polar's `orders`, `products`,
  `checkouts`, `checkout_links` and `oauth2_authorization_codes` tables were
  missing.
- **Names re-exported by a package.** A view or base class imported from a
  package whose `__init__.py` only re-exports it is followed to its module.
- **DRF router subclasses.** `NetBoxRouter(DefaultRouter)` is expanded like
  DRF's own router, and a urlconf that only assigns `router.urls` is read even
  when it never names Django. netbox endpoints went from 104 to 945.
- **Classes listed as tables by name alone.** A base named like `BaseTable` was
  taken for a SQLAlchemy declarative base, and a base was matched to any class
  with its name. netbox listed 135 django-tables2 and GraphQL classes as tables.
  The `Base` convention now applies only to unresolved bases in files that
  mention SQLAlchemy, and an imported base resolves only through that import.
- **FastAPI routers from a custom class or factory** (`BackofficeRouter()`)
  are read, take their own `prefix=`, and are found in files that never import
  fastapi. Call-style registration `router.get("/x")(handler)` is recorded.

**JavaScript and TypeScript**

- **NestJS `@Controller({ path })`.** The options-object form, and arrays of
  paths, set the route prefix. Every cal.com v2 endpoint lost its `/v2/...`
  prefix and 42 were listed as `/`.
- **Next.js re-exported handlers.** `export * from`, `export { handler as GET }`,
  `export { POST } from` and `export const { POST } = serve(...)` are
  recognised. dub went from 256 to 304 handlers.
- **Vercel functions** are read only with Vercel evidence (`vercel.json`,
  `.vercel/`, a `vercel` or `@vercel/*` dependency). Any `api/` directory was
  taken for one: directus got 31 invented endpoints, and cal.com 58 from its
  app store.
- **Express:** `router.search()` is recorded, template-literal and constant
  paths are evaluated (a path that cannot be is reported as a gap), and test
  files are no longer read.
- **Prisma:** relations to models declared in another file of a multi-file
  schema (dub: 26 to 110 relations), `@default(now())` (was `now(`),
  `@@index(field)` without brackets, a trailing comment on an attribute line,
  and `view` blocks.

**Go**

- **Package router variables declared by type** (`var APIv1 *gin.RouterGroup`)
  and assigned elsewhere are followed, and string constants and one-argument
  path helpers resolve. On PhotoPrism 165 routes gained `/api/v1` and swagger
  operations matched went from 2 of 150 to 143.
- **Gin and Echo `Match`**, and verb-named functions on non-router packages.
- **GORM `-:migration`** fields are kept; they are only skipped by migrations.
  PhotoPrism relations went from 0 to 25.

**C# and SQL**

- **EF Core entities inheriting a same-named class**
  (`class Cipher : Core.Vault.Entities.Cipher`) were read as an inheritance
  cycle. bitwarden had 54 of 60 tables with no columns and 12 dropped without a
  gap; it now has 72 tables with 780 columns.
- **EF Core** `ToTable(nameof(X))`, and configuration made through a builder
  variable (`var e = builder.Entity<X>(); e.ToTable(...)`).
- **ASP.NET minimal APIs:** overloaded registrars are told apart by argument
  count, and expression-bodied helpers that return their group are followed
  (16 bitwarden route-group gaps to 0).
- **MySQL DDL:** backtick-quoted columns, `KEY` and `INDEX` lines, `CHARACTER
  SET` and `COMMENT` clauses. mall had 2 columns across 76 tables, and now has
  669.

**Ruby and PHP**

- **Laravel migrations:** only one branch of an `if`/`else` is applied, and
  `$table->rename()` renames the table. koel's `albums` and `artists` had
  lost their `id` columns.

**Everything else**

- **Duplicate-endpoint warnings** no longer fire for routes gated by a Rails
  `constraints:` or a NestJS API `version`.
- **AI mode** no longer sends a tool configuration such as
  `.storybook/main.ts` as the application entrypoint.
- **Symbol graph:** two declarations with the same qualified name (dub passes
  `{ onSuccess() {} }` to two hooks in one component) aborted `index`,
  `bootstrap` and `document`. Later ones now get a position-suffixed id.

## 1.3.2 — 2026-11-29

### Fixed

Found by running the published package on paperless-ngx, where 1.3.1 reported
113 endpoints with wrong paths and this release reports 202.

- **Django: patterns written inside `include([...])`.** A list of patterns
  given in place of a module name is now read as a group: every row inside it,
  and a router spread into it (`*router.urls`), takes the enclosing path as its
  prefix. Before, those routes lost the prefix (`/documents` instead of
  `/api/documents`) and the first row of each list was dropped.
- **Django REST Framework and Django models: bases with a type parameter.**
  `ModelViewSet[Tag]` and `Base[T]` are read as `ModelViewSet` and `Base`.
  Before, the base was reported as unknown and the standard routes or the
  inherited columns were missing.
- **Django: files with CRLF line endings.** A router added to `urlpatterns`
  is placed by the same offsets the row reader uses, so a Windows checkout no
  longer mounts it under a neighbouring prefix.
- A view target that spans several lines is kept on one line in its gap
  message, so it can no longer break a table row in `api.md`.

## 1.3.1 — 2026-11-28

### Changed

- The MIT licence names pavanyn as the copyright holder, in the repository and
  in the published package. The licence terms are unchanged.

## 1.3.0 — 2026-11-28

### Added

- **AI mode: `docgen document`.** Writes a guide under `docs/generated/guide/`:
  product overview, architecture, a description beside every endpoint, table,
  job and setting, step-by-step flows, security, local setup, and deployment.
  Every sentence is `inferred`, cites the lines it was written from, is
  compared with extracted facts, and is re-checked by a second model pass that
  must judge it supported. Intent the code cannot show becomes a question in
  the existing `ask` / `answer` queue. See `docs/ai-mode.md`.
- **Cost controls for AI mode.** The plan and an input-token estimate are
  printed before anything is sent; `--dry-run`, `--only`, `--limit` and
  `--no-verify` bound a run; an estimate above `document.confirmAboveTokens`
  needs `--yes`; unchanged units are reused; three backend failures in a row
  stop the run.
- **Staleness without a model.** Each guide unit records a hash of the files
  it was written from. `check` reports the page and `sync` marks that part of
  it when the code moves on.
- **`docs/generated/tech-stack.md`**, written by `extract` with no model:
  languages and declared runtime versions, frameworks and libraries with the
  version each manifest declares, data stores, build and test tooling,
  containers, CI and infrastructure. Every row links to the line it was read
  from. Credentials embedded in dependency URLs are masked.
- **`docgen audit-docs`.** Checks hand-written documentation against the code
  and writes a review page. `--no-model` runs repository checks only. Exact
  checks are `verified`, search-based ones are `unknown`, model findings are
  `inferred` and gated on a real quote and a specific extracted fact.
- New `document` configuration section.
- **Schema reconciliation.** A table declared both in an ORM schema and in SQL
  migrations is listed once when the two agree on its columns. When they
  differ, both are kept and a `schema-migration-mismatch` finding names the
  columns that exist on one side only. Previously every such table appeared
  twice with an identical "may have drifted" warning.

### Changed

- **Secret redaction is rebuilt in layers**, for `bootstrap`, `document` and
  `audit-docs`. Files that exist to hold credentials are never read. Settings
  files (YAML, JSON, properties, Terraform, XML, Dockerfiles, Compose, CI) are
  default-deny: a value is kept only when it is harmless by shape. Source code
  and prose mask literals governed by a credential, headers, command flags,
  connection strings and generated-looking tokens. Every pattern is linear in
  input length.
- An environment variable default is printed on the config page only when it
  is plainly harmless by shape; `DB_PASS`, connection strings and long numbers
  are no longer printed.
- `bootstrap` is no longer the only command that calls a model; the README and
  command reference say which commands do.
- A failed model CLI call reports what the CLI printed, not only
  "Command failed".

### Fixed

- SQL migrations: `ALTER TABLE` with several actions in one statement
  (`ADD COLUMN a, ADD COLUMN b`), `ADD` without `COLUMN`, `IF NOT EXISTS`,
  column and table renames are all applied. Only the first action was read.

## 1.2.0 — 2026-11-28

### Added

- Fastify, Koa and Hono endpoints, read from the TypeScript syntax tree: plugin
  and sub-router prefixes across files, hooks and middleware, and
  `@fastify/autoload` folder prefixes.
- Drizzle tables and relations, Knex migrations folded in filename order, and
  MikroORM entities.
- Ruby on Rails: `config/routes.rb` (resources, nesting, namespaces, scopes),
  `before_action` chains, `db/schema.rb`, ActiveJob / Sidekiq and `whenever`.
- Laravel: route files (groups, prefixes, middleware, resources), migrations
  folded into a final schema, queued jobs and the scheduler.
- ASP.NET Core: attribute-routed controllers, minimal APIs including route
  groups passed between files, `[Authorize]` / `RequireAuthorization()`,
  EF Core entities, hosted services and Hangfire.

- Flask endpoints: `@app.route` / `@bp.route` and the verb shortcuts, blueprint
  prefixes resolved through `register_blueprint` in an application factory, and
  stacked decorators such as `login_required` recorded as middleware.
- Django REST Framework: router registrations are resolved to the actions the
  ViewSet provably supports, including `@action` routes; generic views report
  their real verbs; `permission_classes` are recorded as middleware.
- Spring Boot: MVC controller mappings (class and method level, constants,
  security annotations, `@RequestBody` types) and JPA entities, including
  `@MappedSuperclass` inheritance.
- Go: Gin, Echo, Fiber, chi and `net/http` routes, following route groups passed
  between packages, with `Use(...)` middleware; GORM structs as schema.
- SQLModel tables, Flask-SQLAlchemy models, SQLAlchemy 2.0 `Mapped[...]`
  declarations with module-prefixed calls, and SQLAlchemy Core `Table(...)`
  definitions.
- Background jobs for Celery (tasks and beat schedules), RQ, APScheduler, and
  Spring `@Scheduled` methods and Kafka / RabbitMQ / JMS / SQS listeners.
- NestJS middleware bound in a module with `consumer.apply(...).forRoutes(...)`
  is attached to the endpoints it covers.
- About twenty more frameworks are recognised and named as unreadable instead
  of producing silent empty pages (Koa, Hono, tRPC, GraphQL, TanStack Router,
  Vue Router, Angular, SvelteKit, Remix, Rust and .NET web frameworks, and others).
- Test sources are skipped by the Python, Java, Kotlin and Go readers, so stub
  applications and entities declared in tests are not documented.
- `docs/supported-stacks.md`: the full coverage matrix, each reader's limits,
  and measured results on eighteen public repositories.

### Changed

- `zod` is upgraded to 4.x to pick up the fix for memory exhaustion on
  oversized constrained collections. Generated output is unchanged.

- Licensed the repository and npm package under MIT, replacing the TatvaOps-only
  internal-use restriction. Added a root license and aligned package metadata.

### Fixed

- Dependency names are matched the way package indexes treat them: without
  regard to case, and with `-`, `_` and `.` equivalent for Python. A repository
  pinning `Flask==3.0.0` was reported as using no web framework.
- Django models that inherit from an abstract base in another file are now
  documented, with the inherited columns. Previously every such model was
  dropped, which on a typical project is all of them.
- Example `path(...)` lines inside a Python docstring are no longer read as
  routes.
- `bootstrap` keeps the first ten questions when a model returns more, instead
  of discarding the whole card; the prompt now states the limits.
- A technology proven by both a manifest and a config file is listed once.
- A dependency name only proves a technology in its own ecosystem, and only
  dependency tables of `pyproject.toml` and `Cargo.toml` are read. An npm
  package named `flask`, or a Cargo feature named `flask`, no longer reports
  the Python framework. Spring Boot is detected from Gradle builds.
- SQLAlchemy columns take an explicit `Column('name', ...)` name; a subclass
  sharing its parent's table is no longer listed as a table of its own.
- Django managers, `TextChoices` classes and many-to-many fields are no longer
  listed as columns; an optional trailing `/?` in a regex route is not printed
  as part of the URL.
- Paired SQL migrations no longer empty the schema: rollback files
  (`.down.sql`, `.undo.sql`, `down/`) are ignored instead of replayed.
- A `new Schema(...)` from a library other than Mongoose is no longer listed
  as a collection, and MikroORM entities are no longer double-listed as TypeORM.
- Human answer and requirement stores reject malformed fields and duplicate
  identities instead of silently discarding entries. Missing legacy metadata
  retains its existing defaults; explicitly invalid values fail with the file
  and field to correct.
- Answer and requirement updates publish atomically and preserve the original
  `.yml` or `.yaml` destination rather than creating competing records.
- Requirement IDs are reserved in immutable records under
  `docs/.requirements/.ids/`, preventing reuse after deletion or reclassification.
  Existing IDs are reserved before an explicit triage update replaces them.
- The static-to-inference import boundary uses the TypeScript parser to detect
  multiline imports, re-exports, import types, and dynamic imports while ignoring
  import-like text in comments and strings.

## 1.1.1 — 2026-09-30

### Fixed

- React Router child and index paths strip parent wildcard suffixes; legitimate
  index routes no longer produce duplicate-path warnings.
- Sitemap node IDs remain unique when route paths sanitize to the same name,
  and self-referencing edges are omitted.
- Standalone Vercel functions under repository and workspace api directories
  appear as source-linked endpoints, including dynamic and catch-all paths.
- Gitignore re-inclusion rules are applied in order, and environment example,
  template, and defaults files contribute configuration declarations.
- React evidence excerpts expand to enclosing component handlers and JSX
  within configured source limits.

## 1.1.0 — 2026-09-30

### Added

- Screenshot walkthroughs from existing PNG, JPEG, or WebP images and authored
  step notes, with generated guides linked from the documentation index.
- Optional Playwright browser capture for declarative navigation, click, fill,
  and wait flows, including password and configured sensitive-field masking.
- Explicit walkthrough review receipts bound to step content and image hashes;
  updates reset review, and documentation checks detect missing or changed assets.
- Browser capture smoke testing in CI alongside the existing platform matrix.

### Fixed

- Walkthrough publication checks output collisions before writing records or
  starting a browser, writes images atomically, and supports explicit asset repair.
- Stored page URLs omit credentials, query parameters, and fragments.

## 1.0.5 — 2026-09-30

### Fixed

- SQL statements now cite their first source token after comments and whitespace.
- TypeScript and Python nested calls respect lexical body scope, parameter and
  annotation evaluation, and method receiver dispatch. Ambiguous exports and
  missing declaration names no longer create unsupported call targets.
- Django view decorators are attached through Python syntax, preserving multiline
  arguments and quoted keywords without crossing other function definitions.
- Queue workers declared on the same source line receive unique deterministic IDs.
- Status and synchronization now use matching evidence for governed features.
- Record validation reports every invalid field, and AST evidence coordinates
  retain concrete line and column information through extraction.
- Failed legacy-plan publication now waits for sibling writes to finish before
  returning an error, preventing file mutations during caller recovery.
- Governance pages now carry the generated ownership marker, allowing later
  synchronization and answer triage to update them safely.
- Added end-to-end CLI workflows, MCP tool execution and validation cases, and
  developer-question tests. Branch coverage now passes the configured gate.
- Generated output now validates its directory and rejects symlink traversal,
  preserves unmarked documents, and refuses human-file collisions before writing.
- Sessions retain a graph baseline for their Git comparison revision so repeated
  indexing cannot erase deleted-feature impact, handoffs, or plan-policy failures.
- Critical behavior cards require attributed human confirmation, with an explicit
  `behavior-confirmation` answer supported for cards that raise no questions.
- Synchronization excludes cards for removed surfaces. Bounded bootstrap retains
  unselected live cards and prevents failed regeneration from reviving old cards.
- Agent and MCP adapters use a pinned npx invocation without a local dependency;
  CI correctly distinguishes fetched packages from installed dependencies.
- Pre-push checks use a Git comparison base and skip remote-ref deletions.
- Unknown extractor keys are rejected, and the CLI drift test uses an isolated
  repository instead of an outdated, working-directory-dependent expectation.

## 1.0.4 — 2026-08-24

Next.js monorepo and Python correctness patch.

### Fixed

- Next.js API handlers are now found in every workspace, not only at the repo
  root. `apps/web/app/api/**` and `apps/web/pages/api/**` previously yielded no
  endpoints at all from a root run, and the skip then stated outright that no
  Next.js API handler existed — while route detection, which has always been
  workspace aware, documented the screens of the very same application.
- Next.js middleware is read per workspace. A monorepo's
  `apps/web/src/middleware.ts` was invisible from the repo root, so every screen
  in that app was reported as having no detectable guard mechanism. The
  `no-guard-mechanism-detected` gap now names the workspaces that actually lack
  middleware.
- The endpoints extractor discovers workspaces itself when its caller does not
  supply them, instead of silently falling back to the repo root alone.
- Django models with no explicit `db_table` are named by Django's documented
  default, `<app_label>_<modelname>`, rather than by the class name. A model
  named `Tag` in `blog/` is `blog_tag`, which is what the database holds; the
  derivation is reported as a `django-table-name-derived` gap. An `app_label`
  declared in `Meta` is honoured, and abstract and proxy models no longer
  produce a table at all — their fields are reported as inherited but
  unresolved rather than dropped without a word.
- Django models that declare no primary key now record the implicit `id` column
  Django adds, with a gap noting that its concrete type follows the project's
  `DEFAULT_AUTO_FIELD`. Tables previously rendered with no key whatsoever.
- SQLAlchemy `relationship()` cardinality is resolved from whichever side holds
  the foreign key, across files, instead of being recorded as `one-to-many` in
  every case — which labelled the child side of an ordinary parent/child pair
  backwards. `secondary=` and `uselist=False` are read directly, and a
  relationship neither side proves omits the cardinality rather than guessing.
- The `urlconf-include-unresolved` gap quotes the source verbatim instead of
  wrapping it a second time and reporting `include(include("blog.urls"))`.
- Celery, RQ, APScheduler, Dramatiq, and Django REST Framework are recognised
  and reported as coverage gaps. The jobs extractor reads JavaScript queue
  libraries only, so a Celery repo produced an empty Background jobs page with
  nothing anywhere saying why; DRF ViewSet routes are likewise absent from a
  Django endpoint list that otherwise looks complete.

### Compatibility

- Single-workspace repositories are unaffected: Next.js directory resolution
  falls back to the repository root exactly as before, and the endpoints
  extractor discovers the same single workspace the pipeline supplied.
- Django and SQLAlchemy repositories will see a one-time drift in
  `docs/generated/schema.md`, because the corrected table names, implicit
  primary keys, and relation cardinalities change the entries themselves.
  `docgen check` reports it; run `docgen sync` and commit the result.
- Next.js monorepositories will see API endpoints appear that were previously
  missing entirely, and guarded screens where the guard was never detected.
- New gap kinds (`django-table-name-derived`, `django-implicit-primary-key`,
  `python-abstract-model-not-expanded`) and the new `api-framework` and
  `job-runner` categories are additive.

## 1.0.3 — 2026-08-13

Targeted Express, OpenAPI, and secret-classification patch.

### Fixed

- Added deterministic application ownership for Express instances held on
  typed class properties, constructor assignments, property initializers, and
  statically provable aliases; direct class-property endpoints and imported
  router mounts now participate in the existing runtime-scoped analysis.
- Added conservative static evaluation for mount-prefix literals, constants,
  concatenation, templates, local literal objects, and provable imported
  defaults. Partial prefixes retain stable placeholders and produce structured
  `mount-prefix-unresolved` findings without orphaning the router.
- Associated inline OpenAPI/Swagger operations with router mount graphs and
  runtime applications, including multiple mounts/applications, while leaving
  genuinely ambiguous documents unannotated and deduplicating scope warnings
  per source document.
- Added a rendered and JSON OpenAPI comparison summary separating compared
  operations, both mismatch directions, skipped operations, and distinct
  ambiguous documents.
- Replaced broad secret-name substring matching with boundary-aware credential
  tokens, suppressing generic service-key defaults while no longer treating
  benign authentication URLs, certificate paths, or salt-round settings as
  secrets solely because of those words.

### Compatibility

- Conventional single-variable Express applications and their existing IDs
  remain unchanged. New class application identities, partial-prefix paths,
  OpenAPI source metadata, and summary fields are additive.
- v1.0.2 workspace scoping, schema anchors, Git diagnostics, write reporting,
  source links, dry-run behavior, and known credential-literal suppression are
  preserved.

## 1.0.2 — 2026-08-12

Patch-release hardening for multi-service repositories and generated-output
security.

### Fixed

- Suppressed secret-like and credential-shaped source defaults before they can
  enter extraction results, the evidence graph, JSON, or generated pages.
- Scoped endpoint identity and duplicate detection by workspace and runtime
  application, including Express router mount propagation and conservative
  handling of unmounted routers.
- Scoped OpenAPI cross-checks, schema identity/findings, and environment
  declarations to their owning workspaces.
- Added deterministic explicit schema anchors that remain unique across repeated
  names and case-colliding headings.
- Included created or modified `.gitattributes` files in JSON and human-readable
  write reports without reporting an already-correct file.
- Replaced the generic missing-Git warning with structured diagnostics for
  non-repositories, empty repositories, missing Git, timeouts, dubious
  ownership, permissions, and invalid HEAD state.

### Compatibility

- Single-workspace entry IDs and compact tables remain unchanged where no
  ownership collision requires a discriminator. New workspace/application
  fields are additive.

## 1.0.1 — 2026-08-12

First production release of the local-first documentation-governance CLI.

Version 1.0.0 was validated and tagged but did not reach npm because the new
package namespace had not yet been authenticated. Version 1.0.1 preserves that
tag, corrects the release bootstrap and cross-platform CI gates, and is the
first publishable v1 artifact.

### Included

- Public npm distribution under the personal scope `@pavanyn/docugen`.
- Deterministic structural documentation generated from an evidence graph.
- TypeScript/JavaScript and Python symbol indexing with incremental graph caches.
- Feature, plan, requirement, test, change-impact, and tester-handoff traceability.
- Graph-grounded optional model inference with exact source-citation enforcement.
- Legacy-document inventory, reviewed migration manifests, and safe archival workflow.
- Codex, Claude Code, Cursor, generic skill, MCP, Git-hook, and CI integrations.
- Governance policies, privacy controls, secret redaction, SBOMs, migrations,
  atomic writes, recovery tests, and cross-platform release automation.

### Validation

- Approved self, frontend, and backend pilot reports under `docs/pilots/`.
- 805 automated tests plus typecheck, build, deterministic drift, package,
  migration, recovery, and multi-platform CI gates.
- Source tests on Node 22 and 24 across Windows, Linux, and macOS, plus a packed
  CLI runtime test on the declared minimum Node 20.11 version.

### Known conservative gaps

- Next.js handlers that only re-export HTTP methods are reported as unknown.
- Drizzle schemas are detected but not structurally extracted.
- Node.js runtime detection requires explicit evidence; it is not inferred from
  JavaScript tooling alone.

## 1.0.0 — 2026-08-12 (unpublished)

Validated release candidate. Its immutable tag records the initial npm
publication attempt; no package or GitHub Release was created from it.
