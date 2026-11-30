# Architecture

How Docugen (`@pavanyn/docugen`, CLI `docgen`) is put together. This page
describes the code as it is in `packages/docgen/src`, not a target design. For
how trust labels work, see [trust-model.md](../trust-model.md). For the
threat model, see [security/threat-model.md](../security/threat-model.md).

## One-line summary

Docugen is a local CLI that reads a repository statically, builds a typed model
of what the code declares, and renders deterministic Markdown, Mermaid and JSON
from that model. An optional AI lane writes prose on top of the model. That lane
is off unless you run `bootstrap` or `document`.

## Layers

```
            ┌──────────────────────────────────────────────────────────┐
  CLI       │ cli.ts (commander) → commands/*.ts                       │
            └───────────────┬──────────────────────────────────────────┘
                            │ ResolvedConfig (config/load.ts, zod schema)
            ┌───────────────▼──────────────────────────────────────────┐
  Static    │ pipeline.ts  runExtraction()                             │
  lane      │   detect/     stack + inventory (manifests, infra files)  │
            │   extract/    six extractors → ExtractResult<Entry>       │
            │   graph/      evidence graph (+ optional symbol graph)    │
            └───────────────┬──────────────────────────────────────────┘
                            │ RunResult { results, graph, stack, ... }
            ┌───────────────▼──────────────────────────────────────────┐
  Output    │ render/       pages, diagrams (pure: run → files)         │
            │ drift/        snapshot.json, semantic diff                │
            │ verify/       expected files, file-level drift (check)    │
            └───────────────┬──────────────────────────────────────────┘
                            │
            ┌───────────────▼──────────────────────────────────────────┐
  Optional  │ infer/, narrate/  AI cards and guide (agents/: API or CLI) │
  lanes     │ mcp/              read-mostly MCP stdio server             │
            │ governance/, features/, plans/, requirements/, trace/,     │
            │ walkthrough/, legacy/, handoff/, changes/, security/       │
            └──────────────────────────────────────────────────────────┘
```

The core loop of the static lane is: `config → detect → extract → graph → render → write`.
That loop never calls the network or a model. `check`, `sync`, `extract`, `diff`,
`impact`, `query`, `explain` and `path` use only this lane.

## Static lane in detail

### Configuration (`config/`)

`loadConfig` finds one of `docgen.config.{ts,mts,mjs,js,cjs,json}`, validates it
with a zod schema, and merges `.gitignore` and always-excluded directories
(`node_modules`, build output and the like) into `effectiveExclude`.

**JS/TS config files are evaluated as modules through `jiti`.** That is the one
place where code from the analyzed repository runs. See
[KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md) and the roadmap.

### Detection (`detect/`)

- `stack.ts` recognises frameworks from manifests and file signatures. It
  separates *recognised* from *readable*, so an unsupported framework is
  reported and not silently skipped.
- `inventory*.ts` reads languages, versions, tooling and infrastructure for
  `tech-stack.md`.
- `workspaces.ts` / `ownership.ts` assign files to monorepo workspaces and
  applications. Endpoints conflict only inside one application scope.

### Extractors (`extract/`)

Six extractors are registered in `extract/registry.ts`: `routes`, `endpoints`,
`schema`, `jobs`, `config` and `deps`. Each one is a pure function of the root
and returns the same envelope (`types/core.ts`):

```ts
ExtractResult<Entry> {
  extractor, applicable, detected[],   // what was found and by which reader
  entries[],                           // the facts
  gaps[],                              // what could not be determined, with file:line
  skips[], durationMs
}
```

Every entry carries `source` (file, line, column), `extractionMethod` and
`certainty`. A value the reader cannot prove is left out and recorded as a
`Gap`; it is never guessed.

Framework support is modular. Each extractor dispatches to per-framework
readers:

| Extractor | Readers (files under `extract/<id>/`) |
|---|---|
| endpoints | express, fastify, koa, hono, nest (+ nest-middleware), next-api, vercel, fastapi, flask, django, drf, spring, go-http/go-routes, rails, laravel, aspnet (controllers, minimal, chains), openapi cross-check |
| schema | prisma, drizzle, knex, typeorm/mikro-orm/sequelize (decorated-orm), mongoose, sql-ddl, python-models (SQLAlchemy, SQLModel, Django), jpa, gorm, rails-schema, laravel-migrations, efcore |
| jobs | code-jobs (BullMQ, Bull, Agenda, node-cron, node-schedule), amqp, python-jobs (Celery, RQ, APScheduler), spring-jobs, rails-jobs, laravel-jobs, dotnet-jobs, manifests (GitHub Actions, platform cron) |
| routes | Next.js App/Pages router (`next-fs.ts`), React Router, middleware matchers |
| config | `process.env` / `os.environ` reads and `.env*` declarations (names only) |
| deps | JS/TS import graph, external packages, cycles |

