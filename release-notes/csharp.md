# C# / ASP.NET Core endpoints: syntax-tree reader (branch `v2/csharp`)

The ASP.NET Core endpoint reader (`src/extract/endpoints/aspnet*.ts`) now reads
C# syntax trees (tree-sitter `c_sharp`) instead of regular expressions. Every
entry it emits is `extractionMethod: 'ast'`, `certainty: 'high'`.

## Proposed CHANGELOG entries (2.0.0)

### Changed

- **ASP.NET Core endpoints are read from C# syntax trees.** Rows are no longer
  marked `~heuristic`. Controllers, minimal APIs, route groups, registrar
  methods across files, constants, `nameof`, base classes across files and
  `#if` regions are read from the parse tree. A file that does not parse
  completely gives a `source-syntax-error` gap.
- **Authorization labels show what a policy requires.** A policy registered
  with `AddAuthorization(o => o.AddPolicy(...))` or
  `AddAuthorizationBuilder().AddPolicy(...)` is resolved and its requirements
  are appended to the label as written:
  `Authorize(Policy = "admin") [RequireRole Admin]`.
- **Response and request shapes are read in more places.** Nested generics
  (`ActionResult<QueryResult<BaseItemDto>>`), `Results<Ok<T>, NotFound>`
  (also as an explicit lambda return type), `TypedResults.Ok(new T())`,
  `ProducesResponseType(typeof(T), ...)`, `.Produces<T>()` / `.Accepts<T>()`,
  minimal-API method-group handlers, and the implicit body of a POST, PUT or
  PATCH handler (a parameter that is not a route value, a registered service or
  a framework type).

### Added

- **Conventional MVC routes.** `MapControllerRoute`, `MapAreaControllerRoute`,
  `MapDefaultControllerRoute`, `UseMvcWithDefaultRoute` and `MapRoute` patterns
  are expanded for controllers without attribute routes, `[Area]` included:
  `ALL /Users/Index/{id?}`, `POST /Users/Edit/{id?}`.
- **SignalR hubs.** `MapHub<ChatHub>("/hubs/chat")` gives a `WS` row (protocol
  `signalr`) and one `EVENT` row per public hub method at `/hubs/chat#Method`
  (`[HubMethodName]` renames it; lifecycle overrides are skipped). Methods
  inherited from in-repo base hubs are included; `[Authorize]` on the hub or the
  method becomes middleware.
- **gRPC services.** `MapGrpcService<GreeterService>()` gives one `RPC` row per
  override of the generated `Greeter.GreeterBase`, at
  `/<package>.<Service>/<Method>`, with `streaming` (`client`, `server`,
  `bidi`) and protobuf request / response shapes. The package comes from the
  `.proto` file that declares the service.
- **`specExcluded`** for `[ApiExplorerSettings(IgnoreApi = true)]` (class or
  action) and `.ExcludeFromDescription()` (endpoint or group).
- **Fallback policy and controller-wide conventions as labels.**
  `FallbackPolicy` (when the project uses authorization) labels every endpoint
  without its own authorization, `FallbackPolicy [RequireAuthenticatedUser]`;
  `app.MapControllers().RequireAuthorization()` labels every controller action.
- **API-versioned groups.** Routes on a group with `HasApiVersion(...)` (or an
  endpoint with `MapToApiVersion(...)`) are request-constrained, so v1 and v2 of
  the same path no longer raise a duplicate-endpoint gap.
- **Completeness audit.** A `MapGet` / `MapMethods` / `MapGroup` / `MapHub` /
  `MapGrpcService` call on a receiver that cannot be followed to an
  application or group gives `aspnet-route-receiver-unresolved`; a class that
  looks like a controller but is not read gives `aspnet-controller-not-read`;
  a hub or gRPC service no mapping reaches gives `aspnet-hub-unmapped` /
  `aspnet-grpc-service-unmapped`.

### Fixed

- A public method without a route attribute on an attribute-routed controller
  is served at the controller's route for every method; it is now listed as
  `ALL <prefix>` (bitwarden `BitPayController.GetIdsFromPosData` →
  `ALL /bitpay`).
- A registrar's returned builder is followed, so a convention after the call
  covers what the registrar returned (`webHooks.MapWebHooksApiV1().RequireAuthorization()`
  in dotnet/eShop now protects the four webhook endpoints).
- An application obtained from an in-repo factory method
  (`var app = BuildApp(config);` returning `WebApplication`) is followed.

