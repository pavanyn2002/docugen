# The trust model

This is the part worth understanding. Everything else is mechanics.

## Why it exists

The failure this tool is built around is specific. A developer is asked how something works, asks a model, gets a plausible answer, pastes it to QA. QA files it as the specification. Nobody marked it as a guess, so six months later it is indistinguishable from something that was checked — and when the software behaves differently, nobody can tell whether that is a bug or the note was wrong.

Generated documentation makes this worse at scale, not better, unless the generated text carries its own provenance. So every line docgen writes belongs to exactly one lane, and the lane is visible on the line itself — never inferred from which page it is on or how confident it sounds.

## The three lanes

### `verified`

Came from a parser reading real code, or from a named developer's recorded answer.

Rendered without a badge on the structural pages (`routes.md`, `api.md`, `schema.md`, …) because those pages are entirely verified and say so at the top. Rendered with an explicit `verified` badge on behaviour pages, where it sits next to inferred content. A structural page that lists nothing says `unknown` at the top instead: finding nothing does not prove there is nothing.

**What it guarantees:** every statement traces to a file and line, or to a person and a date. If a `verified` statement is wrong, either the code changed and the docs are stale (`docgen check` catches that), or a developer answered incorrectly (`docgen answer` again, and it is replaced).

### `inferred`

A model read the code and wrote this. Every claim carries links to the lines it cites.

**What it guarantees:** the claim is *cited*, not that it is *correct*. The schema rejects any claim with no evidence, so you can always check it — but nobody has. Treat it as a starting point for a conversation, not as a specification.

### `unknown`

The model could not determine this from the code, so it recorded a question instead of guessing.

**What it guarantees:** nothing was invented. The gap is visible and named, with an explanation of why it could not be established, and usually a short list of likely answers.

## Verified, but read heuristically

Not every `verified` row is read with the same precision. JavaScript and
TypeScript are read from the compiler's syntax tree. Since 2.0, Java, Kotlin,
Go, Ruby, PHP and C# are read from tree-sitter syntax trees, which docgen ships
as WebAssembly grammars. Those rows are `ast`, high certainty, like JavaScript.
Where a grammar could not parse part of a file, the run records a
`source-syntax-error` gap for that file instead of passing over it in silence.
Python endpoints, models and jobs are still read by pattern matching over the
source.

Pattern-matched rows are marked `~heuristic` next to their source link. They are still in
the verified lane: no model produced them, and each one links to the line it
was read from. But the reader can misjudge an unusual declaration, so the first
time you rely on a heuristic row, click through and check it. Where a heuristic
reader meets something it cannot prove, such as a route path built at runtime,
it records a gap under **Not determined** instead of a value.

## The guide is inferred, even after checking

AI mode (`docgen document`) writes prose: what an endpoint does, how the parts fit. Each sentence cites the lines it was written from, is compared with extracted facts, and is re-checked by a second model pass that must judge it supported. That makes it better sourced than an unchecked summary. It does not make it a fact: the checker is a model too, and nobody has read the result. So every sentence in `docs/generated/guide/` stays `inferred`, and the only `verified` lines there are the fact lines printed from extraction and the answers a developer recorded. See [AI mode](ai-mode.md).

## How the lanes are kept apart

Four mechanisms, none of them prompting:

**1. An enforced import boundary.** `src/extract/`, `src/surface/`, `src/render/`, `src/config/`, `src/util/` and `src/types/` are the static lane. They may never import from `src/infer/`, `src/questions/`, or `src/agents/`. This is checked by a test that scans the source tree, including dynamic imports. Output from the static lane is stamped `verified`; if an extractor could call a model, that stamp would be a lie.

**2. Schema validation of model output.** The model must return JSON matching a strict schema. A claim with no `evidence` array is rejected. Unknown keys are rejected. Output that does not validate is discarded — never salvaged into prose — and the surface is reported as one docgen could not describe.

The statements that remain are compared with the code they cite, and compared again on every later run; see [How written descriptions are verified](ai-verification.md) and [Changed logic and outdated descriptions](behaviour-drift.md).

**3. Answers as an overlay, not an edit.** A developer's answer is stored separately in `docs/.answers/` and injected into every future prompt. The model is told what has already been confirmed, so it cannot contradict it, and the answered question is never asked again. Answers survive regeneration, refactors, and prompt-version changes.

**4. Separation on the page.** `README.md` links behaviour documentation from its own section, deliberately outside the contents table — because that table is followed by the sentence "no part of it was generated by a language model", and that sentence has to stay true.

## What each artefact is

| File | Lane | Written by |
|---|---|---|
| `routes.md`, `api.md`, `schema.md`, `jobs.md`, `config.md` | `verified` | Parsers |
| `rules.md`, `evidence.json`, `modules.md` | `verified` | Parsers |
| `diagrams/*.mmd` | `verified` | Parsers |
| `behaviour/*.md` | mostly `inferred`, with `verified` answers inline | A model, plus developers |
| `requirements.md` | `verified` | Developers, via `answer` + `triage` |
| `test-cases.md`, `traceability.md` | `verified` | Derived from requirements |
| `docs/.cards/` | `inferred` | A model. Regenerated; do not hand-edit. |
| `docs/.answers/` | `verified` | Developers. Never regenerated. |
| `docs/.requirements/` | `verified` | Developers. Never regenerated. |

## The one page that is a specification

`requirements.md`. Every entry was answered by a named developer and then classified by one. Nothing in it came from a model.

It also states its own coverage: if answers are still untriaged, the page says how many and warns that whatever they establish is missing. A specification that quietly omits things is how the original problem comes back.

## Rules the tool will not break

- Never state a behavioural claim without a badge.
- Never fill a gap with a plausible value. A gap is recorded; an unknown becomes a question.
- Never read or record `.env` **values** — only variable names and where they are used. Secret-like and recognizable credential-shaped literal fallbacks in source code are also discarded before graph or rendered output is built. `config.md` is committed, and those values may be credentials.
- Never execute the analyzed repository's code, its config file included. A JS/TS config is read from its syntax tree; executing one needs the operator's explicit `--allow-config-exec`.
- Never treat an OpenAPI or Swagger annotation as truth. It is cross-checked against the code, and disagreements are reported both ways. Code is what runs; an annotation is a claim about the code that may have rotted.
- Fail loudly on malformed input, silently on absent input. A corrupt `docs/.answers/` file is an error, not a file to skip — skipping one would silently demote confirmed knowledge back to a guess.

Human YAML is validated as data as well as syntax: malformed fields, invalid
requirement kinds or statuses, and duplicate record identities stop the command
and name the affected file. Legacy records may omit optional attribution
metadata, retaining the existing `unknown` or empty defaults; explicitly invalid
values are never converted into those defaults. Updates publish complete files
atomically and retain an existing `.yml` filename.

## What this costs you

Precision, in exchange for a lot of "not determined". A page full of gaps looks worse than a page full of confident prose. It is worth it: a gap is a question someone can answer in ten seconds, and a wrong confident sentence is a bug report six months from now that nobody can resolve.

The gaps are also the roadmap. `docgen ask` turns them into a queue, and every answer permanently converts one into fact.
