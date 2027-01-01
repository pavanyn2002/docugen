# Command reference

## `docgen walkthrough`

Create screenshot walkthroughs from existing images or an explicit browser flow:

```bash
docgen walkthrough import guide.json [--update] [--dry-run] [--json]
docgen walkthrough capture flow.json [--update] [--dry-run] [--channel chrome|msedge] [--headed] [--storage-state file] [--json]
docgen walkthrough list [--json]
docgen walkthrough show <id>
docgen walkthrough review <id> [--json]
```

Capture needs optional Playwright. Import and capture produce draft guides with
immutable screenshot hashes; review applies to an exact snapshot and resets on
updates. `sync` and `check` validate these guides offline. See
[Screenshot walkthroughs](walkthroughs.md) for complete input examples.

Every command, every flag.

**Cost:** only `bootstrap`, `document` and `audit-docs` call a model. Everything else is free, makes no network call, and is safe to run in a loop or across a whole fleet.

## Global options

Available on every command.

| Flag | Effect |
|---|---|
| `--cwd <path>` | Target repo root. Default: current directory. A path that does not exist is an error, not an empty repo. |
| `-c, --config <path>` | Explicit config file. Default: auto-discover `docgen.config.{ts,mts,mjs,js,cjs,json}`. |
| `--verbose` | Diagnostic output, including per-extractor detail. |
| `--quiet` | Errors only. |
| `--color` / `--no-color` | Force or disable ANSI colour. Respects `NO_COLOR` and `FORCE_COLOR`. |
| `--allow-config-exec` | Let docgen execute a `docgen.config.{ts,mts,mjs,js,cjs}` that it cannot read as a plain literal. By default (since 2.0) such a file is read from its syntax tree, nothing in it runs, and one that needs execution is refused with `config-exec-refused`. Use only for a repository you trust. Same as `DOCGEN_ALLOW_CONFIG_EXEC=1`. |
| `--no-config-exec` | Never execute a JS/TS config, even with `--allow-config-exec`. A plain-literal config and `docgen.config.json` are still read. Same as `DOCGEN_NO_CONFIG_EXEC=1`. Set it on shared CI runners. |
| `-v, --version` | Engine version. |

Diagnostics go to stderr; `--json` payloads go to stdout. You can pipe one without the other.

---

## `docgen index`

Build the local, schema-validated AST evidence graph. No model, network, or cost.

The same canonical graph now supplies the structural entries rendered into
routes, API, schema, jobs, configuration, README summaries, and diagrams. A
versioned, lossless render projection lives on each extracted entity node;
extractor envelopes retain applicability, provider, skip, and gap diagnostics.
Compatibility tests assert that switching this data source does not change the
document contract, and secret-shaped defaults are removed before projection.

```bash
docgen index
docgen index --dry-run --json
docgen index --no-symbols
```

By default the canonical graph is written atomically to
`.docgen/cache/evidence-graph.json`. A cache-local `.gitignore` prevents the
rebuildable index from being committed. The same run writes
`.docgen/cache/file-fingerprints.json` and reports added, changed, and deleted
source counts. It also maintains `.docgen/cache/graph-partitions.json`, replaces
the reverse dependency closure of changed files, and reuses unaffected
partitions. Extractor results and emitted symbols are scoped to that closure;
the symbol analyzers may still read other modules as resolution context, but do
not rebuild their partitions. Reused partitions must remain byte-identical and
the merged graph must pass normal graph validation. A failed integrity check
automatically performs a clean extraction and is reported as `fallback` in text
and JSON output. Clean-build equivalence is enforced by regression tests rather
than paying for a second extraction on every edit. JSON output reports the
number of files in `extractionScope` and identifies `partition-integrity`,
`clean-equivalent`, or `cache-integrity` verification. When all
fingerprints are unchanged, the resolved config, engine version, and symbol
mode match, and the canonical graph agrees with its partitions, indexing reports `cached` and
skips every extractor and AST parse. JSON output exposes `cacheHit` and
`extractionSkipped` explicitly. It also lists the stable ID, version, backend,
languages, and extensions in `symbolAdapters`; adapter metadata is part of the
cache identity. Built-in symbol coverage currently includes TypeScript,
JavaScript, and Python.

| Flag | Effect |
|---|---|
| `-o, --out <path>` | Use another path inside the target repository. |
| `--no-symbols` | Keep framework facts but omit function, class, method, and call relationships. |
| `--dry-run` | Build and validate without writing. |
| `--json` | Machine-readable summary on stdout. |

---

## Graph queries

Queries rebuild the graph from the current working tree before answering, so
they cannot silently serve a stale cache.

```bash
docgen query payment
docgen query checkout --kinds route,endpoint,symbol
docgen explain "endpoint:endpoints:endpoint:POST:/orders"
docgen path "route:/checkout" "schema:payments" --direction both
```

`query` searches node ids and labels. `explain` shows direct relationships and
source evidence. `path` returns a deterministic shortest path and can be
restricted with `--edge-kinds` or `--max-depth`. All three support `--json`.
Statically proven Prisma, Django, and SQLAlchemy operations appear as
`references` edges from the calling symbol to the extracted schema node, with
`referenceKind: database-access`, ORM, operation, and model properties.
Bull, BullMQ, and amqplib publishers similarly appear as `references` edges to
the extracted consumer job with `referenceKind: queue-producer`, runtime,
literal channel, operation, and job name when one is declared.

---

## `docgen impact`

