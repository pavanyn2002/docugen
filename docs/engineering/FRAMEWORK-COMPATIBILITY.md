# Framework compatibility

What each framework reader is backed by: fixtures and tests in this
repository, and accuracy measured on real code. A framework counts as
supported here only when it has both. Detection alone does not count.

The full list of readers and their per-framework limits is in
[supported-stacks.md](../supported-stacks.md). This page does not repeat it.

## How to read this

- **Fixture:** a sample project under `packages/docgen/tests/fixtures/`.
- **Tests:** test files that exercise the reader, mostly named after it.
  All of them run in CI on Linux, macOS and Windows.
- **Real code:** where extraction was compared with an independent count.
  - **GT** means independent ground truth, compared item by item: an AST walk
    of the target, an OpenAPI document it generates or maintains separately,
    or a schema it commits (SQL DDL, an EF Core model snapshot, a SQLite
    database, annotate comments). See [BENCHMARKS.md](BENCHMARKS.md#accuracy-suite-bench).
  - **Hand-checked** means a sample compared with the source by hand, where no
    independent truth exists.
  - **SC** means a source-search count of declarations, compared by count.
  - The tables in supported-stacks.md give the numbers.
- **Versions:** readers match syntax, not version ranges, and do not detect the
  framework version. A row lists the syntax the tests cover. A newer major
  version that keeps that syntax works. One that changes it is untested until a
  fixture is added.

## Priority frameworks

| Framework | Endpoints | Guards / auth shown | Fixture | Tests | Real code | Syntax covered |
|---|---|---|---|---|---|---|
| **Express** | yes (AST) | route middleware; `app.use(mw)` / `router.use(mw)` by registration order and path; middleware before a router in `use(prefix, mw, router)`; request plumbing left out | `express-service`, `class-express-payment`, `multi-service` | `express-routes-extra`, `express-factory-routers`, `class-express-v103`, `sync-check`, `semantic-drift` | SC: node-express-realworld 20/20, directus 298 | `app.METHOD`, `Router()`, `router.route(path).get(...).put(...)` chains, path arrays (`get(['/a', '/b'], h)`), nested `app.use(prefix, router)`, factory routers, class-held routers. Inline routers inside `use(...)` are read too |
| **NestJS** | yes (AST) | `@UseGuards`, `APP_GUARD`, `useGlobalGuards`, module-bound middleware, `SetMetadata` decorators (`@Public()`, `@Roles(...)`), with metadata-reading global guards labelled | `nest-app` | `nest-application`, `nest-middleware` | GT: immich 291/291 spec operations. SC: nestjs-realworld 21/21, cal.com v2 | `@Controller(path \| {path})`, verb decorators, `setGlobalPrefix` with `exclude`, URI versioning (`version` on controllers and routes) |
| **Next.js** | route handlers, Pages API; pages and layouts in `routes.md` | `middleware.ts` matchers | `next-app`, `next-pages` | `next-reexports`, `vercel-detection` and others | SC: vercel/commerce, dub (304 endpoints), cal.com | App Router (`app/**/route.ts`, `page.tsx`, groups, dynamic and catch-all segments), Pages Router (`pages/api`) |
| **FastAPI** | yes (pattern) | `dependencies=` on app, router class, include and decorator; parameter `Depends` when proven a guard | `fastapi-service` | `fastapi-prefix-expressions`, `fastapi-custom-routers`, `fastapi-versioned-routes`, `python-endpoints` | GT: mealie 292/292 paths and 292/292 guards. SC: full-stack-fastapi-template 23/23, polar 593 | `APIRouter(prefix=…)`, `include_router` chains, constant, f-string and adjacent-literal paths, router subclasses, `api_route(methods=…)`, `add_api_route(...)` |
| **Django / DRF** | yes (pattern + tree-sitter for decorators) | DRF `permission_classes` / `@permission_classes`; Django `@login_required`, `@permission_required(...)`, `@staff_member_required`, `@user_passes_test(...)`, custom `*_required`; `LoginRequiredMixin`-style bases and `@method_decorator(...)` on class views | `django-app`, `drf-app` | `drf-endpoints`, `coverage-django-decorators`, `python-models-inheritance` | SC: django-realworld 20, sentry 1,186 (1.4.0), netbox 945 | `path()`, `re_path()`, `include()`, DRF routers and viewsets, `__init__` re-exports |
| **Spring Boot** | yes (AST, tree-sitter) | `@PreAuthorize`, `@Secured`, `@RolesAllowed`, `@PermitAll`, `@DenyAll`; Spring Security `SecurityFilterChain` / `WebSecurityConfigurerAdapter` rules applied by URL pattern | `spring-app` | `spring-endpoints`, `jvm-spring-mvc`, `jvm-spring-security`, `jvm-frameworks`, `spring-security-config`, `spring-jobs`, `quartz-jobs`, `jpa-schema`, `jpa-tree` | GT: klaw recall 1 against its springdoc spec. SC: spring-petclinic 17/17, mall 246/246 | `@RestController` / `@Controller` with `@RequestMapping` and verb mappings, inherited mappings, constants and `${...}` placeholders, WebFlux, functional routes (`RouterFunctions`, `router { }`, `coRouter { }`), STOMP and WebSocket endpoints |
| **ASP.NET Core** | yes (AST, tree-sitter) | `[Authorize]`, `RequireAuthorization()`, policy requirements, fallback policy | `aspnet-app` | `aspnet-endpoints`, `aspnet-ast`, `aspnet-conditional-routes`, `efcore-*`, `dotnet-jobs`, `dotnet-quartz` | GT: eShop Catalog.API 16/16 against its generated OpenAPI documents. SC: aspnetcore-realworld 19/19, TodoApi 11/11, bitwarden 810 | attribute-routed and conventional controllers, minimal APIs, `MapGroup` chains, registrars across files, `#if`, SignalR hubs, gRPC services, API-versioned groups. Not read: Carter, FastEndpoints, code-first gRPC |

## API operations (GraphQL, tRPC)

| Reader | Fixture / tests | Real code |
|---|---|---|
| tRPC | `rpc-operations` | GT-style count on calcom/cal.com: 177 of 177 procedures reachable from the app router, with full dotted paths (`viewer.bookings.get`); 160 guarded by their builder; 2 routers that nothing mounts reported as gaps. The 2 remaining source declarations are unused duplicates. |
| GraphQL SDL, gql literals | `rpc-operations` | — |
| NestJS / type-graphql code-first | `rpc-operations` | — |
| Strawberry / Graphene | `rpc-operations` | GT: netbox, 260 of 260 query fields (Python `ast` walk of the root and its bases); the runtime plugin base is a gap |

## Other endpoint readers

| Framework | Fixture | Tests | Real code |
|---|---|---|---|
| Fastify | `fastify-app` | `fastify-endpoints` | SC: fastify-example-twitter 15/15, fastify/demo 14/14 |
| Koa | `koa-app` | `koa-endpoints` | SC: koa-knex-realworld 19/19 |
| Hono | `hono-app` | `hono-endpoints` | SC: honojs/examples 43 |
| Flask | `flask-app` | `flask-endpoints` | SC: microblog 27/27 decorators |
| Go (Gin, Echo, Fiber, chi, gorilla/mux, httprouter, net/http) | `go-gin-app` | `go-endpoints`, `go-gorilla-httprouter`, `go-handlers-audit`, `go-route-constants`, `go-routes-package-vars`, `go-any-method` | GT: photoprism P 0.840 / R 0.980 (swag spec), portainer P 0.861 / R 0.855 (swag comments). SC: golang-gin-realworld 20/20 |
| JAX-RS, Micronaut, Ktor | inline fixtures | `jvm-frameworks` | Hand-checked: quarkus-quickstarts 30/30, ktor-samples 20/20. Micronaut: unit tests only |
| Rails | `rails-app` | `rails`, `ruby-routes`, `ruby-endpoints`, `rails-tree` | GT: forem `/api` R 0.93 against its rswag spec. SC: rails-realworld 19/19, mastodon 800 |
| Grape, Sinatra, ActionCable | inline fixtures | `ruby-endpoints` | Hand-checked: peatio (Grape) 11 sampled, jekyll-admin (Sinatra) 28/28 |
| Laravel | `laravel-app` | `laravel`, `laravel-tree`, `laravel-route-loops`, `laravel-migration-branches`, `laravel-tree-schema-jobs` | GT: firefly-iii R 1 / P 0.988 against its API documentation. SC: laravel-realworld 22/22, koel 322 |
| Symfony | inline fixtures | `symfony`, `symfony-jobs`, `doctrine-schema` | Hand-checked: symfony/demo 20/20, kimai 31/31 sampled |
| Vercel functions | — | `vercel-detection` | — |

## Schema readers

| ORM / format | Fixture | Tests | Real code |
|---|---|---|---|
| Prisma | `prisma-app` | `prisma-multifile` and others | SC: dub 40/40, cal.com 103 |
| SQLAlchemy / SQLModel | `python-app` | `python-models-inheritance`, `python-multiline-classes` | GT: mealie 488/488 columns. SC: polar 124 |
| Django models | `django-app` | `python-models-inheritance` | SC: sentry 313, netbox 143 |
| SQL migrations (DDL) | `sql-migrations` | `sql-ddl-mysql`, `sql-code-migrations`, `coverage-sql-locations` | GT: immich 72 tables. SC: mall 76/76 |
| TypeORM, Sequelize, MikroORM | `typeorm-app`, `sequelize-app` | `mikro-orm-schema` and others | SC: nestjs-realworld 5/5 |
| Drizzle | `drizzle-app` | `drizzle-schema` | SC: ai-chatbot 7/7 |
| Knex | `knex-app` | `knex-schema` | SC: koa-knex-realworld 7/7 |
| Mongoose | `mongoose-service` | `sql-rollback-and-mongoose` | — |
| JPA | `spring-app` | `jpa-schema`, `jpa-tree` | GT: spring-petclinic-rest 9/9 tables, columns 1 / 1 (hand-written DDL). SC: spring-petclinic 6/6 entities |
| GORM, ent | `go-gin-app` | `gorm-schema`, `gorm-tree`, `gorm-migration-tag`, `ent-schema` | SC: photoprism 229. ent: unit tests only |
| EF Core | `aspnet-app` | `efcore-entities`, `efcore-schema`, `efcore-tree` | GT: jellyfin 30/31 tables, bitwarden 72/73 tables, columns precision 1 (model snapshots) |
| Doctrine | inline fixtures | `doctrine-schema` | GT: symfony/demo 5/5 tables, 22/22 columns (committed SQLite database). kimai: 33 tables, not counted independently |
| Rails `schema.rb`, Laravel migrations | `rails-app`, `laravel-app` | `rails`, `rails-tree`, `laravel-migration-branches`, `laravel-tree-schema-jobs` | GT: mastodon 118/118 and chatwoot 68/68 tables (annotate comments). SC: koel 39 |

## Jobs

BullMQ, Bull, Agenda, node-cron, node-schedule and AMQP (`jobs-service`);
Celery, RQ and APScheduler (`python-jobs-app`); Spring listeners and
`@Scheduled`, Quarkus `@Scheduled` and Quartz; robfig/cron and gocron; Rails
Active Job / Sidekiq, `whenever` and Solid Queue; Laravel; Symfony Messenger and
Scheduler; .NET hosted services, Hangfire and Quartz.NET; and CI and platform
cron manifests. Covered by `jobs-config-deps`, `python-jobs`, `spring-jobs`,
`quartz-jobs`, `go-jobs`, `rails-tree`, `laravel-tree-schema-jobs`,
`symfony-jobs`, `dotnet-jobs` and `dotnet-quartz`. No job reader has been
compared with independent ground truth on a real repository. That is a gap in
the evidence, not a known defect. The 2.0 job readers were compared with the
1.x readers on real repositories, and every difference was checked (for
example, Discourse 2 → 417 jobs: 402 of the 406 `Jobs::*` declarations a text
scan finds, the other 4 being intermediate bases named in a gap). The Symfony Messenger and Scheduler readers have not run on a real
repository.

## Recognised, not read

These are detected and reported in the run, but nothing is extracted from them:
- hapi;
- Vue Router/Nuxt, SvelteKit, Remix, Angular and TanStack Router;
- Starlette, Litestar, Sanic, aiohttp and Tornado;
- Hanami and Rust web frameworks;
- Peewee/Tortoise and Rust ORMs;
- Dramatiq.

The list is maintained in supported-stacks.md.