How each language is parsed:

- **JavaScript and TypeScript:** the TypeScript compiler API (the `typescript`
  runtime dependency).
- **Python:** comment-stripped source plus targeted helpers. Django
  additionally uses tree-sitter-python.
- **Java, Kotlin, Go, Ruby, PHP and C#:** pattern matching over
  comment-stripped source, marked `regex` / low certainty.
- **Prisma, SQL, OpenAPI and Rails `schema.rb`:** dedicated parsers.

### Evidence graph (`graph/`)

`buildEvidenceGraph` turns the results into nodes (endpoint, route, schema, job,
config, module, package, file, surface) and edges, and computes a SHA-256
`evidenceFingerprint`. With `includeSymbols` (used by `index`, `impact` and
`query`), it adds function, class and call nodes from the TypeScript and Python
symbol adapters. `docgen index` persists the graph to `.docgen/` with partitions
for incremental rebuilds. Renderers read entries back through
`render/projection.ts`, so pages and graph cannot disagree.

### Rendering (`render/`)

`renderAll(run)` is pure. The same run always produces the same bytes. It
writes `README.md`, `routes.md`, `api.md`, `schema.md`, `jobs.md`, `config.md`,
`tech-stack.md`, four Mermaid diagrams generated from the extracted entries,
and `snapshot.json`. Every Markdown page has front matter with the engine
version, source commit and evidence fingerprint, plus a generated-file marker.
Docugen refuses to overwrite a file without that marker
(`util/generated.ts`).

### Drift (`verify/`, `drift/`)

There are two independent comparisons:

1. **File level (`verify/expected.ts`):** `check` re-renders every file that
   `sync` would write and compares bytes. Missing, changed and orphaned files
   fail the gate.
2. **Semantic (`drift/`):** `snapshot.json` is the normalized model behind the
   pages. It records endpoints, routes, tables and columns, configuration
   names, jobs, external packages and gap counts. It has no line numbers and
   no configuration values. `diffSnapshots` compares two snapshots by identity
   and classifies each change as `breaking`, `security`, `additive` or `info`.
   `check` uses it to explain stale pages, and `docgen diff` compares the
   working tree with the snapshot committed at any Git revision.

`impact` is a third view: graph reachability from changed files, which answers
"what might this change touch". `diff` answers "what did this change change".

## Optional lanes

- **AI (`infer/`, `narrate/`, `agents/`):** `bootstrap` writes feature cards
  and `document` writes the guide. Both go through an agent backend, either an
  HTTP API with an explicitly configured key, or a local agent CLI. Every
  generated statement must cite lines that were shown to the model. A
  verification pass removes statements it cannot support. Output is cached in
  `docs/.cards/` and `docs/.narrative/`, and `check` re-renders from that cache
  without calling a model.
- **MCP (`mcp/server.ts`):** a stdio server exposing graph search, explain,
  path, change impact, plans and questions (all read-only). The exception is
  `handoff_generate`, which writes a handoff file unless `dryRun` is set.
- **Governance and workflow stores:** features, plans, requirements, answers,
  walkthroughs, legacy-doc migration, handoff and change records. These are
  human-owned JSON stores under `docs/.*`, schema-validated and migrated by
  `docgen migrate`. They are opt-in. A repository that never uses them gets
  none of their output.

## Invariants the code relies on

- The static lane makes no network calls and executes no analyzed code. The
  one exception is a JS/TS config file (see above).
- Output is byte-deterministic for the same input, with LF line endings
  everywhere and stable sorting (`util/sort.ts`).
- Generated paths are repository-relative and validated against traversal and
  symlinks (`util/generated.ts`).
- Configuration values from `.env` files are never read into output, only
  names. Code defaults for secret-shaped names are not recorded.
- An unrecognised or unreadable construct becomes a `Gap` with a file and line,
  not silence.

## Size

At 1.5.3 the source has 70,040 lines of TypeScript in 289 files (counted with `find src -name "*.ts"`). Of that,
`extract/` accounts for 32,000 lines and the optional lanes (narrate, infer,
governance, privacy, workflow stores) for about 15,000. There are 30 top-level
commands. See [BASELINE.md](BASELINE.md) for measured numbers.