Compare the current working tree with a Git revision and trace changed files to
their downstream callers, endpoints, routes, jobs, schemas, and other graph
entities. It also reports affected QA surface IDs, human-owned requirements,
explicitly citing test files, and generated pages. This is local static analysis
and does not call a model or network.

```bash
docgen impact
docgen impact --base origin/main
docgen impact --base HEAD --max-depth 8 --json
```

Added, modified, deleted, and Git-detected renamed files are included. When a
previous `.docgen/cache/evidence-graph.json` exists, it is also queried so
deleted symbols and removed relationships remain visible. File introduction
and last-change dates come from commits; uncommitted new files have no invented
timestamp.

Requirement and test impact is evidence-based: a requirement must belong to an
affected screen, endpoint group, or job, and a test must explicitly cite that
requirement ID in a name or comment. Docgen does not guess test coverage from
filenames, nearby code, or semantic similarity.

| Flag | Effect |
|---|---|
| `--base <ref>` | Compare against this local Git commit, tag, or branch. Default: `HEAD`. |
| `--max-depth <n>` | Maximum incoming graph relationships to traverse. Default: `6`. |
| `--limit <n>` | Maximum impacted entities displayed per changed file. Default: `50`. |
| `--json` | Machine-readable report on stdout. |

---

## `docgen feature`

Register stable, human-owned feature identities and map code evidence to them.
Feature records live in `docs/.features/<id>.json`; automatic generation never
rewrites them.

```bash
docgen feature add checkout \
  --title "Checkout" \
  --files "src/checkout/**,src/payments/**" \
  --owners "payments@example.com" \
  --criticality high

docgen feature list
docgen feature show checkout --json
```

`feature add` accepts `--aliases` for previous stable names, `--nodes` for exact
graph node IDs, `--description`, `--status`, and `--criticality`. The record is
attributed to the current Git email and the explicit recording time. Feature
introduction and last-change dates shown by `feature show` are different: they
come only from commits touching selected evidence files.

File and node selectors create `belongs-to-feature` graph relationships during
every extraction. Consequently, `docgen impact` can report affected features
without a model inferring product scope from filenames.

---

## `docgen plan`

Create a human-owned implementation plan for a registered feature. Repeating
`--acceptance`, `--risk`, or `--test-note` preserves each item separately;
acceptance criteria receive stable IDs such as `AC-01`.

```bash
docgen plan create checkout-retry \
  --feature checkout \
  --title "Checkout retry handling" \
  --summary "Make failed retries visible and idempotent" \
  --acceptance "A failed payment can be retried without a duplicate order" \
  --risk "Duplicate payment submission" \
  --test-note "Verify the original idempotency key is reused"

docgen plan list
docgen plan show checkout-retry
docgen plan status checkout-retry approved --note "Product approval"
docgen plan status checkout-retry in-progress
docgen plan status checkout-retry completed
```

Plans live in `docs/.plans/<id>.json`. Status changes follow a validated
`draft -> approved -> in-progress -> completed` lifecycle, with cancellation
paths, and append the actor, time, and optional note to an audit history.

---

## `docgen handoff`

Generate a tester-ready Markdown handoff from the current Git diff, evidence
graph, registered features, and approved, in-progress, or completed plans. Draft
and cancelled intent is never presented to testers as approved acceptance.

```bash
docgen handoff --base origin/main
docgen handoff --base HEAD --dry-run
docgen handoff --out docs/handoffs/release-42.md --json
```

The default output is `docs/handoffs/tester-handoff.md`. It lists changed
files, affected product features, statically reached routes/endpoints/jobs/data
and configuration, Git-derived feature dates, requirements, their explicitly
citing tests, generated pages to review, acceptance criteria, risks, and tester
notes. Extracted and human-owned sections are labeled separately. It does not
use a model, invent missing acceptance criteria, or guess which test covers a
requirement.

---

## `docgen change`

Snapshot the current Git comparison as an immutable, attributed change record.
The command validates every linked feature and plan and records the exact
added, modified, deleted, and renamed files. It snapshots the derived affected
surface IDs, human requirement IDs, explicitly citing test files, and generated
pages alongside that Git scope so future handoffs retain the evidence available
when the change was recorded.

```bash
docgen change record checkout-retry-enabled \
  --summary "Enable safe checkout retries" \
  --features checkout \
  --plans checkout-retry \
  --kind fix \
  --base origin/main
```

Records live in `docs/.changes/<id>.json`. `--kind` accepts `feature`, `fix`,
`refactor`, `breaking`, or `docs`. The stored head SHA and date come from Git;
the recorder and recording time identify the human assertion. Records are
immutable and are projected into `change` nodes and `affected-by-change` graph
relationships.

After recording a change, run `docgen sync`. It deterministically updates:

- `docs/generated/features.md` and one page per feature;
- one generated page per plan, including acceptance and lifecycle history;
- `docs/generated/changelog.md` from immutable change records.

`docgen check` enforces these pages in CI without a model or network.

---

## `docgen extract`

Static analysis. Writes `docs/generated/`. No model, no network, no cost.

```bash
docgen extract
docgen extract --only routes,schema
docgen extract --dry-run --json
```

| Flag | Effect |
|---|---|
| `-o, --out <path>` | Override the output directory. |
| `--only <ids>` | Restrict to some extractors: `routes`, `schema`, `endpoints`, `jobs`, `config`, `deps`. |
| `--dry-run` | Report what would be generated, writing nothing. |
| `--no-cache` | Recompute every extractor instead of reusing results whose inputs are unchanged. Output is identical either way. |
| `--json` | Machine-readable summary on stdout. Its `written` array includes `.gitattributes` only when that file was created or modified. |

