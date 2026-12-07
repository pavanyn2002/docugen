# Performance on large repositories: release notes

Branch `v2/perf`, from `release/2.0.0` at `59c9823`. `extract`, `sync` and
`check` no longer walk and re-read the repository once per reader. A run now
walks the tree once, reads each file once, and reuses an extractor's previous
result when nothing it read has changed. Output is unchanged: every file
docgen writes is byte-identical before and after, with and without the cache,
on the six repositories measured below.

## Measurements

Windows 11 laptop, Node 24.14, one repository at a time with nothing else heavy
running, `NODE_OPTIONS=--max-old-space-size=3072`. Wall time is launch to
exit. Peak heap and RSS are sampled every 25 ms inside the process (a
`--require` sampler), so a short spike between samples can be missed. The
machine is not isolated: repeat runs of one build differed by up to 30%
(mastodon base: 20.0 s and 26.3 s), so compare columns of one row, which ran
back to back.

- **base**: `release/2.0.0` at `59c9823`, built from a clean copy.
- **no-cache**: this branch with `--no-cache` (shared file view only).
- **cold**: this branch, empty `.docgen/cache/` (computes and stores).
- **warm**: this branch, second run, nothing changed.
- **touched**: one source file edited after the warm run; compared with
  **touched no-cache**, an uncached run on the same edited tree.

### Where the time went (base, `extract --dry-run --json`)

| Repository | Wall | Peak RSS | Peak heap | routes | schema | endpoints | jobs | config | deps |
|---|---|---|---|---|---|---|---|---|---|
| discourse/discourse | 50.4 s | 1,068 MB | 818 MB | 0.1 | 9.3 | 17.5 | 3.7 | 1.8 | 6.1 |
| calcom/cal.com | 89.9 s | 445 MB | 197 MB | 0.1 | 25.4 | 39.8 | 4.1 | 5.1 | 7.4 |
| bitwarden/server | 15.3 s | 437 MB | 225 MB | 0.1 | 2.7 | 4.6 | 2.0 | 0.2 | 0.1 |
| getsentry/sentry `1546283d` | 197.1 s | 1,516 MB | 1,144 MB | 10.2 | 33.2 | 95.5 | 7.4 | 17.9 | 19.3 |

Per-extractor columns are seconds. The causes, from CPU profiles and counts of
`fs` and fast-glob calls by caller:

- **Serial reads of the same files.** cal.com made 82,671 `readFile` calls
  (68 s cumulative); the same ~5,000 TypeScript files were read about 17
  times, once per reader. 72.6% of the CPU profile was idle, waiting on those
  reads. Sentry made 160,389 reads (135 s of its 197 s).
- **Repeated full-tree walks.** Discourse ran 95 fast-glob walks of the whole
  tree (150 to 400 ms each, 12.8 s in total).
- **Not memory.** Retained heap between extractors (with forced GC) was 30 to
  50 MB on discourse: the 818 MB peak is transient garbage. Discourse
  completes under a 384 MB heap and runs out of memory under 192 MB.
- **Not tree lifetime or quadratic loops.** Since the WebAssembly port, every
  tree-sitter tree is freed per file (`withTreeSync`), and no reader showed a
  super-linear cost in the profiles. TypeScript parsing is real CPU but each
  reader parses only the files its pattern selects; see "Not done".

### Shared file view, uncached (`extract --dry-run --json`, output identical to base)

| Repository | Wall before | Wall after | Peak heap before | Peak heap after |
|---|---|---|---|---|
| netbox-community/netbox | 13.7 s | 10.1 s | 162 MB | 137 MB |
| bitwarden/server | 15.3 s | 10.2 s | 225 MB | 142 MB |
| discourse/discourse | 50.4 s | 26.2 s | 818 MB | 650 MB |
| calcom/cal.com | 89.9 s | 18.5 s | 197 MB | 259 MB |
| mastodon/mastodon | 28.6 s | 10.5 s | 144 MB | 195 MB |

