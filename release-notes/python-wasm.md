# Python on WebAssembly tree-sitter: release notes

Branch `v2/python-wasm`. The last two users of the native `tree-sitter` and
`tree-sitter-python` packages now parse with the vendored WebAssembly grammar
(`packages/docgen/grammars/python.wasm`, through `src/parse/tree-sitter.ts`),
and both packages are removed from the dependencies. Output is unchanged:
every file docgen writes is byte-identical before and after on five real
Django / Python repositories and the Python fixtures (see "Differential").

## What changed

- `src/graph/python-symbols.ts` (the Python adapter of `docgen index`)
  - Before: one native parser for the run. It kept **every file's tree alive**
    until the graph was built, and resolved names across modules from live
    nodes (`symbol.node`, `module.root`).
  - Now: each file is parsed once with `withTreeSync('python', …)`, after a
    single `await loadGrammar('python')`. The new `src/graph/python-module.ts`
    copies what resolution needs out of the tree into plain data, and the tree
    is freed before the next file is read. That data is:
    - definitions, with position, decorator start line and `async` flag;
    - imports;
    - the entries of each class's base-class list;
    - the identifiers each function binds (parameters, assignment targets,
      walrus names);
    - each call site, with its calling function and its callee expression.
  - Resolution logic is unchanged. It reads the same facts from that data
    instead of from nodes.
  - Calls and local bindings are now only read for files whose partition is
    emitted (`partitionFiles`). Before, they were read lazily, also only for
    those files, so output is the same.
- `src/extract/endpoints/django.ts`
  - `apiViewDecorator` built a new native parser on every call. It now uses
    `withTreeSync` on the shared parser.
  - `extractDjangoEndpoints` awaits `loadGrammar('python')` once it has found
    a urlconf, before it walks the URL tree.
  - A source that does not contain `api_view` is no longer parsed at all: the
    `@api_view` pattern cannot match it, so the result is the same, and most
    views modules (class-based views) skip the parse.
  - `methodsOfView` stays synchronous. A direct caller must have loaded the
    grammar, which is the same contract as the Go reader's helpers.
- **Unchanged on purpose**, so that output is byte-identical:
  - the graph's `parserBackend: 'tree-sitter'` and the adapter's
    `backend: 'tree-sitter'`. These are still tree-sitter grammars, and the
    adapter `version` stays `2`, so index caches stay valid;
  - the `python-syntax-error` gap kind and message;
  - the rule that a Python file which does not parse is skipped whole. The new
    shared `syntaxErrors()` helper finds the same first error the old
    `firstError()` found.

## Dependency removal

- Removed from `packages/docgen/package.json`: `tree-sitter` 0.25.1 and
  `tree-sitter-python` 0.25.0.
- Removed from `package-lock.json` with them: `node-addon-api` and
  `node-gyp-build`.
- `npm ls tree-sitter tree-sitter-python` is empty. The only
  `hasInstallScript` entry left in the lockfile is `fsevents`, an optional
  dev dependency of vitest.
- Installing docgen therefore needs no C++ toolchain and no prebuilt native
  binary, and has no `tree-sitter` peer ranges that could cause an npm
  ERESOLVE.
- No test, script or CI workflow referenced the packages.
  `scripts/vendor-grammars.mjs` still explains why the native grammar packages
  are not used; that text stays accurate.

## Differential (old native build vs new build)

Method:
- Built `release/2.0.0` as found and the branch.
- `extract --dry-run --json` on each repository (read-only clones).
- `index --out graph.json --json` (the full evidence graph, symbols included)
  on a scratch copy of each.
- `sync` (every `docs/generated/` file, including `snapshot.json`) on the same
  copies.
- Compared with `cmp` and `diff -r`. The only lines that differed were the
  wall-time lines my script printed; docgen's own output had none.

| Repository (commit) | Python files | Endpoints (method mix, same before/after) | Python symbols / call edges | Result |
|---|---|---|---|---|
| netbox-community/netbox `40e32b63` | 1,308 | 1,205 | 18,409 / 3,138 | identical |
| cryptosharks131/lndg `558ca429` (23 `@api_view`) | 75 | 119 (GET 44, POST 15, PUT 5, ALL 55) | 676 / 1,381 | identical |
| openstax/openstax-cms `943cf4e7` (`@api_view`) | 888 | 106 | 2,870 / 949 | identical |
| wagtail/bakerydemo `890285b9` | 112 | 9 | 237 / 35 | identical |
| gothinkster/django-realworld-example-app `29c9d428` | 44 | 20 | 115 / 7 | identical |
| fixtures django-app, drf-app, python-app, flask-app, fastapi-service | – | 6 / 23 / 0 / – / – | – | identical |

The new tests' fixtures were also run through both builds (a script loading
both `dist` directories), and all eight results were identical. That includes
the UTF-16 column after `"é😀"`, a decorated `async` method, calls inside a
decorator and a parameter default, a missing-token syntax error, and the
Django `@api_view` and broken-views cases.

