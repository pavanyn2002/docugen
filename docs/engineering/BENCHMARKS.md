# Benchmarks

Measured numbers only. Each table says what was run, on what and when. Do not
compare numbers across environments. Re-measure on the same machine before and
after a change that claims to make something faster.

## Environment for the 2026-11-30 baseline

- Cloud container: 4 vCPU, 16 GB RAM, Linux 6.18, Node 22.23.5, npm 10.9.9.
- Shared and not isolated. Timings vary by roughly ±20% between runs, judging
  from repeat runs of the same repositories in earlier sessions, which ranged
  from 22 to 31 s for cal.com.
- Docugen 1.5.3 (master `ac66c21`), built with `tsc` from a clean worktree.
- Command: `node dist/cli.js --cwd <repo> extract --dry-run --json`. This runs
  the full static lane with every extractor, without writing files.
- Repositories were run one at a time, with no other heavy work (builds, tests) running on the
  machine.
- Wall time: from launch to exit.
- Peak RSS: the main Node process's `VmHWM` from `/proc`, sampled every 0.2 s.

## Static extraction on real repositories

| Repository | Commit | Tracked files | Endpoints | Tables | Pages | Jobs | Config | Gaps | Wall | Peak RSS |
|---|---|---|---|---|---|---|---|---|---|---|
| macrozheng/mall | dcaa93b | 717 | 246 | 76 | n/a | 2 | n/a | 0 | 2.3 s | 212 MB |
| netbox-community/netbox | 04bdbf4 | 2,319 | 945 | 143 | n/a | 7 | 15 | 351 | 9.4 s | 475 MB |
| dubinc/dub | 6b463b4 | 2,377 | 304 | 40 | 106 | n/a | 112 | 3 | 9.2 s | 235 MB |
| koel/koel | a3e63cd | 3,215 | 319 | 39 | n/a | 28 | 127 | 61 | 5.9 s | 205 MB |
| directus/directus | 4856582 | 4,800 | 302 | 19 | n/a | 5 | 50 | 211 | 15.3 s | 364 MB |
| polarsource/polar | 3dca712 | 6,831 | 593 | 124 | 212 | 7 | 204 | 41 | 22.9 s | 991 MB |
| photoprism/photoprism | 5c39c9c | 6,922 | 196 | 229 | n/a | 1 | 12 | 47 | 8.2 s | 227 MB |
| calcom/cal.com | 1140839 | 7,723 | 262 | 103 | 119 | 11 | 586 | 285 | 24.1 s | 614 MB |
| bitwarden/server | 174814f | 8,845 | 748 | 72 | n/a | 19 | 13 | 32 | 9.2 s | 268 MB |
| mastodon/mastodon | b883ea2 | 10,139 | 783 | 123 | 5 | 106 | 40 | 99 | 7.8 s | 298 MB |
| getsentry/sentry | 2d91cbc6 | 23,413 | see note | | | | | | 102.3 s | 3,261 MB |

"Gaps" counts everything an extractor recorded as undetermined. Each gap names
a file and line. A gap is not necessarily a defect: sampling in 1.4.0 found
most gaps on these repositories to be fair reports of runtime-computed
declarations.

**Sentry** produces the largest JSON output, and its counts were not parsed in
this run. The 1.4.0 measurement recorded 1,186 endpoints and 313 tables. Sentry
is the outlier on memory. Profile it before optimizing anything (roadmap
item 8).

Two runs with ground truth, made with the same build on the same day:

| Repository | Commit | Files | Wall | Peak RSS | Accuracy (see BASELINE.md) |
|---|---|---|---|---|---|
| mealie-recipes/mealie | (scratch copy, not re-cloned) | ≈1,800 | 6.5 s | 227 MB | 292/292 paths, 292/292 guards, 488/488 columns |
| immich-app/immich | (scratch copy, not re-cloned) | ≈3,800 | 12.1 s | 273 MB | 291/291 spec operations |

These two runs wrote pages (`extract` without `--dry-run`), so they include
render and write time.

## Cost of `snapshot.json` (this cycle's change)

The same command on the same day, using the build with the semantic snapshot:

| Repository | Baseline 1.5.3 | With snapshot | Notes |
|---|---|---|---|
| calcom/cal.com | 24.1 s, 614 MB | 22.9 s, 407 MB | |
| getsentry/sentry | 102.3 s, 3,261 MB | 100.0 s, 2,534 MB | |

