# Accuracy audit for 2.1

What was wrong in 2.0.0, why, what changed, how it is tested, and what is still
open. Measured values, sample sizes and commands are in
[BENCHMARKS.md](BENCHMARKS.md); limits are in
[KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md).

## Summary

| Issue | Root cause | Implementation | Regression tests | 2.0.0 | 2.1 | Status | Remaining limitations |
|---|---|---|---|---|---|---|---|
| **BUG-001** NestJS prefixes from enums and constants | Imports through `baseUrl`, barrels and workspace packages did not resolve, and an unresolved prefix was dropped, which published a wrong path as certain | `static-string.ts`, `tsconfig.ts`, `nest.ts` | `nest-static-prefixes` | 170 of 200 routes | 200 of 200 | IMPLEMENTED AND VERIFIED | A value computed at run time stays an expression, marked unresolved |
| **BUG-002** FastAPI guards in handler parameters | Only `dependencies=[...]` was read, and there was no way to say "not known" | `fastapi-evidence.ts`, `fastapi-dependencies.ts`, `python-scope.ts`, `python-tree.ts`, `access.ts`, `api-access.ts` | `fastapi-auth-dependencies`, `fastapi-mounted-apps` | exact guards on 6.1 % of open-webui | 327 of 327; mealie 292 of 292 | IMPLEMENTED AND VERIFIED on two applications | Class-based views (75 mealie routes) and dependencies from other packages are `unresolved`; middleware and checks inside a handler are not seen |
| **BUG-003** Go routes matched inside a wrapper | The proof that a wrapper forwards to its router stopped at the catch-all it registers | `go-wrapper-dispatch.ts`, `go-wrapper-origins.ts`, `go-dispatch-pattern.ts`, `go-dispatch-calls.ts` | `go-dispatch-groups`, `go-partial-paths`, `traffic-wildcards` | gitea 540 of 564, 2 missing | 542 of 564, 0 missing, 22 in another notation | IMPLEMENTED AND VERIFIED on one application | Tables looped over, patterns in package variables, method-only groups |
| **BUG-004** Module diagram without arrows | Grouping by the first two directories; Python, Java, Kotlin, Go and .NET not read | `extract/deps/*`, `module-clusters.ts`, `module-graph.ts`, `pages/modules.ts` | `module-graph-languages`, `module-clusters`, `module-graph-render` | 0, 1, 0, 4 arrows on four repositories | 99, 83, 85, 83 | IMPLEMENTED AND VERIFIED | .NET at project level; Vue, Svelte, Astro, Ruby, PHP not read; klaw's 355 wildcard-import edges not compared with truth |
| **BUG-005** Repeated and wrong ER lines | Key, navigation and inverse each drawn as a line, with a fixed cardinality | `schema/relationships.ts` and the schema readers | `schema-relationships` | mealie: 277 lines, 43 of 112 parents with the right optionality | 112 lines, 112 of 112 | IMPLEMENTED AND VERIFIED for SQLAlchemy; other readers by tests only | Rails association options; `Nullable` in the column table behind an alias |
| **BUG-006** Changed logic not reported | Nothing recorded what handlers do | `logic/*`, `drift/*` | `behaviour-evidence`, `line-movement`, `logic-cache`, `mutations-*` | not detected | 50 of 50 changes reported, 4 of 24 harmless ones too | IMPLEMENTED AND VERIFIED on controlled changes | Dynamic calls; deeper than three calls; real commit histories not measured |
| **BUG-007** Outdated descriptions shown as current | A card recorded which files it used, not what its statements cite | `infer/freshness.ts`, `logic/citation.ts` | `card-freshness`, `source-freshness` | not detected | six states, per statement | IMPLEMENTED AND VERIFIED | Cards from before 2.1 are `verification-required` until rewritten |
| Statements that contradict the cited code | A citation proved that a line exists, not that it says so | `infer/consistency.ts`, `narrate/factcheck.ts`, `logic/expression.ts` | `claim-consistency`, `claim-examples`, `card-verification-layers` | no check without a model | 352 of 353 altered numbers rejected, 0 of 3,941 true sentences | IMPLEMENTED AND VERIFIED | Only what code states exactly |
| Business rules | Not extracted | `logic/rules.ts`, `logic/rulebook.ts`, `pages/rules.ts` | `decision-rules` | none | `rules.md`; 28 of 29 expected rules in the AI cases | IMPLEMENTED AND VERIFIED | Conditions it cannot word are shown as code; no independent count of rules missed on real repositories |
| Gaps without context | Readers reported a message and a file | `gap-context.ts` | `gap-context` | framework on 4 of 576 gaps, expression on 4 | 405, 535 | IMPLEMENTED AND VERIFIED | 27 gaps have no file, 41 no line; affected entries on 78 |
| Coverage mistaken for accuracy | Counts had no note and were spread over commands | `analysis/coverage.ts` | `extraction-coverage` | none | `extractionCoverage` with an explicit note | IMPLEMENTED AND VERIFIED | none known |
| Failures on 17 unseen repositories | See below | several readers | `drf-nested-routers`, `aspnet-custom-attributes`, `go-partial-paths`, `fastapi-mounted-apps`, `oversized-files` | 2 crashes; 5 below 0.3 recall | 0 crashes; 1 below 0.7 | PARTIALLY IMPLEMENTED | coder 0.740, flagsmith 0.791, superset 0 |

