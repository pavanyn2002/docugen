---
generated: true
engine_version: 1.3.1
evidence_fingerprint: sha256:3ac344c631cd697b0cae15c9d2f55569175150f744fc7e339708836d474a146f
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

## Read but never declared (1)

These are read by the code but appear in no `.env` file. They may be supplied by the deployment environment, or they may be missing — docgen cannot tell which.

| Workspace | Name | Read at | Declared in | Default |
| --- | --- | --- | --- | --- |
| `packages/docgen` | `COMSPEC` | [packages/docgen/src/agents/cli-backend.ts:139](../../packages/docgen/src/agents/cli-backend.ts#L139) | **not declared** | `'cmd.exe'` |

## Not determined (1)

> [!NOTE]
> These are things docgen could not establish from the code. They are **not** claims
> that something is missing or broken — they mark the limits of what static analysis
> could prove here.

| Kind | Detail | Source |
| --- | --- | --- |
| `env-read-never-declared` | 1 variable(s) are read but declared in no .env file: packages/docgen:COMSPEC. These may be supplied by the deployment environment, or they may be missing. | — |

