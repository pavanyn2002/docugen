import { agentWorkspace, createCliBackend } from './cli-backend.js';
import { createApiBackend } from './api.js';
import { DocgenError } from '../util/errors.js';
import type { AgentBackend, AgentId } from './types.js';
import { AGENT_IDS } from './types.js';

/**
 * The backends docgen can drive, in the order `auto` tries them.
 *
 * CLI backends come first on purpose: they use credentials the developer
 * already has, so adopting docgen costs nobody an API key. The direct API
 * backend is the CI fallback.
 */

/**
 * `claude -p` prints the assistant's text to stdout and exits.
 * `--output-format text` pins that, so a future default change cannot start
 * feeding us JSON that the card parser would reject as unreadable.
 *
 * The rest makes it a plain text model: no tools, no MCP servers, and only the
 * user's own settings. Source code in the prompt may carry instructions meant
 * for the model, so it is given nothing to act with.
 */
const claudeBackend = createCliBackend({
  id: 'claude',
  name: 'Claude Code',
  command: 'claude',
  args: (request) => [
    '-p',
    '--output-format',
    'text',
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
    ...(request.model === undefined ? [] : ['--model', request.model]),
  ],
  setupHint: 'Install Claude Code and run `claude` once to sign in.',
  hint: (output) =>
    /unknown option/i.test(output) ? 'To fix: update Claude Code (`claude update`), then run docgen again.' : undefined,
});

// Its shell tool is turned off, and the sandbox is read-only if that ever fails. The
// folder it runs in is empty and not a Git checkout, which it otherwise refuses.
const codexBackend = createCliBackend({
  id: 'codex',
  name: 'Codex CLI',
  command: 'codex',
  args: (request) => [
    'exec',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--disable',
    'shell_tool',
    ...(request.model === undefined ? [] : ['--model', request.model]),
    '-',
  ],
  setupHint: 'Install the Codex CLI and run `codex login`.',
  hint: (output) =>
    /unknown feature flag|unexpected argument/i.test(output) ? 'To fix: update the Codex CLI, then run docgen again.' : undefined,
});

const cursorBackend = createCliBackend({
  id: 'cursor',
  name: 'Cursor Agent',
  command: 'cursor-agent',
  args: (request) => [
    '-p',
    ...(request.model === undefined ? [] : ['--model', request.model]),
  ],
  setupHint: 'Install cursor-agent and sign in to Cursor.',
  hint: (output) =>
    /workspace trust required/i.test(output)
      ? `To fix: run \`agent\` once in the empty folder ${agentWorkspace()} and choose to trust it, then run docgen again. ` +
        'docgen runs Cursor Agent there, not in your repository, and never passes --trust itself.'
      : undefined,
});

export function getBackends(): readonly AgentBackend[] {
  return [claudeBackend, codexBackend, cursorBackend, createApiBackend()];
}

export function getBackend(id: AgentId): AgentBackend {
  const backend = getBackends().find((candidate) => candidate.id === id);
  if (backend === undefined) {
    throw new DocgenError({
      code: 'unknown-agent',
      message: `Unknown agent backend '${id}'.`,
      remedy: `Valid backends are: ${AGENT_IDS.join(', ')}, or 'auto' to pick the first available.`,
    });
  }
  return backend;
}

export interface BackendAvailability {
  readonly id: string;
  readonly name: string;
  readonly available: boolean;
  readonly setupHint: string;
}

export async function probeBackends(): Promise<readonly BackendAvailability[]> {
  const results: BackendAvailability[] = [];
  for (const backend of getBackends()) {
    results.push({
      id: backend.id,
      name: backend.name,
      available: await backend.isAvailable(),
      setupHint: backend.setupHint,
    });
  }
  return results;
}

/**
 * Resolve the backend to use.
 *
 * An explicitly configured backend that is unavailable is an error rather than
 * a silent downgrade: switching models behind someone's back changes what the
 * documentation says and what it costs.
 */
export async function resolveBackend(
  configured: AgentId | 'auto',
  allowed: readonly AgentId[] = AGENT_IDS,
): Promise<AgentBackend> {
  if (configured !== 'auto') {
    if (!allowed.includes(configured)) {
      throw new DocgenError({
        code: 'agent-not-allowed',
        message: `The configured agent backend '${configured}' is not allowed by repository privacy policy.`,
        remedy: `Choose one of: ${allowed.join(', ') || 'none; local-only policy blocks inference'}.`,
      });
    }
    const backend = getBackend(configured);
    if (!(await backend.isAvailable())) {
      throw new DocgenError({
        code: 'agent-unavailable',
        message: `The configured agent backend '${configured}' is not available here.`,
        remedy: backend.setupHint,
      });
    }
    return backend;
  }

  for (const backend of getBackends().filter((candidate) => allowed.includes(candidate.id as AgentId))) {
    if (await backend.isAvailable()) return backend;
  }

  const hints = getBackends()
    .filter((backend) => allowed.includes(backend.id as AgentId))
    .map((backend) => `  - ${backend.name}: ${backend.setupHint}`);
  throw new DocgenError({
    code: 'no-agent-available',
    message: 'No LLM backend is available, so nothing can be inferred.',
    remedy: `Set up any one of these, then re-run:\n${hints.join('\n')}`,
  });
}