## Proposed `docs/supported-stacks.md` changes

Line 16 (API endpoints row), replace
`**C#:** ASP.NET Core controllers and minimal APIs.` with:

> **C#:** ASP.NET Core controllers (attribute and conventional routes), minimal APIs, SignalR hubs and gRPC services.

Line 28-29, replace `and ASP.NET` + `` `[Authorize]` / `RequireAuthorization()`. `` with:

> and ASP.NET `[Authorize]` / `RequireAuthorization()` (with the requirements of
> the named policy appended, and the fallback policy where one is set).

"How each language is read", replace the ASP.NET bullet with:

> - **ASP.NET:** read from C# syntax trees. Carter modules, FastEndpoints,
>   code-first gRPC (services without a generated `<Service>Base`), and
>   framework-provided endpoints (`MapIdentityApi`, health checks, gRPC
>   reflection and health services, fallbacks) are gaps. A gRPC service whose
>   `.proto` is not in the repository, or is declared in several with
>   different packages, is listed without its package, with a gap. EF Core
>   owned types, table-per-hierarchy subclasses and many-to-many join tables
>   are not listed.

Accuracy table (line 126), replace the dotnet/eShop row with:

> | dotnet/eShop | ASP.NET Core minimal APIs, gRPC, conventional MVC, EF Core | 53 (Catalog.API: 16 of 16 against its committed OpenAPI documents) | 10 tables |

Large-repository table (line 143), the bitwarden/server row's endpoint column
becomes `748 → 810` (see the differential below; the old reader gives 750 at
the commit measured here).

## Proposed `docs/engineering/KNOWN-LIMITATIONS.md` changes

Line 18 ("Heuristic readers for ..."): remove `and C#` from the list (the
ASP.NET endpoint reader is a parser now; C# schema and jobs readers still use
the text helpers, so if those are not converted in 2.0 keep C# in that row and
say "C# (schema and jobs)").

Line 22 ("gRPC, WebSocket and SignalR APIs are not read"): replace the start
with:

> **gRPC services are read for ASP.NET Core only, and SignalR hubs are read.**
> Other gRPC servers, plain WebSocket APIs, and code-first gRPC are not read.

and add a row:

> | **ASP.NET gRPC packages come from a small `.proto` scan.** The scan reads `package` and `service` declarations only; a service declared in several `.proto` files with different packages is not disambiguated by `option csharp_namespace` or `using` directives. | Yes: such RPCs are listed as `/<Service>/<Method>` with an `aspnet-grpc-package-unknown` gap. |

## Benchmark (ground truth)

New `bench/manifest.json` entry **eshop** (dotnet/eShop @
`f75cb1d7f56b6a65dbe0eb578a3e8317a542d6bd`), check `openapi-operations`.

- Truth: the union of `src/Catalog.API/Catalog.API.json` and
  `src/Catalog.API/Catalog.API_v2.json`. Catalog.API's build writes these with
  Microsoft.Extensions.ApiDescription.Server (`OpenApiDocumentsDirectory` in
  `Catalog.API.csproj`), one per served API version. They are read by the new
  `bench/truth/openapi_union.py` (`python3 -I`, JSON only).
- Measured on Catalog.API endpoints (`endpointFiles: src/Catalog.API/`):
  truth 16, extracted 16, matched 16. **Precision 1, recall 1** (the old
  reader also scores 1 / 1 here). Minimum recorded at 1 / 1. 9.1 s.
- `bench/run.mjs` fix: `normalisePath` replaced `:param` before `{param}`, so
  an ASP.NET constraint `{id:int}` became `{}}` and never matched the spec's
  `{id}`. It now replaces braces first; Express `:id` paths normalise as before.

## Differential (old regex reader → new syntax-tree reader)

Runs: `docgen extract --only endpoints` with `--max-old-space-size=3072`, on
this laptop under load from other sessions (timings vary ±3 s run to run).

| Repository | Endpoints | Wall time | Gaps (by kind) |
|---|---|---|---|
| dotnet/eShop @ f75cb1d | 31 → 53 | 6.7 s → 4.6-7.1 s | conventional-routes-not-extracted 6 → 0, grpc-not-extracted 1 → 0, convention-target-unresolved 1 → 0, duplicate-endpoint 1 → 0, source-syntax-error 0 → 1 |
| grpc/grpc-dotnet | 5 → 118 | 6.5 s → 6.1-8.6 s | grpc-not-extracted 60 → 0, route-group-unresolved 1 → 0; new: grpc-service-unresolved 3, grpc-package-unknown 2, grpc-service-unmapped 2, framework-endpoints-not-listed 3, duplicate-endpoint 1, source-syntax-error 5 |
| jellyfin/jellyfin | 428 → 428 | 8.7 s → 9-14 s | none before or after |
| bitwarden/server | 750 → 810 | 18.6 s → 18.0-22.6 s | conventional-routes-not-extracted 16 → 0, hub-not-extracted 2 → 0 |

