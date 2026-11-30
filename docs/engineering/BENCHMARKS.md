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
| `vitest run` (148 files, 3,031 tests) | all passed | 97 s |
| `vitest run --coverage` (v8) | all passed. Statements 92.94%, branches 84.87%, functions 96.50%, lines 95.58% | (not timed). System memory peaked at 2.7 GB used. |

## Package

| Measure | Value |
|---|---|
| `npm pack` tarball | 1.24 MB, 1,152 files |
| Fresh install into an empty project | 8 s, 27 packages, 57 MB `node_modules` |
| Largest dependencies installed | `typescript` 23 MB, `@pavanyn/docugen` 8.5 MB, `zod` 8.2 MB, `tree-sitter-python` 7.3 MB, `tree-sitter` 4.6 MB |

## Accuracy suite (`bench/`)

`node bench/run.mjs` from fresh clones at the pinned commits, 2026-11-30:

| Repository | Truth | Endpoints P / R | Guards exact | Tables R | Columns P / R |
|---|---|---|---|---|---|
| mealie @ 9a00ce8 | AST walk of the FastAPI app; SQLAlchemy models | 1.000 / 1.000 (292) | 1.000 | 1.000 (54) | 1.000 / 1.000 (488) |
| immich @ 2998cfc | its generated OpenAPI spec | 0.945 / 1.000 (291 of 308) | not measured | not measured | not measured |

## Not yet measured

- Precision and recall for Django, Spring, Express, Rails and the other readers. The suite covers only FastAPI, SQLAlchemy and NestJS so far.
- `check` and `sync` wall time separately from `extract` on large repositories.
- `docgen index` (symbol graph). The 1.4.0 sentry index took 219 s, which has not been re-measured.
- Drift-detection accuracy beyond the controlled fixtures in `tests/semantic-drift.test.ts`.
