# Engineering roadmap

The ten most important weaknesses found while establishing the
[baseline](BASELINE.md), ranked, with the fix chosen for each. Rank combines
correctness, reliability, security, performance and user impact against the
V1 acceptance criteria. Effort is a rough size (S = hours, M = a day or two,
L = a week). Status is updated as work lands; nothing is marked done until its
tests pass.

The direction is fixed: a lightweight, local-first CLI. No servers, databases,
accounts or mandatory AI. The optional lanes (MCP, AI, governance) stay as they
are, but get no new investment until the core is reliable.

| # | Weakness | Area | Severity | Effort | Status |
|---|---|---|---|---|---|
| 1 | Drift detection compares rendered Markdown only, and every page embeds one global fingerprint | correctness, user impact | high | M | **done in 1.6.0** (semantic snapshot and `docgen diff`) |
| 2 | A JS/TS config file in the analyzed repository is executed | security | high | S–M | **done in 2.0.0** (read statically by default; execution only with `--allow-config-exec`) |
| 3 | `npx docugen` runs an unrelated third-party package | security, adoption | high | S | **done in 1.6.0** (bin alias, docs, CI and test guard); the name itself is not ours |
| 4 | Accuracy against real repositories is measured by scripts outside the repo, so it can regress silently | reliability | high | M | **done in 1.6.0** (`bench/`) |
| 5 | Guard reporting ignores exemptions and out-of-source security config | security-relevant correctness | medium-high | M | **done in 1.6.0**; Spring Security rules interpreted and gateway guards read in 2.0.0 |
| 6 | Every page is rewritten on any change (global `evidence_fingerprint`) | user impact | medium | S | **done in 1.6.0** |
| 7 | Python, Java, Go, Ruby, PHP and C# are read by pattern matching | correctness | medium | L | **done in 2.0.0 for Java, Kotlin, Go, Ruby, PHP and C#** (syntax trees, measured against independent truth); Python endpoints, models and jobs remain |
| 8 | Large repositories: full in-memory runs, no extraction progress | performance, reliability | medium | M | **profiled; hotspots fixed and progress added in 1.6.0**; `index` memory remains |
| 9 | 30 top-level commands for a tool whose core is four | user impact | low-medium | S | **done in 1.6.0** |
| 10 | Dev-dependency advisories (vitest, mermaid → katex) | security (dev only) | low | S | **vitest done in 1.6.0**; katex accepted, see below |

## 1. Semantic drift detection — done (1.6.0)

**Finding.** In a controlled test (Express fixture: one guard removed, one
endpoint removed, one environment variable added), `docgen check` reported
"7 file(s) would change". It listed `jobs.md`, `schema.md` and
`tech-stack.md`, none of which had changed content. It never said that
`DELETE /orders/:orderId` lost its `auth` middleware.

**Root cause.** `check` compares bytes of rendered pages. Every page's front
matter carries the fingerprint of the whole evidence graph, so any change
anywhere marks every page as changed. Nothing compared the facts.

**Fix.**
- `docs/generated/snapshot.json` is a normalized model with one entity per
  line, no line numbers and no configuration values. `sync` writes it next to
  the pages.
- `diffSnapshots` compares two snapshots by identity and classifies each
  change as `breaking`, `security`, `additive` or `info`.
- `check` now explains stale pages with that list.
- `docgen diff [--base <ref>] [--fail-on breaking,security]` compares the
  working tree with the snapshot committed at a revision, or two snapshot
  files.

Tests in `tests/semantic-drift.test.ts` cover the cases that matter.
Comment-only and line-move edits produce zero changes. Each modification kind
is classified as expected, secrets stay out of the snapshot, `--fail-on` works,
and a missing snapshot at the base is reported.