No endpoint the old reader listed is missing from the new output on any of
the four repositories. Every entry changes `certainty` (`low` → `high`).

### dotnet/eShop (31 → 53)

- **+19 conventional routes** in Identity.API (`ALL /Home/Index/{id?}`,
  `GET|POST /Account/Login/{id?}`, ...): `src/Identity.API/Program.cs:55`
  `app.MapDefaultControllerRoute();` and the Quickstart controllers have no
  route attributes. The old reader gave 6 `conventional-routes-not-extracted`
  gaps instead. `ALL /Consent/CreateScopeViewModel/{id?}` and
  `ALL /Device/CreateScopeViewModel/{id?}` are real: the methods are public
  (`ConsentController.cs:217`, `DeviceController.cs:191`) and not
  `[NonAction]`, so MVC exposes them.
- **+3 RPCs** `/BasketApi.Basket/{GetBasket,UpdateBasket,DeleteBasket}`:
  `src/Basket.API/Program.cs:12` `app.MapGrpcService<BasketService>();`,
  package `BasketApi` from `Proto/basket.proto`. `GetBasket` carries
  `AllowAnonymous` from its attribute.
- **Guards:** the four `/api/webhooks` endpoints gain `RequireAuthorization`:
  `src/Webhooks.API/Program.cs:20-21`
  `webHooks.MapWebHooksApiV1().RequireAuthorization();` and
  `MapWebHooksApiV1` returns the `/api/webhooks` group it maps
  (`Apis/WebHooksApi.cs:9-11`). The old reader dropped the convention.
- **Shapes:** 14 response and 9 request shapes added (method-group handlers
  such as `GetAllItems` returning `Ok<PaginatedItems<CatalogItem>>`, bodies
  such as `CreateOrderRequest`). None changed or removed.
- **duplicate-endpoint 1 → 0:** `GET /api/catalog/items` is registered on the
  v1 and v2 groups (`Apis/CatalogApi.cs:18-19, 22, 27`, `HasApiVersion(1, 0)` /
  `HasApiVersion(2, 0)`); both are now `requestConstrained`.
- **source-syntax-error 0 → 1:** `src/ClientApp/MauiProgram.cs:48`, an `#if`
  inside a fluent call chain, which the grammar cannot parse. It is a MAUI
  client file with no endpoints.

### grpc/grpc-dotnet (5 → 118)

The old reader listed 5 HTTP endpoints and 60 `aspnet-grpc-not-extracted`
gaps. The new one lists 113 RPCs across the examples, test sites and perf apps
(for example `/greet.Greeter/SayHello` once per example project, each resolved
to its own project's `GreeterService`; `/count.Counter/Countdown` with
`streaming: server`). Remaining gaps, each checked against the source:

- `grpc-service-unresolved` 3: `examples/Coder` and `perf/.../GenericService.cs`
  are code-first (no generated base class); `examples/Definer/Server/Program.cs:28`
  maps a service without a type argument.
- `grpc-package-unknown` 2: `testassets/FunctionalTestsWebsite` has two
  `.proto` files declaring `service Counter` with packages `count` and
  `singleton_count`; the implementations are told apart only by `using`
  directives, which the scan does not read. Both are listed as
  `/Counter/IncrementCount`, which also gives the one `duplicate-endpoint`.
- `grpc-service-unmapped` 2: `examples/Definer/.../GreeterService.cs` (mapped
  without a type argument, above) and `testassets/InteropTestsNativeServer`
  (served by the native Grpc.Core server, not ASP.NET Core).
- `framework-endpoints-not-listed` 3: `MapGrpcReflectionService()` /
  `MapGrpcHealthChecksService()` call sites.
- `source-syntax-error` 5: `#if` inside expressions in client-library files
  (`GrpcCall.cs:1128`, `GrpcWebHandler.cs:168`, ...), none of which hold
  endpoints.

### jellyfin/jellyfin (428 → 428)