"Verified" means that the tests named here pass, and that the result was compared
with a source docgen did not produce where the table gives a number.

## Causes found on repositories docgen had not seen

| Repository | Cause | Now |
|---|---|---|
| coder | A generated file that joins thousands of strings overflowed the stack | Such chains are cut and the file is still read |
| answer | A group prefix that begins with a configured value was dropped whole, and a router returned by `Use` was lost | The part written in the code is kept and the rest is reported; `Use` is followed |
| radarr | Routes come from attributes the project defines itself, on base controllers in other files | Computed from the attribute's class; base controllers are found |
| netbox, flagsmith | DRF nested routers and mappings on a router class were not read | Read; an unknown parent is a gap |
| superset | Flask-AppBuilder registers routes by class convention | Not read; reported |
| prefect | Annotated router declarations, a loop over a list of routers, and a mounted application | Read |
| nocodb | A multi-line type written into a graph id made it invalid | Whitespace is collapsed |
| localai | Echo joins group prefixes as text; constants inside functions; routes from literal lists in loops | Joined the same way; loops over literal lists of up to 16 are unrolled |
| invoiceninja | Committed bundles of 8 to 16 MB were parsed as source | Scripts over 5 MB are skipped and reported |

## Targets and what was measured

The targets come from the request for this work. Several cannot be claimed.

| Target | Measured | Met? |
|---|---|---|
| Endpoint P and R ≥ 0.99 | R 1 on 7 of 11 manifest endpoint sets outside gRPC, 0.855 to 0.98 on the others. On unseen repositories at first contact, 5 of 17 above 0.95 | **No** in general |
| Schema column P and R ≥ 0.99 | P ≥ 0.993 on all 7; R ≥ 0.987 | **Nearly**: jellyfin 0.9872 and bitwarden 0.9899 are below |
| Auth classification P ≥ 0.98, R ≥ 0.95 | 1 / 1 for 483 guarded endpoints of two FastAPI applications, both used in development | Yes there. Not measured for any other framework |
| Structural drift | All cases in `semantic-drift` and `mutations-schema` | On fixtures |
| Behavioural mutations | 50 of 50 | On fixtures written with the feature |
| Invalid citations rejected | All cases in the tests | On fixtures |
| Mermaid validity | 0 invalid of 398 diagrams, 34 repositories | Yes on these |
| Architecture edges | P 1 on four repositories, R ≥ 0.999 | Nearly: not every edge on mealie and gitea |
| ER cardinality | 112 of 112 on mealie | Yes there; one repository |
| Unsupported AI statements < 2 % | 0 of 97 unsupported, 1 overstated; 2.1 % in an earlier run | On a small sample |
| Contradicted AI statements 0 | 0 of 97 | On a small sample |
| Determinism | Identical files across runs, cache settings and three Node versions | Yes, on Linux |

## Tests

30 test files were added, and the suite is 4,076 tests in 240 files, all passing. For
each confirmed defect a failing test came first. Nothing was skipped or
loosened, but nine assertions in existing tests changed, because they stated the
old behaviour:

| Test | Was | Is |
|---|---|---|
| `coverage-analysis-endpoints` | an unresolved Nest prefix disappears: `GET /x` | it is kept: `GET /${BASE}/x` |
| `coverage-core-render` | every relation drawn `\|\|--o{` | an optional parent drawn as optional |
| `fastapi-route-forms` | no gaps | one gap for a dependency the fixture never defines |
| `nest-application` | one alias candidate | the service's own `baseUrl` first |
| `page-fingerprint` | two files change | `evidence.json` too |
| `render` | "collapsed to top-level directories" | "collapsed to N clusters by directory" |
| `semantic-drift` (two) | four impacts | five, with `behaviour` |
| `narrate-document-command` | a new comment makes a guide outdated | it does not; a new export does |

## Release checks

| Check | Result |
|---|---|
| Tests, type check, build | pass. The repository has no lint script |
| Packed tarball, fresh install | 3.5 MB, 1,983 files, 72 MB installed; runs. `npm audit`: 0 vulnerabilities |
| Dependencies | none added or changed |
| Node 20.11.0, 22.23.5, 24.0.0 on Linux | same output |
| Windows, macOS | **not run**: CI covers them once this is pushed |
| Without network | `sync` and `check` work |
| Exit codes | 0 when current; 1 for drift, a matching `--fail-on`, a bad argument, a missing directory |
| Upgrade from 2.0.0 (mealie) | `check` fails once, `diff` reports 5 `info` changes, `sync` settles it |
| Going back to 2.0.0 | works; cards written by 2.1 still load |
