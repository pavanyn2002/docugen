---
generated: true
engine_version: 2.1.0
evidence_fingerprint: sha256:319bb7c180076ee620c8a8108faebf8a7e7ab4d201baa77e1a6094435cf518c2
confidence: verified
---

<!-- docgen:generated -->

<!-- Do not edit by hand. Regenerate with `docgen extract`; changes here will be lost. -->

# Module dependencies

519 modules and 2780 dependencies between them are too many for one readable diagram, so [the diagram](diagrams/modules.mmd) groups them by directory into 18 clusters. 1688 dependencies cross from one cluster to another and are all counted on its arrows. 1092 stay inside a cluster.

> [!NOTE]
> A dependency is an import or a project reference written in the source. It does not show that one
> service calls another at run time.

## What was read

| Language | Files | Modules | Dependencies | External imports | Unresolved | Note |
| --- | --- | --- | --- | --- | --- | --- |
| JavaScript / TypeScript | 501 | 501 | 2780 | 438 | 0 | — |
| Python | 17 | 17 | 0 | 70 | 0 | Imports built at run time (`importlib.import_module`) are not read. |
| Go | 1 | 1 | 0 | 3 | 0 | Each module is a package directory. Imports of 0 test or build-ignored file(s) are left out. |

## Clusters

| Cluster | Modules | Depends on others | Others depend on it | Inside | Import cycles inside | Detail |
| --- | --- | --- | --- | --- | --- | --- |
| `bench` | 27 | 0 | 0 | 4 | 0 | — |
| `packages/docgen/scripts/vendor-grammars.mjs` | 1 | 0 | 0 | 0 | 0 | — |
| `packages/docgen/src (own files)` | 3 | 132 | 38 | 1 | 0 | — |
| `packages/docgen/src (everything else)` | 76 | 201 | 198 | 113 | 1 | [diagram](diagrams/modules/packages-docgen-src-rest.mmd) |
| `packages/docgen/src/commands` | 32 | 320 | 41 | 10 | 0 | [diagram](diagrams/modules/packages-docgen-src-commands.mmd) |
| `packages/docgen/src/config` | 6 | 4 | 64 | 5 | 0 | [diagram](diagrams/modules/packages-docgen-src-config.mmd) |
| `packages/docgen/src/detect` | 7 | 17 | 33 | 8 | 0 | [diagram](diagrams/modules/packages-docgen-src-detect.mmd) |
| `packages/docgen/src/extract` | 256 | 666 | 10 | 751 | 26 | [diagram](diagrams/modules/packages-docgen-src-extract.mmd) |
| `packages/docgen/src/governance` | 5 | 40 | 12 | 4 | 0 | — |
| `packages/docgen/src/graph` | 18 | 52 | 76 | 40 | 0 | [diagram](diagrams/modules/packages-docgen-src-graph.mmd) |
| `packages/docgen/src/infer` | 12 | 62 | 36 | 18 | 1 | [diagram](diagrams/modules/packages-docgen-src-infer.mmd) |
| `packages/docgen/src/logic` | 8 | 18 | 32 | 15 | 1 | [diagram](diagrams/modules/packages-docgen-src-logic.mmd) |
| `packages/docgen/src/narrate` | 23 | 101 | 28 | 52 | 0 | [diagram](diagrams/modules/packages-docgen-src-narrate.mmd) |
| `packages/docgen/src/parse/tree-sitter.ts` | 1 | 1 | 60 | 0 | 0 | — |
| `packages/docgen/src/render` | 21 | 70 | 24 | 46 | 1 | [diagram](diagrams/modules/packages-docgen-src-render.mmd) |
| `packages/docgen/src/types` | 2 | 0 | 376 | 1 | 0 | — |
| `packages/docgen/src/util` | 20 | 4 | 660 | 24 | 0 | [diagram](diagrams/modules/packages-docgen-src-util.mmd) |
| `packages/docgen/vitest.config.ts` | 1 | 0 | 0 | 0 | 0 | — |

4 cluster(s) with 10 dependencies inside have no diagram of their own.

## Strongest dependencies between clusters

| From | To | Dependencies |
| --- | --- | --- |
| `packages/docgen/src/extract` | `packages/docgen/src/util` | 294 |
| `packages/docgen/src/extract` | `packages/docgen/src/types` | 289 |
| `packages/docgen/src/commands` | `packages/docgen/src/util` | 113 |
| `packages/docgen/src (everything else)` | `packages/docgen/src/util` | 103 |
| `packages/docgen/src/commands` | `packages/docgen/src (everything else)` | 93 |
| `packages/docgen/src/extract` | `packages/docgen/src/parse/tree-sitter.ts` | 57 |
| `packages/docgen/src (own files)` | `packages/docgen/src (everything else)` | 39 |
| `packages/docgen/src/narrate` | `packages/docgen/src/util` | 38 |
| `packages/docgen/src/graph` | `packages/docgen/src/util` | 37 |
| `packages/docgen/src (own files)` | `packages/docgen/src/commands` | 35 |
| `packages/docgen/src/commands` | `packages/docgen/src/config` | 29 |
| `packages/docgen/src/render` | `packages/docgen/src/types` | 27 |
| `packages/docgen/src/commands` | `packages/docgen/src/graph` | 24 |
| `packages/docgen/src (own files)` | `packages/docgen/src/graph` | 21 |
| `packages/docgen/src/commands` | `packages/docgen/src (own files)` | 18 |
| `packages/docgen/src/narrate` | `packages/docgen/src (everything else)` | 18 |
| `packages/docgen/src/governance` | `packages/docgen/src (everything else)` | 17 |
| `packages/docgen/src/infer` | `packages/docgen/src/util` | 17 |
| `packages/docgen/src (everything else)` | `packages/docgen/src/graph` | 17 |
| `packages/docgen/src/extract` | `packages/docgen/src/detect` | 16 |
| `packages/docgen/src (everything else)` | `packages/docgen/src/types` | 16 |
| `packages/docgen/src/commands` | `packages/docgen/src/narrate` | 15 |
| `packages/docgen/src/narrate` | `packages/docgen/src/types` | 15 |
| `packages/docgen/src (everything else)` | `packages/docgen/src/config` | 15 |
| `packages/docgen/src (own files)` | `packages/docgen/src/util` | 14 |

74 more pairs of clusters are in the diagram only.

## Not determined (1)

| Kind | Detail | Source |
| --- | --- | --- |
| `import-cycle` | 35 import cycle(s) found. The shortest is: packages/docgen/src/adapters/hooks.ts → packages/docgen/src/adapters/install.ts. Cycles make module initialisation order significant and are a common source of undefined-at-import bugs. | — |