Same 428 endpoints; no gaps before or after. Field changes:

- 218 response shapes added, all from `undefined`. The old reader failed on
  nested generics, e.g. `Jellyfin.Api/Controllers/InstantMixController.cs:72`
  `public ActionResult<QueryResult<BaseItemDto>> GetInstantMixFromSong(` now
  gives `QueryResult<BaseItemDto>`.
- 19 request shapes corrected. 17 HLS / stream GET and HEAD endpoints lose the
  broken `string>` the old reader cut from `[FromQuery] Dictionary<string,
  string>? streamOptions` (`AudioController.cs:140`), which is a query
  parameter, not a body. `POST /Repositories` and
  `POST /ScheduledTasks/{taskId}/Triggers` now read `RepositoryInfo[]` /
  `TaskTriggerInfo[]` (the old reader dropped `[]`).
- 81 guards gain the resolved policy, e.g.
  `Authorize(Policy = Policies.RequiresElevation) [AddAuthenticationSchemes
  CustomAuthentication, RequireClaim ClaimTypes.Role Administrator]` from
  `Jellyfin.Server/Extensions/ApiServiceCollectionExtensions.cs:89-92`.

### bitwarden/server (750 → 810)

The brief's baseline is 748; the old reader gives 750 at the clone measured
here. Additions:

- **+57 conventional routes** in Admin, Identity, SSO and Secrets Manager
  (`ALL /Users/Index/{id?}`, `POST /Users/Edit/{id?}`, ...): every one of
  these projects calls `endpoints.MapDefaultControllerRoute();`
  (`src/Admin/Startup.cs:178`, `src/Identity/Startup.cs:243`,
  `bitwarden_license/src/Sso/Startup.cs:159`), and the controllers have no
  route attribute (`src/Admin/Controllers/UsersController.cs:22-23` is
  `[Authorize] public class UsersController : Controller`). Previously 16
  `conventional-routes-not-extracted` gaps. Actions without a verb attribute
  are `ALL`; `[HttpPost]` actions are `POST`.
  `ALL /AccessPolicies/LogAccessPolicyServiceAccountChanges/{id?}` is a public
  `async Task` method on a conventional controller, so MVC exposes it.
- **+2 SignalR connections** `WS /hub` and `WS /anonymous-hub`
  (`src/Notifications/Startup.cs:120, 125`, `MapHub<NotificationsHub>` /
  `MapHub<AnonymousNotificationsHub>`). No `EVENT` rows: the hubs only override
  `OnConnectedAsync` / `OnDisconnectedAsync` and declare static helpers.
  `/hub` carries `Authorize("Application") [...]` from the hub class.
  Previously 2 `hub-not-extracted` gaps.
- **+1 `ALL /bitpay`:** `src/Billing/Controllers/BitPayController.cs:22`
  `[Route("bitpay")]` and line 151
  `public (Guid? OrganizationId, Guid? UserId, Guid? ProviderId) GetIdsFromPosData(Invoice invoice)`:
  a public method without a route attribute on an attribute-routed controller
  inherits the controller route and answers every method. It is
  `specExcluded` (the class has `[ApiExplorerSettings(IgnoreApi = true)]`).
- **460 guards** gain the resolved policy requirement; the label as written is
  kept, e.g. `Authorize("Application") [RequireAuthenticatedUser, RequireClaim
  amr Application external, RequireClaim scope api]`. Labels that are not
  policies (`Authorize`, `RequireAuthorization(new AuthorizeAttribute<...>())`,
  endpoint filters) are unchanged.
- **327 response and 23 request shapes** added, all from `undefined` (none
  changed or removed), e.g. `POST /access-requests/{id:guid}/decision` →
  `AccessDecisionRequestModel`.
- No new gaps. The PAM endpoints declared inside `#if` blocks keep their
  mount prefix (a regression found and fixed during the work).

## Integrator notes

- **`analyseAspNetSources(files)` needs the grammar loaded first:** call
  `await loadAspNetGrammar()` (exported from `aspnet.ts`) once.
  `extractAspNetEndpoints` does this itself. The function stays synchronous.
  It also accepts `.proto` (gRPC packages) and `.csproj` (project boundaries,
  contents unused) keys; `extractAspNetEndpoints` globs both.
