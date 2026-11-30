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
  - **GT** means independent ground truth (an AST walk of the target, or its
    own generated OpenAPI spec), compared item by item.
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
| **Spring Boot** | yes (pattern) | `@PreAuthorize`, `@Secured` | `spring-app` | `spring-endpoints`, `spring-jobs`, `jpa-schema` | SC: spring-petclinic 17/17, mall 246/246 | `@RestController` + `@RequestMapping` / verb mappings, constants in paths. Not read: `RouterFunctions`, JAX-RS, `HttpSecurity` chains (reported as a gap) |
| **ASP.NET Core** | yes (pattern) | `[Authorize]`, `RequireAuthorization()` | `aspnet-app` | `aspnet-endpoints`, `aspnet-conditional-routes`, `efcore-*`, `dotnet-jobs` | SC: aspnetcore-realworld 19/19, TodoApi 11/11, eShop 31/31, bitwarden 748 | attribute-routed controllers, minimal APIs, `MapGroup` chains. Not read: conventional routes, Carter, FastEndpoints, gRPC |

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
| Go (Gin, Echo, Fiber, chi, net/http) | `go-gin-app` | `go-endpoints`, `go-route-constants`, `go-routes-package-vars`, `go-any-method` | SC: golang-gin-realworld 20/20, photoprism 196 |
| Rails | `rails-app` | `rails` | SC: rails-realworld 19/19, mastodon 783 |
| Laravel | `laravel-app` | `laravel`, `laravel-route-loops`, `laravel-migration-branches` | SC: laravel-realworld 22/22, koel 319 |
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
| JPA | `spring-app` | `jpa-schema` | SC: spring-petclinic 6/6 entities |
| GORM | `go-gin-app` | `gorm-schema`, `gorm-migration-tag` | SC: photoprism 229 |
| EF Core | `aspnet-app` | `efcore-entities`, `efcore-schema` | SC: bitwarden 72 |
| Rails `schema.rb`, Laravel migrations | `rails-app`, `laravel-app` | `rails`, `laravel-migration-branches` | SC: mastodon 123/123, koel 39 |

## Jobs

BullMQ, Bull, Agenda, node-cron, node-schedule and AMQP (`jobs-service`);
Celery, RQ and APScheduler (`python-jobs-app`); Spring listeners; Rails
ActiveJob/Sidekiq; Laravel; .NET hosted services and Hangfire; and CI and
platform cron manifests. Covered by `jobs-config-deps`, `python-jobs`,
`spring-jobs` and `dotnet-jobs`. No job reader has been compared with
independent ground truth on a real repository. That is a gap in the
evidence, not a known defect.

## Recognised, not read

These are detected and reported in the run, but nothing is extracted from them:
- hapi;
- Vue Router/Nuxt, SvelteKit, Remix, Angular and TanStack Router;
- Starlette, Litestar, Sanic, aiohttp and Tornado;
- gorilla/mux, Sinatra, Symfony, Quarkus/Micronaut, Ktor and Rust web
  frameworks;
- Peewee/Tortoise and Rust ORMs;
- Dramatiq.

The list is maintained in supported-stacks.md.