Snapshot size and determinism, written twice in a row and then compared
byte for byte and with `docgen diff --from --to`:

| Repository | `snapshot.json` | Identical bytes on rerun | `diff` of the two runs |
|---|---|---|---|
| calcom/cal.com | 315 KB, 1,110 lines | yes | 0 changes |
| getsentry/sentry | 577 KB, 2,058 lines | yes | 0 changes |

Wall time is unchanged within the noise noted above. Peak RSS was 22–34%
*lower* with the snapshot build. The change only adds one JSON string per
run, so it cannot account for that. Most likely it is garbage-collection timing,
and single-run memory figures should be read as noisy. Repeated runs of one
build have not been measured yet.

## Graph builder fix (2026-11-30)

Sequential runs on getsentry/sentry @ 2d91cbc6 with no other work on the
machine. Builds: before = `0866843`, after = `253b60b`.

| Command | Before | After |
|---|---|---|
| `extract --dry-run`, run 1 | 107.7 s, 3,272 MB | 89.0 s, 3,266 MB |
| `extract --dry-run`, run 2 | 101.2 s, 1,993 MB | 86.5 s, 1,663 MB |
| `index --no-symbols` | 223.1 s, 5,776 MB | 149.2 s, 6,360 MB |

The outputs are identical: the same graph nodes, edges and gaps. Peak RSS of
the same build varied by up to 1.3 GB between runs, so treat the memory
column as noisy. Profile method: `node --cpu-prof` on `extract`, summarized
by self time per function.

## Memory needed on getsentry/sentry (heap cap, not peak RSS)

Peak RSS mostly measures how lazily the garbage collector runs. Running under
`--max-old-space-size` shows what a command actually needs.

| Command | Before the fixes | After |
|---|---|---|
| `extract --dry-run`, 1.5 GB heap | completes, 83.9 s | (unchanged) |
| `extract --dry-run`, 1 GB heap (2.0.0) | completes, 101.5 s | completes, 58.5 s (`--no-cache`) |
| `index --no-symbols`, fresh, 3 GB heap | completes, 93.6 s | (unchanged) |
| `index --no-symbols`, rerun with no change, 3 GB heap | **out of memory** at about 57 s | completes: cache hit, 10.0 s, 868 MB RSS |
| `index --no-symbols`, one file changed, 3 GB heap | **out of memory** at about 60 s | completes: scoped (19 files), 96.8 s, 2.9 GB RSS |

The cause was the partition planner. It materialized every (source file,
target file) pair of every edge, and took 46 s and about 3.8 GB of heap to plan
a 2-partition rebuild. It now takes 0.38 s and about 63 MB, with the same plan.
A second, smaller cost was the cache check, which parsed the previous graph.

## Test suite

| Run | Result | Wall |
|---|---|---|
| `vitest run`, 1.6.0 (148 files, 3,031 tests) | all passed | 97 s |
| `vitest run --maxWorkers=2`, 2.0.0 (210 files, 3,634 tests) | all passed | (not timed) |
| `vitest run --coverage` (v8) | all passed. Statements 92.94%, branches 84.87%, functions 96.50%, lines 95.58% | (not timed). System memory peaked at 2.7 GB used. |

## Package

| Measure | Value |
|---|---|
| `npm pack` tarball | 1.24 MB, 1,152 files (1.5.3; not re-measured for 2.0.0) |
| Fresh install into an empty project | 8 s, 27 packages, 57 MB `node_modules` (1.5.3; not re-measured) |
| Largest dependencies installed | `typescript` 23 MB, `@pavanyn/docugen` 8.5 MB, `zod` 8.2 MB, `tree-sitter-python` 7.3 MB, `tree-sitter` 4.6 MB (1.5.3) |

2.0.0 removes `tree-sitter` and `tree-sitter-python` (and with them
`node-addon-api` and `node-gyp-build`) and adds `web-tree-sitter` 0.25.10. It
also ships the vendored grammars in `packages/docgen/grammars/`. Their sizes
were measured from the files and are exact; the tarball and install size were
not re-measured.

