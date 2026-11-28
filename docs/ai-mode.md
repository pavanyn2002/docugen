# AI mode: the guide

`docgen extract` tells you what exists: every endpoint, table, job and setting,
with a link to the line. It does not tell you what any of it is for.

AI mode writes that part — the documents a team normally writes by hand when
it builds a product, and then stops updating:

```bash
npx @pavanyn/docugen document --dry-run   # the plan and its estimated cost; calls nothing
npx @pavanyn/docugen document             # write the guide
npx @pavanyn/docugen ask                  # the questions it could not answer from code
```

It is the second command, with `bootstrap`, that calls a model. Everything else
stays offline and free.

## What it writes

Under `docs/generated/guide/`:

| Page | Answers |
|---|---|
| `overview.md` | What the product is, what a user can do with it, the parts it is made of |
| `architecture.md` | The runtime components, how a request travels, data stores, external services, background work |
| `api.md` | Under every endpoint: what it does and how — what it reads, validates, writes, calls and returns |
| `data-model.md` | Under every table: what a row represents, what its key fields hold, how it relates to others |
| `jobs.md` | Under every job: what it does when it runs and what triggers it |
| `configuration.md` | Under every environment variable: what the setting controls |
| `flows.md` | Step by step, what happens for the main state-changing requests |
| `security.md` | How callers are authenticated and authorised, which endpoints declare a guard and which do not |
| `setup.md` | Prerequisites, install, configure, run, test |
| `deployment.md` | How it is built, what CI does, where and how it runs |

A page is written only when the repository has something for it. A repository
with no CI or container files gets no `deployment.md`, and the guide index says
which pages are absent.

Two things beside the guide are produced without a model:

- `docs/generated/tech-stack.md` — languages, frameworks and their declared
  versions, data stores, build and test tooling, containers, CI and
  infrastructure. Written by `extract`. Every row links to the manifest line it
  was read from, so it is `verified`.
