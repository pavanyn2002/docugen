# Test strategy

A command that exits 0 is not evidence that it extracted the right things.
This page says what each layer of testing proves, what it does not, and what
every change has to bring with it.

## Layers

| Layer | Where | Proves | Runs |
|---|---|---|---|
| **Reader unit tests** | `tests/<framework>-*.test.ts` | A reader extracts the exact entries, paths, guards and columns, and the exact gaps, from small inline sources, including the constructs it must refuse to guess. | every CI run, 3 OSes × 2 Node versions |
| **Fixture projects** | `tests/fixtures/<stack>/` (34) | Whole-pipeline extraction on a realistic layout per stack, including an `unsupported-stack` fixture that must report, not invent. | every CI run |
| **Format compatibility** | `tests/golden/evidence-graph.v1.json`, `recovery.test.ts` | A committed v1 evidence graph round-trips byte for byte, and a future schema is refused rather than rewritten. Rendered pages have no golden copies; their content is asserted in the command and render tests. | every CI run |
| **Command integration** | `sync-check`, `cli-workflows`, `semantic-drift`, … | Commands end to end against temporary Git repositories, covering exit codes, `--json` shapes and refusal paths. | every CI run |
| **Determinism** | CI `determinism` job | Two runs give identical bytes. `check` agrees with `extract`. The repository's own committed docs are current. | every CI run |
| **Packed artifact** | CI `package` jobs | The published tarball installs and runs through `npx` on Node 22 and Node 20.11. | every CI run |
| **Real-repository accuracy** | `bench/` (`node bench/run.mjs`) | Precision and recall against independent ground truth on public repositories pinned to a commit; fails below the recorded minimum. | manually and per release (needs network) |
| **AI lane** | `narrate-*`, `infer-*` tests with stub backends; manual live runs | Citations, the verification pass and caching. Live model quality is checked by hand and recorded in release notes. | stubs every CI run; live manually |

Coverage (v8) is enforced at 80% lines, 80% functions, 75% branches and 80%
statements. At the baseline it measured 95.6%, 96.5%, 84.9% and 92.9%.
Coverage shows which code ran. It does not show that the output is correct,
which is why the layers above exist.

## Ground truth for accuracy

Accuracy is measured against an independent source, never against Docugen's
own output:

- **Generated specs:** an OpenAPI document that a project generates from its
  running server (immich) lists every operation exactly.
- **AST truth scripts:** these parse the target with the language's own parser
  (Python `ast`) and never import or execute it. They walk the app the way the
  framework would: for FastAPI, every `include_router` with its prefixes and
  `dependencies=`.
- **Source-search counts:** these count framework declarations and are weaker,
  because they confirm the number, not the identity. Use them only where
  neither of the above exists, and label them as counts.

A truth script can share the reader's blind spot. In the baseline, a per-file
guard script ignored `include_router` inheritance and made a correct reader
look 41 routes wrong. When the reader and the truth disagree, read the target
source and decide which one is right before fixing either.

Report precision (how much of what was extracted is right) and recall (how much
of what exists was extracted) separately. A reader that drops whatever it is
unsure of has perfect precision and poor recall, and the gap list is where that
shows.

## Drift detection

`tests/semantic-drift.test.ts` builds an Express and Prisma repository, commits
its docs, then makes deliberate edits and asserts the exact change list:

- **No-op edits produce zero changes:** comments, blank lines, and moving a
  route declaration.
- **Removed endpoint:** `breaking`.
- **Removed guard:** `security`, with the message naming the guard.
- **Schema changes:** a removed column, a column made NOT NULL, and a NOT NULL
  column added without a default are all `breaking`.
- **Configuration:** a new variable is `additive`; a changed code default is
  `info`.
- **Key stability:** moving the file that creates the app is `info`, not a
  removal plus an addition.
- **Revisions:** `diff --base HEAD~1` against an older revision, a missing base
  snapshot, and an unsafe revision string.
- **Snapshot content:** a secret-shaped name never has its default in the
  snapshot, and two runs give identical bytes.

## Rules for every change

1. **A bug fix comes with a regression test** that fails without the fix. Name
   the real repository or construct that exposed it in a comment, as the
   existing tests do.
2. **A new reader or construct comes with:**
   - a positive test;
   - a test of what it must *not* read (comments, docstrings, test files,
     look-alike calls);
   - a test that an unevaluable form becomes a gap.
3. **A change to extraction** is re-run on the measured repositories in
   [BENCHMARKS.md](BENCHMARKS.md), and entry and gap counts are compared
   before and after. Every count that moved is explained in the pull request.
4. **Never weaken a test to make it pass.** If an expectation was wrong, say
   why in the commit.
5. **Output stays deterministic:** sorted, LF, and free of timestamps or
   absolute paths.

## Known gaps in the strategy

- No linter. Type checking with `strict` and `exactOptionalPropertyTypes` is
  the only static check.
- The accuracy suite (`bench/`) needs network, so it is not part of the offline CI suite. It runs manually and before a release. It covers FastAPI, SQLAlchemy and NestJS today.
- No job or configuration reader has been compared with independent ground
  truth on a real repository.
- Memory and time are not tracked automatically between releases.
