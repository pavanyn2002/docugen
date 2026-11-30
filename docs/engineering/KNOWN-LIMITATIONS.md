# Known limitations

These limits hold at the version in [BASELINE.md](BASELINE.md). Limits of an
individual framework reader (for example, which Spring or Rails constructs
become gaps) are listed in
[supported-stacks.md § Known limits of the readers](../supported-stacks.md#known-limits-of-the-readers)
and are not repeated here. This page covers limits that cut across readers.

Each item says whether the run reports it, because an unreported limit is
worse than a reported one.

## Analysis

| Limit | Reported in the run? |
|---|---|
| **Static analysis only.** Routes registered at runtime cannot be seen: a plugin system, a database-driven router, or netbox's `get_model_urls`. Two common forms are read: an Express route table that is a literal in the same file (`routes.forEach(r => router[r.method](r.path, …))`, `for (const { method, path } of [...])`), and `app['get'](…)`. | Partly. A computed Express registration (`app[plugin.verb](…)`) is a `route-registered-dynamically` gap, and so are FastAPI paths and Flask `add_url_rule` calls that cannot be evaluated. A registration with no recognisable call site is invisible. |
| **Runtime traffic is not captured.** Docugen has no sensor or proxy. `docgen traffic` compares a log, HAR or route list that you supply with the code, offline. It finds routes that traffic reached but the code does not declare, and declared routes that traffic never reached. Its coverage is only as good as the traffic sample. | `docgen traffic` lists both, and `--fail-on-unknown` fails on undeclared routes. |
| **Heuristic readers for Python, Java, Kotlin, Go, Ruby, PHP and C#.** They are pattern matchers over comment-stripped source, not parsers, so unusual formatting can be missed. | Rows are marked `~heuristic` (low certainty). A missed declaration is not reported. |
| **Framework versions are not detected.** A reader matches syntax, not a version range. Support for a version means only that the syntax that version uses was tested. See [FRAMEWORK-COMPATIBILITY.md](FRAMEWORK-COMPATIBILITY.md). | No. |
| **Request and response shapes are names, not structures.** `api.md` names the DTO, zod schema or model; it does not expand its fields. | Not applicable. The output never claims fields. |
| **Guards are what the code declares.** A guard applied by a reverse proxy or gateway is not seen. A NestJS global guard that reads route metadata is labelled `(global, reads route metadata)` and listed with the route's metadata decorators (`@Public()`, `@Authenticated({ public: true })`). What the guard then decides from them is not interpreted. Spring Security `HttpSecurity` / `SecurityFilterChain` rules are not interpreted. | NestJS: yes, through the label. Spring: yes, a `spring-security-config-not-read` gap at the configuration. A proxy or gateway: no. |
| **gRPC, WebSocket and SignalR APIs are not read.** GraphQL and tRPC operations are read (since 1.6.0), but only the operations: GraphQL object types and their fields, resolvers composed at runtime (schema stitching, plugin schemas), and tRPC v9's `createRouter().query('name', …)` style are not. | Yes: unread APIs are listed as recognised; a runtime-composed GraphQL root base or an unfollowable tRPC router entry is a gap. |
| **Express middleware applied conditionally** (`if (env.RATE_LIMITER_ENABLED) app.use(rateLimiter)`) is shown as always applied; the condition is runtime configuration. Request plumbing (body parsers, `cors`, `helmet`, `morgan`, `compression`, `cookie-parser`, static files) is deliberately not listed. | No for the condition; the plumbing list is in `src/extract/endpoints/express.ts`. |
| **FastAPI routes registered on an app passed in as a function parameter** (polar's `app.add_api_route("/openapi.json", ...)` inside a setup function) are not documented. | Partly: an `include_router` of a parameter is a gap; a route on one is not. |
| **Laravel without an `artisan` file**: routes are read only from an application root (where `artisan` is). A package that ships routes, or an unusual application layout, is not read. | Yes: a `laravel-app-root-not-found` gap names the route file. |
| **Configuration is names only.** Values from `.env` files are never read. Defaults are recorded only when they are literal fallbacks in code and the name is not secret-shaped. | Not applicable. |
| **The module graph covers JavaScript and TypeScript only.** | Yes: `modules.mmd` is empty for other languages. |

## Drift detection

| Limit | Reported? |
|---|---|
| `snapshot.json` has to be committed before `docgen diff --base <ref>` can compare against `<ref>`. A repository that upgrades has nothing to compare against until its first `sync` with this version is committed. | Yes: `snapshot-missing-at-base`, with the remedy. |
| A renamed guard (`auth` to `requireAuth`) is reported as one removed and one added. The tool cannot prove the two are equivalent. | Yes, both changes are listed. |
| Shapes are compared by name. Changing the fields inside `CreateOrderDto` without renaming it is not a contract change in the snapshot. | No. |
| Consumers outside the repository (other services calling a removed endpoint) are not known. | No. |
| Classifications such as `breaking` are rules over the extracted facts (see `src/drift/diff.ts`), not proof of client impact. | Not applicable. |

## Security

| Limit | Reported? |
|---|---|
| **A `docgen.config.{ts,mts,mjs,js,cjs}` in the analyzed repository is executed by default** (through `jiti`). `docgen.config.json` is parsed, never executed. | The switch exists: `--no-config-exec` / `DOCGEN_NO_CONFIG_EXEC=1` refuses the file before running it. It is not the default yet; see roadmap item 2. |
| Code defaults for configuration are recorded only when the name is not secret-shaped (`src/privacy/redact-keys.ts`) **and** the value has a plainly benign shape: a boolean, small number, short lowercase word, local URL or plain path (`src/privacy/benign.ts`). A real secret that is a short lowercase word, under an innocuous name, written as a literal fallback in code, would still be rendered in `config.md` and `snapshot.json`. | No. |
| The AI lane sends source excerpts to whatever backend is configured. It is off by default and never runs from `extract`, `sync`, `check` or `diff`. | Yes: the commands that call a model say so in `--help`. |

## Performance

| Limit | Reported? |
|---|---|
| The whole repository is held in memory during a run. On getsentry/sentry (about 23,000 files), `extract` completes within a 1.5 GB heap, and `index --no-symbols` within 3 GB both fresh and incremental (measured, see BENCHMARKS.md). Larger repositories may need `NODE_OPTIONS=--max-old-space-size=…`. | Progress is shown per phase and extractor on a terminal. Memory is not reported. |
| `extract`, `check` and `sync` re-read the whole repository on every run. Incremental partitions exist only for `docgen index`, and even there a one-file change on sentry took 97 s against 94 s for a fresh index: most extractors still read every file in a scoped run. | No. |

## Packaging

| Limit | Reported? |
|---|---|
| The unscoped npm name `docugen` belongs to an unrelated package. On a machine where `@pavanyn/docugen` is not installed, `npx docugen …` downloads and runs that package. Where it is installed (a project dependency), `npx docugen` and `npx docgen` both run this CLI. To run without installing, use `npx @pavanyn/docugen …`. | The README says so. |
| `tree-sitter` and `tree-sitter-python` are native addons. On a platform without a prebuilt binary, installing needs a C++ toolchain. | npm prints the build error. |
| `typescript` (23 MB) is a runtime dependency, because JS/TS sources are parsed with the compiler API. | Not applicable. |
