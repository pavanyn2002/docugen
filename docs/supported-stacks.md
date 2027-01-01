# Supported stacks

docgen separates *recognising* a technology from *being able to read* it. This
page lists both, so you know before you run it what your repository will get.

Whatever is on this page, the run itself tells you the same thing for your
repository: `docgen extract` prints a `Detected stack` block, marks each
technology `ok` or `gap`, and writes the gaps at the top of
`docs/generated/README.md`.

Upgrading from 1.x? See [Upgrading to 2.0](upgrading-to-2.md).

## What is read today

| Page | Languages and frameworks |
|---|---|
| **Screens** (`routes.md`) | Next.js App Router and Pages Router, React Router |
| **API endpoints** (`api.md`) | **JavaScript / TypeScript:** Express, Fastify, Koa, Hono, NestJS, Next.js route handlers and Pages API, Vercel functions. **Python:** FastAPI, Flask, Django urlconfs, Django REST Framework routers and generic views. **Java / Kotlin:** Spring MVC and WebFlux controllers, Spring functional routes (`RouterFunctions`, `router { }`, `coRouter { }`), JAX-RS resources (Jersey, RESTEasy, Quarkus), Micronaut controllers, Ktor routing. **Go:** Gin, Echo, Fiber, chi, gorilla/mux, httprouter, `net/http` (including Go 1.22 method patterns). **Ruby:** Rails routes and engines, Grape, Sinatra. **PHP:** Laravel routes, Symfony routes (`#[Route]`, `@Route`, YAML / XML / PHP route files). **C#:** ASP.NET Core controllers (attribute and conventional routes) and minimal APIs. Plus a cross-check against any OpenAPI or Swagger file. |
| **API operations** (`api.md`, method `QUERY` / `MUTATION` / `SUBSCRIPTION`) | **tRPC:** router trees across files, `mergeRouters`, procedures declared in their own file; guards from the procedure builder (`protectedProcedure`) and `.use(...)`. **GraphQL:** schema files (`.graphql`, `.gql`, `.graphqls` incl. gqlgen) and `gql` template literals; NestJS / type-graphql code-first resolvers; Strawberry (incl. strawberry-django) and Graphene. Guards from directives, `@UseGuards` / `@Authorized`, `permission_classes`, and resolver decorators. |
| **Persistent connections and RPC** (`api.md`, method `WS` / `EVENT` / `RPC`) | **C#:** SignalR hubs and their methods, gRPC services (ASP.NET Core). **Go:** WebSocket upgrades. **Java / Kotlin:** STOMP `@MessageMapping` / `@SubscribeMapping`, Spring WebSocket handlers, `@ServerEndpoint`, Ktor `webSocket`. **Ruby:** ActionCable mounts and channel actions. **gRPC (any language):** `.proto` services, with `google.api.http` transcoding to HTTP routes, and the Go, Node (grpc-js, NestJS), Python, Java, Kotlin and C# servers that implement them. **JavaScript / TypeScript:** NestJS gateways, socket.io, `ws`, uWebSockets.js, express-ws, Fastify and Hono websocket routes. **Python:** FastAPI and Starlette websockets, Django Channels, python-socketio and Flask-SocketIO. |
| **Database schema** (`schema.md`) | Prisma, Drizzle, Knex migrations, MikroORM, Mongoose, TypeORM, Sequelize, SQL migrations (DDL), Django models, SQLAlchemy (declarative, 2.0 typed, Flask-SQLAlchemy, Core `Table`), SQLModel, JPA / Hibernate and Room entities, GORM structs, ent schemas, Rails `db/schema.rb` and `db/structure.sql`, Laravel migrations, Doctrine ORM entities, EF Core |
| **Background jobs** (`jobs.md`) | BullMQ, Bull, Agenda, node-cron, node-schedule, NestJS `@Processor`, `@Cron`, `@Interval` and `@Timeout`, AMQP consumers, Celery tasks and beat schedules, RQ, APScheduler, Spring `@Scheduled` and Kafka / RabbitMQ / JMS / SQS listeners, Quarkus `@Scheduled`, Quartz (Java / Kotlin), robfig/cron and go-co-op/gocron, Rails Active Job / Sidekiq, `whenever`, sidekiq-cron / sidekiq-scheduler and Solid Queue schedules, Laravel queued jobs and scheduler, Symfony Messenger handlers and Scheduler tasks, .NET hosted services, Hangfire and Quartz.NET, GitHub Actions schedules, Vercel and platform cron manifests |
| **Configuration** (`config.md`) | Environment variables read by literal name in JavaScript, TypeScript, Python, Ruby, Go, Java, Kotlin, PHP, C# and Rust source, and declared in `.env.example`-style files (names only, never values) |
| **Module graph** (`modules.md`, `diagrams/modules*.mmd`) | JavaScript, TypeScript, Python, Java and Kotlin imports; Go package imports; .NET project references |
| **Decision rules and changed logic** (`rules.md`, `evidence.json`) | The handlers of the endpoints and jobs above in JavaScript, TypeScript, Python, Java, Kotlin, Go, Ruby, PHP and C# |