**Remaining.** See [KNOWN-LIMITATIONS.md § Drift detection](KNOWN-LIMITATIONS.md#drift-detection).
Item 6 (done) removed the page churn that made the file-level list noisy.

## 2. Repository config files are executed — done (2.0.0)

**Finding.** `config/load.ts` imports `docgen.config.{ts,mts,mjs,js,cjs}` with
`jiti`, which runs it. Running Docugen on an untrusted repository that ships
such a file executes that repository's code. That breaks the rule "never
execute analyzed code", and the threat model does not mention it.

**Options.**
- (a) Require explicit trust: execute a JS/TS config only when it is named
  with `--config` or when `DOCGEN_TRUST_CONFIG=1` is set. Otherwise stop with
  a clear error that suggests `docgen.config.json`.
- (b) Keep the current default, and add `--no-config-exec` for CI and for
  running on someone else's code.

Option (a) is safer. It breaks repositories that rely on a TS config, so it
needs a migration note and probably a major version. **Decision needed from the
maintainer.**

**Done in 1.6.0:** option (b). `--no-config-exec` / `DOCGEN_NO_CONFIG_EXEC=1`
refuses a code config with `config-exec-refused` before anything in it runs.
JSON config still works. `tests/config-exec.test.ts` proves the file is never
evaluated: its config writes a marker file when run, and the marker must not
exist.

**Done in 2.0.0, a stricter form of option (a).** A JS/TS config is read from its
syntax tree (`src/config/static-config.ts`), so the plain-object configs almost
every repository has keep working with nothing executed, and no flag is needed.
A config that needs execution is refused with the line at fault. Execution
needs `--allow-config-exec` / `DOCGEN_ALLOW_CONFIG_EXEC=1`, which
`--no-config-exec` overrides. This is the major version's breaking change; the
migration note is [upgrading-to-2.md](../upgrading-to-2.md). Covered by
`tests/config-exec.test.ts` and `tests/static-config.test.ts`.

## 3. `npx docugen` resolves to someone else's package

**Finding.** `npm view docugen` shows an unrelated package
(`docugen@0.0.0`, "Opionated blazing-fast documentation generator"). Anyone who
types `npx docugen extract` (including from this project's own product brief)
downloads and executes it. The docs mostly use `npx @pavanyn/docugen`, which is
correct.

**Fix.**
- **Done.** Added `docugen` as a second `bin` name, so `npx docugen` runs this
  CLI wherever `@pavanyn/docugen` is installed (npx prefers a local bin).
  The packed-artifact CI job asserts `npx --no-install docugen --version`.
- **Done.** The README now says that the unscoped name is unrelated.
- **Done.** `tests/package-bin.test.ts` fails if user-facing docs ever tell
  someone to run the unscoped package.
- **Not solvable in code:** on a machine *without* the package,
  `npx docugen` still fetches the unrelated package. Only owning the npm name
  would change that (an npm name dispute, or publishing under it). That is the
  maintainer's call.

## 4. No reproducible accuracy suite — done (1.6.0, extended in 2.0.0)

**Finding.** Accuracy on real repositories is real: 292/292 mealie endpoints,
guards and columns; 291/291 immich spec operations. But it is measured by
scripts kept outside the repository. One of those scripts was itself out of date
(it ignored guards inherited through `include_router`) and reported 251/292
until it was replaced. A regression in a reader would not be caught by CI.

**Fix.** Commit a `bench/` directory with:
- a manifest of public repositories pinned to commits;
- the AST-only truth scripts (they parse and never import or execute the
  target);
- a runner that prints precision and recall per extractor.

Run it manually or nightly. It needs network to clone, so it is not part of the
offline unit suite. Record results in BENCHMARKS.md.

**Done.**
- `bench/manifest.json` pins mealie and immich.
- The `bench/truth/` scripts parse with Python's `ast` and never import the
  target. The FastAPI one now derives router-class guards from the syntax
  tree instead of hard-coding mealie's class names, and still reproduces the
  earlier 292-route truth exactly.
- `bench/run.mjs` clones at the commit, runs docgen with `--no-config-exec`,
  compares `snapshot.json`, prints precision and recall, and exits 1 below a
  minimum.
- First run from fresh clones:
  - mealie: 292/292 endpoints, 292/292 guard sets, 54/54 tables, 488/488
    columns.
  - immich: 291/291 spec operations (recall 1). Precision is 0.945, because 17
    real routes are absent from the spec (served outside `/api` or marked
    `@ApiExcludeEndpoint()`, checked).
- Next step: add a Django, Spring and Express repository with an equally
  independent truth.
- **2.0.0:** immich precision is 1 (291 of 291), because routes hidden on
  purpose (`@ApiExcludeEndpoint()`) are marked `specExcluded` and scored
  separately. Twelve repositories were added: eShop, firefly-iii, photoprism,
  portainer, klaw and forem for endpoints, and spring-petclinic-rest,
  symfony/demo, jellyfin, bitwarden-server, mastodon and chatwoot for schema.
  New check kinds were added for them. Django and Express still have no
  entry.

## 5. Guard reporting

**Finding.** Guards are reported as declared in code. A global NestJS guard is
shown on every route even where a `@Public()` decorator exempts the route.
Spring Security `HttpSecurity` chains are not read at all. Either way, the
Middleware column can be wrong about access control, which is the
security-relevant fact users look for.

**Done.**
- **NestJS:** decorator factories that call `SetMetadata` are found anywhere in
  the repository. Their uses on a controller or route are listed in the guard
  column as written, for example `@Authenticated({ public: true })` or
  `@Roles('admin')`. A global guard that injects a `Reflector` is labelled
  `(global, reads route metadata)`. On immich, `POST /api/auth/login` now reads
  `AuthGuard (global, reads route metadata)`, `@Authenticated({ public: true })`
  instead of an unqualified `AuthGuard (global)`. All 291/291 spec operations
  are still matched.
- **Spring:** a `spring-security-config-not-read` gap points at the first use of
  `HttpSecurity` / `SecurityFilterChain` / `WebSecurityConfigurerAdapter`, never
  at an import or a comment. On mall it found both `SecurityConfig.java` files.
  Endpoint counts are unchanged on mall, cal.com and bitwarden.
- **2.0.0: Spring Security rules are interpreted.** Chains are applied
  first-match by URL pattern, with conditional chains labelled and unreadable
  rules carried as caveats. The 1.6.0 gap now fires only for configuration that
  cannot be placed in a chain. mall: 238 endpoints gain a label.
- **2.0.0: guards applied in front of the code.** Kong, Kubernetes Ingress,
  Gateway API, Traefik, nginx, Envoy, Istio, AWS API Gateway and Azure API
  Management configuration committed in the repository adds its guards to the
  endpoints it reaches. ASP.NET policies show their requirements. Laravel and
  Symfony controller-level guards are read.
- **Tests:** `tests/nest-application.test.ts` and
  `tests/spring-security-config.test.ts`.

## 6. Page churn from a global fingerprint

**Finding.** Every page's front matter has `evidence_fingerprint` for the whole
graph, so any change rewrites every page and every pull request touches all of
them.

**Done.** `evidence_fingerprint` is now the SHA-256 of the page's own content,
with that line left out (`scopePageFingerprint` in `render/markdown.ts`). It is
applied wherever pages are produced (`renderAll`, `writeAll`,
`computeExpectedFiles` and the behaviour writer), and it is idempotent, so
`extract`, `sync` and `check` agree. `tests/page-fingerprint.test.ts` removes one
guard and asserts that only `api.md` and `snapshot.json` change. Upgrading
rewrites every page once.

## 7. Heuristic readers — done for Java, Kotlin, Go, Ruby, PHP and C# (2.0.0)

**Finding.** Six languages are read by pattern matching (marked low
certainty). It holds up on the measured repositories, but unusual formatting
(decorators split across lines in unexpected ways, string concatenation in
paths) is where misses come from, and a miss produces no gap.

**Fix (original plan).** Python first. The tree-sitter Python grammar is
already vendored (WebAssembly) and used for Django. Move FastAPI and Flask
decorator reading onto the syntax tree, keep the mealie and polar results as
the regression bar, and only then consider other languages.

**What 2.0.0 did instead.** The other languages were rewritten first. Java,
Kotlin, Go, Ruby, PHP and C# endpoints, schema and jobs now read tree-sitter syntax trees through a
shared layer (`src/parse/tree-sitter.ts`, grammars vendored as WebAssembly). The
old text lexers are deleted. Each rewrite was checked two ways:
- run side by side with the old reader on real repositories, explaining every
  difference;
- measured against independent truth in `bench/` (eShop, firefly-iii,
  photoprism, portainer, klaw, forem, and six schema entries).

Results are in BENCHMARKS.md and the 2.0.0 CHANGELOG. Examples: Discourse's
routes under `scope path: nil` were all marked unresolved (1,712 → 4), Rails
jobs that inherit `perform` were missed without a gap (Discourse: 2 → 417
jobs), and gorilla/mux, recognised but not read before, is now read
(portainer: 0 → 297 endpoints).

**Remaining.** Python endpoints, models and jobs (FastAPI, Flask, Django, DRF,
SQLAlchemy, Celery and the rest) are still pattern matchers. Move them next,
with mealie (`bench/`) and polar as the regression bar. The Python symbol
graph and Django's `@api_view` binding already use the WebAssembly grammar.

**Done so far (measured, not speculative).** The FastAPI and Flask readers were
probed with awkward but valid code:
- decorators split over lines;
- comments inside arguments;
- quotes inside paths;
- stacked decorators;
- docstrings containing route-like text;
- tuple `methods=`;
- blueprint prefixes.

Three real misses were found and fixed, each with a test in
`tests/fastapi-route-forms.test.ts`:
- `api_route(...)` and `add_api_route(...)` were dropped without a gap. They
  are now read, including `methods=`, `endpoint=` and `dependencies=`.
- `"/v1" "/health"` (adjacent literals) produced a gap instead of the path.
- A `methods=` that cannot be evaluated is now a `route-methods-unresolved`
  gap.

Mealie and immich results are unchanged (bench), and so are the 61 existing
FastAPI and Python endpoint tests.

Moving the readers onto the syntax tree is **not started**. With no further
measured misses, a rewrite of working, tested readers is not justified yet.

**Second probe round: Django, Spring and Express.**
- **Spring:** no misses. Multi-path `@RequestMapping`, constants,
  `method = {POST, PUT}`, multi-line annotations and commented-out mappings
  were all handled.
- **Django:**
  - `@login_required` and its relatives on function views, and
    `LoginRequiredMixin`-style bases and `@method_decorator(...)` on class
    views, were not read at all. Every Django view showed no access control
    unless it was DRF.
  - Adjacent-literal paths dropped the route.
- **Express:**
  - `router.route(path).get(...).put(...)` produced nothing.
  - Path arrays were a gap.
  - An inline router inside `use()` is still unread (recorded in
    KNOWN-LIMITATIONS).

All but that last item are fixed, with tests in
`tests/probe-regressions.test.ts`.

**Measured on real repositories** (`docgen diff` between snapshots from the
build before and after these fixes):

| Repository | Change |
|---|---|
| directus, mastodon, mall | none |
| netbox | 37 endpoints now show `LoginRequiredMixin` / `UserPassesTestMixin` (checked: `NotificationsView(LoginRequiredMixin, View)`, `BaseRQView(UserPassesTestMixin, View)`) |
| sentry | 21 endpoints now show `login_required` (checked: `confirm_email` is decorated with it) |
| polar | 135 backoffice endpoints added, all `api_route(..., methods=["GET", "POST"])` (68 GET, 67 POST), plus two honest new gaps: `methods=[callback_method]` and an include of a function parameter |

**Third probe round: Rails, Laravel, Go and ASP.NET. No defects found.**
- **Rails:** nested `resources` with `only` / `except`, `member` routes,
  `namespace`, `scope module:`, `match via: [...]`, singular `resource`, and
  `before_action ... only:` per action.
- **Laravel:** middleware and prefix groups, `apiResource()->only()`,
  `Route::match`, a multi-line closure route, `Route::controller()` groups.
- **Go (Gin):** groups with middleware and constant prefixes, multi-line
  registrations, `Handle(http.MethodPatch, ...)`, `Any`, and Go 1.22
  `ServeMux` method patterns.
- **ASP.NET:**
  - `[Route("api/[controller]")]`;
  - class `[Authorize]` overridden by `[AllowAnonymous]`;
  - combined attributes such as `[HttpDelete("{id}"), Authorize(Roles = ...)]`;
  - `MapGroup().RequireAuthorization()`, `MapMethods` and `.AllowAnonymous()`.

All were read as written, and commented-out routes were ignored everywhere.

One behaviour was silent. A repository whose `composer.json` requires
`laravel/framework`, with `routes/*.php` but no `artisan` file, was reported as
Laravel, and its routes page was empty without explanation. It now gets a
`laravel-app-root-not-found` gap naming the route file, which also covers a
Laravel package that ships routes. koel is unchanged (`docgen diff`: 0
changes).

**Express `use()` middleware (found while fixing inline routers).** Middleware
applied with `app.use(mw)`, `router.use(mw)` or `use('/admin', requireAuth,
adminRouter)` never reached the routes, so a route protected that way showed
no guard. It is now applied the way Express runs it:
- in registration order, so a route declared before `app.use(authenticate)`
  does not get it;
- by path prefix;
- through nested mounts.

Request plumbing is left out. On directus, every route now shows
`authenticate` where it applies. Routes registered before it (`/`,
`/server/ping`, `/.well-known/*`) correctly do not; this was checked against
the order in `api/src/app.ts`. On mastodon, the streaming route now shows
`authenticationMiddleware`.

A new section of `api.md` lists the middleware every route of an application
shares, once, so rows show only what differs. `snapshot.json` keeps the full
list per endpoint, so `docgen diff` still reports an app-wide guard being
dropped.

**Status at 1.6.0.** Every endpoint reader had been probed, and the defects
found were fixed and tested. 2.0.0 then moved every non-Python reader onto
syntax trees (above).

## 8. Large repositories

**Measured.**
- getsentry/sentry (about 23,000 files) is the largest measured run. See
  [BENCHMARKS.md](BENCHMARKS.md).
- polarsource/polar peaks at about 1 GB.
- Every `check` re-reads the whole repository.
- There is no progress output during extraction.

**Plan.**
- Profile where the sentry run spends time and memory before changing anything.
- Add phase-level progress on stderr.
- Consider incremental extraction only if profiling shows that re-reading
  dominates.

**Done.**
- **Profile:** a V8 CPU profile of `extract` on sentry (112.8 s sampled)
  showed `mergeEvidence` in the graph builder at 12.1 s, the largest single
  function. It re-sorted a node's whole evidence list on every add, which is
  quadratic for nodes such as `package:react`.
- **Fix:** evidence is now collected once and sorted once. Measured
  sequentially on the same machine:
  - `extract`: 107.7 / 101.2 s before, 89.0 / 86.5 s after (about 15%
    faster).
  - `index --no-symbols`: 223 s before, 149 s after.
  - Peak memory is unchanged within its run-to-run noise.
  - The graphs are identical: byte for byte on mall, polar and cal.com, and
    node for node on sentry. Sentry's gap *order* differed between runs, which
    exposed a separate determinism bug, now fixed (`compareGaps`).
- **Progress:** each phase and extractor is reported on stderr when running on
  a terminal.

**Memory, measured with a heap cap instead of peak RSS.** `index` appeared to
need about 6 GB on sentry. Under `--max-old-space-size=3072`, a fresh index
completed, but every *incremental* rerun ran out of memory. That includes a
rerun with no changes, which is the commonest case. Two causes, both fixed:
- **The partition planner** expanded every edge into all (source file × target
  file) pairs. A hub node such as `package:react` made that hundreds of
  millions of pairs: 46 s and about 3.8 GB to plan a 2-partition rebuild. It
  now walks the same relation on demand: 0.38 s, about 63 MB, the same plan.
  `tests/partition-invalidation.test.ts` checks equivalence against the old
  algorithm.
- **The cache check** parsed the previous 71 MB graph next to the merged
  partitions. It now compares bytes.

A no-change rerun is now a 10 s cache hit using 868 MB. A one-file change
completes within 3 GB.

**Remaining.**
- A scoped incremental `index` still costs about as much as a fresh one,
  because most extractors read every file regardless of the partition scope.
  Scope them before calling incremental indexing fast.
- `extract` peaks at 1.7–3.3 GB depending on the run.
- The next hotspots in the profile are the TypeScript parser (17% of samples,
  mostly `js-routers` and `ts-ast`) and Python model scanning (about 10 s).


## 9. Command sprawl

**Finding.** `docgen --help` lists 30 commands. The core of a lightweight CLI
is `extract`, `sync`, `check` and `diff`, and new users cannot tell them from
`pilot`, `fleet`, `legacy` or `walkthrough`.

**Done.** `docgen --help` groups commands into four sections: core (no model,
no network), AI mode, evidence graph and agents, and advanced. Nothing was
removed or renamed, and subcommand help is unchanged. A command left out of
`HELP_GROUPS` still appears, under "Other". `tests/cli-help-groups.test.ts`
checks that every command appears exactly once and that the group list names
no command that does not exist.

## 10. Dev-dependency advisories

**Finding.** `npm audit` reports 0 issues in production dependencies, and 5 in
dev dependencies: vitest (moderate), @vitest/mocker (moderate) and
mermaid → katex (low). They affect only contributors running tests.

**Done for vitest.**
- `vitest` and `@vitest/coverage-v8` are now 4.1.12 (same major, published
  2026-10-15). That clears the three moderate advisories, including
  `@vitest/mocker`.
- npm 10.9.9 crashes resolving vitest's optional peers (`Cannot read
  properties of null (reading 'edgesOut')` in arborist). The lock was therefore
  computed with npm 11.6.2 in a scratch worktree, and only the changed entries
  were merged in, so the platform binaries keep their `libc` fields.
- Verified with `npm ci`, all 3,065 tests and the coverage run (92.8% of
  statements).

**Accepted for now: katex (2 low advisories) through mermaid.**
- The fix requires mermaid 12.4.0. That is a new major, needs Node ≥ 22.12,
  and was published 2026-11-27, three days before this check.
- mermaid is a dev dependency used only to parse Docugen's own generated
  diagrams in tests. No untrusted math is rendered, and production
  dependencies are unaffected (`npm audit --omit=dev`: 0).
- Revisit once mermaid 12 has been out for a few weeks.

## Later, on demand

These are recorded as extension points, not V1 work:
- GraphQL and tRPC readers (operations done in 1.6.0).
- Multi-repository analysis.
- A GitHub App.
- Enterprise policy packs.
- A hosted dashboard.