Output is byte-identical across runs, so regenerating produces no diff unless the code changed.
With `--dry-run`, no files are written and `written` is empty.

Extractor results are cached in `.docgen/cache/extract/` (git-ignored). An
extractor's result is reused only when the docgen build, its installed
dependencies, the Node version, the configuration, the scanned file list and
every file it read are unchanged; otherwise it is recomputed. After restoring
files in a way that keeps their size and modification time (`cp -p`,
`rsync -t`, a CI cache), run once with `--no-cache`. `--dry-run` reads the cache but never writes it. The cache holds
the results and each input's path, size, modification time and sha256
digest: no file contents and no configuration values. `sync` and `check`
use the same cache and take the same `--no-cache` flag.

---

## `docgen report`

Coverage summary plus cross-extractor findings — things only visible by comparing extractors against each other, such as an endpoint defined in a spec with no handler behind it, or an env var declared but never read.

```bash
docgen report
docgen report --full
```

| Flag | Effect |
|---|---|
| `--full` | List every finding item rather than a preview. |
| `--json` | Machine-readable output on stdout. |

Always exits 0. Findings are observations for a human to judge, not failures. The gate that fails a build is `docgen check`.

---

## `docgen bootstrap`

**One of the three commands that call a model**, with `document` and `audit-docs`. Infers a feature card per surface using a coding CLI you have already signed in to.

```bash
docgen bootstrap --dry-run     # what would run, and about how many tokens
docgen bootstrap --limit 5     # bounded first run
docgen bootstrap               # all surfaces
docgen bootstrap --force       # ignore the cache
```

| Flag | Effect |
|---|---|
| `--dry-run` | Report surfaces, the estimated input tokens and available backends. No model call, nothing written. |
| `--yes` | Proceed when the estimate is above `document.confirmAboveTokens`. |
| `--limit <n>` | Only process the first N surfaces. |
| `--force` | Regenerate every surface, even ones whose inputs are unchanged. |
| `--no-verify` | Skip the second pass that re-checks every card statement. Halves the cost. |

**Cost control.** The number of model calls and an input-token estimate are printed before anything is sent. A run estimated above `document.confirmAboveTokens` (400,000 by default) stops with `bootstrap-cost-unconfirmed` until you pass `--yes`, `--limit`, `--only` or `--no-verify`.

**Caching.** A surface is re-inferred only when its code or its recorded answers changed, or when the prompt version changed. Everything else is reused for free. This is what makes it affordable to run repeatedly.

A bounded run preserves cards and pages for live surfaces outside its limit.
Failed targets lose their old generated card so a later `sync` cannot resurrect
the failed result. Generated pages are synchronized from the complete live card
set, and human answers are retained.

**Verification.** As in `document`, a second model call is shown each card's
statements and the same excerpts, and must judge each one supported. Anything it
does not confirm is removed. If it rejects the summary, the first confirmed
behaviour statement replaces it, and a card with nothing confirmed is not
published. If the check cannot run, the card is not published either. Cards are
cached under the writer's and the checker's prompt versions together, so turning
`--no-verify` on or off regenerates them.

**Grounding.** Before each call, Docugen starts at that surface in the static
evidence graph and selects a deterministic, bounded neighborhood. Only
`extracted` nodes and relationships are eligible; human requirements and prior
model output cannot leak into the static-evidence lane. Source files reachable
from that neighborhood are sent as numbered excerpts around exact evidence
lines. A returned card is discarded if any claim cites an unseen file, omits a
line number, or cites a line outside the transmitted excerpt.

The disclosure immediately before a backend call reports its provider, model,
prompt bytes, redactions, files, and graph node/edge counts. Prompt pack
`feature-card.v2` introduced this contract, so cards produced by v1 are
regenerated once on the next `bootstrap` run. `feature-card.v3` (1.4.2) asks for
every endpoint by its full mounted path, as the facts list it, rather than the
path written in its router file; v2 cards are regenerated once for that.

Note that the cache key does **not** include the backend, so switching from Codex to Claude will not regenerate on its own. Use `--force` if you want that.

**Backends**, tried in order under `infer.agent: "auto"`:

| Backend | Command | Setup |
|---|---|---|
| `claude` | `claude -p` | Install Claude Code and run `claude` once to sign in. |
| `codex` | `codex exec` | Install the Codex CLI and run `codex login`. |
| `cursor` | `cursor-agent -p` | Install cursor-agent and sign in to Cursor. |
| `api` | Anthropic API | `npm i @anthropic-ai/sdk` and set `ANTHROPIC_API_KEY`. For CI, where no interactive CLI is signed in. |

Each CLI is started in an empty folder (`.docugen/agent-workspace` in your home folder), never in your repository, so hooks, settings and instructions committed to a repository are not loaded. A copy of a CLI, or of `git`, inside the repository is never run.

An explicitly configured backend that is unavailable is an error, never a silent downgrade — switching models changes both what the documentation says and what it costs.

Also refreshes the static pages, so the run leaves the repo passing `docgen check`.

---

## `docgen document`

**AI mode. Calls a model.** Writes the guide under `docs/generated/guide/`: a product overview, architecture, a description beside every endpoint, table, job and setting, key flows, security, setup and deployment. See [AI mode](ai-mode.md) for what each page holds and how a sentence gets onto one.

