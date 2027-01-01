# Privacy

Docugen runs on your machine. It has no account, no server and no telemetry, and
its authors receive nothing from it.

| You run | What leaves your machine |
|---|---|
| `extract` `report` `sync` `check` `diff` `trace` `status` `fleet` `ask` `answer` `triage` `security` `doctor` | Nothing |
| `bootstrap` `document` `audit-docs` | Prompts holding source excerpts, extracted facts and recorded answers, sent by the backend you chose |
| `audit-docs --no-model`, and any `--dry-run` | Nothing |

`npx` and `npm` contact the npm registry to install the package.

## When you use a model

- The code goes to the provider behind your backend (Anthropic, OpenAI or Cursor)
  under **your** account and its terms. Their retention and training settings apply.
- Before each call Docugen prints the files, the prompt size, the provider and how
  many values were redacted.
- Files that hold credentials are never read, and values that look like secrets are
  masked. This works by pattern, so it is not a guarantee. See
  [AI mode](ai-mode.md).
- The coding CLI is started in an empty folder, `.docugen/agent-workspace` in your
  home folder, not in your repository. Claude Code gets no tools. Codex has its
  shell turned off and a read-only sandbox, but keeps plugins and MCP servers from
  your own Codex settings. Cursor Agent has no extra limits from Docugen.

To make sure nothing is ever sent for a repository, commit this setting:

```json
{ "privacy": { "localOnly": true } }
```

## What is written to disk

Generated pages go in `docs/` and a cache in `.docgen/`, both in the repository.
Environment variable names are recorded, never their values from `.env` files.
`docgen ask` and recorded answers use the email in your Git settings, so it can
appear in files you commit.
