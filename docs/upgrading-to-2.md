# Upgrading to 2.0

Docugen 2.0 changes two things that affect an existing setup:

- A JS/TS config file is no longer executed by default.
- The Java, Kotlin, Go, Ruby, PHP and C# readers were rewritten on syntax trees,
  so the first run after upgrading finds more than 1.x did.

Neither change needs a code change in your application. Both need one
deliberate pull request. The full list of changes is in the
[CHANGELOG](../CHANGELOG.md#200--2026-12-08).

## Who is affected

| You have | What happens | What to do |
|---|---|---|
| A `docgen.config.{ts,mts,mjs,js,cjs}` whose value is a plain object | Nothing. It is read without being run. | Nothing. |
| A JS/TS config that computes a value (reads `process.env`, calls a function, imports something) | The run stops with `config-exec-refused`. | [Step 1](#step-1-the-config-file) |
| `docgen.config.json`, or no config | Nothing. | Nothing. |
| Committed `docs/generated/` from 1.x | `docgen check` fails until you regenerate. | [Step 2](#step-2-regenerate-once) |
| A CI job running `docgen diff --fail-on ...` | The first comparison against a 1.x snapshot reports many changes. | [Step 3](#step-3-ci-gates) |
| Code that imports `@pavanyn/docugen` types | `HttpMethod` has three new values. | [Programmatic use](#programmatic-use) |

## Step 1: the config file

Docgen never runs code from the repository it analyzes. Until 1.6, a JS/TS
config file was the exception: it was imported as a module, so its top-level
code ran. In 2.0 it is read from its syntax tree instead. These forms work,
with nothing executed:

```ts
import { defineConfig } from '@pavanyn/docugen/config';

const shared = { exclude: ['vendor/**'] };

export default defineConfig({
  ...shared,
  outDir: 'docs/generated',
  extractors: { jobs: false },
} satisfies Record<string, unknown>);
```

The value may be literals, arrays and objects, `defineConfig(...)`, `satisfies`
/ `as` / `as const`, top-level `const`s that hold literals, and spreads of them.
Both `export default` and `module.exports =` work. Only the exported value is
read: other statements in the file are not run, so a stray top-level side
effect is simply ignored.

Anything else needs code to run, and is refused. For example:

```ts
export default defineConfig({
  outDir: process.env.DOCS_DIR ?? 'docs/generated',
});
```

```
error docgen.config.ts cannot be read without executing it: an expression that is not a literal at line 2: `process.env.DOCS_DIR ?? 'docs/generated'`. docgen does not run code from the repository it analyzes unless you allow it.
error   in /path/to/repo/docgen.config.ts
error   Nothing was run. Make the config a plain object literal, move the settings to docgen.config.json, or rerun with --allow-config-exec (DOCGEN_ALLOW_CONFIG_EXEC=1) if you trust this repository.
```

You have three options, from most to least preferred:

1. **Make the value a literal.** Usually the computed part was not needed. A
   different output directory per environment is better passed as
   `extract --out <dir>`.
2. **Move the settings to `docgen.config.json`.** JSON is parsed and never run.
3. **Allow execution** with `--allow-config-exec` or
   `DOCGEN_ALLOW_CONFIG_EXEC=1`. Do this only in your own CI, for a repository
   you trust. `--no-config-exec` (`DOCGEN_NO_CONFIG_EXEC=1`) still forbids
   execution and wins over the opt-in, so a shared runner can set it to stay
   safe.

## Step 2: regenerate once

Run `docgen sync` with 2.0 and commit everything it writes under
`docs/generated/`, `snapshot.json` included. Expect a large diff the first time,
for these reasons:

- **Certainty labels.** Rows from Java, Kotlin, Go, Ruby, PHP and C# lose the
  `~heuristic` mark: they are `ast`, high certainty. `snapshot.json` stores each
  endpoint's certainty, so the snapshot changes even where nothing else did.
  Python rows stay `~heuristic`.
- **Endpoints 1.x could not read.** Examples: Spring functional routes, JAX-RS,
  Micronaut, Ktor, gorilla/mux, httprouter, Symfony, Grape and Sinatra; ASP.NET
  conventional routes, SignalR hubs and gRPC services; Rails engines mounted
  from the repository; WebSocket, STOMP and ActionCable endpoints (`WS`,
  `EVENT`, `RPC` methods). See [Supported stacks](supported-stacks.md).
- **Guards 1.x did not show.** Examples: Spring Security rules, Laravel
  controller middleware, Rails filters across concerns, Pundit and CanCanCan,
  Symfony `security.yaml`, ASP.NET policy requirements, Echo root middleware,
  Go handler wrappers, and guards applied by a gateway or reverse proxy whose
  configuration is in the repository.
- **Shapes.** Request and response shape names where the code shows them, such
  as Spring return types, Laravel `FormRequest` and `JsonResource`, Rails
  strong parameters and Go bind targets.
- **Tables and jobs.** Examples: JPA join tables and embedded columns, Doctrine
  entities, ent schemas, Quartz and Quartz.NET jobs, Symfony Messenger, Go cron
  libraries, and Rails jobs that inherit `perform` from a base class.
- **Ids that change.** Quarkus `@Scheduled` jobs move from `job:spring:` to
  `job:quarkus:`. A route that now has a duplicate gets an id qualified with
  its application. Routes 1.x placed at the wrong path move to the path the
  framework serves, such as Rails resources inside a `collection` block, or
  routes whose mount prefix is now resolved.
- **Gaps.** Kinds such as `java-parsed-heuristically` disappear. New, more
  specific ones appear, such as `source-syntax-error` for a file the grammar
  could not fully parse, `go-route-group-unresolved`, and `gateway-*`. Each
  names a file and line. Read them once: each is a place docgen could not prove
  something, not an error in your code.

Review the diff of `api.md` and `snapshot.json` like any other change. It is
the first time docgen has read some of this code. If something looks wrong,
check the source line it links to, and report a reader bug if the code
disagrees.

## Step 3: CI gates

`docgen check` fails until the regenerated files are committed. That is
expected: commit the output of step 2.

`docgen diff --base <ref> --fail-on breaking,security` compares the working tree
with the snapshot committed at `<ref>`. On the upgrade pull request, `<ref>` still
has a 1.x snapshot, so the first comparison reports the reader changes above as
if the code had changed:

| You will see | Impact | Why |
|---|---|---|
| Endpoints, tables and jobs added | `additive` | A reader can now see them. |
| A shape that is now known | `info` | Since 2.0, a shape going from undeclared to declared is `info`, not `breaking`. |
| Routes hidden from the spec (`specExcluded`) | `info` | Newly marked. |
| Gap counts changed | `info` | Old gap kinds go away and new ones appear. |
| An endpoint "now also runs" a guard | `breaking` | New middleware can reject requests. Here the guard is newly read, not newly added. |
| An endpoint "lost" a guard whose label gained detail | `security`, together with a `breaking` "now also runs" | The label text changed, for example an ASP.NET policy with its requirements appended. Docgen cannot prove two labels mean the same thing. |
| An endpoint or job removed, plus one added | `breaking` and `additive` | An id changed (see step 2). |

So upgrade the CI gate in one pull request that does both:

1. Bump the docgen version in CI (and in `package.json` if it is a dependency).
2. Run `docgen sync` and commit the regenerated `docs/generated/`, including
   `snapshot.json`.

Review that pull request by reading the changes rather than gating it. Run
`docgen diff --base origin/main` without `--fail-on` to list them. If your
workflow cannot skip the gate for one pull request, merge it with the usual
override. From the next pull request on, the base branch holds a 2.0 snapshot,
and `--fail-on breaking,security` reports real changes again.

Do not mix the upgrade with application changes in the same pull request. A
real removed endpoint would be lost among the reader changes.

## Installation

- **No native build tools.** 1.x depended on the native `tree-sitter` and
  `tree-sitter-python` packages, which needed a prebuilt binary or a C++
  toolchain. 2.0 ships its grammars as WebAssembly inside the package
  (`grammars/`, pinned by SHA-256), so `npm install` compiles nothing. If your
  CI image installed build tools only for docgen, you can remove them.
- **Node.js 20.11 or newer**, unchanged from 1.x (`engines` in
  `packages/docgen/package.json`). CI installs and runs the packed CLI on Node
  20.11.
- The package is larger because of the grammars: about 15 MB of `.wasm` files.

## Programmatic use

If you import from `@pavanyn/docugen`:

- `HttpMethod` adds `'RPC'` (gRPC), `'WS'` (a route that upgrades to a
  persistent connection) and `'EVENT'` (a message handled on such a
  connection). An exhaustive `switch` needs the new cases.
- `EndpointEntry` has the new optional fields `protocol`, `streaming` and
  `specExcluded`. `ShapeRef` has the new optional fields `fields` and
  `fieldsComplete`.
- `loadConfig` reads a JS/TS config statically and refuses one that needs
  execution, unless `DOCGEN_ALLOW_CONFIG_EXEC=1` is set in the environment.