Authentication is shown in the **Middleware** column of `api.md` wherever the
framework declares it in code:

- **JavaScript / TypeScript:** Express route middleware and `use()`, NestJS
  guards and module-bound middleware (`consumer.apply(...).forRoutes(...)`),
  Fastify hooks, Koa and Hono middleware.
- **Python:** Flask decorators such as `login_required`, Django
  `@login_required`-style decorators and mixins, DRF `permission_classes`.
  FastAPI `dependencies=[...]` on the application, router and route, and
  dependencies declared as handler parameters (`Depends`, `Security`,
  `Annotated`, aliases, class dependencies). Whether a dependency authenticates
  is decided from its own code, not its name.
- **Java / Kotlin:** `@PreAuthorize`, `@Secured`, `@RolesAllowed`,
  `@PermitAll`, `@DenyAll` and Quarkus `@Authenticated`, Spring Security
  `SecurityFilterChain` / `WebSecurityConfigurerAdapter` rules applied by URL
  pattern, and Ktor `authenticate { }`.
- **Go:** `Use(...)` chains in each framework's order, and single-argument
  handler wrappers (`auth(h)`).
- **Ruby:** Rails `before_action` chains (with Pundit, CanCanCan and
  `http_basic_authenticate_with`), Devise `authenticate` blocks, Grape and
  Sinatra `before` filters, ActionCable rejections.
- **PHP:** Laravel route and controller middleware (constructor
  `middleware()`, `HasMiddleware`, `#[Middleware]`, `authorizeResource()`),
  Symfony `#[IsGranted]` / `#[Security]` and the `security.yaml` firewalls and
  `access_control` rules.
- **C#:** ASP.NET `[Authorize]` / `RequireAuthorization()`, with the
  requirements of the named policy appended, and the fallback policy where one
  is set. A custom attribute that derives from one of these is read as the policy
  or role it stands for.

