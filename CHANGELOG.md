# Changelog

All notable changes to Docugen are documented here.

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
