# CI and automation

The gate that stops documentation rotting is `docgen check`. It never calls a model, so it costs nothing per pull request and cannot be flaky.

Agents run `docgen session end` before handoff, but CI remains the universal
enforcement boundary: an interrupted editor or disabled local hook cannot
bypass the pull-request check.

## The quickest way

```bash
docgen init
```

Where the repo already uses GitHub Actions, this writes `.github/workflows/docgen.yml` targeting the branch the repo actually has, pinned to the docgen version that installed it.

## What it generates

When docgen is a dependency of the repo:

```yaml
name: Documentation

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

jobs:
  check:
    runs-on: ubuntu-latest
    env:
      DOCGEN_BASE: ${{ github.event.pull_request.base.sha || (github.event.before != '0000000000000000000000000000000000000000' && github.event.before) || '4b825dc642cb6eb9a060e54bf8d69288fbee4904' }}
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: '22'

      - run: npm ci

      - name: Check documentation is current
        run: npx docgen check --base "$DOCGEN_BASE"
```

When it is not a dependency — a Python or Go repo, say — the workflow fetches a pinned version instead, and skips `npm ci` entirely:

```yaml
      - name: Check documentation is current
        run: npx --yes @pavanyn/docugen@1.0.5 check --base "$DOCGEN_BASE"
```

## Why the version is pinned

An engine upgrade can legitimately change the generated output. Pinning makes that a reviewed commit rather than a build that fails one morning for no reason anyone changed.

The cost of pinning is a fleet drifting onto a dozen different versions, so `docgen init` also adds a weekly Dependabot rule where docgen is a local dependency:

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directory: "/"
    schedule:
      interval: weekly
    allow:
      - dependency-name: "@pavanyn/docugen"
```

It never touches a repo that already has an update policy of its own.

## What `check` catches

| Kind | Means | Fix |
|---|---|---|
| `changed` | A generated file would be rewritten | `docgen sync` |
| `missing` | A generated file should exist and does not | `docgen sync` |
| `orphaned` | A marked generated page documents something that no longer exists | `docgen sync` deletes it |

`orphaned` is the one that matters most. A page describing a deleted feature is worse than a stale one, because nothing about it looks wrong.

The fix is always the same:

```bash
docgen sync && git add docs/ && git commit -m "docs: sync"
```

When pages are stale, `check` also prints what changed semantically, for
example "DELETE /orders/:orderId lost `auth`". It does this by comparing the
committed `snapshot.json` with the current code.

## Gating on what changed: `docgen diff`

`check` fails whenever the docs are stale. To fail a pull request on the *kind*
of change instead (a removed endpoint, a dropped guard), compare against the
base branch's committed snapshot:

```yaml
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # the base revision must exist locally
      - run: npx --yes @pavanyn/docugen diff --base "origin/${{ github.base_ref }}" --fail-on security
```

`--fail-on` takes `breaking`, `security`, `behaviour`, `additive`, `info` or `any`.
`behaviour` (since 2.1) is a change in what a handler does while its route,
guards and shapes stay the same. It fires on ordinary logic edits, so it suits a
comment on the pull request better than a hard gate. `--json`
gives the change list for a bot comment. The base branch needs a committed
`docs/generated/snapshot.json` (written by `docgen sync` since 1.6.0);
until then the command stops with `snapshot-missing-at-base`. See
[`docgen diff`](commands.md#docgen-diff) for the classification rules.

When you upgrade docgen, the base branch still holds a snapshot written by the
older readers, so the first comparison also lists what the new readers see for
the first time. Upgrade in a pull request of its own that regenerates and
commits `docs/generated/`; see [Upgrading to 2.0](upgrading-to-2.md#step-3-ci-gates).

Docgen itself runs no code from the pull request: since 2.0 a JS/TS config is
read from its syntax tree without running it. Add `DOCGEN_NO_CONFIG_EXEC=1` to the job's environment to make sure no one
turns execution back on with `--allow-config-exec`.

## Strict mode

```bash
docgen check --strict
```

Additionally fails on unanswered questions, untriaged answers, and (since 2.1)
written descriptions that may no longer match the code, including every card
written before 2.1.

This is right for a pilot repository whose queue is drained. It is the wrong fleet-wide default: it fails every repository on day one, and a gate that fails everywhere gets disabled in week one. Start with plain `check` and tighten per repo once the queue is under control.

## Other CI systems

The gate is one command with no dependencies beyond Node, so it drops into anything.

For an earlier local signal, `docgen init --hooks` installs an opt-in pre-push
hook that runs the same non-mutating check. It refuses to replace a team-owned
hook or a different configured hooks path.

The hook reads Git's pushed-ref list and supplies the existing remote revision
as `--base`. For a new branch, it uses the merge base with the remote default
branch when available, otherwise the empty tree. Deleted refs are skipped.
The pushed commit must be checked out, and an unavailable remote revision must
be fetched before retrying. Running the hook manually without a ref list uses
`HEAD`. Change-scoped handoffs must be generated for the same comparison base.

**GitLab CI**

```yaml
documentation:
  image: node:22
  script:
    - npx --yes @pavanyn/docugen@1.0.5 check --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA"
