# Upgrading to 2.1

2.1 has no breaking change to commands, configuration or stored records. It
writes more files and reads more of the code, so the committed documentation
changes once.

## Do this once, in a pull request of its own

```bash
npx @pavanyn/docugen@latest sync
git add docs/ && git commit -m "docs: regenerate with docgen 2.1"
```

Until then `docgen check` fails and lists the new files as `missing`. That is
the only required step.

## What you will see in that pull request

| File | Change |
|---|---|
| `rules.md`, `evidence.json` | New. See [Changed logic and outdated descriptions](behaviour-drift.md). |
| `modules.md`, `diagrams/modules/*.mmd` | New. The module graph now covers Python, Java, Kotlin, Go and .NET as well as JavaScript and TypeScript, one diagram per area. `modules.mmd` becomes the overview. |
| `schema.md`, `diagrams/erd.mmd` | Each foreign key is drawn once, with its real cardinality and nullability. Some anchors change. |
| `api.md` | A section on authentication and authorization, where the reader determines it. FastAPI guards declared as handler parameters appear for the first time. |
| `snapshot.json` | Corrected paths and guards, and the optional `access` field. |

`evidence.json` is about as large as the rest of the output together (gitea:
1.4 MB in all before, 6.0 MB after). It is written one unit per line, and is
marked as generated in `.gitattributes`, so it stays out of pull request views.
To leave it and `rules.md` out:

```json
{ "evidence": { "enabled": false } }
```

## Gates

- **`docgen diff --fail-on …`**: a FastAPI guard that 2.0 did not read is
  reported as `info`, not as a new guard. A route whose path 2.0 had wrong shows
  as one removed and one added, which is `breaking`. Regenerate in its own pull
  request so this does not mix with real changes.
- **`docgen check --strict`** now also fails while a written description may no
  longer match the code. A feature card written before 2.1 recorded nothing to
  compare with, so it counts: run `docgen bootstrap` (this calls your model and
  costs money), or drop `--strict` until you do. Plain `check` is not affected.
- **`--fail-on any`** now includes `behaviour`, so it also fires on a changed
  threshold.

## Feature cards and answers

Existing cards and answers are read as they are, and nothing rewrites them.
Cards show `verification-required` until they are written again.

## Time

A run with nothing changed takes about as long as before. A first run, or a run
after an edit, takes 1.5 to 2.5 times as long, because handler code is now read
(mealie 2.2 s to 5.0 s, gitea 8.6 s to 21.6 s). Keep `.docgen/cache` between CI
runs if your CI system preserves file times. See
[BENCHMARKS.md](engineering/BENCHMARKS.md).

## Going back

Install 2.0 again and run `docgen sync`. It rewrites its own pages and deletes the
new ones, except `evidence.json`, which you delete by hand. Cards written by 2.1
still load in 2.0, which ignores what was added to them.