Discourse with this branch completes under a 384 MB heap too (25.0 s, output
identical to base).

### `sync`, cold and warm (byte-identical proof)

`docgen --verbose sync` on a scratch copy of each repository, with the final
build of this branch. In every row base, no-cache, cold and warm wrote the
same 12 files byte for byte, and touched wrote the same 12 files as touched
no-cache. The edit was made 4 s before the touched run, outside the racy
window, so the recomputed results were stored.

| Repository | Touched file | base | no-cache | cold | warm | warm, again | touched | touched no-cache |
|---|---|---|---|---|---|---|---|---|
| bitwarden/server | `src/Api/Controllers/DevicesController.cs` | 25.6 s | 13.5 s | 14.6 s | 7.4 s | 7.7 s | 14.5 s | 15.6 s |
| mastodon/mastodon | `app/controllers/application_controller.rb` | 26.3 s | 10.4 s | 10.7 s | 6.0 s | 5.8 s | 9.3 s | 9.1 s |
| discourse/discourse | `app/controllers/application_controller.rb` | 105.9 s | 43.5 s | 41.4 s | 25.0 s | 24.7 s | 35.7 s | 39.4 s |
| calcom/cal.com | `apps/api/v2/src/app.controller.ts` | 94.7 s | 15.7 s | 16.9 s | 7.1 s | 7.1 s | 18.0 s | 16.9 s |
| netbox-community/netbox | `netbox/netbox/urls.py` | 19.5 s | 11.0 s | 10.1 s | 3.2 s | 3.2 s | 9.8 s | 9.8 s |

Peak heap, same runs:

| Repository | base | no-cache | cold | warm | touched | touched no-cache |
|---|---|---|---|---|---|---|
| bitwarden/server | 151 MB | 159 MB | 173 MB | 157 MB | 190 MB | 163 MB |
| mastodon/mastodon | 188 MB | 197 MB | 193 MB | 184 MB | 189 MB | 211 MB |
| discourse/discourse | 529 MB | 648 MB | 940 MB | 331 MB | 775 MB | 957 MB |
| calcom/cal.com | 279 MB | 307 MB | 307 MB | 281 MB | 348 MB | 327 MB |
| netbox-community/netbox | 135 MB | 172 MB | 150 MB | 142 MB | 144 MB | 174 MB |

- A warm run spends almost nothing in extractors (all six together: 0.1 to
  0.7 s). What is left is fixed cost outside them: process start, loading the
  configuration (on repositories whose `.gitignore` has `!` negations this
  walks the tree: 2.1 s on bitwarden, 3 s on discourse), the one shared walk,
  stack detection, building the evidence graph, and rendering.
- A touched run recomputes only the extractors that read the edited file.
  The bitwarden controller invalidated schema, endpoints and jobs (routes,
  config and deps reused); the mastodon and discourse controllers only
  endpoints and jobs. Readers that scan every source file are invalidated by
  any edit of that language: on cal.com every extractor but routes reran.
- Discourse's uncached peak heap is higher than base (529 MB against 648 to
  957 MB across runs of the same build; the peak depends on when the
  collector runs) because the run keeps file text in memory. The budget is
  fixed and capped at a sixteenth of the heap limit, so a smaller heap keeps
  less text instead of running out: discourse completes under a 384 MB heap
  (the run above).

### getsentry/sentry `1546283d` (`extract --json`)

Shallow clone at `1546283d7bd84ece044a870c7dc9c220b684ae65`, run on a
scratch copy. `extract` (it writes pages, so this includes rendering). Base,
no-cache, cold and warm wrote the same 12 pages and the same `--json`
summary byte for byte; touched matched touched no-cache.

| Run | Wall | Peak heap | Peak RSS |
|---|---|---|---|
| base | 215.3 s | 1,698 MB | 2,176 MB |
| no-cache | 80.5 s | 1,562 MB | 2,080 MB |
| cold | 84.4 s | 1,441 MB | 2,482 MB |
| warm | 23.7 s | 567 MB | 785 MB |
| touched (`src/sentry/api/urls.py`) | 74.7 s | 1,410 MB | 2,462 MB |
| touched no-cache | 68.7 s | 908 MB | 2,456 MB |