```

**A git pre-push hook**

```bash
#!/bin/sh
npx docgen check || {
  echo "Documentation is out of date. Run 'docgen sync' and commit."
  exit 1
}
```

## Should CI run `bootstrap`?

Usually not. It costs money on every run and needs an authenticated backend, which a runner does not have unless you configure `infer.agent: "api"` with an API key.

The cheaper pattern is: developers run `bootstrap` when behaviour changes, commit the cards, and CI only ever runs `check`. Cards are cached per surface, so even a deliberate periodic `bootstrap` only pays for surfaces whose code actually changed.

If you do want it in CI — a weekly scheduled job is a reasonable place — install `@anthropic-ai/sdk`, set `ANTHROPIC_API_KEY`, and set `infer.agent: "api"`.

## Tracking the whole fleet

```bash
docgen fleet ../*/ --out fleet.md
```

Free, no model. Suitable for a nightly job that publishes one page across every
repository. The dashboard reports documentation coverage and drift alongside
evidence-graph nodes, edges, extraction gaps, features, critical features,
plans, and attributed changes. See [Rolling out across repos](rollout.md).

## Supply-chain checks and SBOMs

Docgen can enforce deterministic dependency hygiene without network access:

```bash
docgen security scan --strict
docgen security sbom --out artifacts/sbom.cdx.json
```

The strict scan fails for findings and dependency formats Docgen cannot inspect,
so enable it after reviewing the first report. The generated CycloneDX 1.6 SBOM
is stable for an unchanged lockfile and can be uploaded as a CI artifact.

This does not replace Dependabot, `npm audit`, OSV-Scanner, or another current
advisory source. The JSON report always states that CVE coverage was not
evaluated, making that boundary machine-readable.

## Docgen's own release pipeline

The project CI runs the full source suite on Windows, Linux, and macOS using
Node 22 and 24. Vitest 4's build toolchain requires Node 20.19 or newer, so a
separate job builds the tarball with Node 22 and installs and executes that
packed CLI on the declared minimum runtime, Node 20.11. Another package job
installs the tarball into a clean consumer project. The package job also reads a Spring
controller with the bundled WebAssembly grammars from the installed tarball,
and every CI run verifies the vendored grammars against their pinned SHA-256
(`npm run grammars:check`).

GitHub Release publication verifies that a `vX.Y.Z` tag matches
`packages/docgen/package.json`, verifies the grammars, reruns validation,
generates a CycloneDX SBOM, and publishes through npm trusted publishing only.
The job exchanges its GitHub OIDC token (`id-token: write`) for a short-lived
publish credential. No long-lived npm token exists, and npm attaches
provenance. The package's trusted publisher on npmjs.com must name this
repository, `.github/workflows/release.yml` and the `npm`
environment, which waits for a maintainer's approval before each publish. The workflow pins npm 11.5.1, the minimum trusted-publishing
client, and does not create tags or bypass release approval. The GitHub release
notes are this version's section of `CHANGELOG.md`, from its `## <version>`
heading to the next `## ` heading. A release without that section fails.

## Machine-readable output

Every reporting command takes `--json` on stdout, with diagnostics on stderr:

```bash
docgen check --json | jq '.drift'
docgen status --json | jq '{surfaces, described, openQuestions, graph}'
docgen trace --json | jq '.untested'
docgen ask --json | jq '.questions[] | {id, question, likelyOwner}'
```

`docgen ask --json` is the useful one for automation — it carries the likely owner per question, which is enough to open tickets or post a digest.
