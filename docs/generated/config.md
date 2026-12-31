---
generated: true
engine_version: 2.1.0
evidence_fingerprint: sha256:e0be90213258025deeea241a2d59f8bdd4d77002c37cfee52e90dbd8dfd80b3e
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

## Read but never declared (4)

These are read by the code but appear in no `.env` file. They may be supplied by the deployment environment, or they may be missing — docgen cannot tell which.

| Workspace | Name | Read at | Declared in | Default |
| --- | --- | --- | --- | --- |
| `repo root` | `DOCGEN_NO_CONFIG_EXEC` | [bench/module-edges.mjs:36](../../bench/module-edges.mjs#L36) | **not declared** | — |
| `repo root` | `PYTHON` | [bench/module-edges.mjs:30](../../bench/module-edges.mjs#L30) | **not declared** | `'python3'` |
| `packages/docgen` | `COMSPEC` | [packages/docgen/src/agents/cli-backend.ts:145](../../packages/docgen/src/agents/cli-backend.ts#L145) | **not declared** | `'cmd.exe'` |
| `packages/docgen` | `DOCGEN_GLOB_VERIFY` | [packages/docgen/src/util/glob.ts:19](../../packages/docgen/src/util/glob.ts#L19) | **not declared** | — |

## Not determined (1)

> [!NOTE]
> These are things docgen could not establish from the code. They are **not** claims
> that something is missing or broken — they mark the limits of what static analysis
> could prove here.

| Kind | Detail | Source |
| --- | --- | --- |
| `env-read-never-declared` | 4 variable(s) are read but declared in no .env file: repo root:DOCGEN_NO_CONFIG_EXEC, repo root:PYTHON, packages/docgen:COMSPEC, packages/docgen:DOCGEN_GLOB_VERIFY. These may be supplied by the deployment environment, or they may be missing. | — |