Guards applied by an API gateway or reverse proxy whose configuration is in
the repository are added too; see
[API gateways and reverse proxies](#api-gateways-and-reverse-proxies).

## Matrix by language

What each framework contributes, and how it is read. **ast** rows come from a
syntax tree and are high certainty. **regex** rows come from pattern matching
over comment-stripped source, are low certainty, and are shown as
`~heuristic`. A dash means the framework has nothing of that kind, or docgen
does not read it.

| Language | Framework or library | Endpoints | Guards | Schema | Jobs | Persistent connections, RPC | Read as |
|---|---|---|---|---|---|---|---|
| JS / TS | Express | yes | route and `use()` middleware | – | – | express-ws | ast |
| JS / TS | Fastify, Koa, Hono | yes | hooks, middleware | – | – | Fastify and Hono websocket routes | ast |
| JS / TS | NestJS | yes | guards, global guards, `SetMetadata` decorators | – | – | gateways (socket.io, ws), gRPC `@GrpcMethod` | ast |
| JS / TS | socket.io, ws, uWebSockets.js, grpc-js | – | `io.use` / `socket.use`, `verifyClient`, gRPC interceptors | – | – | yes | ast |
| JS / TS | Next.js, Vercel functions | route handlers, Pages API, functions; screens in `routes.md` | `middleware.ts` matchers | – | – | – | ast |
| JS / TS | tRPC, GraphQL (SDL, `gql`, NestJS / type-graphql) | operations | procedure builders, directives, `@UseGuards` / `@Authorized` | – | – | – | ast |
| JS / TS | Prisma, Drizzle, Knex, TypeORM, MikroORM, Sequelize, Mongoose | – | – | yes | – | – | ast (Prisma: own parser) |
| JS / TS | BullMQ, Bull, Agenda, node-cron, node-schedule, NestJS queues and schedules, AMQP | – | – | – | yes | – | ast |
| Python | FastAPI, Starlette | yes | `dependencies=`, proven `Depends` | – | – | websocket routes | regex |
| Python | Flask | yes | decorators | – | – | – | regex |
| Python | Django, DRF | yes | `permission_classes`, `@login_required`-style decorators, mixins | Django models | – | Django Channels | regex (`@api_view` decorators from the syntax tree) |
| Python | python-socketio, Flask-SocketIO, grpcio | – | gRPC interceptors | – | – | yes | regex |
| Python | SQLAlchemy, SQLModel | – | – | yes | – | – | regex |
| Python | Strawberry, Graphene | operations | `permission_classes`, resolver decorators | – | – | – | regex |
| Python | Celery, RQ, APScheduler | – | – | – | yes | – | regex |
| Java / Kotlin | Spring MVC, WebFlux, functional routes | yes | method-security annotations, Spring Security rules | JPA / Hibernate, Room | `@Scheduled`, Kafka / Rabbit / JMS / SQS listeners, Quartz | STOMP, WebSocket handlers, gRPC (`ImplBase`, `@GrpcService`) | ast |
| Java / Kotlin | JAX-RS (Jersey, RESTEasy, Quarkus) | yes | role annotations, `@Authenticated` | JPA, Panache | Quarkus `@Scheduled` | `@ServerEndpoint` | ast |
| Java / Kotlin | Micronaut | yes | `@Secured` | JPA | – | – | ast |
| Kotlin | Ktor | yes | `authenticate { }`, wrapping blocks | – | – | `webSocket` | ast |
| Go | Gin, Echo, Fiber, chi, gorilla/mux, httprouter, `net/http` | yes | `Use` chains, handler wrappers | GORM, ent | robfig/cron, gocron | WebSocket upgrades, gRPC servers | ast |
| Ruby | Rails | yes, engines included | `before_action` chains, Pundit, CanCanCan, Devise `authenticate` | `db/schema.rb`, `db/structure.sql` (SQL reader) | Active Job, Sidekiq, `whenever` (ast); sidekiq-cron / sidekiq-scheduler and Solid Queue YAML | ActionCable | ast |
| Ruby | Grape, Sinatra | yes | `before` filters, `http_basic` / `auth` | – | – | – | ast |
| PHP | Laravel | yes | route and controller middleware | migrations | queued jobs, scheduler | – | ast |
| PHP | Symfony | yes | `#[IsGranted]`, `#[Security]`, `security.yaml` | Doctrine ORM | Messenger, Scheduler | – | ast |
| C# | ASP.NET Core | yes | `[Authorize]`, policies, fallback policy | EF Core | hosted services, Hangfire, Quartz.NET | SignalR, gRPC | ast |
| Any | OpenAPI / Swagger files | cross-check only | – | – | – | – | own parser |
| Any | gRPC `.proto` contracts | `google.api.http` routes | – | – | – | RPC per rpc, with streaming and message fields | own parser |
| Any | Gateway and proxy configuration | – | yes | – | – | – | own parsers |
| Any | SQL migrations (DDL) | – | – | yes | – | – | own parser |
| Any | GitHub Actions, Vercel and platform cron manifests | – | – | – | yes | – | config |

## How each language is read

| Language | Method | Marked as |
|---|---|---|
| JavaScript, TypeScript | The TypeScript compiler's syntax tree | `ast`, high certainty |
| Java, Kotlin, Go, Ruby, PHP, C# (endpoints, schema and jobs) | A tree-sitter syntax tree (grammars vendored as WebAssembly) | `ast`, high certainty |
| Rails `db/schema.rb` | The Ruby syntax tree | `schema`, high certainty |
| Prisma, SQL, OpenAPI | A dedicated parser for the format | high certainty |
| gRPC `.proto` contracts | A hand-written parser; a syntax error is a `proto-syntax-error` gap at its line and parsing resumes | `ast`, high certainty |
| gRPC server registrations | Go, Python, Java and Kotlin: matched at text level with comments and strings blanked; grpc-js and NestJS: the TypeScript syntax tree; C#: the ASP.NET syntax-tree reader. The row itself comes from the `.proto` contract | `ast`, high certainty (the contract) |
| Python realtime (FastAPI / Starlette websockets, Channels, socket.io) | Pattern matching, like the other Python readers | `regex`, shown as `~heuristic` |
| Job schedules in YAML (sidekiq-cron, sidekiq-scheduler, Solid Queue) and platform cron manifests | Read as configuration | `config` |
| Python (endpoints, models, jobs, Strawberry / Graphene) | Pattern matching over comment-stripped source | `regex`, low certainty, shown as `~heuristic` |

A syntax-tree reader still never guesses. A route path or schedule computed at
runtime is a gap that names the file and line. A file the grammar cannot fully
parse gets one `source-syntax-error` gap, and whatever did parse is still read.

The Python readers are deliberately conservative too. A heuristic row is still
a link to real code; treat it as "verify once" rather than "trust blindly".
Django `@api_view` decorators and the Python symbol graph (`docgen index`) use
the tree-sitter Python grammar, but Python endpoint rows are still marked
`~heuristic`.

## Request and response fields

Where an endpoint names a request or response shape declared in the
repository, `api.md` and `snapshot.json` list its fields, and `docgen diff`
compares them (see the [changelog](../CHANGELOG.md) for the rules). Nothing is
executed. A shape that cannot be fully read is marked incomplete and is never
the basis of a `breaking` claim.

| Framework | What gives the fields |
|---|---|
| NestJS, Express, Fastify, tRPC (TypeScript) | DTO classes (class-validator, Swagger, class-transformer, mapped types, `createZodDto`), interfaces and type aliases, zod 3 and 4, Joi, JSON schemas; NestJS handler return types as responses |
| FastAPI | pydantic request bodies and `response_model` |
| Django REST framework | ViewSet serializers (model fields by name only) |
| Spring MVC and WebFlux, JAX-RS, Micronaut, Ktor | Jackson names and inclusion, Bean Validation, Kotlin nullability, superclasses in the repository |
| Go (Gin, Echo, Fiber, chi, gorilla/mux, httprouter, `net/http`) | `json` tags, `binding` / `validate` required, `omitempty`, pointers, embedded structs |
| ASP.NET Core | System.Text.Json and Newtonsoft names, data annotations, `required`, the project's nullable context |
| Laravel | FormRequest `rules()` (request), JsonResource `toArray()` (response, values typed `mixed` unless literal, cast or a nested resource) |
| Symfony | `#[MapRequestPayload]` classes (request) |
| Rails | strong-parameters keys (request; optional, type `unknown`) |
| Grape, Sinatra, Flask, Django views | none: the shape, if any, is named only |

## Recognised, not yet read

If your repository uses one of these, docgen says so in its output and the
matching page will be incomplete:

- **Web and API:** hapi, MedusaJS, TanStack Router, Vue Router / Nuxt,
  Angular, SvelteKit, Remix, Starlette / Litestar / Sanic / aiohttp / Tornado,
  Hanami, Actix / Axum / Rocket / Warp
- **ORMs:** Peewee / Tortoise ORM, Diesel / SeaORM / SQLx
- **Job runners:** Dramatiq

Anything not on this page at all is not detected: the pages will be empty and
nothing will say why. If you hit that, please open an issue naming the
framework.

## API gateways and reverse proxies

Guards applied in front of the code are read from configuration committed in
the repository. They are added to the endpoints they protect, labelled
`<guard> (gateway: <kind>)`. A route the gateway explicitly opens is
`public (gateway: <kind>)`. `api.md` lists each file read in a "Gateway and
proxy policies" section.

| Gateway | What is read |
|---|---|
| Kong | decK / declarative files; KIC `KongPlugin`, `KongClusterPlugin`, `konghq.com/plugins` |
| Kubernetes Ingress | ingress-nginx annotations and `global-auth-url`; Kong and Traefik classes |
| Gateway API | `HTTPRoute`, `GRPCRoute`, Envoy Gateway `SecurityPolicy`, `ExtensionRef` |
| Traefik | dynamic YAML / TOML, Docker labels, `IngressRoute`, `Middleware` |
| nginx | `server` / `location` with includes, `auth_request`, `auth_basic`, `auth_jwt`, `allow` / `deny`, `satisfy`, `limit_except`, `proxy_pass`, `rewrite` |
| Envoy | `jwt_authn`, `ext_authz`, `basic_auth`, `oauth2`, per-route disabling |
| Istio | `AuthorizationPolicy`, `RequestAuthentication` |
| AWS API Gateway | SAM, CloudFormation, Serverless Framework, OpenAPI `x-amazon-apigateway-*` |
| Azure API Management | APIOps `policy.xml` (service and API level) |

A gateway route reaches code through, in order: `gateways` in
`docgen.config.json` ([Configuration](configuration.md#gateways)); a Kubernetes
Service, Kong service, nginx upstream, Compose service, build directory or
Lambda `CodeUri` that matches an application; or the only application in the
repository. A guarded route that maps to nothing is a `gateway-route-unmapped`
gap.

Not read: Helm templates (a `gateway-recognised-not-read` gap), Istio
`VirtualService` routing, Envoy RDS / xDS, APIM operation policies and Bicep /
ARM policy resources (gaps), and any other ingress controller's annotations (a
gap when they name auth). Gateways are evaluated against HTTP endpoints only,
not GraphQL, tRPC, WebSocket or gRPC entries.

## Known limits of the readers

- **Test code is skipped** by every reader added since 1.1 (Python, Java,
  Kotlin, Go, Ruby, PHP, C#, Fastify, Koa, Hono, Drizzle, Knex), so a stub
  application declared inside a test is not documented as the real one.

- **Java / Kotlin endpoints:**
  - Controllers that implement an interface generated at build time (OpenAPI
    Generator `interfaceOnly`, the Quarkus OpenAPI generator) are not
    documented. The interface is not in the repository. For Spring, a
    `spring-interface-not-in-repository` gap names it. A JAX-RS class that
    implements a generated interface carries no annotation, so it is not
    reported.
  - Spring Security rules are applied first-match by URL pattern. A rule whose
    matcher is computed at runtime cannot be evaluated: later rules carry the
    caveat `(unless the rule at File.java:N matches first)`, and a gap names
    it. Rules added in a loop over runtime data and custom
    `SecurityConfigurer`s cannot be read. Method-security expressions are
    shown as written, not evaluated.
  - `@MessageMapping` is read as STOMP only when a STOMP broker configuration
    reaches the controller's module. RSocket controllers get a gap.
  - JAX-RS sub-resource locators and Ktor routes whose path is a runtime value
    (including a local `val`) are gaps.
  - Kotlin files the grammar cannot parse get a `source-syntax-error` gap.
    Some valid files are affected: a call to a function named `dynamic`, and a
    one-line nested object followed by annotated members.
- **JPA:** `@ElementCollection` collection tables are reported, not listed.
  Column length and `@GeneratedValue` are not shown. `@MapsId`,
  `@JoinColumnOrFormula`, `@OrderColumn`, map-key columns and multi-column
  join columns are not listed (a gap where they matter). Names the code does
  not write follow Spring Boot's naming (snake_case; join table
  `<owning table>_<attribute>`), and a configured Hibernate naming strategy is
  reported. Two classes with the same simple name used as an embeddable,
  superclass or relation target resolve to the first by path.
- **Quartz (Java / Kotlin):** Spring `JobDetailFactoryBean` /
  `CronTriggerFactoryBean`, `quartz.properties`, JDBC job stores and
  `spring.quartz.*` properties are not read (a gap).
- **Go:** a call is treated as a route only when its receiver is proven to be
  a router, by its constructor or its type. A registration-shaped call on any
  other receiver, in a file that imports a router package, is a
  `go-route-group-unresolved` gap. These are gaps, or are listed without
  their mount prefix and marked unresolved:
  - routes whose path is built in a loop or at runtime;
  - routes on a router the reader cannot follow: a router kept in a map, a
    struct served from a hand-written `ServeHTTP`, or a repository wrapper
    type whose methods are not proven to forward to the router.

  A repository type that wraps one router (Gitea's `web.Router`) is read when
  its own source proves what each method does: verbs that pass their path to
  the router, unchanged or behind a prefix field; prefix-stack or child
  groups; `Mount`; `Use`-style methods; combos; constructors. A call of a
  wrapper method that is not proven is a `go-route-group-unresolved` gap
  naming the reason. Routes matched by hand inside such a wrapper's catch-all
  group (Gitea's `PathGroup` and `MatchPath`) are read when the wrapper's source
  proves how it matches. A dispatch loop over a table, a pattern held in a package
  variable, and a group that matches on method only are not.

  A WebSocket upgrade is detected only in the handler's own body, not in a
  function it calls. GORM table names follow GORM's default pluralisation
  and ignore a custom `NamingStrategy`. xorm, sqlx and bun models are not
  read. A cron schedule passed through a wrapper function or read from
  configuration is a gap. ent foreign-key columns and join tables derived
  from edges are not listed.
- **Django:** columns inherited from a base class outside the repository (for
  example `AbstractUser`) are not listed, and the page says so. DRF
  `get_permissions()` is not followed. A nested router whose parent cannot be
  found is a `drf-nested-router-unresolved` gap, and an `@action` whose path is
  computed is a `drf-action-unresolved` gap.
- **FastAPI access:** a dependency from a package outside the repository cannot be
  judged and is `unresolved` unless it is one of FastAPI's own security classes.
  Dependencies that a class-based view declares on its class or a base class are a
  `fastapi-class-dependency-unresolved` gap (75 routes on mealie). Checks made in
  middleware or inside the handler are not listed as guards.
- **Flask:** `MethodView` and Flask-RESTX `Resource` classes under a route
  decorator are read; `add_url_rule` and Flask-RESTful `add_resource` are
  reported as gaps. Flask-AppBuilder views and APIs (Superset) are not read: each
  is a `flask-appbuilder-not-extracted` gap.
- **Python jobs:** an RQ or Celery task enqueued by a computed name is a gap,
  because the target cannot be known without running the code.
- **Rails, Grape, Sinatra:**
  - Routes from `devise_for` and other gem route macros (`use_doorkeeper`,
    `ActiveAdmin.routes`) are gaps.
  - A gem's mounted engine or Rack app is listed as one `ALL` route with a gap.
    An engine in the repository is followed through its mount.
  - Routes generated by a loop over a value that is not a literal, or declared
    through a helper method defined in the routes file, are gaps.
  - A controller filter is listed in declaration order.
    `prepend_before_action` is honoured, but a module prepended at runtime
    (`prepend_mod_with`) is not read.
  - Only the first strong-params helper an action calls names its request
    shape.
  - Grape `params` blocks and grape-swagger routes are not read. A Sinatra
    filter's label names its pattern (`authenticate! (before /admin/*)`).
  - The schema comes from `db/schema.rb` (or `db/structure.sql`). Migrations
    are never replayed, so a repository without either gets a gap instead of
    tables. Scenic views are listed without columns.
- **Rails jobs:** a class is a job when it defines or inherits `perform`. A
  class that only inherits it and is extended by others is taken for an
  abstract base (a gap). mini_scheduler `every` declarations (Discourse) are
  not read as schedules. Solid Queue tasks in the pre-1.0
  `config/solid_queue.yml` are not read.
- **ActionCable:** a channel's actions are its public methods declared in that
  class; methods inherited from another channel class are not listed. The
  default `/cable` mount is not assumed: without a `mount` or a literal
  `config.action_cable.mount_path`, events are named `#Channel.method`.
- **Laravel:** migrations are folded in filename order; raw SQL and unknown
  Blueprint methods are gaps. Lumen-style `$router->get(...)`,
  `Auth::routes()`, spatie/laravel-route-attributes and route files whose path
  is computed at runtime (koel's API-version header) are gaps. A closure used
  as middleware has no name to list and is a gap. Middleware aliases are shown
  as written (`auth:sanctum`), not expanded to classes. Broadcast channels
  (`routes/channels.php`) are not listed; their authorisation endpoint
  `/broadcasting/auth` is.
- **Symfony:**
  - Routes from bundles and services (`@SomeBundle/...`, `type: service`, API
    Platform), FOSRestBundle route attributes and
    `RoutingConfigurator::collection()` are gaps.
  - Only the `prod` environment is documented. `when@dev` is skipped, and
    `env: 'dev'` is skipped with a gap.
  - `security.php` / `security.xml` are not read (a gap).
  - `access_control` and firewall patterns are matched against each route path
    with sample values for its placeholders: its default, each alternative of
    a literal requirement (`en|fr`), or a sample value. When the values
    disagree, the label reads `symfony-security: depends on {_locale} (...)`.
    Rules that depend on host, IP, port or a request matcher are shown with
    their condition.
  - Console commands are not read.
- **Doctrine:** XML and YAML mapping files are reported, not read, and Doctrine
  migrations are not read (the entities are). Names Doctrine derives follow the
  `naming_strategy` in `config/packages/doctrine.yaml`; without that file, the
  Symfony recipe's `underscore_number_aware` is assumed (a gap). A mapped
  superclass or trait from a bundle is not followed (a gap). Column length and
  precision are not shown.
- **Symfony jobs:** a Messenger handler's channel is its transport when
  `fromTransport:` or the `messenger.yaml` routing names it (by exact class or
  `'*'`). Routing by interface or parent class is not followed, and `when@`
  overrides are not applied; otherwise the message class is shown.
  `MessageSubscriberInterface` and custom scheduler triggers are gaps.
- **ASP.NET:** Carter modules, FastEndpoints, code-first gRPC (services
  without a generated `<Service>Base`), and framework-provided endpoints
  (`MapIdentityApi`, health checks, gRPC reflection and health services,
  fallbacks) are gaps. A gRPC service whose `.proto` is not in the repository,
  or is declared in several with different packages, is listed without its
  package, with a gap. SignalR hub methods have no request shape. An `#if`
  inside an expression (a fluent call chain) cannot be parsed and gives a
  `source-syntax-error` gap.
- **EF Core:** an entity reached only through another entity's navigation (no
  `DbSet`, `Entity<T>()` or configuration class) is not listed. Implicit
  many-to-many join tables are not listed. Owned and complex types and
  table-per-hierarchy subclasses are reported, not expanded.
  `[MaxLength]` / `HasMaxLength` are not shown. `<Nullable Condition="...">` is
  not evaluated.
- **Quartz.NET:** a one-off trigger with no schedule (`StartNow()`, queued at
  runtime) leaves its job with a `quartz-schedule-not-linked` gap, and
  triggers from configuration are `quartz-schedule-unresolved`. Conditional job
  registration is not modelled.
- **Fastify, Koa, Hono:** a route is read only on an instance the reader can
  prove came from the framework; routers held on class properties are not read.
- **Drizzle, Knex:** computed table names, loops and raw SQL inside a migration
  are gaps.
- **SQL migrations:** rollback files (`.down.sql`, `.undo.sql`, `down/`) are
  ignored, so only the forward history is replayed.

## Measured on real repositories

Each number is the count docgen extracted against the count found by searching
the source for the framework's own route and model declarations, unless the
row names another source. These are public sample applications, chosen before
the readers were written. Most rows were measured with 1.x readers.

| Repository | Stack | Endpoints | Tables |
|---|---|---|---|
| gothinkster/node-express-realworld-example-app | Express, Prisma | 20 of 20 | 4 of 4 |
| lujakob/nestjs-realworld-example-app | NestJS, TypeORM | 21 of 21 | 5 of 5 |
| fastapi/full-stack-fastapi-template | FastAPI, SQLModel | 23 of 23 | 2 of 2 |
| miguelgrinberg/microblog | Flask, Flask-SQLAlchemy | 27 of 27 route decorators (35 method and path pairs) | 6 of 6 |
| gothinkster/django-realworld-example-app | Django, DRF | 20 extracted, plus `/admin` recorded with a gap (not hand-counted) | 5 of 5 |
| spring-projects/spring-petclinic | Spring Boot, JPA | 17 of 17 | 6 of 6 entities (measured with 1.x, which did not list the `@JoinTable` join table; 2.0 lists join tables, not re-measured here) |
| gothinkster/golang-gin-realworld-example-app | Gin, GORM | 20 of 20 distinct routes | 7 of 7 |
| vercel/commerce | Next.js App Router | 5 of 5 pages, 1 of 1 route handler | n/a |
| fastify/fastify-example-twitter | Fastify | 15 of 15 | n/a |
| fastify/demo | Fastify, SQL migrations | 14 of 14 | 5 tables |
| gothinkster/koa-knex-realworld-example | Koa, Knex | 19 of 19 | 7 of 7 |
| honojs/examples | Hono (15 small apps) | 43 extracted (source search found the same routes) | n/a |
| vercel/ai-chatbot | Next.js, Drizzle | not counted | 7 of 7 |
| gothinkster/rails-realworld-example-app | Rails | 19 of 19, plus a gap for `devise_for` | 7 of 7 |
| gothinkster/laravel-realworld-example-app | Laravel | 22 of 22 | 7 of 7 |
| gothinkster/aspnetcore-realworld-example-app | ASP.NET Core controllers, EF Core | 19 of 19 | 7 of 7 |
| davidfowl/TodoApi | ASP.NET Core minimal APIs | 11 of 11 verb mappings, plus `Map("/")` listed as `ALL /` | 1 of 1 |
| dotnet/eShop | ASP.NET Core minimal APIs, gRPC, conventional MVC, EF Core | 53 with 2.0 (31 with 1.x). Catalog.API: 16 of 16 against its committed OpenAPI documents | 10 tables |
| symfony/demo | Symfony, Doctrine | 20 of 20 (every route and guard checked by hand, 2.0) | 5 of 5 against its committed SQLite database (2.0) |

A sample application is smaller and more conventional than a production
codebase. Expect more gaps on a large repository, and read them: each one is a
specific place where the code does something the reader could not prove.

### Measured for 2.0.0

The syntax-tree readers were checked in two ways. First, against a source of
truth docgen did not produce, in the accuracy suite (`bench/`, see
[BENCHMARKS.md](engineering/BENCHMARKS.md#accuracy-suite-bench) for every
entry and why each value below 1 is below 1). Second, by running the 1.x and
2.0 readers side by side and checking every difference against the source.

| Repository | Stack | Truth | Result |
|---|---|---|---|
| dotnet/eShop | ASP.NET Core | Catalog.API's generated OpenAPI documents | endpoints 16 of 16, precision 1 |
| firefly-iii | Laravel | its hand-maintained API documentation | recall 1 (244 of 244), precision 0.988 |
| photoprism | Gin | swag-generated `swagger.json` | precision 0.840, recall 0.980 |
| portainer | gorilla/mux | swag `@router` comments | precision 0.861, recall 0.855 |
| klaw | Spring MVC | springdoc-generated OpenAPI | recall 1, precision 0.69 |
| forem | Rails | rswag OpenAPI for `/api` | recall 0.93, precision 0.79 |
| spring-petclinic-rest | JPA | hand-written SQL schema | 9 of 9 tables, columns precision 1, recall 1 |
| jellyfin | EF Core | model snapshot | 30 of 31 tables, columns precision 1, recall 0.987 |
| bitwarden/server | EF Core | model snapshot | 72 of 73 tables, columns precision 1, recall 0.990 |
| mastodon | Rails `schema.rb` | annotate comments | 118 of 118 tables, columns precision 0.999, recall 0.995 |
| chatwoot | Rails `schema.rb` | annotate comments | 68 of 68 tables, columns precision 0.994, recall 1 |

Without independent truth, samples were checked by hand: 30 of 30 JAX-RS
endpoints on quarkus-quickstarts, 20 of 20 Ktor endpoints on ktor-samples, 31
of 31 sampled Symfony routes on kimai, 11 Grape endpoints on peatio, all 28
Sinatra routes on jekyll-admin, and about 60 gateway routes.

Endpoints, 1.x reader → 2.0 reader:

| Repository | Stack | Endpoints | What changed |
|---|---|---|---|
| bitwarden/server | ASP.NET Core | 750 → 810 | 57 conventional routes, 2 SignalR hubs; 460 guards gain the policy's requirements |
| grpc/grpc-dotnet | ASP.NET Core gRPC | 5 → 128 | 121 RPCs (8 declared only), 2 transcoded HTTP routes, previously 60 gaps |
| jellyfin/jellyfin | ASP.NET Core | 428 → 428 | 218 response shapes added |
| knadh/listmonk | Echo | 140 → 192 | 52 `path.Join` admin routes, previously gaps |
| photoprism/photoprism | Gin | 187 → 202 | 169 routes resolved under `/api/v1` |
| portainer/portainer | gorilla/mux | 0 → 297 | new reader |
| quarkusio/quarkus-quickstarts | JAX-RS | 2 → 343 | new reader, previously 146 gaps |
| ktorio/ktor-samples | Ktor | 0 → 76 | new reader |
| hantsy/spring-reactive-sample | WebFlux, functional routes | 308 → 385 | 78 functional routes; 42 endpoints gain Spring Security labels |
| macrozheng/mall | Spring MVC | 246 → 246 | 238 endpoints gain Spring Security labels |
| koel/koel | Laravel | 319 → 322 | 217 mount paths resolved |
| kimai/kimai | Symfony | 0 → 366 | new reader |
| mastodon/mastodon | Rails | 783 → 800 | concerns and one-line blocks; Pundit guards |
| forem/forem | Rails | 1,038 → 1,048 | false duplicate warnings 70 → 1 |
| chatwoot/chatwoot | Rails | 822 → 825 | 180 more endpoints with guards |
| discourse/discourse | Rails | 1,712 → 2,098 | unresolved prefixes 1,712 → 4; 33 PATCH routes Rails does not serve removed |
| openware/peatio | Grape in Rails | 1 → 156 | new reader |
| jekyll/jekyll-admin | Sinatra | 0 → 28 | new reader |

### Measured on large repositories

Release 1.4.0 was checked on eleven production codebases. For each, the
extracted counts were compared with the framework declarations found by
searching the source, and every gap kind was sampled to decide whether it was
a fair report or a reader bug. The bugs found are fixed in 1.4.0. These are
1.4.0 numbers; the 2.0 changes for several of the same repositories are in the
table above.

| Repository | Stack | Files | Endpoints 1.3.2 → 1.4.0 | Tables 1.3.2 → 1.4.0 | Notes |
|---|---|---|---|---|---|
| getsentry/sentry | Django, DRF | 23,400 | 1,068 → 1,186 | 313 → 313 | Views whose verbs could not be read: 540 → 226, mostly catch-all views that accept any method |
| mastodon/mastodon | Rails, Express | 10,100 | 783 → 783 | 123 of 123 | 3 false duplicate warnings for `constraints:` routes removed |
| bitwarden/server | ASP.NET Core, EF Core | 8,800 | 748 → 748 | 60 → 72 | Columns 56 → 780; singular table names from `ToTable(nameof(...))` |
| calcom/cal.com | Next.js, NestJS, Prisma | 7,700 | 320 → 262 | 101 → 103 | NestJS `/v2/...` prefixes restored; 58 app-store files no longer listed as endpoints; Prisma views |
| photoprism/photoprism | Gin, GORM, SQL | 6,900 | 168 → 187 | 229 → 229 | Swagger operations matched 2 → 143 of 150; GORM relations 0 → 25; 528 MySQL columns read |
| polarsource/polar | FastAPI, SQLAlchemy | 6,800 | 563 → 593 | 119 → 124 | Customer-portal and backoffice prefixes; five core tables were missing |
| directus/directus | Express, Knex | 4,800 | 298 → 298 | 19 → 19 | 31 invented Vercel and 3 test-file endpoints removed; 23 `SEARCH` and 11 template-path routes added |
| koel/koel | Laravel | 3,200 | 217 → 217 | 39 → 39 | `albums`/`artists` keep their `id`; `playlist_user` renamed correctly |
| dubinc/dub | Next.js, Prisma (18 files) | 2,400 | 256 → 304 | 40 of 40 | Relations 26 → 110 across schema files |
| netbox-community/netbox | Django, DRF | 2,300 | 104 → 945 | 268 → 143 | Custom DRF router expanded; 135 django-tables2 and GraphQL classes no longer listed as tables |
| macrozheng/mall | Spring Boot, MySQL dump | 700 | 246 of 246 | 76 of 76 | Columns 2 → 669 |

Extraction took between 2 seconds (mall) and 95 seconds (Sentry), with a peak
of about 2.4 GB of memory on Sentry under Node's default heap limit.

#### Checked against an independent reader

mealie-recipes/mealie (FastAPI, SQLAlchemy, 1,800 files) was not used while
fixing 1.4.0. Its ground truth was computed separately, by walking mealie's
Python syntax tree from the FastAPI app through every `include_router`,
evaluating prefixes and carrying `dependencies=` the way FastAPI does, and by
collecting every `__tablename__` and `Table(...)`.

| | 1.4.0 | 1.4.1 |
|---|---|---|
| Endpoints at the exact path | 255 of 292 (37 wrong, no gap) | 292 of 292 |
| Endpoint guards matching | 0 of 175 guarded endpoints | 292 of 292 |
| Tables | 69 of 69, plus 33 migration-stub copies | 69 of 69 |
| Columns on model tables | 488 of 488 | 488 of 488 |

immich-app/immich (NestJS, Kysely, 3,800 files) commits an OpenAPI spec that
it generates from its running server: an exact list of every API operation.
Its tables were checked against its 67 `@Table` declarations.

| | 1.4.1 | 1.5.0 |
|---|---|---|
| Spec operations found at the exact path | 249 of 291, every path missing `/api` | 291 of 291 |
| False duplicate-endpoint warnings | 13 | 0 |
| Operations showing the global guard that protects them | 0 | all |
| Tables | 0 (no gap) | 72 (all 67 `@Table` tables, plus 5 created by migrations; columns exact on those checked) |

The 17 extra routes docgen lists are real: immich serves 3 of them outside
`/api`, and marks the other 14 `@ApiExcludeEndpoint()`, which keeps them out of
its spec. Since 2.0 those 14 are marked `specExcluded` (shown as `_hidden_` in
`api.md`), so precision against the spec is 1 (291 of 291).
