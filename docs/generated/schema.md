---
generated: true
engine_version: 1.5.0
evidence_fingerprint: sha256:c60ed32649ad2ddec58c77a4e15bab6ebfc7170d0b4dc9a5f46cd2d4158b444f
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