| Grammar (`.wasm`) | Size |
|---|---|
| C# (`tree-sitter-c-sharp` 0.24.0) | 7,252,213 bytes |
| Kotlin (`@tree-sitter-grammars/tree-sitter-kotlin` 1.1.0) | 3,441,042 bytes |
| Ruby (`tree-sitter-ruby` 0.23.1) | 2,106,352 bytes |
| PHP (`tree-sitter-php` 0.24.2) | 1,058,041 bytes |
| Python (`tree-sitter-python` 0.25.0) | 457,883 bytes |
| Java (`tree-sitter-java` 0.23.5) | 414,641 bytes |
| Go (`tree-sitter-go` 0.25.0) | 217,182 bytes |
| Total | 14,947,354 bytes (about 15 MB) |

## Accuracy suite (`bench/`)

`node bench/run.mjs` clones each repository in `bench/manifest.json` at its
pinned commit, runs docgen with `--no-config-exec`, and compares `snapshot.json`
with a source of truth docgen did not produce. It fails when a value drops
below the minimum recorded in the manifest. Truth scripts in `bench/truth/`
read text, JSON or a read-only SQLite file under `python3 -I`, and never import,
build or run the target. See [bench/README.md](../../bench/README.md) for the
check kinds.

**Precision** is the share of extracted items that are in the truth. **Recall**
is the share of truth items that were extracted.

### First run, 2026-11-30 (1.6.0)

`node bench/run.mjs` from fresh clones at the pinned commits:

| Repository | Truth | Endpoints P / R | Guards exact | Tables R | Columns P / R |
|---|---|---|---|---|---|
| mealie @ 9a00ce8 | AST walk of the FastAPI app; SQLAlchemy models | 1.000 / 1.000 (292) | 1.000 | 1.000 (54) | 1.000 / 1.000 (488) |
| immich @ 2998cfc | its generated OpenAPI spec | 0.945 / 1.000 (291 of 308) | not measured | not measured | not measured |

### Every entry at 2.0.0

The measured values come from the release notes of each area, taken on a
shared laptop in December 2026, and were confirmed in one pass of
`node bench/run.mjs` over all 16 entries on the final 2.0.0 branch
(2026-12-07, commit `9a9d59d`): every entry met its minimum, with the values
below. "Minimum" is what the manifest enforces. The
`$comment` of each manifest entry explains every value below 1, and the
reasons are summarised here.

Endpoint checks:

| Repository @ commit | Stack | Check | Truth | Measured | Minimum (P / R) |
|---|---|---|---|---|---|
| mealie @ `9a00ce8` | FastAPI | `fastapi-routes` | `truth/fastapi_routes.py`: a walk of the app's syntax tree through every `include_router`, with prefixes and `dependencies=` | P 1, R 1 (292), guards exact 1 | 1 / 1, guards 1 |
| immich @ `2998cfc` | NestJS | `openapi-operations` | `open-api/immich-openapi-specs.json`, generated by the running server; base `/api`; endpoints under `server/` | P 1, R 1 (291 of 291) | 1 / 1 |
| firefly-iii @ `c7d1adf` (v6.7.8) | Laravel | `openapi-operations` (YAML) | firefly-iii/api-docs @ `599501f`, `dist/firefly-iii-v6.7.8-v1.yaml`: hand-maintained, in a separate repository; base `/api`; endpoints under `routes/` | 244 truth, 247 extracted under `/api`, 244 matched: P 0.9879, R 1 | 0.9878 / 1 |
| photoprism @ `ce4c32c` | Go, Gin | `openapi-operations` | `internal/api/swagger.json`, generated by swag from handler comments; endpoints under `internal/api/` | 150 truth: P 0.840, R 0.980 (old reader 0.029 / 0.033) | 0.84 / 0.98 |
| portainer @ `2c373df` | Go, gorilla/mux | `go-swag-routes` | swag `// @router` comments under `api/`; endpoints under `api/http/` | 290 truth: P 0.861, R 0.855 (old reader 0 / 0) | 0.86 / 0.85 |
| eshop @ `f75cb1d` | ASP.NET Core minimal APIs | `openapi-operations` (union) | the union of `Catalog.API.json` and `Catalog.API_v2.json`, written by the build; endpoints under `src/Catalog.API/` | 16 of 16: P 1, R 1 | 1 / 1 |
| klaw @ `dd6f67a` | Spring MVC, Spring Security | `openapi-operations` | `openapi.yaml` (JSON), written by springdoc from the running server and kept in sync by CI; endpoints under `core/` | 167 of 167 in truth, 242 extracted: P 0.69, R 1 | 0.69 / 1 |
| forem @ `7ce7882` | Rails | `openapi-operations` | `swagger/v1/api_v1.json`, generated by rswag from request specs; only paths under `/api/`, optional route segments omitted | 151 of 163 in truth, 190 extracted: P 0.7947, R 0.9264 | 0.79 / 0.92 |
| gitea @ `26c17d2` | Go, chi through Gitea's own `web.Router` wrapper | `openapi-operations` | `templates/swagger/v1-swagger.generated.json`, generated by swagger from handler comments; base `/api/v1`; endpoints under `routers/api/v1/` | 564 truth, 577 extracted, 540 matched: P 0.9359, R 0.9574 (old reader 0 / 0) | 0.93 / 0.95 |
| grpc-gateway @ `5edf4e6` | gRPC `.proto` | `grpc-rpcs` | `truth/proto_rpcs.py`: a separate text-level listing of every service and rpc | 121 of 121: P 1, R 1 | 1 / 1 |
| grpc-gateway @ `5edf4e6` | gRPC-to-HTTP transcoding | `grpc-http-bindings` | the committed protoc-gen-openapiv2 `*.swagger.json` files, read by `truth/swagger_operations.py` | 138 truth, 134 extracted: P 1, R 0.971 | 1 / 0.97 |

