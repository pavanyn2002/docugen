---
generated: true
engine_version: 2.2.0
evidence_fingerprint: sha256:b28859843c26f6d2c733e3ec634f494aca928c9b39fffa6699d580aa08974390
confidence: verified
---

<!-- docgen:generated -->

<!-- Do not edit by hand. Regenerate with `docgen extract`; changes here will be lost. -->

# Environment and configuration

Read from `code`. Every row links to the code it came from.

> [!NOTE]
> Only names and locations are recorded. docgen never reads a value from a `.env` file,
> because this page is committed and those files hold credentials.

## Read and declared (0)

_None._

## Read but never declared (5)

These are read by the code but appear in no `.env` file. They may be supplied by the deployment environment, or they may be missing — docgen cannot tell which.

| Workspace | Name | Read at | Declared in | Default |
| --- | --- | --- | --- | --- |
| `repo root` | `DOCGEN_NO_CONFIG_EXEC` | [bench/module-edges.mjs:36](../../bench/module-edges.mjs#L36) | **not declared** | — |
| `repo root` | `PYTHON` | [bench/module-edges.mjs:30](../../bench/module-edges.mjs#L30) | **not declared** | `'python3'` |
| `packages/docgen` | `COMSPEC` | [packages/docgen/src/agents/cli-backend.ts:166](../../packages/docgen/src/agents/cli-backend.ts#L166) | **not declared** | `'cmd.exe'` |
| `packages/docgen` | `DOCGEN_GLOB_VERIFY` | [packages/docgen/src/util/glob.ts:19](../../packages/docgen/src/util/glob.ts#L19) | **not declared** | — |
| `packages/docgen` | `PATH` | [packages/docgen/src/util/executable.ts:25](../../packages/docgen/src/util/executable.ts#L25) | **not declared** | — |

## Not determined (1)

> [!NOTE]
> These are things docgen could not establish from the code. They are **not** claims
> that something is missing or broken — they mark the limits of what static analysis
> could prove here.

| Kind | Detail | Source |
| --- | --- | --- |
| `env-read-never-declared` | 5 variable(s) are read but declared in no .env file: repo root:DOCGEN_NO_CONFIG_EXEC, repo root:PYTHON, packages/docgen:COMSPEC, packages/docgen:DOCGEN_GLOB_VERIFY, packages/docgen:PATH. These may be supplied by the deployment environment, or they may be missing. | — |

