# Baseline

The measured state of Docugen at the start of the 2026-11-30 engineering cycle:
what was run, what passed, what failed, and what is missing. Numbers here come
from commands run that day. Nothing is carried over from release notes without
being re-run. See [BENCHMARKS.md](BENCHMARKS.md) for timing tables.

- **Version:** `@pavanyn/docugen` 1.5.3 (npm latest), master `ac66c21`.
- **Environment:** shared cloud container (4 vCPU, 16 GB), Linux, Node 22.23.5, npm 10.9.9.

## Validation pipeline

| Step | Command | Result |
|---|---|---|
| Install | `npm ci` | pass, 9 s, 269 packages. One deprecation warning (`whatwg-encoding`, from jsdom, dev only). |
| Dependency audit (production) | `npm audit --omit=dev` | **0 vulnerabilities** |
| Dependency audit (all) | `npm audit` | 5 in dev dependencies only: `vitest`, `@vitest/mocker`, `@vitest/coverage-v8` (moderate), `mermaid` → `katex` (low). The vitest ones were fixed later the same day (roadmap item 10). |
| Typecheck | `npm run typecheck` (`tsc --noEmit`, strict, `exactOptionalPropertyTypes`) | pass, 10 s |
| Lint | — | **No lint step exists.** There is no ESLint or other linter configured. Type checking is the only static check. |
| Unit and integration tests | `vitest run` | **148 files, 3,031 tests, all passed**, 97 s |
| Coverage | `vitest run --coverage` (v8) | pass. Statements 92.94%, branches 84.87%, functions 96.50%, lines 95.58%. Configured thresholds are 80/75/80/80. |
| Build | `npm run build` | pass, 8 s |
| Pack | `npm pack` | 1.24 MB tarball, 1,152 files |
| Packed CLI smoke | install the tarball into an empty project; `npx docgen --version`, `--help` | pass: `1.5.3`, 30 commands listed. Install took 8 s, 27 packages, 57 MB. |

The first coverage attempt ended with exit 137 because the session was
interrupted. A clean rerun passed, with system memory peaking at 2.7 GB.

### Continuous integration (`.github/workflows/ci.yml`)

These jobs exist and were not re-run here. The last merged pull requests
passed them.
- typecheck, test and build on Ubuntu, Windows and macOS × Node 22 and 24;
- a packed-artifact smoke test on Node 22 and on Node 20.11;
- a browser walkthrough job;
- a determinism job that runs `docgen check` on the repository itself and on
  the Express fixture.

## Extraction accuracy (independent ground truth)

| Repository | Ground truth | Result |
|---|---|---|
| mealie-recipes/mealie (FastAPI, SQLAlchemy) | AST walk of the app through every `include_router`, carrying prefixes and `dependencies=`; never imports mealie | **292/292** endpoints at the exact path; **292/292** guard sets exact; **54/54** model tables with exact column sets; **488/488** columns |
| immich-app/immich (NestJS, Kysely) | OpenAPI spec that immich generates from its running server | **291/291** spec operations found at the exact path. 17 further code routes are served outside `/api` or excluded from the spec. They were checked by hand in 1.5.0. |

A finding about the measurement itself: one of the earlier ground-truth
scripts (`fastapi_guard_truth.py`, per-file) ignored guards inherited through
`include_router`. Against it, docgen scored 251/292 guards, and docgen was the
one that was right. The include-aware truth gives 292/292. The scripts live
outside the repository, which is roadmap item 4.

Eleven more production repositories were extracted without error (counts in
BENCHMARKS.md). Their counts were not re-verified against ground truth in this
cycle. The 1.4.0 verification of those repositories is recorded in
[supported-stacks.md](../supported-stacks.md#measured-on-large-repositories).

## Drift detection: controlled test before this cycle's change

Setup: the Express fixture (`tests/fixtures/express-service`) in a fresh Git
repository, with `sync` run and committed. Three deliberate changes:
- removed `auth` from `DELETE /orders/:orderId`;
- deleted `GET /orders/:orderId`;
- added a `process.env.CORS_ORIGIN` read.

| Command | What it reported |
|---|---|
| `docgen check` | Fail: "7 file(s) would change". The list included `jobs.md`, `schema.md` and `tech-stack.md`, whose content had not changed. Only the `evidence_fingerprint` line in their front matter differed. It did **not** say that a guard was removed or an endpoint deleted. |
| `docgen impact` | Listed the touched graph nodes (`config CORS_ORIGIN`, `endpoint GET /health`, modules and packages) per changed file. Useful for "what might this touch". It does not say "guard removed". |

Conclusion: the drift gate worked (it failed), but it compared rendered Markdown
and could not say what changed. This was ranked weakness 1 and is fixed in this
cycle; see [ROADMAP.md](ROADMAP.md).

## Gaps found while establishing the baseline

- **Security:** a `docgen.config.{ts,js,…}` in the analyzed repository is
  executed through `jiti` (`src/config/load.ts`). It was undocumented until now.
  See KNOWN-LIMITATIONS and roadmap item 2.
- **Packaging:** the unscoped npm name `docugen` is an unrelated package, so
  `npx docugen …` runs someone else's code. Roadmap item 3.
- **Testing:**
  - no lint step;
  - no committed accuracy corpus, so accuracy on real repositories is not
    regression-tested;
  - drift tests covered only file-level drift.
- **Performance:**
  - getsentry/sentry peaks at 3.3 GB RSS and 102 s;
  - no progress output during extraction;
  - `check` re-extracts the whole repository on every run.
- **Scope:** 30 top-level commands and about 15,000 lines in optional lanes
  (AI narration, governance, workflow stores) in a product whose core is
  `extract`, `sync`, `check` and `diff`.
- **Unsupported but common:**
  - GraphQL, tRPC, gRPC and WebSocket APIs;
  - Vue/Nuxt, SvelteKit, Remix and Angular routes;
  - Starlette, Litestar, Sanic and aiohttp.

  These are reported as "recognised, not read" when detected.

## Codebase size

70,040 lines of TypeScript in 289 files under `packages/docgen/src`, 148 test files (149 including
this cycle's `semantic-drift.test.ts`), 34 fixture projects, and golden-output
and browser test directories. See [ARCHITECTURE.md](ARCHITECTURE.md).
