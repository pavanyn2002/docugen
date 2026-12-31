# How written descriptions are verified

The AI lane (`docgen bootstrap`, `docgen document`) writes prose. This page says
exactly what is done to a sentence before it is kept, and what that does and
does not establish. The static lane (`sync`, `check`, `diff`) never calls a model
and needs none of this.

## The steps

A statement has to pass each one. The first four are ordinary code.

| # | Check | Catches |
|---|---|---|
| 1 | **Schema.** The answer must be JSON of the expected shape. | Free prose, missing citations. |
| 2 | **Citation.** Every cited file and line is in what was sent to the model. | Invented files and lines. |
| 3 | **Extracted facts.** Endpoints, guards, statuses and names in the sentence are compared with what the extractors found. | A route or guard that does not exist. |
| 4 | **Consistency.** Numbers, limits, status codes, quoted messages, named symbols, which side of a condition a value falls on, and whether a flag allows or refuses, compared with the cited code. | "90 days" citing a line that says 60. "At least 5" where the code says more than 5. |
| 5 | **Second model pass.** A separate request sees the statement and the cited code and must judge it supported. `--no-verify` skips it. | Meaning: a conclusion the code does not support. |

For a feature card, failing 1 or 2 discards the whole answer: a reply that
invents one source is not trusted for the rest. A statement that fails 3, 4 or 5
is dropped, never repaired. What was dropped, and why, is in the card's
`rejected` list, and the run output counts it.

After it is written, a statement keeps being compared with the code, without a
model. See [Changed logic and outdated descriptions](behaviour-drift.md).

## What passing means

It means nothing above disagreed. It does not mean the statement is true:

- step 4 checks only what code states exactly. A sentence with no number,
  status, name or condition passes it untested;
- step 5 is a model's opinion;
- a sentence can be right about the cited lines and miss what happens elsewhere.

So such statements stay badged `inferred`. Only a person can move one to
`verified`, with `docgen answer`.

## How it was measured

`bench/ai/` runs the AI lane on fixed cases with expected facts written by hand,
traps (things a careless reader would claim) and a separate judge. Results,
sample sizes and the caveats are in
[BENCHMARKS.md](engineering/BENCHMARKS.md#ai-descriptions). The sample is small:
seven surfaces. It shows the pipeline works on them. It is not an error rate
for your repository.

## What is sent to the model

Source excerpts of the surface being described, extracted facts and recorded
answers, after [redaction](security/threat-model.md). Nothing is sent unless you
run `bootstrap` or `document` with a backend you configured.
