# Changelog

All notable changes to Docugen are documented here.

## Unreleased

### Fixed

Found by running 1.3.2 on three large repositories: getsentry/sentry (23k
files), calcom/cal.com (113 workspaces) and mastodon/mastodon.

- **Python: imports wrapped in parentheses.** `from x import (` followed by
  one name per line — the layout Black and Ruff produce — bound no names, so
  every view imported that way had undetermined verbs. On Sentry, endpoints
  recorded as `ALL` fell from 540 to 226; most of the rest are catch-all and
  function views that really do accept every method.
- **Django and DRF: names re-exported by a package.** A view or base class
  imported from a package whose `__init__.py` only re-exports it is now
  followed to the module that defines it.
- **NestJS: `@Controller({ path })`.** The options-object form, and arrays
  of paths, now set the route prefix. Before, it was dropped without a gap:
  every cal.com v2 endpoint lost its `/v2/...` prefix and 42 were listed as `/`.
- **Prisma: `view` blocks.** These are now listed with kind `view` instead of
  being skipped without a gap.
- **Duplicate-endpoint warnings for gated routes.** Routes gated by a Rails
  `constraints:` (option, block or `with_options`) and NestJS controllers
  that declare an API `version` are no longer reported as competing, unless an
  ungated route comes before them in the same file.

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