Why the endpoint values below 1 are below 1:
- **firefly-iii:** `routes/api.php` serves 3 real GET routes the
  documentation leaves out: two aliases of `/bill` and `/no-bill`, and
  `/v1/preferences-list/{preferenceList}`. The 393 routes outside `/api` are
  not scored.
- **gitea:** all 24 misses are paths the spec writes with a `{param}` where
  the code registers a `/*` catch-all (including `PathGroup`); the bench's
  path normaliser does not treat those as equal. The extra rows are those
  catch-alls plus routes the spec does not document (swagger, nodeinfo,
  activitypub, markup, `commits/{sha}.{diffType}` and similar).
- **grpc-gateway HTTP bindings:** the 4 missed routes come from generator
  settings, not from the `.proto`: three from `generate_unbound_methods` and
  one from a service-config YAML, which docgen reports as
  `grpc-service-config-not-read`. The same rpc truth also scores 1 / 1 on
  grpc-dotnet (87 rpcs), GoogleCloudPlatform/microservices-demo (16), the
  NestJS samples (2) and eShop (3); those are not manifest entries.
- **photoprism:** the spec folds several registrations into one form:
  `Match()` / `Any()` methods, `*path` catch-alls, `/geo/:format`, the 13
  literal `/svg/<icon>` routes written as `/svg/{icon}`, and `/docs`. Recall
  misses `/svg/{icon}`, `/import/` (the code registers `/import/*path`) and
  `/ws`, which the spec lists without the `/api/v1` prefix the code serves it
  under.
- **portainer:** the comments disagree with the code in places. They drop the
  `/api` base of some routers, spell some paths differently, and list one
  entry per value where the code has a parameter. Handlers behind
  `http.StripPrefix` are listed unresolved at their own router's paths.
  `PathPrefix(...).Handler(...)` forwards are `ALL` catch-alls the comments do
  not list.
- **klaw:** springdoc documents only `@RestController` and `@ResponseBody`
  handlers. The 75 extra routes are page routes of plain `@Controller`
  classes. The old regex reader scores the same; 2.0's gains on klaw are
  guards and shapes, which the spec does not check.
- **forem:** the spec documents part of `/api`. Rails gives every `update`
  both PATCH and PUT, and the spec lists one. Some real routes are
  undocumented. The 12 missed operations are values of two regex-constrained
  pattern routes, which docgen lists once as the pattern.

Schema checks:

| Repository @ commit | Stack | Check | Truth | Measured (tables R; columns P / R) | Minimum |
|---|---|---|---|---|---|
| mealie @ `9a00ce8` | SQLAlchemy | `sqlalchemy-columns` | `truth/sqlalchemy_columns.py`: every `__tablename__` class and its columns, following mixins | 1; 1 / 1 (488 columns) | 1; 1 / 1 |
| petclinic-rest @ `476026a` | Spring Boot, JPA | `sql-ddl-columns` (new) | `src/main/resources/db/postgres/schema.sql`, hand-written; only tables read from `src/main/java/` are scored | 9 of 9; 1 / 1 (old reader: tables 0.889, column recall 0.933) | 1; 1 / 1 |
| symfony-demo @ `fe7df84` | Symfony, Doctrine | `sqlite-columns` (new) | the committed `data/database.sqlite`, built by Doctrine's schema tool, opened read-only | 5 of 5; 22 of 22 columns, 1 / 1 | 1; 1 / 1 |
| jellyfin @ `4acaa56` | ASP.NET Core, EF Core | `efcore-snapshot-columns` (new) | `JellyfinDbModelSnapshot.cs` (Sqlite), read as text | 30 of 31; 1 / 0.987 | 0.96; 1 / 0.98 |
| bitwarden-server @ `c297c41` | ASP.NET Core, EF Core | `efcore-snapshot-columns` | `DatabaseContextModelSnapshot.cs` (SqliteMigrations) | 72 of 73; 1 / 0.990 | 0.98; 1 / 0.98 |
| mastodon @ `ab88722` | Rails `schema.rb` | `rails-annotate-columns` (new) | the annotate gem's `# == Schema Information` comments in `app/models`, generated from the live database | 118 of 118; 0.999 / 0.995 | 1; 0.999 / 0.995 |
| chatwoot @ `c9204f1` | Rails `schema.rb` | `rails-annotate-columns` | the same | 68 of 68; 0.994 / 1 | 1; 0.993 / 1 |

Why the schema values below 1 are below 1:
- **jellyfin:** `HomeSection` has no `DbSet`. EF Core finds it through a
  navigation, which docgen does not follow.
- **bitwarden-server:** `AccessPolicy` is a table-per-hierarchy base whose six
  columns come from derived types (reported as `efcore-inheritance-not-expanded`).
  `ProjectSecret` is the join table of a many-to-many relation with no entity
  class.
- **mastodon:** recall, because `instances` and `user_ips` are Scenic views,
  listed without columns with a gap. Precision, because
  `users.skip_sign_in_token` is in `db/schema.rb` but not in the committed
  annotation.
- **chatwoot:** five columns that recent migrations added to `db/schema.rb`
  without regenerating the annotations.

How these were run:
- The endpoint entries were measured with `node bench/run.mjs --only <name>`.
  Full-extract times: firefly-iii 17.6 to 18.5 s, photoprism 26 s, portainer
  93 s, eshop 9.1 s, forem 53.7 s (under memory pressure).
- The schema entries added in 2.0.0 (petclinic-rest, symfony-demo, jellyfin,
  bitwarden-server, mastodon, chatwoot) were scored with the same arithmetic on
  local clones at the pinned commits. `bench/run.mjs` was not run end to end
  for them.
- The whole suite has not been run in one pass on the final merged
  `release/2.0.0`. Do that before tagging, and record the result here.

### Stacks without independent truth

No committed spec or generated list exists for some stacks, so samples were
checked by hand against the source:

| Stack | Repository | Sample | Correct |
|---|---|---|---|
| JAX-RS | quarkus-quickstarts @ `28076cf` | 30 endpoints (seeded pseudo-random) | 30 |
| Ktor | ktor-samples @ `17cc63e` | 20 endpoints | 20 |
| Symfony | symfony/demo (all routes) and kimai (every 12th of 366) | 20 + 31 | 51 |
| Grape | peatio | 11 endpoints and the mount chain | 11 |
| Sinatra | jekyll-admin | all 28 routes | 28 |
| Gateways | ingress-nginx examples, SAM, serverless/examples, Kong decK | about 60 routes | all, after the fixes found |

No independent truth exists for which guard a gateway applies to which
endpoint, so the gateway readers have no `bench/` entry.

## Reader rewrite: side-by-side wall time (2.0.0)

The 1.x and 2.0 readers ran one after the other on the same shared laptop, with
`NODE_OPTIONS=--max-old-space-size=3072`. Other sessions were loading the
machine, so differences of a few seconds are noise. The command is
`extract --only endpoints` unless noted.