- `docgen audit-docs` — checks the documentation you already have against the
  code. See [Checking existing documentation](#checking-existing-documentation).

## How a sentence gets onto a page

Each part of the guide is a *unit*: one model call that is shown a set of
extracted facts and numbered source excerpts, and asked to fill a fixed list of
headings. What it returns passes four gates, cheapest first:

1. **It must parse.** A response that is not the expected JSON is a non-answer.
   Nothing is salvaged from prose.
2. **Every statement must cite a line it was shown.** A citation to a file, or
   to a line, that was not in the excerpts removes that statement.
3. **It must agree with the extracted facts.** A statement naming an endpoint that extraction
   did not find is removed. A statement about access is compared with the guards declared on
   the route: "requires authentication" where no guard is declared, or "is public" where one
   is, is removed and raised as a question. A guard applied globally would not be visible on
   the route, so the tool neither publishes such a claim nor denies it. It asks.
4. **A second model pass must judge it supported.** A fresh call sees the
   statements and the same excerpts, and returns a verdict for each. Anything
   not explicitly `supported` is removed, including a statement the checker
   did not rule on.

Repository text is handed to both passes inside delimited blocks marked as data, with an
instruction to ignore anything in it that reads as an instruction. The checker must return a
one-time code issued with the request; a reply without it, or two replies that disagree, counts
as no verdict. That stops a statement that quotes a fake verdict from being read as the real one.

If the second pass itself cannot run — a timeout, an unreadable reply — nothing
from that unit is published. The run reports the unit as not written and keeps
whatever was stored for it before. It does not publish statements that were
meant to be verified and were not.

Everything the model wrote is also reduced to a single line of plain prose
before it is stored and again when it is rendered: no line breaks, no HTML, no
badge text. A README or code comment that talks the model into emitting a
heading or a `verified` bullet gets a sentence fragment inside an `inferred`
bullet, not a forged block. Question ids are reduced to letters, digits and
hyphens, because they appear in a command you are told to run.

Statements that fail are deleted, never reworded. Each page ends with a count of
how many were written and how many were removed, so a short page is not mistaken
for a thin codebase.

Headings are fixed by the tool, not written by the model. The line of facts under
a heading — an endpoint's method, path, declared guards and source link — is
printed from extraction and marked `verified`.

## What it will not do

**It does not turn model output into fact.** Every sentence the model wrote
carries an `inferred` badge and the links to the lines it was written from, and
every guide page has `confidence: inferred` in its front matter. The second pass
makes a statement better sourced. It does not make it reviewed.

**It does not explain intent.** Code shows what happens, not why it was decided
or whether a behaviour is deliberate. The model is told to put those in the
question list rather than supply a rationale, and the verification pass is told
to reject a statement that gives a reason the cited lines do not show. Expect the
`overview` and `architecture` pages to raise the most questions.

**It does not send credentials it can recognise, and in settings files it does not try to recognise them.**
Three layers apply to everything that would be sent, in `document`, `audit-docs` and `bootstrap` alike:

1. *Files that exist to hold credentials are never read.* `.env` in every spelling and backup form, key
   material and keystores, `.npmrc`, `.netrc`, kubeconfig and cloud credential files, `secrets.*`,
   environment-specific settings such as `appsettings.Production.json` and `application-prod.yml`,
   Terraform variable and state files, `wp-config.php`, database dumps, and by content any Kubernetes
   `Secret`, service-account key, PGP or PEM private key, or Ansible vault. Example files
   (`.env.example`) are read, and treated as settings files below.
2. *Settings files are default-deny.* In YAML, JSON, TOML, properties, Terraform, XML config,
   Dockerfiles, Compose and CI files, a value is kept only when it is harmless by its shape: a
   boolean, a small number, a port mapping, an image reference, a version, a path, a URL with no
   credentials or query, an environment reference, a plain word. Every other value is replaced
   with a marker, whatever its key is called. The structure survives, so the model still sees
   which services, images, jobs and settings exist. Under a key that names a credential, even a
   harmless-looking value is masked, except references such as `secretName`.
3. *Source code and prose are pattern-matched.* A string literal is masked when a credential
   governs it: an assignment, a property, a default or fallback, an argument to a login or
   signing call. So are headers (`Authorization: Bearer …`), command flags (`-p`, `--password`),
   connection strings, URL credentials, known token formats, private keys and long
   generated-looking tokens, wherever they appear.

Each unit logs the files it disclosed and how many values were masked, so you can see what left
the machine. Two independent reviews planted credentials in 169 forms; none reaches a prompt in
the current build, and those cases are kept as tests.

This is still not a guarantee. Layer 3 recognises credentials by what surrounds them. A secret
that is an ordinary word, hardcoded in source under a name that says nothing, will be sent.
Source code is sent to the backend you configured — the same coding assistant that already
reads this repository when you work in it. If that is not acceptable for a repository, set
`privacy.localOnly`, or add the sensitive paths to `exclude` before running AI mode.

**It does not spend without telling you.** See the next section.

## Cost

A run makes two model calls per unit — one to write, one to check — and the
number of units grows with the repository: roughly one per endpoint group, one
per file of models, one per dozen settings, plus up to ten cross-cutting units.

Before calling anything, `document` prints the plan, the number of calls, and an
estimate of input tokens:

```
Plan
  API guide                    16 unit(s)
  Data model guide             1 unit(s)
  ...
  units       28 planned, 0 unchanged and reused, 28 to write
  model calls 56 (write + verify)
  estimate    about 212,881 input tokens (425,762 bytes of prompt)
```

- `--dry-run` stops there.
- A run estimated above `document.confirmAboveTokens` (400,000 by default)
  stops with an error unless you pass `--yes`.
- `--only overview,api` writes some pages; `--limit 5` writes the first five
  units that need writing. Both keep what is already stored for the rest.
- `--no-verify` skips the second pass and halves the cost. The affected pages
  then say their statements were citation-checked but not cross-checked.

**Unchanged units cost nothing.** A unit is stored with a hash of everything it
was shown. The next run re-sends only units whose source, facts or recorded
answers changed, so after the first run the cost follows the size of a change,
not the size of the repository. Commit `docs/.narrative/` so CI and your
colleagues reuse the work.

The estimate counts prompt bytes at four bytes per token and doubles it for the
verification pass. It does not include the model's output, and it is not a price:
that depends on the backend and model you use.

## Questions and answers

What the model could not establish appears on each page as an `unknown` with the
command that closes it, and in the same queue as `bootstrap`'s questions:

```bash
docgen ask
docgen answer guide-overview who-are-the-users "Operations staff at partner warehouses"
```

An answer is recorded in `docs/.answers/` under your name, shown on the page as
`verified`, and given to the model as ground truth on the next run, so the unit
is rewritten around it and the question is not asked again.

## Staying current

`docgen sync` and `docgen check` re-render the guide from the stored units
without calling a model, so the CI gate stays free and deterministic. If an
endpoint or table is removed, its description disappears from the guide on the
next `sync`.

Each unit records a hash of every file it was written from. When one of those
files changes, `check` reports the page as out of date, and `sync` puts a
warning on that part of the page naming the files that moved on. The old
description stays readable under the warning until `docgen document` rewrites
it. Neither command can rewrite prose — that needs a model — but neither will
let a description sit silently on top of code it no longer matches.

## Checking existing documentation

```bash
docgen audit-docs --no-model   # repository checks only; sends nothing
docgen audit-docs              # adds a model pass over each document
```

`audit-docs` reads the documentation people wrote — READMEs, `docs/**/*.md` —
and writes `docs/generated/guide/existing-docs-review.md`. It never edits your
documents.

Without a model it reports references the repository does not bear out, in two
strengths:

- `verified` — checks that are exact: a relative link or `./path` that is not
  on disk, an `npm run` script or `make` target that nothing defines.
- `unknown`, labelled "could not be found" — checks that depend on a search: an
  endpoint that extraction did not find, an environment variable that appears
  nowhere else in the repository. Extraction is not exhaustive on every stack,
  so these are leads to look at, not facts.

With a model it also reports statements that contradict extracted facts, marked
`inferred`. A model finding is kept only if the quoted text really is on the line
it cites and it points at a specific extracted fact; a finding the repository
check disagrees with is dropped.

A document with no findings has not been shown to be correct — only that nothing
checkable disagreed.

## Configuration

```json
{
  "document": {
    "verify": true,
    "maxFilesPerUnit": 14,
    "maxBytesPerFile": 20000,
    "maxBytesPerUnit": 110000,
    "maxFlows": 5,
    "confirmAboveTokens": 400000
  }
}
```

The backend, model and timeout come from `infer`, shared with `bootstrap`.

## Limits worth knowing

- The model sees excerpts, not the whole repository. A unit is shown the files
  extraction ties to its subject and, where the symbol graph has them, the files
  those call into. Behaviour that lives further away becomes a question.
- A description is only as good as extraction. On a stack docgen reads
  heuristically (Python, Java, Go, Ruby, PHP, C#), a missed route has no
  description, and the facts the fact check compares against are themselves
  marked `~heuristic`.
- The second pass is a model too. It removes most unsupported statements; it
  does not remove all of them. That is why the badge stays `inferred`.
- Entry points and auth code are found by naming convention when the symbol
  graph does not locate them. An unconventionally named file may not be shown.
- It has been exercised on sample repositories, not on a large production
  codebase.