```bash
docgen document --dry-run            # the plan and its estimated cost; calls nothing
docgen document --only overview,api  # some pages
docgen document --limit 5            # the first five units that need writing
docgen document                      # everything
```

| Flag | Effect |
|---|---|
| `--dry-run` | Print the plan, the number of model calls and the token estimate. No model call, nothing written. |
| `--only <pages>` | Comma-separated pages: `overview`, `architecture`, `api`, `data-model`, `jobs`, `configuration`, `flows`, `security`, `setup`, `deployment`. Other pages keep what is stored. |
| `--limit <n>` | Write only the first N units that need writing. The rest keep what is stored. |
| `--force` | Rewrite every unit, even ones whose inputs are unchanged. |
| `--no-verify` | Skip the second pass that re-checks every statement. Halves the cost; the pages then say their statements were not cross-checked. |
| `--yes` | Proceed when the estimate is above `document.confirmAboveTokens`. |

**Two calls per unit.** One writes; a second, shown the same excerpts, must judge each statement supported by the lines it cites. A statement is removed if it cites a line the model was not shown, disagrees with the extracted endpoints, or is not judged supported. If the second call cannot run, nothing from that unit is published.

**Cost control.** The plan and an input-token estimate are printed before anything is sent. A run estimated above `document.confirmAboveTokens` (400,000 by default) stops with `document-cost-unconfirmed` unless `--yes` is given. After three backend failures in a row the rest of the run is not attempted.

**Caching.** A unit is rewritten only when what it would be shown changed: its source excerpts, the extracted facts, the recorded answers, the prompt version, the configured model, or the set of extracted endpoints and their guards. Unchanged units cost nothing. A unit whose rewrite fails keeps what was stored for it.

**Staleness without a model.** Each unit records a hash of every file it was written from. `check` reports a guide page as changed when one of those files changes, and `sync` adds a warning to that part of the page until `document` rewrites it.

Stored units live in `docs/.narrative/`, one YAML file per unit, each with a digest of its contents. A file edited by hand no longer matches its digest and is regenerated on the next run instead of being published.

Honours `privacy.localOnly`, `privacy.allowedAgents`, `privacy.allowedModels` and `privacy.redactSecrets`. Uses the backend, model and timeout from `infer`.

Leaves the repo passing `docgen check`.

---

## `docgen audit-docs`

**Checks the documentation you already wrote against the code.** Writes `docs/generated/guide/existing-docs-review.md`. Never edits your documents.

```bash
docgen audit-docs --no-model   # repository checks only; sends nothing
docgen audit-docs --dry-run    # what would be sent, and the estimate
docgen audit-docs              # adds a model pass over each document
```

| Flag | Effect |
|---|---|
| `--no-model` | Repository checks only. No model call, and the privacy policy is not consulted because nothing is sent. |
| `--paths <globs>` | Documents to check. Defaults to `README*`, `CONTRIBUTING*`, root `*.md` and `docs/**`, at the root and in each workspace. |
| `--limit <n>` | Send at most N documents to the model; the rest get repository checks only. |
| `--dry-run` | Print the plan and the token estimate. Nothing is sent or written. |
| `--yes` | Proceed when the estimate is above `document.confirmAboveTokens`. |

Findings come in three strengths, shown on each line:

| Badge | Source | Example |
|---|---|---|
| `verified` | An exact repository check | A relative link or `./path` that is not on disk; an `npm run` script or `make` target nothing defines |
| `unknown` | A repository search that found nothing | An endpoint extraction did not find; an environment variable that appears nowhere else |
| `inferred` | The model, gated | A statement that contradicts an extracted fact |

A model finding is kept only when its quote is on the line it cites and it names a specific extracted fact. Generated files and docgen's own stores are never audited. A document with no findings has not been shown to be correct.

---

## `docgen ask`

The open question queue. Read-only.

```bash
docgen ask
docgen ask --mine
docgen ask --surface checkout --limit 5
docgen ask --json
```

| Flag | Effect |
|---|---|
| `--mine` | Only questions on code you last touched, by git identity. |
| `--surface <slug>` | Only questions for one surface. Matches on slug or title substring. |
| `--limit <n>` | Show at most N. |
| `--json` | Machine-readable output on stdout. |

`--mine` is a filter, not an assignment. Anyone can answer anything; the filter exists because a queue of 200 unordered questions gets ignored.

---

## `docgen answer`

Record an answer as ground truth. **This is the only way a claim becomes `verified`.**

```bash
docgen answer <surface> <question-id> <answer>
docgen answer screen auth-requirement 1
docgen answer checkout retry-policy "The user must resubmit."
docgen answer checkout currency "GBP only" --note "EUR is planned for Q3."
```

| Argument | |
|---|---|
| `surface` | Surface slug, as shown by `docgen ask`. |
| `question-id` | Question id, as shown by `docgen ask`. |
| `answer` | Free text, or the number of one of the offered options. |

| Flag | Effect |
|---|---|
| `--note <text>` | Extra context recorded alongside the answer. |

Written to `docs/.answers/<surface>.yaml` under your git identity. Re-answering replaces the previous answer rather than appending — two conflicting answers to one question would leave a reader unable to tell which is current.

Re-renders on the spot, so the answer shows as `verified` immediately without waiting for the next paid run. No model call.

`behavior-confirmation` is a reserved question ID for an explicit human review,
including when the model raised no questions:

```bash
docgen answer checkout behavior-confirmation "Reviewed and confirmed the documented checkout behavior."
```

Critical-feature governance requires an attributed answer on every matched
behavior card and requires all current questions to have attributed answers.

---

## `docgen triage`

Decide what each answer *means*. An answer says what happens; it does not say whether that is intended.

```bash
docgen triage                                 # interactive walk
docgen triage --list                          # what is waiting
docgen triage --list --json
docgen triage screen auth-requirement requirement
docgen triage checkout tax bug --note "Filed as PROJ-412."
```

| Argument | |
|---|---|
| `surface` | Omit for an interactive walk. |
| `question-id` | As shown by `docgen triage --list`. |
| `kind` | `requirement`, `bug`, `decision`, or `context`. |

| Flag | Effect |
|---|---|
| `--list` | Show what is waiting, changing nothing. |
| `--json` | Machine-readable output on stdout. |
| `--note <text>` | Extra context recorded with the classification. |

| Kind | Means | Gets a test case |
|---|---|---|
| `requirement` | Intended behaviour | Yes |
| `bug` | A defect — the code does this, and it should not | Yes, as a regression test |
| `decision` | A deliberate technical choice worth recording | No |
| `context` | Useful to know, but not a requirement | No |

Interactive mode needs a terminal. In a pipe it fails with instructions rather than reading EOF and recording a classification nobody made.

**Ids** are scoped to their surface — `REQ-checkout-01`, `BUG-orders-02` — so two developers triaging different surfaces never collide and no shared counter needs coordinating. Ids are never reused, including numbers freed by a deletion, because a test or a ticket may already quote one. Reclassifying issues a fresh id so the prefix cannot contradict the kind.

Each issued ID has an immutable reservation in `docs/.requirements/.ids/`.
Commit these files with the YAML records and retain them when deleting or
reclassifying a requirement. Existing YAML IDs are reserved before an explicit
triage update; IDs deleted before this protection was installed cannot be
recovered automatically. A failed publication may leave a reserved but unused
number, which is deliberately never recycled.

---

## `docgen trace`

Link requirements to the tests that check them.

```bash
docgen trace
docgen trace --strict
docgen trace --json
```

| Flag | Effect |
|---|---|
| `--strict` | Exit non-zero when any of the three gaps is non-empty. |
| `--json` | Machine-readable output on stdout. |

A developer links a test by putting the requirement id in the test name or a comment. Nothing else has to be maintained:

```ts
it('REQ-checkout-01: the user must resubmit after a provider timeout', () => { /* … */ });
```

```python
# covers BUG-orders-02
def test_orders_total_includes_tax():
    ...
```

Writes `test-cases.md` and `traceability.md`, and reports three gaps:

| Gap | Means | Who acts |
|---|---|---|
| Requirement with no test | Behaviour someone agreed to, that nothing checks | Whoever owns the surface |
| Test citing an unknown id | A broken link — a typo, or a requirement deleted underneath it | Whoever wrote the test |
| Behaviour mapping to neither | A surface the model described and nobody confirmed | Anyone — start with `docgen ask` |

The third is the largest gap and the least visible: there is no requirement to test against and no test that could fail.

---

## `docgen sync`

Bring every generated file up to date. No model, no cost.

```bash
docgen sync
docgen sync --dry-run
docgen sync --json
```

| Flag | Effect |
|---|---|
| `--dry-run` | Report what would change without writing. |
| `--no-cache` | Recompute every extractor instead of reusing results whose inputs are unchanged. Output is identical either way. |
| `--json` | Machine-readable output on stdout. |

Re-renders from the current code and the committed cards and answers, writes only files whose bytes actually differ, and deletes pages for surfaces that no longer exist.

Cards for deleted surfaces are excluded from rendering even if their cache files
remain on disk. Human answers and requirements survive. Orphan deletion applies
only to files carrying Docgen's generated marker. Unmarked files are preserved,
and collisions with expected generated filenames fail before any page is written.

It deliberately does not re-infer. Inference costs money and belongs to `bootstrap`. The routine command has to be the cheap one, or it gets removed from CI.

---

## `docgen check`

The CI gate. Fails when the committed documentation no longer matches the code.

```bash
docgen check
docgen check --base origin/main
docgen check --strict
docgen check --json
```

| Flag | Effect |
|---|---|
| `--base <ref>` | Git comparison base for change-scoped plan and handoff policies. |
| `--as-of <timestamp>` | Override exception evaluation time for reproducible audits. |
| `--strict` | Also fail on unanswered questions, untriaged answers, and descriptions or answers that may no longer match the code (since 2.1). |
| `--no-cache` | Recompute every extractor instead of reusing results whose inputs are unchanged. Output is identical either way. |
| `--json` | Machine-readable output on stdout. |

Never calls a model, so it costs nothing per pull request and cannot be flaky. Three kinds of drift are reported separately:

| Kind | Means |
|---|---|
| `changed` | A generated file would be rewritten — usually the code changed, or someone hand-edited the output. |
| `missing` | A generated file should exist and does not. |
| `orphaned` | A file documents something that no longer exists. Worse than stale, because nothing about it looks wrong. |

When pages are stale, `check` also says *what* changed. It compares the
committed `snapshot.json` with the one the code produces now, and lists each
semantic change (see `docgen diff` below). Since 2.1 it also lists changed
handler logic and descriptions that may no longer match it; see
[Changed logic and outdated descriptions](behaviour-drift.md). With `--json`,
the result has:

