# Accuracy suite

Runs docgen on public repositories pinned to a commit and compares what it
extracted with an independent source of truth. A passing unit suite shows the
readers do what their tests say. This suite shows they still do it on real
code that nobody wrote for docgen.

```bash
npm run build
node bench/run.mjs                 # every repository in manifest.json
node bench/run.mjs --only mealie,gitea   # some repositories
node bench/run.mjs --json          # machine-readable report on stdout
```

It needs network access for the first clone of each repository, plus `git` and
`python3`. Clones are cached in `$TMPDIR/docugen-bench`; override this with
`--cache <dir>`. Use `--cli <path>` to measure another build. The exit code is
1 when any measured value drops below the minimum recorded in `manifest.json`.

## What it compares

| Check | Truth | docgen side | Measures |
|---|---|---|---|
| `fastapi-routes` | `truth/fastapi_routes.py`: walks the app's syntax tree through every `include_router`, evaluating prefixes and carrying `dependencies=` (including guards that router subclasses add in their constructor) | `snapshot.json` endpoints | precision, recall, exact guard sets |
| `efcore-snapshot-columns` | `truth/efcore_snapshot_columns.py`: the tables and columns of the model snapshot EF Core writes with each migration (`*ModelSnapshot.cs`), read as text | `snapshot.json` tables | table recall, column precision and recall |
| `rails-annotate-columns` | `truth/rails_annotate_columns.py`: the annotate gem's `# == Schema Information` comments in the models, which it generates from the live database; read as text | `snapshot.json` tables | table recall, column precision and recall |
| `sqlalchemy-foreign-keys` | `truth/sqlalchemy_foreign_keys.py`: every `ForeignKey` of the models with its column, target, nullability and uniqueness | the relationships of `snapshot.json` and the lines of `erd.mmd` | precision, recall, exact nullability, exact cardinality |
| `sqlalchemy-columns` | `truth/sqlalchemy_columns.py`: every `__tablename__` class and its `Column`/`mapped_column` attributes, following mixins | `snapshot.json` tables | table recall, column precision and recall |
| `sql-ddl-columns` | `truth/sql_ddl_columns.py`: every `CREATE TABLE` of a committed, hand-written SQL schema and its columns, read as text | `snapshot.json` tables read from `tableFiles` (the model sources), so the SQL reader cannot stand in for the model reader | table recall, column precision and recall |
| `sqlite-columns` | `truth/sqlite_columns.py`: the tables and columns of a SQLite database the project commits (built by its ORM from the code), opened read-only | `snapshot.json` tables | table recall, column precision and recall |
| `openapi-operations` | `truth/openapi_operations.py`: the OpenAPI document the project generates from its running server; or `truth/openapi_yaml_operations.py`: a YAML OpenAPI document, which may come from a separate pinned repository (`truthRepository`), such as a project's hand-maintained API documentation | `snapshot.json` endpoints under `endpointFiles` | precision, recall |
| `go-swag-routes` | `truth/go_swag_routes.py`: the swag `// @Router /path [method]` comments above Go handlers, read as text; registration happens elsewhere, through the router's own calls | `snapshot.json` endpoints under `endpointFiles` | precision, recall |

**Precision** is the share of extracted items that are in the truth. **Recall**
is the share of truth items that were extracted. Paths are compared with
parameter names erased (`/albums/:id`, `/albums/{id}` and `/albums/{id:[0-9]+}`
match, and so do a named catch-all `/files/*path` and `/files/{path}`).

An `openapi-operations` check takes `"ignoreCase": true` where the framework matches
paths without regard to case (ASP.NET Core).

### What the disagreements are

Precision and recall are exact-match numbers and the minimums apply to those.
`--json` also sorts what did not match (`reconcile.mjs`):

| Group | Means |
|---|---|
| `equivalent` | The same route in another notation: a wildcard for a parameter, a parameter for its listed values, an optional part. |
| `missing` | In the truth and not extracted. |
| `incorrect` | A route of the truth with the front of its path missing. |
| `undocumented` | Not in the truth, and its path is written in the file it is said to come from. |
| `unconfirmed` | Not in the truth, and that could not be confirmed. |

## Repositories docgen was not developed against

```bash
node bench/run.mjs --manifest bench/holdouts.json
```

`holdouts.json` lists 17 repositories in two sets. Each set was measured once
before anything in it had been looked at, and those first results are kept in
BENCHMARKS.md. The failures were then fixed, so the list is now a regression
check. A new claim about unseen code needs repositories that are not on it.

## The other suites

| Command | Measures | Needs |
|---|---|---|
| `node bench/diagrams.mjs <cache>` | Whether every diagram parses with Mermaid's own parser and stays within its default size | a finished `run.mjs` in that cache |
| `node bench/module-edges.mjs <repo> <python\|java\|csharp\|go>` | Module dependencies against `truth/*_edges.py` | `python3` |
| `DOCGEN_MUTATION_REPORT=out.jsonl npx vitest run tests/mutation` (in `packages/docgen`) | Whether a changed line of logic is reported, and a harmless one is not | nothing |
| `node bench/ai/run.mjs` | What a real model writes about code with known facts. **Calls a paid model** and sends it the case's source. | a signed-in `claude` CLI |

In `bench/ai/`, the expected facts and traps are written by hand and matched as
text. Whether a sentence is true is decided by a second model call that does not
see the expected facts. Read its verdicts; they are an opinion.

## Safety

Targets are untrusted code. The runner never builds, installs or runs them:
- docgen runs with `--no-config-exec`;
- truth scripts parse with Python's `ast` under `python3 -I` and never import
  the target;
- the only command run inside a clone is `git`.

## Adding a repository

1. Choose a public repository with a truth source that does not come from
   docgen, such as a generated spec or a syntax-tree walk.
2. Pin the commit. Run the suite, read every mismatch, and decide for each one
   whether docgen or the truth script is wrong. A truth script can share a
   reader's blind spot.
3. Record the measured values as the minimum and say in a `$comment` why any
   value is below 1.

Results of each run worth keeping go in
[docs/engineering/BENCHMARKS.md](../docs/engineering/BENCHMARKS.md).