- Peak heap of one build swings by several hundred MB between runs (no-cache
  peaked at 911 MB in an earlier run of the previous build), so the heap a
  run *needs* was measured with a cap instead (`extract --dry-run --json`):
  - both builds complete under a 1 GB heap with identical output (base
    101.5 s, this branch with `--no-cache` 58.5 s);
  - both run out of memory under 640 MB;
  - under 1.5 GB this branch also completes cold (85.9 s, storing every
    extractor) and warm (36.7 s, before the findings change below).
  The memory floor is unchanged; nothing here needs a raised heap.
- `urls.py` is read by four of the six extractors, so the touched run reran
  schema, endpoints, jobs and config (routes and deps were reused). With most
  of the work redone, tracing and storing about 58,000 input records cost
  more than the two reused extractors saved: touched was 6 s slower than
  uncached here. An edit to a file fewer readers read costs less.
- A warm run finishes all six extractors 7.5 s after launch (2.8 s of it
  process start and configuration loading, 3.8 s stack detection and the
  shared walk); the rest is the evidence graph and rendering.

## What changed

### One walk and one read per file, per run (`src/util/repo-files.ts`)

`runExtraction` creates a `RepoFiles` for the run and runs detection and every
extractor inside it (an `AsyncLocalStorage` scope, so the MCP server and tests
never see a previous run's files).

- **One walk.** `prepare()` lists the tree once:
  `fast-glob('**/*', { cwd: root, ignore: effectiveExclude, dot: true, onlyFiles: true })`.
- **Globs answered from the walk** (`src/util/glob-emulator.ts`). A reader's
  glob is answered from that list when it provably selects a subset of it:
  same `cwd` as the root, an `ignore` list containing every effective exclude,
  only options whose effect is known, and patterns that stay inside the root.
  Matching uses fast-glob's own code (`generateTasks`, `Settings`, its entry
  filter and transformer, the same micromatch options), so the result is
  what fast-glob returns. Static patterns (no wildcards) are still resolved
  by fast-glob itself. Anything else runs fast-glob unchanged.
- **Repeated globs from memory.** An identical call (same patterns and
  options) is answered once per run.
- **Text read once.** `readRepoText(file)` replaces `fs.readFile(file, 'utf8')`
  in readers. It decodes exactly as before (`buffer.toString('utf8')`, byte
  order mark kept), raises the same errors, and hashes the bytes for the
  cache. Text is kept while a budget lasts: 192 M characters, or a sixteenth
  of the heap limit if smaller; files over 4 M characters are never kept.
  Admission stops when the budget is spent instead of evicting, because
  readers scan the same file classes one after another and an LRU would evict
  each file just before the next reader asks for it.
- **The facade** (`src/util/glob.ts`) is fast-glob's signature and statics.
  Readers import it instead of `fast-glob`; outside a run it is plain
  fast-glob. `DOCGEN_GLOB_VERIFY=1` runs fast-glob alongside every emulated
  call and throws on any difference. It was clean on discourse, cal.com,
  bitwarden, mastodon, gitea, firefly-iii, mall, symfony-demo and netbox.
  Its extra fast-glob walks count as untraceable, so a verifying run never
  writes the extract cache.

### The unreferenced-tables finding reads 16 files at a time (`src/analysis/findings.ts`)

Once extractors were cached, a CPU profile of a warm sentry run was 52% idle,
most of it in `unreferencedTables`, which runs on every render (`extract`,
`sync`, `check`, `report`) and read every source file of the repository one
at a time. It now keeps 16 reads in flight, the pattern
`extract/gateway/discover.ts` already uses. Its result is a per-table "seen
in some other file" flag, so the order in which reads finish cannot change
it. Warm `extract` on sentry went from 34.1 s to 20.8 s (23.7 s in the final
proof run above).