- `semantic`: `status` (`compared`, `missing` or `invalid`), `counts` and
  `changes`;
- `behaviour`: the state of each stored description;
- `extractionCoverage`: how much was read and what could not be. These are
  counts, not accuracy.

Fix with `docgen sync` and commit the result.

`--strict` is right for a pilot repo with a drained question queue. It is the wrong default for a fleet-wide rollout: it fails every repository on day one, and a gate that fails everywhere gets disabled in week one.

---

## `docgen diff`

What changed in the API, routes, schema, configuration, jobs and packages,
compared semantically, not as Markdown. Static only: no model, no network, and
nothing in the repository is executed.

```bash
docgen diff                                  # working tree vs the snapshot committed at HEAD
docgen diff --base origin/main               # vs the base branch
docgen diff --base origin/main --fail-on breaking,security
docgen diff --from old/snapshot.json --to new/snapshot.json
docgen diff --json
```

| Flag | Effect |
|---|---|
| `--base <ref>` | Git revision whose committed `docs/generated/snapshot.json` is the baseline. Default `HEAD`. |
| `--from <file>` | Use this snapshot file as the baseline instead of Git. |
| `--to <file>` | Compare against this snapshot file instead of the working tree. Needs `--from`. |
| `--fail-on <impacts>` | Exit `1` when a change has one of these impacts: `breaking`, `security`, `behaviour`, `additive`, `info`, or `any`. Default `none`. |
| `--json` | Machine-readable output: `ok`, `counts`, `changes[]` (`category`, `change`, `subject`, `field`, `before`, `after`, `impact`, `message`). |

`sync` writes `docs/generated/snapshot.json` next to the pages. It is a
normalized model with one entity per line:
- endpoints: method, path, parameters, middleware and guards, request and
  response shape names;
- page routes and their guards;
- tables and columns: type, nullability, keys, defaults, indexes, relations;
- configuration names and safe code defaults;
- jobs: schedule and channel;
- external packages;
- a count of undetermined constructs per kind.

It has no line numbers, so moving code is not a change. It has no configuration
values. Commit it with the pages. `diff --base <ref>` needs it committed at
`<ref>`; in CI, fetch the base branch (for example `actions/checkout` with
`fetch-depth: 0`).

Each change is classified by a fixed rule:

| Impact | Examples |
|---|---|
| `breaking` | Endpoint, route, table, column, relation or job removed. Path parameters, column type or primary key changed. A request or response shape replaced by another named shape. Column became NOT NULL or unique. NOT NULL column added without a default. New middleware on an endpoint. Code default removed from a configuration value. Queue channel changed. |
| `security` | An endpoint or route lost a guard or middleware. |
| `behaviour` | The logic behind an endpoint or job changed: a threshold, status, comparison, validation rule or helper. Compared through `evidence.json`; not available with `--from`. |
| `additive` | Endpoint, route, table, nullable column, relation, configuration value or job added. |
| `info` | Handler moved to another file, middleware reordered, default changed, schedule changed, package imported or dropped, more or fewer undetermined constructs. A request or response shape that becomes known or can no longer be read (since 2.0). An endpoint newly hidden from, or included in, the generated API spec (`specExcluded`). Mount path became resolved or unresolved. |

The rules apply to extracted facts. A guard renamed from `auth` to
`requireAuth` is reported as one removed and one added, because the tool cannot
prove the two are the same.