- **Files:** `aspnet-chains.ts` is deleted (its logic is in
  `aspnet-minimal.ts`). New files: `aspnet-ir.ts` (plain-data model),
  `aspnet-syntax.ts` (tree → model), `aspnet-values.ts` (constants, attribute
  arguments), `aspnet-model.ts` (repository-wide type resolution),
  `aspnet-auth.ts` (policies), `aspnet-shapes.ts`, `aspnet-handlers.ts`,
  `aspnet-conventional.ts`, `aspnet-mapped.ts`, `aspnet-signalr.ts`,
  `aspnet-grpc.ts`, `aspnet-minimal-output.ts`. `aspnet-routes.ts` is
  unchanged. All under 700 lines.
- **gRPC:** `aspnet-grpc.ts` is self-contained on purpose. Its `.proto` scan
  (`protoServices`, `protoPackage`) should be replaced by the full `.proto`
  reader when one lands; the service class, override and streaming logic can
  stay.
- **Old helpers:** the ASP.NET readers no longer import
  `csharp-constants.ts` or the text parsing in `csharp-source.ts`. They still
  import `CSHARP_IGNORE_GLOBS` from `csharp-source.ts` (test projects, `obj/`,
  `bin/`); move that constant before deleting the file. Both files are
  unchanged.
- **Minimal-API entries now set** `handler`, `responseShape`, `protocol`
  (`grpc` / `signalr`), `streaming`, `specExcluded` and `requestConstrained`
  where the code shows them. No shared type was changed.
- **The dispatcher (`index.ts`) is unchanged.**
- **New gap kinds:** `aspnet-route-receiver-unresolved`,
  `aspnet-controller-not-read`, `aspnet-hub-unmapped`,
  `aspnet-hub-base-unresolved`, `aspnet-grpc-service-unresolved`,
  `aspnet-grpc-service-unmapped`, `aspnet-grpc-package-unknown`,
  `aspnet-fallback-not-listed` (MapFallback, previously unreported),
  plus `source-syntax-error` from the shared layer. Retired:
  `aspnet-grpc-not-extracted` (now read), `aspnet-conventional-routes-not-extracted`
  is kept but only fires when no pattern is mapped or for `[ApiController]`
  controllers. `aspnet-hub-not-extracted` is kept for a hub that is missing or
  declared several times.
- **Memory:** during these runs the laptop's commit limit was nearly exhausted
  by other sessions (75 MB free at one point), and some docgen runs (and one
  `tsc`) died with V8 "Fatal process out of memory: Zone". Retrying succeeded.
  This is environmental; a `--liftoff-only` V8 flag was tried and removed
  because it did not prevent it.

## Existing tests changed (with justification)

All in `tests/aspnet-endpoints.test.ts`:

1. `beforeAll(() => loadAspNetGrammar())` added (both test files): the reader
   needs the grammar loaded (see integrator notes).
2. "marks every entry as heuristic" now expects `extractionMethod: 'ast'`,
   `certainty: 'high'`: that is the point of the rewrite.
3. "reports conventional routing rather than expanding it" became "expands a
   conventional route pattern" (expects `ALL /Home/Index/{id?}`): expanding
   conventional routes is a deliverable of this work. A new test keeps the old
   behaviour where it still applies: "still reports actions reachable only by a
   conventional pattern when none is mapped".
4. "says so when a convention follows a registrar": the fixture's registrar now
   returns `Registry.Builder` instead of the builder it was given. The old
   expectation (a convention after any registrar is unattributable) was wrong
   for a registrar that returns the endpoint builder it mapped; that case is
   now followed, covered by the new test "applies a convention to the endpoint
   builder a registrar returns". The changed fixture keeps testing the gap for
   a return value that cannot be followed.

New tests: `tests/aspnet-ast.test.ts` (28 tests: SignalR, gRPC, policies,
fallback policy, `MapControllers().RequireAuthorization()`, spec exclusion,
shapes, API versioning, inherited actions, `[NonAction]` / `nameof` /
`[action]`, conventional areas, `#if`, factory-built applications, the
receiver audit, framework definitions, syntax errors) and 2 in
`tests/aspnet-endpoints.test.ts`.

## Not done

- gRPC packages are not disambiguated by `option csharp_namespace` / `using`
  directives (grpc-dotnet `Counter`, above).
- SignalR hub methods have no request shapes (parameters are not mapped to a
  shape); the response is the method's return type when it names one.
- No hand verification beyond the eShop ground truth and the differential;
  jellyfin and bitwarden have no committed OpenAPI document to measure against.
- `#if` inside an expression (a fluent chain) is a grammar limit and gives a
  `source-syntax-error` gap.
