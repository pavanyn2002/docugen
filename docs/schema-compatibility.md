# Schema compatibility and upgrades

Docgen's human-owned records and persistent indexes use explicit integer schema
versions. The version is a compatibility boundary, not decoration.

## Read policy

- The current v1 engine reads schema version `1`.
- A governed human-owned record with no `schemaVersion` is legacy v0. Docgen
  reports it as pending; it does not silently rewrite it during another command.
- A version newer than the engine supports is rejected without changing the
  record or creating migration state. Upgrade Docgen before reading it.
- Invalid records fail validation. Docgen does not guess how to repair human
  intent.
- Rebuildable cache indexes are not migrated as human data. If incompatible,
  delete `.docgen/cache` and rebuild with `docgen index`.

## Upgrade policy

Run `docgen migrate --dry-run` first. An applied migration:

1. validates every source record and planned result;
2. stores the exact original bytes under `docs/.migrations/<migration-id>/before/`;
3. publishes all upgraded records with atomic writes; and
4. records hashes and paths in a schema-versioned receipt.

If publishing any record fails, Docgen restores the already-touched records.
`docgen migrate --rollback <migration-id>` restores the exact original bytes,
but refuses to proceed if a migrated record or backup has since changed. This
prevents rollback from overwriting later human work.

Migration tests cover dry runs, v0-to-v1 upgrades, exact rollback, rollback
conflicts, unsupported future versions, and interrupted-write recovery.

## Machine-readable output in 2.1

Every change is an addition. A reader that ignores unknown keys needs none.

| Where | Added |
|---|---|
| `snapshot.json` | Optional `access` on an endpoint: `guarded`, `optional`, `unresolved` or `none-found`. Absent where a reader does not determine it. |
| `evidence.json` | New file, format `docugen-evidence/1`. |
| `check`, `status` and `report --json` | `extractionCoverage`. |
| `check --json`, `sync --json` | `behaviour`: the state of each description. |
| `diff --json` | Impact and category `behaviour`; `endpoints`, `edits` and `evidence` on such a change. |
| Gaps (`extract --json`) | Optional `framework`, `expression`, `affects`, `certainty`, and `source.line` where it was missing. New kinds are listed in [supported stacks](supported-stacks.md). |
| Stored feature cards | Optional `evidence` and `rejected`. A card without them still loads and renders. It is reported as `verification-required`. |

Generated Markdown does not use a mutable schema record. Its front matter
contains `engine_version` plus a SHA-256 `evidence_fingerprint`; regeneration is
the upgrade path. The fingerprint is the SHA-256 of the page's own rendered
evidence (the page with the fingerprint line left out), not the enclosing Git
commit, avoiding an impossible same-commit provenance loop. Because it is
per page, a change rewrites only the pages whose content changed.