| Repository | Stack | 1.x → 2.0 |
|---|---|---|
| eShop | ASP.NET Core | 6.7 s → 4.6–7.1 s |
| bitwarden/server | ASP.NET Core | 18.6 s → 18.0–22.6 s |
| jellyfin | ASP.NET Core | 8.7 s → 9–14 s |
| listmonk | Echo | 6.5 s → 6.1 s |
| photoprism | Gin | 16.4 s → 20.7 s |
| portainer | gorilla/mux | 39.9 s → 45.0 s |
| gitea | chi + wrapper | 18.6 s → 22.8 s |
| mall | Spring MVC | 4.7 s → 4.4 s (full `extract`) |
| klaw | Spring MVC | 16.3 s → 13.0 s (full `extract`) |
| koel | Laravel | 24.4 s → 24.3 s (full `sync`) |
| kimai | Symfony | 6.4 s → 11.0 s (full `sync`; 0 → 366 endpoints) |
| mastodon | Rails | 30.5 s → 19.7 s (full `extract`) |
| discourse | Rails | 135.0 s → 127.9 s (full `extract`) |

On large Go repositories the extra time is parsing every Go file that imports
`net/http` or a router. The Python port removed the native parser:

| Repository | `index` | `sync` | `extract --dry-run` |
|---|---|---|---|
| netbox | 59.2 s → 35.2 s | 27.0 s → 17.5 s | 14.3 s → 11.4 s |
| lndg | 20.1 s → 15.1 s | 14.8 s → 12.8 s | 16.0 s → 13.5 s |
| openstax-cms | 20.3 s → 14.5 s | 10.7 s → 10.0 s | 10.6 s → 6.3 s |

Output was byte-identical before and after on those Python repositories.

### Incremental runs (2.0.0, 2026-12-07)

Measured on a Windows laptop (Node 24.14, heap limit 3072 MB, one repository
at a time), not the cloud container of the 2026-11-30 baseline, so not
comparable with the tables above. `docgen --verbose sync` on a scratch copy.
In every row base (2.0 readers before the shared walk), no-cache, cold and
warm wrote the same files byte for byte, and touched wrote the same files as
touched no-cache.

| Repository | Touched file | base | no-cache | cold | warm | touched | touched no-cache |
|---|---|---|---|---|---|---|---|
| bitwarden/server | `src/Api/Controllers/DevicesController.cs` | 25.6 s | 13.5 s | 14.6 s | 7.4 s | 14.5 s | 15.6 s |
| mastodon/mastodon | `app/controllers/application_controller.rb` | 26.3 s | 10.4 s | 10.7 s | 6.0 s | 9.3 s | 9.1 s |
| discourse/discourse | `app/controllers/application_controller.rb` | 105.9 s | 43.5 s | 41.4 s | 25.0 s | 35.7 s | 39.4 s |
| calcom/cal.com | `apps/api/v2/src/app.controller.ts` | 94.7 s | 15.7 s | 16.9 s | 7.1 s | 18.0 s | 16.9 s |
| netbox-community/netbox | `netbox/netbox/urls.py` | 19.5 s | 11.0 s | 10.1 s | 3.2 s | 9.8 s | 9.8 s |

getsentry/sentry at `1546283d`, `extract --json`:

| Run | Wall | Peak heap |
|---|---|---|
| base | 215.3 s | 1,698 MB |
| no-cache | 80.5 s | 1,562 MB |
| cold | 84.4 s | 1,441 MB |
| warm | 23.7 s | 567 MB |
| touched (`src/sentry/api/urls.py`) | 74.7 s | 1,410 MB |
| touched no-cache | 68.7 s | 908 MB |

What made base slow was serial re-reading (cal.com: 82,671 reads, 72.6% of
the run idle) and repeated walks (discourse: 95 walks of the whole tree), not
parse-tree lifetime or quadratic loops. Peak heap of one build swings by
several hundred MB between runs, so the heap a run needs was measured with a
cap: on sentry both builds complete under 1 GB with identical output and run
out under 640 MB. A warm run is bounded by fixed costs outside the
extractors: process start, configuration loading, the shared walk, stack
detection, the evidence graph and rendering.

## Not yet measured

- Precision and recall for Django, Express, Fastify, Koa, Hono, Next.js,
  Flask, Micronaut, Ktor and JAX-RS against an independent truth. Job readers
  have no ground-truth entry at all.
- The static-extraction table above with the 2.0.0 build (wall time and peak
  RSS on the same machine as the 1.5.3 baseline), including getsentry/sentry.
- The 2.0.0 tarball and install size.
- `check` and `sync` wall time separately from `extract` on large repositories.
- `docgen index` (symbol graph) on sentry. The 1.4.0 index took 219 s, which
  has not been re-measured.
- Drift-detection accuracy beyond the controlled fixtures in `tests/semantic-drift.test.ts`.
