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
            │   parse/      tree-sitter grammars (WebAssembly)          │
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
(`node_modules`, build output, `.claude/worktrees` and the like) into
`effectiveExclude`.

**JS/TS config files are read, not run** (since 2.0). `static-config.ts`
evaluates the exported value from the TypeScript syntax tree: literals, arrays,
objects, `defineConfig(...)`, type assertions, top-level `const`s holding
literals and spreads of them. Anything else raises `config-exec-refused` with
the line. Only `--allow-config-exec` / `DOCGEN_ALLOW_CONFIG_EXEC=1` imports the
file through `jiti`, and `--no-config-exec` / `DOCGEN_NO_CONFIG_EXEC=1`
overrides that. The CLI carries the flags in the environment, so every
`loadConfig` call honours them.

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
| endpoints | express, fastify, koa, hono, nest (+ nest-middleware), next-api, vercel, trpc, graphql, fastapi, flask, django, drf; spring (`jvm/`: Spring MVC and WebFlux, functional routes, JAX-RS, Micronaut, Ktor, STOMP / WebSocket, Spring Security rules); go-* (Gin, Echo, Fiber, chi, gorilla/mux, httprouter, `net/http`, with a completeness audit); ruby (Rails routes and controllers, Grape, Sinatra, ActionCable); laravel-*, symfony-*; aspnet-* (controllers, minimal APIs, conventional routes, SignalR, gRPC); then the gateway pass (`extract/gateway/`) and the openapi cross-check |
| schema | prisma, drizzle, knex, typeorm/mikro-orm/sequelize (decorated-orm), mongoose, sql-ddl, python-models (SQLAlchemy, SQLModel, Django), jpa, gorm, ent, rails-schema, laravel-migrations, doctrine, efcore |
| jobs | code-jobs (BullMQ, Bull, Agenda, node-cron, node-schedule), amqp, python-jobs (Celery, RQ, APScheduler), spring-jobs, quartz-jobs, go-jobs, rails-jobs and rails-schedules, laravel-jobs, symfony-jobs, dotnet-jobs and dotnet-quartz, manifests (GitHub Actions, platform cron) |
| routes | Next.js App/Pages router (`next-fs.ts`), React Router, middleware matchers |
| config | `process.env` / `os.environ` reads and `.env*` declarations (names only) |
| deps | JS/TS import graph, external packages, cycles |

How each language is parsed:

- **JavaScript and TypeScript:** the TypeScript compiler API (the `typescript`
  runtime dependency).
- **Java, Kotlin, Go, Ruby, PHP and C#:** tree-sitter syntax trees through the
  shared layer in `parse/` (below), marked `ast` / high certainty. Shared
  per-language models: `extract/jvm-tree.ts` and `extract/endpoints/jvm/`,
  `extract/endpoints/go-syntax.ts`, `extract/ruby-ast.ts`,
  `extract/php-tree.ts`, `extract/csharp-tree.ts` and the `aspnet-*` model.
  Rails `schema.rb` is read from the Ruby tree and marked `schema`.
- **Python:** comment-stripped source plus targeted helpers, marked `regex` /
  low certainty. Django `@api_view` decorators and the Python symbol graph
  (`graph/python-symbols.ts`, `graph/python-module.ts`) use the tree-sitter
  Python grammar.
- **Prisma, SQL and OpenAPI:** dedicated parsers.
- **Gateway configuration** (`extract/gateway/`): small YAML, TOML and nginx
  parsers of its own.

### Syntax trees (`parse/`)

`parse/tree-sitter.ts` loads tree-sitter grammars compiled to WebAssembly
through `web-tree-sitter`. The grammars (Java, Kotlin, Go, Ruby, PHP, C#,
Python) are vendored in `packages/docgen/grammars/`. `MANIFEST.json` pins each
one to its upstream package version, SHA-256 and licence, and
`scripts/vendor-grammars.mjs --check` verifies them in CI. There is no native
addon and nothing to compile at install time.

- `withTree(id, text, fn)` parses, lets `fn` copy plain data out, and frees the
  tree. A `Node` never escapes, because nodes live in WebAssembly memory and
  die with the tree. `loadGrammar(id)` plus `withTreeSync` serve synchronous
  loops.
- tree-sitter recovers from errors. Readers read what parsed and call
  `syntaxErrorGap` once per file, so code lost in an ERROR region becomes a
  `source-syntax-error` gap.
- Readers pre-filter files with a cheap substring test before parsing, and
  parse each file once.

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

- The static lane makes no network calls and executes no analyzed code,
  including the config file, unless the operator passes `--allow-config-exec`
  (see above).
- Output is byte-deterministic for the same input, with LF line endings
  everywhere and stable sorting (`util/sort.ts`).
- Generated paths are repository-relative and validated against traversal and
  symlinks (`util/generated.ts`).
- Configuration values from `.env` files are never read into output, only
  names. Code defaults for secret-shaped names are not recorded.
- An unrecognised or unreadable construct becomes a `Gap` with a file and line,
  not silence. The syntax-tree readers also audit call shapes that look like
  registrations they could not follow (for example `go-route-group-unresolved`,
  `aspnet-route-receiver-unresolved`).

## Size

At 1.5.3 the source has 70,040 lines of TypeScript in 289 files (counted with `find src -name "*.ts"`). Of that,
`extract/` accounts for 32,000 lines and the optional lanes (narrate, infer,
governance, privacy, workflow stores) for about 15,000. There are 30 top-level
commands. See [BASELINE.md](BASELINE.md) for measured numbers.
