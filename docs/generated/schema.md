---
generated: true
engine_version: 1.4.0
evidence_fingerprint: sha256:01ff5c8fbc2fdf1e2120edd1d642f51d2c9432103981322e404f5f5a5bb64dd7
confidence: verified
---

<!-- docgen:generated -->

<!-- Do not edit by hand. Regenerate with `docgen extract`; changes here will be lost. -->

# Database schema

Read from `knex`. Every row links to the code it came from.

## Tables and collections (0)

_None._

## Not determined (1)

> [!NOTE]
> These are things docgen could not establish from the code. They are **not** claims
> that something is missing or broken — they mark the limits of what static analysis
> could prove here.

| Kind | Detail | Source |
| --- | --- | --- |
| `knex-schema-outside-migration` | packages/docgen/src/extract/schema/knex-table.ts creates a table with knex.schema outside an exported migration `up`. It is not part of the migration history docgen replays, so the table is not listed. | [packages/docgen/src/extract/schema/knex-table.ts:9](../../packages/docgen/src/extract/schema/knex-table.ts#L9) |