### The incremental extract cache (`src/extract/cache/`)

On by default for `extract`, `sync` and `check`; `--no-cache` turns it off.
`--dry-run` reads the cache but never writes it. Partition runs of
`docgen index` (`partitionFiles`) never use it. One file per extractor:
`.docgen/cache/extract/<extractor>.json`, inside the directory docgen already
keeps git-ignored (`.docgen/cache/.gitignore`).

### Commands (`src/cli.ts`, `src/commands/{extract,sync,check}.ts`, `src/verify/write.ts`)

`--no-cache` on `extract`, `sync` and `check`, with this help text:
"recompute every extractor instead of reusing results whose inputs are
unchanged (.docgen/cache/extract; output is identical either way, --dry-run
never writes the cache)". Verbose runs log one line per extractor
(`reused from the extract cache`, or the miss reason and whether the result
was stored) and one `file view:` line with read and glob counts.

## Cache design and safety

### Key

An entry is used only when its key matches. The key is a sha256 over:

- the cache schema version and the docgen version (`ENGINE_VERSION`);
- a fingerprint of this docgen build: the size and mtime of every file of its
  compiled code and its vendored grammars, plus the grammar `MANIFEST.json`
  digest. A rebuilt or upgraded docgen never reuses another build's results;
- the effective configuration (canonical JSON) and the detected workspaces;
- the extractor id.

The configuration is only hashed. No configuration value is written.

### What the entry records, and what is re-checked

- **The file list.** The sha256 of the run's walked file list. Any file added,
  deleted or renamed anywhere in the scanned tree misses every extractor.
  Readers glob broadly, so this is the only safe answer for adds and deletes.
- **Every path the extractor touched through `fs`**, recorded while it runs by
  `src/util/fs-trace.ts`: reads, stats, existence probes (including probes for
  absent files) and directory listings, inside or outside the scanned tree
  (`node_modules`, a parent `tsconfig.json`). The wrappers note the path and
  call the original function unchanged; they are installed only while an
  extractor runs. Content records hold size, mtime and sha256. A lookup
  compares size and mtime first and re-hashes the file only when they
  differ, so touching a file without changing it still hits.
- **Globs the file list does not cover** (for example a `cwd` below the root),
  stored as a digest of the sorted result and re-run on lookup.
- **What cannot be traced stops the store.** `fs.glob`, watchers, and any
  fast-glob walk that does not go through `src/util/glob.ts` (fast-glob reads
  directories through functions it captured at load, so the trace hooks its
  default adapter) mark the trace incomplete, and the result is not stored.

### Any doubt means recompute

- A missing, unreadable or malformed entry, another schema, another key, a
  changed file list, input or glob: recompute, with the reason logged.
- **Racy window.** An input whose mtime is later than 3 s before the run's
  start (including one modified during the run) is not trusted, because an
  edit within the filesystem's timestamp resolution can keep both size and
  mtime. The result is computed and returned but not stored.
- **Faithful encoding** (`encode.ts`). A result is stored only if JSON gives
  it back exactly: `undefined` values and shared references are encoded
  explicitly; `Map`, `Set`, `Date`, class instances, `-0`, `NaN`, cycles,
  accessors and symbol keys refuse to store. A hit therefore renders the same
  bytes as a fresh run.
- The cache directory itself is never an input.
- A failed write (read-only checkout, full disk) is ignored; the next run
  recomputes. Writes go through `writeFileAtomically` (`src/util/atomic.ts`).

### What is stored

Entries hold the extractor results (already redacted by the extractors; they
are what `snapshot.json` and the pages are rendered from) and, per input, a
path, size, mtime and sha256 digest. No file contents and no configuration
values. Digests of files such as `.env.example` are already kept by
`docgen index` in `file-fingerprints.json`, so this adds no new kind of data.

## Parallelism: not added

