# Supported stacks

docgen separates *recognising* a technology from *being able to read* it. This
page lists both, so you know before you run it what your repository will get.

Whatever is on this page, the run itself tells you the same thing for your
repository: `docgen extract` prints a `Detected stack` block, marks each
technology `ok` or `gap`, and writes the gaps at the top of
`docs/generated/README.md`.

## What is read today

| Page | Languages and frameworks |
|---|---|
| **Screens** (`routes.md`) | Next.js App Router and Pages Router, React Router |
| **API endpoints** (`api.md`) | **JavaScript / TypeScript:** Express, Fastify, Koa, Hono, NestJS, Next.js route handlers and Pages API, Vercel functions. **Python:** FastAPI, Flask, Django urlconfs, Django REST Framework routers and generic views. **Java / Kotlin:** Spring MVC controllers. **Go:** Gin, Echo, Fiber, chi, `net/http` method patterns. **Ruby:** Rails routes. **PHP:** Laravel routes. **C#:** ASP.NET Core controllers and minimal APIs. Plus a cross-check against any OpenAPI or Swagger file. |
| **API operations** (`api.md`, method `QUERY` / `MUTATION` / `SUBSCRIPTION`) | **tRPC:** router trees across files, `mergeRouters`, procedures declared in their own file; guards from the procedure builder (`protectedProcedure`) and `.use(...)`. **GraphQL:** schema files (`.graphql`, `.gql`, `.graphqls` incl. gqlgen) and `gql` template literals; NestJS / type-graphql code-first resolvers; Strawberry (incl. strawberry-django) and Graphene. Guards from directives, `@UseGuards` / `@Authorized`, `permission_classes`, and resolver decorators. |
| **Database schema** (`schema.md`) | Prisma, Drizzle, Knex migrations, MikroORM, Mongoose, TypeORM, Sequelize, SQL migrations (DDL), Django models, SQLAlchemy (declarative, 2.0 typed, Flask-SQLAlchemy, Core `Table`), SQLModel, JPA entities, GORM structs, Rails `db/schema.rb`, Laravel migrations, EF Core |
| **Background jobs** (`jobs.md`) | BullMQ, Bull, Agenda, node-cron, node-schedule, AMQP consumers, Celery tasks and beat schedules, RQ, APScheduler, Spring `@Scheduled` and Kafka / RabbitMQ / JMS / SQS listeners, Rails ActiveJob / Sidekiq and `whenever` schedules, Laravel queued jobs and scheduler, .NET hosted services and Hangfire, GitHub Actions schedules, Vercel and platform cron manifests |
| **Configuration** (`config.md`) | Environment variables read from JavaScript, TypeScript and Python source, and declared in `.env.example`-style files (names only, never values) |
| **Module graph** (`diagrams/modules.mmd`) | JavaScript and TypeScript imports |

Authentication is shown in the **Middleware** column of `api.md` wherever the
framework declares it in code: Express middleware, NestJS guards and
module-bound middleware (`consumer.apply(...).forRoutes(...)`), Flask
decorators such as `login_required`, DRF `permission_classes`, Spring
`@PreAuthorize` / `@Secured`, Gin `Use(...)` chains, Fastify hooks, Koa and
Hono middleware, Rails `before_action`, Laravel route middleware, and ASP.NET
`[Authorize]` / `RequireAuthorization()`.

## How each language is read

| Language | Method | Marked as |
|---|---|---|
| JavaScript, TypeScript | The TypeScript compiler's syntax tree | `ast`, high certainty |
| Prisma, SQL, OpenAPI, Rails `schema.rb` | A dedicated parser for the format | high certainty |
| Python, Java, Kotlin, Go, Ruby, PHP, C# | Pattern matching over comment-stripped source | `regex`, low certainty, shown as `~heuristic` |

The heuristic readers are deliberately conservative. When a route path or
schedule is computed at runtime, they record a gap that names the file and line
rather than guess a value. A heuristic row is still a link to real code; treat
it as "verify once" rather than "trust blindly".

## Recognised, not yet read

If your repository uses one of these, docgen says so in its output and the
matching page will be incomplete:

- **Web and API:** hapi, MedusaJS, TanStack Router,
  Vue Router / Nuxt, Angular, SvelteKit, Remix, Starlette / Litestar / Sanic /
  aiohttp / Tornado, gorilla/mux, Sinatra, Symfony, Quarkus / Micronaut, Ktor,
  Actix / Axum / Rocket / Warp