Wall time, old → new, on the same laptop, one run each, so expect noise:

| Repository | `index` | `sync` | `extract --dry-run` |
|---|---|---|---|
| netbox | 59.2 s → 35.2 s | 27.0 s → 17.5 s | 14.3 s → 11.4 s |
| lndg | 20.1 s → 15.1 s | 14.8 s → 12.8 s | 16.0 s → 13.5 s |
| openstax-cms | 20.3 s → 14.5 s | 10.7 s → 10.0 s | 10.6 s → 6.3 s |
| bakerydemo, django-realworld, fixtures | ~2–3 s, unchanged | unchanged | unchanged |

The speed-up comes from three changes:
- Django parses only views modules that mention `api_view`. Before, it built a
  new parser and parsed the module for every URL row.
- The symbol graph no longer walks a function's whole subtree again for every
  call it resolves.
- No tree outlives its file.

## Tests

- Changed: `tests/coverage-django-decorators.test.ts` gains a `beforeAll`
  that awaits `loadGrammar('python')`. It calls the synchronous
  `methodsOfView` directly, without going through `extractDjangoEndpoints`
  (which loads the grammar). Grammar loading is asynchronous now, and this is
  the pattern the Go reader tests use. No expectation changed.
- New: `tests/python-wasm-port.test.ts` (8 tests). Full suite at the end: 182 files, 3,390 tests, all passed (`--maxWorkers=2`). The tests are:
  - decorated and nested definitions (positions, `async`, containment, calls);
  - calls in a decorator and a parameter default, which belong to the
    enclosing scope;
  - base classes resolved across modules after the tree is freed;
  - UTF-16 columns;
  - the exact position of the first syntax error, with the other files still
    read;
  - a repeat run gives an identical graph;
  - Django `@api_view` verbs through `extractDjangoEndpoints`;
  - a views module that does not parse gives `ALL` plus
    `view-methods-undetermined`, not silence.
- All existing Django, DRF, Python endpoint and Python symbol tests pass
  unchanged.

## Proposed CHANGELOG entries

### Changed

- **No native dependencies.** The Python symbol graph (`docgen index`) and
  Django's `@api_view` reading now use the vendored WebAssembly tree-sitter
  grammar, like every other language. The `tree-sitter` and
  `tree-sitter-python` packages are no longer dependencies, so installing
  docgen needs no C++ toolchain or prebuilt binary and cannot hit their npm
  peer-range conflicts. Output is unchanged.

### Performance

- `docgen index` on a large Python repository is faster and holds one syntax
  tree at a time instead of all of them (netbox: 59 s → 35 s).

## Proposed documentation changes (for the integrator; `docs/` not edited)

- `docs/engineering/KNOWN-LIMITATIONS.md`: delete the row "`tree-sitter` and
  `tree-sitter-python` are native addons. On a platform without a prebuilt
  binary, installing needs a C++ toolchain. | npm prints the build error."
- `docs/engineering/ARCHITECTURE.md`, "How each language is parsed", Python
  bullet. Replace "Django additionally uses tree-sitter-python." with "Django
  `@api_view` decorators and the Python symbol graph use the vendored
  tree-sitter Python grammar (WebAssembly)." That section's line on Java,
  Kotlin, Go, Ruby, PHP and C# being "pattern matching" also predates 2.0;
  the other areas' notes cover it.
- `docs/engineering/BENCHMARKS.md`, "Largest dependencies installed". Drop
  `tree-sitter-python` 7.3 MB and `tree-sitter` 4.6 MB, and re-measure with
  `web-tree-sitter` and the vendored `grammars/`.
- `docs/engineering/ROADMAP.md`. "`tree-sitter-python` is already a
  dependency and already used for Django" should read "the tree-sitter Python
  grammar is already vendored (WebAssembly) and used for Django".
- `docs/generated/tech-stack.md` and `docs/generated/snapshot.json` still list
  `tree-sitter` and `tree-sitter-python`. They also do not list
  `web-tree-sitter`, so they were already stale on `release/2.0.0`, and the
  CI step "Docgen's own governed baseline is current" (`docgen check`) needs a
  `docgen sync` of the repository after the merge.

## Not done / open

- Python endpoint readers other than Django's decorator binding (FastAPI,
  Flask, DRF, urlconf rows) still read comment-stripped text. Moving them onto
  the tree was not in this task.
- The Django reader still emits no `source-syntax-error` gap for a views
  module that does not parse. Adding one would change output for such repos.
  The case is not silent: verbs that cannot be read become `ALL` with a
  `view-methods-undetermined` gap, and a test pins this.
- The Python symbol graph keeps its own `python-syntax-error` gap and still
  skips a file that does not parse, rather than reading the parts that
  recovered. Both were kept for byte-identical output.