After the shared file view, most of the waiting on the disk is gone (most
reads are served from memory, see below), and what remains in extractors is
parsing and reader logic on the main thread. Workers would each need their own TypeScript compiler, grammar and copy
of the file text, raising peak memory, which is the opposite of what large
repositories need, and warm runs are dominated by fixed costs outside the
extractors. Parallel reads are the one I/O lever left (0.19 ms a file with
16 reads in flight against 0.78 ms serial, measured on 6,000 sentry files).
They are used where measurement showed a serial read loop dominating and the
result cannot depend on order (the unreferenced-tables scan above). Applying
them inside readers would mean restructuring each reader, and the shared
file view already serves most reads from memory (sentry under a 1.5 GB
heap: 137,267 of 160,293).
`--jobs` is therefore not offered: there is no worker pool to size.

## Not done (open)

- **Gitignore negations.** When `.gitignore` has `!` rules, configuration
  loading still walks the tree on its own (2 to 3 s on large repositories),
  and `effectiveExclude` lists ignored files literally. Adding or removing an
  ignored file there changes the configuration key, so every extractor
  misses.
- **No shared TypeScript AST.** `src/util/ts-ast.ts` is the single parse
  helper, so a per-run `SourceFile` cache is possible, but trees are large and
  would compete with the text budget.
- **A file deleted during a run** after the walk: readers see the read error
  as before; the file-list fingerprint of the next run differs, so nothing
  stale is reused.

## Tests

- New: `tests/repo-files.test.ts` (8 tests) and `tests/extract-cache.test.ts`
  (14 tests).
  - Glob emulation returns exactly fast-glob's result for 14 reader-shaped
    calls, declines calls it cannot prove, and no file under `src/extract` or
    `src/detect` imports `fast-glob` directly.
  - The file view: memo counts, one snapshot per run, read errors kept, the
    text budget and its heap cap, byte order mark and invalid UTF-8 decoding.
  - The cache: a cold store then a warm hit; misses for a file edit, add,
    delete, an absent probed file appearing, a probe in an excluded directory,
    and changes of configuration, docgen build and grammar MANIFEST; an
    mtime-only change still hits; unreadable entries; `--dry-run` never
    writes; racy inputs are not stored; the fs trace restores `fs`; a direct
    fast-glob walk is untraceable while the facade's is not; and `sync`
    writes byte-identical files cold, warm and after an edit.
- No existing test was changed.

## For integrators

- A reader under `src/extract` or `src/detect` must import its glob from
  `util/glob.js`, not `fast-glob` (the test above fails otherwise). A direct
  fast-glob walk is not wrong, but its extractor is then never cached.
  On `release/2.0.0` today these readers import fast-glob directly and need the
  one-line swap when merged: `endpoints/python-realtime.ts`,
  `endpoints/realtime-js.ts`, `jobs/go-jobs.ts`, `jobs/symfony-jobs.ts`,
  `php-composer.ts`, `proto/index.ts`, `proto/manifests.ts`, `proto/model.ts`,
  `schema/doctrine.ts`, `schema/ent.ts`.
- `readRepoText(file)` in place of `fs.readFile(file, 'utf8')` is optional; it
  only shares the read.
- A trial merge with `release/2.0.0` (`9aa77ce`) conflicts only in the import
  blocks of `jobs/dotnet-jobs.ts` and `jobs/rails-jobs.ts`.

### Reader files touched

Import of `fast-glob` replaced by `util/glob.js` (51 files):

- `src/detect/`: `inventory.ts`, `stack.ts`, `workspaces.ts`
- `src/extract/config/index.ts`, `src/extract/deps/index.ts`,
  `src/extract/ruby-repo.ts`
- `src/extract/endpoints/`: `aspnet`, `django`, `express`, `fastapi`,
  `flask`, `go-http`, `graphql`, `js-routers`, `laravel`, `nest`, `next-api`,
  `openapi`, `spring`, `symfony`, `trpc`, `vercel`