- **ORMs:** Peewee / Tortoise ORM, Diesel / SeaORM / SQLx
- **Job runners:** Dramatiq

Anything not on this page at all is not detected: the pages will be empty and
nothing will say why. If you hit that, please open an issue naming the
framework.

## Known limits of the readers

- **Test code is skipped** by every reader added since 1.1 (Python, Java,
  Kotlin, Go, Ruby, PHP, C#, Fastify, Koa, Hono, Drizzle, Knex), so a stub
  application declared inside a test is not documented as the real one.

- **Spring:** functional routes (`RouterFunctions`), JAX-RS, mappings declared
  on an interface, `@Embedded` columns and `@JoinTable` join tables are
  reported as gaps, not documented. Kotlin entities whose properties are in the
  primary constructor are not read.
  Access rules in a Spring Security `HttpSecurity` / `SecurityFilterChain`
  configuration are not interpreted; a `spring-security-config-not-read` gap
  points at it, so an empty guard column is not read as "unprotected".
- **Go:** a call is treated as a route only when its receiver is proven to be
  a router. Routes registered in a loop, or through a router the reader cannot
  follow, are listed with a gap and without their mount prefix.
  Table names follow GORM's default pluralisation and ignore a custom
  `NamingStrategy`.
- **Django:** columns inherited from a base class outside the repository (for
  example `AbstractUser`) are not listed, and the page says so. DRF nested
  routers and `get_permissions()` are not followed.
- **Flask:** `MethodView` and Flask-RESTX `Resource` classes under a route
  decorator are read; `add_url_rule` and Flask-RESTful `add_resource` are
  reported as gaps.
- **Jobs:** an RQ or Celery task enqueued by a computed name is a gap, because
  the target cannot be known without running the code.
- **Rails:** routes from `devise_for` and mounted engines are gaps. The schema
  comes from `db/schema.rb`; migrations are never replayed, so a repository
  without that file gets a gap instead of tables.
- **Laravel:** migrations are folded in filename order; raw SQL and unknown
  Blueprint methods are gaps. Lumen-style `$router->get(...)` is not read.
- **ASP.NET:** conventional (attribute-less) MVC routes, Carter, FastEndpoints,
  gRPC and SignalR are gaps. EF Core owned types, table-per-hierarchy
  subclasses and many-to-many join tables are not listed.
- **Fastify, Koa, Hono:** a route is read only on an instance the reader can
  prove came from the framework; routers held on class properties are not read.
- **Drizzle, Knex:** computed table names, loops and raw SQL inside a migration
  are gaps.
- **SQL migrations:** rollback files (`.down.sql`, `.undo.sql`, `down/`) are
  ignored, so only the forward history is replayed.

## Measured on real repositories

Each number is the count docgen extracted against the count found by searching
the source for the framework's own route and model declarations. These are public sample applications, chosen before the
readers were written.

| Repository | Stack | Endpoints | Tables |
|---|---|---|---|
| gothinkster/node-express-realworld-example-app | Express, Prisma | 20 of 20 | 4 of 4 |
| lujakob/nestjs-realworld-example-app | NestJS, TypeORM | 21 of 21 | 5 of 5 |
| fastapi/full-stack-fastapi-template | FastAPI, SQLModel | 23 of 23 | 2 of 2 |
| miguelgrinberg/microblog | Flask, Flask-SQLAlchemy | 27 of 27 route decorators (35 method and path pairs) | 6 of 6 |
| gothinkster/django-realworld-example-app | Django, DRF | 20 extracted, plus `/admin` recorded with a gap (not hand-counted) | 5 of 5 |
| spring-projects/spring-petclinic | Spring Boot, JPA | 17 of 17 | 6 of 6 entities (the `@JoinTable` join table is not listed) |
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
| dotnet/eShop | ASP.NET Core minimal APIs, EF Core | 31 of 31 | 10 tables |

A sample application is smaller and more conventional than a production
codebase. Expect more gaps on a large repository, and read them: each one is a
specific place where the code does something the reader could not prove.

### Measured on large repositories

Release 1.4.0 was checked on eleven production codebases. For each, the
extracted counts were compared with the framework declarations found by
searching the source, and every gap kind was sampled to decide whether it was
a fair report or a reader bug. The bugs found are fixed in 1.4.0.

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

The 17 extra routes docgen lists are real: immich serves them outside `/api`
or marks them `@ApiExcludeEndpoint()`, which keeps them out of its spec.
