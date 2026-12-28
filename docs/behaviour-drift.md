# Changed logic and outdated descriptions

An API can change without its shape changing. A refund window goes from 30 days
to 60; the route, the guard and the response stay the same. Since 2.1, docgen
reports that too, and says which written descriptions it may have made wrong.

Everything on this page is static. No model is called, and nothing leaves the
machine.

## What is recorded

`docgen sync` writes two more files next to the pages. Commit both.

| File | Holds |
|---|---|
| `rules.md` | The decisions each handler makes, and those of the functions it calls, in words, with a link to each line. |
| `evidence.json` | A digest of every handler, helper, constant and dependency behind an endpoint or job, and the normalised statements of the nearer ones. |

Formatting, comments and moved lines are normalised away, so they are not
changes. Anything that looks like a credential is masked before it is stored, so
rotating a hard-coded secret is not reported.

## What a change looks like

```diff
-const REFUND_DAYS = 30;
+const REFUND_DAYS = 60;
```

```
$ docgen check
Out of date (2)
  changed  docs/generated/evidence.json
  changed  docs/generated/rules.md

Semantic changes (1): 0 breaking, 0 security, 1 behaviour, 0 additive, 0 info
  behavior Behavioural evidence changed in REFUND_DAYS (src/refund.js). Numeric literal
  changed from 30 to 60 in `const REFUND_DAYS = 60`. Used by POST /refund. Review required.
```

`docgen diff --base origin/main` lists the same change, and
`--fail-on behaviour` makes it fail. `--fail-on any` includes it.

The report says that code changed, where, and which endpoints use it. It never
says what the change means, or that it is wrong. That is for a reviewer.

## Descriptions that may no longer match

`docgen bootstrap` writes a feature card per surface, and each statement on it
cites lines. When a card is written, the cited code is recorded with it. Each
later `sync`, `check`, `status` and `report` compares the two and gives every
statement a state:

| State | Means |
|---|---|
| `current` | The cited code is unchanged. |
| `stale` | The cited statement, or something it uses, changed. |
| `partially-stale` | The cited statement is unchanged; the code around it is not. |
| `contradictory` | The cited code is unchanged and says something else. The statement was never right. |
| `missing-evidence` | The cited code no longer exists. |
| `verification-required` | The card was written before 2.1, so there is nothing to compare with. |

The behaviour page marks the affected statements. The card is never edited, and
no answer is changed. An answer given before the code it describes changed is
kept and listed for review. To rewrite only the affected surfaces:

```bash
docgen bootstrap --only api-refund
```

`docgen check` fails until the pages carry the mark (`docgen sync`).
`docgen check --strict` goes on failing while any description is not `current`.

## What it cannot see

- Behaviour set outside the code: environment values, database contents, feature
  flags, other services.
- Calls that cannot be followed: dynamic dispatch, reflection, a function passed
  through a container that is only configured at run time.
- Code more than three calls from a handler.
- Equivalent rewrites. `if not a: refuse` turned into `if a: … else: refuse` is
  reported as a change. In the mutation suite 4 of 24 harmless rewrites were.
- Screens and page routes. Endpoints and jobs only.

Turn it off with `evidence: { enabled: false }` in the
[configuration](configuration.md).