- `src/extract/gateway/`: `discover`, `index`
- `src/extract/jobs/`: `dotnet-jobs`, `index`, `laravel-jobs`, `manifests`,
  `python-jobs`, `rails-jobs`, `spring-jobs`
- `src/extract/routes/`: `next-fs`, `react-router`
- `src/extract/schema/`: `decorated-orm`, `drizzle`, `efcore`, `gorm`, `jpa`,
  `knex`, `laravel-migrations`, `mikro-orm`, `mongoose`, `prisma`,
  `python-models`, `rails-schema`, `sql-ddl`
- `src/graph/`: `language-adapters`, `python-symbols`, `symbols`
- `src/trace/scan.ts`, `src/util/tsconfig.ts`

`fs.readFile(…, 'utf8')` replaced by `readRepoText(…)` (28 files, a subset of
the above): `js-routers`, `decorated-orm`, `deps/index`, `config/index`,
`mongoose`, `graphql`, `trpc`, `nest`, `openapi`, `jobs/index`, `drizzle`,
`mikro-orm`, `knex`, `express`, `gateway/discover`, `trace/scan`,
`python-models`, `fastapi`, `flask`, `python-jobs`, `django`, `rails-jobs`,
`aspnet`, `dotnet-jobs`, `efcore`, `react-router`, `detect/inventory`,
`ruby-repo`. No reader's logic changed.

Outside the readers: `src/pipeline.ts` (the run scope and the cache),
`src/analysis/findings.ts` (concurrent reads, above), the commands listed
under "Commands", and the new files under `src/util/` and
`src/extract/cache/`.

## Proposed documentation text

Not applied: `docs/` is out of scope for this branch.

### docs/commands.md

Add a row to the flag tables of `docgen extract`, `docgen sync` and
`docgen check`:

| `--no-cache` | Recompute every extractor instead of reusing results whose inputs are unchanged. Output is identical either way. |

And after the `docgen extract` table:

> Extractor results are cached in `.docgen/cache/extract/` (git-ignored).
> An extractor's result is reused only when the docgen build, the
> configuration, the scanned file list and every file it read are unchanged;
> otherwise it is recomputed. `--dry-run` reads the cache but never writes
> it. The cache holds the results, file paths, sizes, modification times and
> sha256 digests; no file contents and no configuration values.

### KNOWN-LIMITATIONS.md, Performance

Replace the "re-read the whole repository" row with:

| `extract`, `check` and `sync` walk the tree once per run and reuse an extractor's previous result when nothing it read changed (`.docgen/cache/extract/`, `--no-cache` to turn off). Any file added, deleted or renamed in the scanned tree recomputes every extractor, and an extractor that scans every source file is recomputed by any edit. | Per extractor with `--verbose`: reused, or the reason it was recomputed. |
| On a repository whose `.gitignore` has `!` negations, configuration loading walks the tree separately (2 to 3 s on large repositories), and adding or removing an ignored file recomputes every extractor. | No. |
| A result whose inputs changed within 3 s of the run's start is not cached (an edit in the same second may keep size and mtime). | With `--verbose`. |

In the memory row, replace "`extract` completes within a 1.5 GB heap" with
"`extract` completes within a 1 GB heap (and runs out under 640 MB, as 1.x
did)", and add: "A run keeps file text it has read in memory, up to 192 M
characters or a sixteenth of the heap limit, whichever is smaller."

### BENCHMARKS.md

Add a section "Incremental runs (2.0.0, 2026-12-07)" with:

- the environment paragraph from "Measurements" above (a Windows laptop, not
  the cloud container of the 2026-11-30 baseline, so not comparable with the
  tables above it);
- the `sync` wall-time and peak-heap tables;
- the sentry table and its heap-cap lines;
- one sentence: "A warm run is bounded by fixed costs outside the extractors
  (process start, configuration loading, the shared walk, stack detection,
  the evidence graph and rendering)."

And under "Memory needed on getsentry/sentry", a row:

| `extract --dry-run`, 1 GB heap | completes, 101.5 s | completes, 58.5 s (`--no-cache`) |