After upgrading docgen, the first comparison against a snapshot written by the
older version also reports what the new readers see for the first time. See
[Upgrading to 2.0](upgrading-to-2.md#step-3-ci-gates).

---

## `docgen traffic`

Compares the routes real traffic reached with the routes the code declares. It
covers what static analysis cannot see: routes registered at runtime, served by
a gateway or another service, or left behind by an old deployment. It reads only
the file you give it, offline.

```bash
docgen traffic access.log                       # nginx/Apache combined or common format
docgen traffic session.har                      # a HAR export from a browser or proxy
docgen traffic routes.txt --base /api           # "GET /orders/12" lines; gateway adds /api
docgen traffic access.log --fail-on-unknown     # exit 1 if traffic reached an undeclared route
docgen traffic access.log --json
```

| Flag | Effect |
|---|---|
| `--base <prefix>` | A prefix the traffic carries but the code does not. |
| `--fail-on-unknown` | Exit `1` when any request matched no declared route. |
| `--limit <n>` | Routes listed per section. Default 30. |
| `--json` | `requests`, `declared`, `matched`, `unknown[]` (`method`, `path`, `count`), and `unexercised[]` (with file and line). |

Logs carry personal data, so before any path is printed the query string is
dropped, and segments that look like identifiers, UUIDs, email addresses or
tokens become `{id}`, `{uuid}`, `{email}`, `{token}`. GraphQL and tRPC
operations are not HTTP paths and are not compared.

---

## `docgen policy`

Evaluate configured governance rules without invoking a model:

```bash
docgen policy check --base origin/main
docgen policy check --base HEAD --json
```

The same evaluation is included in `docgen check`; this command provides
policy-focused diagnostics. Change-scoped policies fail clearly when `--base`
is omitted.

```bash
docgen policy exception add checkout-plan-delay \
  --policy changed-feature-plan \
  --subject checkout \
  --owner payments@example.com \
  --reason "Architecture review scheduled" \
  --expires 2026-08-20T18:00:00.000Z
docgen policy exception list
```

Exceptions are stored in `docs/.governance/exceptions.json`. IDs are immutable;
owner, reason, and future expiry are mandatory. Expired entries remain
auditable but stop suppressing failures.

---

## `docgen legacy inventory`

Inventory existing prose without treating any statement in it as fact. Markdown,
MDX, reStructuredText, AsciiDoc, and text files are hashed and labelled by
ownership. Human-authored documents remain `unreviewed`; only exact byte
duplicates are classified automatically. Local Markdown links are recorded as
existing or missing references. Explicit file links and exact inline-code
identifiers are mapped to graph nodes. Each candidate line is reported as
`mapped`, `ambiguous`, or `unmapped`, and the document receives a separate
evidence status. Mapping means “about this entity”; it never means that the
surrounding prose is true.

```bash
docgen legacy inventory
docgen legacy inventory --json
docgen legacy inventory --write
```

The default command is read-only. `--write` creates
`docs/.legacy/migration.json` once with every human document in a pending-review
state. It refuses to overwrite the manifest, and every move/archive decision
requires approval. The manifest records the canonical evidence-graph hash used
for claim mappings, so a later code state cannot silently inherit old evidence.
This command never moves, rewrites, or deletes a legacy file.

| Flag | Effect |
|---|---|
| `--write` | Create the versioned human-review migration manifest. |
| `--json` | Return the complete inventory and safety counters. |

Semantic status is an attributed review decision, not an automatic consequence
of finding a graph node:

```bash
docgen legacy classify docs/old-api.md contradicted \
  --reason "The referenced endpoint was removed" \
  --replacements docs/generated/features/api.md
```

Valid classifications are `current`, `partial`, `contradicted`, `orphaned`,
and `unverifiable`; byte-identical `duplicate` documents are detected during
inventory. The command verifies the document hash and evidence-graph hash,
records the reviewer and timestamp in immutable history, and resets the
proposed action to approval-pending. Defaults are `retain` for current,
`replace` for partial/contradicted, `archive` for orphaned, and `review` for
unverifiable. `--action` can override the proposal, but cannot approve it.

| Flag | Effect |
|---|---|
| `--reason <text>` | Required evidence or human reasoning for the decision. |
| `--action <action>` | Override the proposed `review`, `retain`, `replace`, or `archive` action. |
| `--replacements <paths>` | Comma-separated generated pages intended to replace the old document. |
| `--json` | Return the recorded transition and safety counters. |

Generate derived operation plans after classifications or replacement files
change:

```bash
docgen legacy plan
```

This writes `docs/.legacy/replacement-plan.json` and
`docs/.legacy/archive-plan.json`. Replacement entries are not approval-ready
until every named replacement exists. Archive entries are not executable until
the matching manifest decision is approved; replacement actions also require
all replacement files to exist.

Approval and execution are separate commands:

```bash
docgen legacy approve docs/old-api.md \
  --reason "Replacement reviewed by API owner"
docgen legacy archive docs/old-api.md
```

Approval rechecks the original document hash and evidence-graph hash and appends
attributed approval history. Archive repeats those checks, rejects symlinks and
existing targets, and moves the file to
`docs/legacy-archive/<original-path>`. It then records the source hash, actor,
timestamp, and target in the authoritative migration manifest. If the manifest
update fails, Docgen attempts to move the document back. There is no legacy
delete command.

---

## `docgen doctor`

Diagnose whether the repository is safe to operate with the installed Docgen
version.

```bash
docgen doctor
docgen doctor --json
docgen doctor --fix
```

Doctor validates Node support, configuration, Git availability, governed schema
versions, rebuildable caches, and stale temporary files from interrupted atomic
writes. `--fix` removes only stale files carrying Docgen's private temporary-file
marker. It never migrates, edits, or deletes governed records.

## `docgen migrate`

Explicitly upgrade older governed JSON artifacts.

```bash
docgen migrate --dry-run --json
docgen migrate
docgen migrate --rollback migration-20260812t010203z-0123abcd
```

The v1 migration engine upgrades compatible v0 records that predate the
`schemaVersion` field. It prevalidates the target v1 shape, keeps digest-bound
backups under `docs/.migrations/`, writes an audit receipt, and rolls the whole
transaction back if publication fails. Rollback is refused after any migrated
file is edited, protecting later human decisions. Unknown future schemas are
never downgraded.

## `docgen pilot`

Compare deterministic extraction with attributed expectations in
`docgen.pilot.json`.

```bash
docgen pilot
docgen pilot --json
docgen pilot --out docs/pilots/my-repo.md
```

The report records observed stack technologies, graph nodes and edges, explicit
gaps, false positives, false negatives, precision, and recall. A manifest must
name a reviewer, review date, owner, and note for every expectation. Draft
manifests are useful baselines but are not release evidence.

## `docgen security scan`

Inspect dependency manifests and lockfiles without installing packages, calling
a registry, or using a model.

```bash
docgen security scan
docgen security scan --json
docgen security scan --strict
```

The npm scanner checks lockfile coverage, registry archive integrity, insecure
HTTP downloads, non-registry direct dependencies, and install-time scripts. The
Python scanner checks exact `==` pins and `--hash` constraints in
`requirements.txt`. Unsupported formats such as pnpm, Yarn, Poetry, Cargo, Go,
and Bundler are emitted as explicit gaps.

| Flag | Effect |
|---|---|
| `--json` | Machine-readable components, findings, gaps, and coverage limits. |
| `--strict` | Fail when any finding or unsupported-format gap exists. |

This is an offline reproducibility and provenance scan. It deliberately reports
`vulnerabilityCoverage.status: "not-evaluated"`; run a current ecosystem
advisory scanner in CI for CVEs.

## `docgen security sbom`

Generate a deterministic CycloneDX 1.6 inventory from the same offline scan.

```bash
docgen security sbom
docgen security sbom --out artifacts/sbom.cdx.json
docgen security sbom --json > sbom.cdx.json
docgen security sbom --dry-run
```

The default tracked destination is `docs/.security/sbom.cdx.json`. Repeating the
command against unchanged manifests and lockfiles produces identical bytes and
the same deterministic serial number. `--json` prints the SBOM to stdout and
does not write a file.

| Flag | Effect |
|---|---|
| `-o, --out <path>` | Override the SBOM destination. |
| `--dry-run` | Build and report the SBOM without writing it. |
| `--json` | Print the CycloneDX document on stdout instead of writing it. |

The repository-wide security assumptions and severity model are in
[`security/threat-model.md`](security/threat-model.md).

---

## `docgen status`

One repository's documentation health, in one screen. No model, no cost.

```bash
docgen status
docgen status --json
```

| Flag | Effect |
|---|---|
| `--json` | Machine-readable output on stdout. |

The report includes documentation coverage and drift plus evidence-graph node,
edge, and gap counts. It also shows the feature, critical-feature, plan, and
attributed-change records used by impact analysis and governance. JSON output
exposes these values under `graph`. Every count is paired with what it counts,
and the last line names the single next step.

---

## `docgen fleet`

One dashboard across many repositories.

```bash
docgen fleet ../repo-a ../repo-b
docgen fleet ../*/ --out ~/docgen-fleet.md
docgen fleet ../*/ --json
```

| Argument | |
|---|---|
| `paths...` | Repository roots to inspect. |

| Flag | Effect |
|---|---|
| `-o, --out <path>` | Where to write the dashboard. Default: `docgen-fleet.md`. |
| `--json` | Machine-readable output on stdout instead of writing a file. |

The generated Markdown has separate repository-health and evidence-governance
tables. Fleet totals come from each repository's extracted graph; Docgen does
not invent a composite health score.

Deliberately not a score. It shows the size of each gap and the next action per repo. A repository that cannot be read is listed as such rather than omitted — an absent row reads as "nothing to do here".

---

## `docgen session`

The common lifecycle used by Codex, Claude Code, Cursor, and generic coding
agents.

```bash
docgen session start --json
docgen session after-edit --base HEAD --json
docgen session end --base origin/main --json
```

`start` refreshes evidence and returns active plans and open questions.
`after-edit` refreshes the incremental index and computes change impact. `end`
synchronizes generated documentation, writes the tester handoff, and runs the
deterministic gate. Add `--strict` to enforce unresolved questions and triage.

---

## `docgen mcp`

Run the stdio MCP server used by supported coding agents. `docgen init` adds it
to generic `.mcp.json` and, where Codex is detected, `.codex/config.toml`. Tools:
`graph_search`, `graph_explain`, `graph_path`,
`change_impact`, `plans_list`, `plan_show`, `questions_list`, and
`handoff_generate`. Only `handoff_generate` writes a file; use its `dryRun`
argument for a read-only preview.

---

## `docgen init`

Local dependencies use `npx docgen`. Otherwise, installed instructions, skills,
MCP settings, and hooks use `npx --yes @pavanyn/docugen@<engine-version>` so the
documented npx setup does not require a separate global installation. CI uses the
same pinned package version and skips `npm ci` when there is no local dependency.

Make the question queue reachable from the tools the team already uses.

```bash
docgen init
docgen init --all
docgen init --hooks
```

| Flag | Effect |
|---|---|
| `--all` | Install every adapter, not only the ones this repo shows evidence of. |
| `--hooks` | Install the opt-in pre-push check. Existing hook ownership is never replaced. |

| Adapter | Written when |
|---|---|
| `AGENTS.md` | Always. The one file every current coding agent reads. |
| `.agents/skills/govern-documentation/SKILL.md` | Always. Portable generic agent skill. |
| `.codex/config.toml` | The repo uses Codex, or `--all`; adds the project-scoped MCP server with write-tool approval. |
| `CLAUDE.md` | The repo has `.claude/` or `CLAUDE.md`. |
| `.claude/skills/govern-documentation/SKILL.md` | The repo uses Claude Code, or `--all`. |
| `.cursor/rules/docgen.mdc` | The repo has `.cursor/`. |
| `.mcp.json` | Always. Existing servers and unrelated fields are preserved. |
| `.github/workflows/docgen.yml` | The repo has `.github/workflows/`. |
| `.github/dependabot.yml` | docgen is a local dependency **and** the repo has no update policy of its own. |
| `.githooks/pre-push` | Only with `--hooks`; runs the non-mutating `docgen check`. |

Shared Markdown adapters write a delimited block and preserve everything
outside it. Docgen-owned skill, Cursor, workflow, and hook files are
deterministic; MCP configuration is merged without removing unrelated settings.
Repeat runs are no-ops.

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | Any error — bad config, missing root, drift found by `check`, changes matching `diff --fail-on`, gaps under `trace --strict`, unreadable input. Also `bootstrap` or `document` when every surface or unit it attempted failed (`inference-failed`), so a CI job cannot pass with nothing written. Some failing and some succeeding still exits `0`, with the failures listed. |

Errors print what went wrong, the file involved when there is one, and a specific remedy.
