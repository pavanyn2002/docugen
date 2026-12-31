import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findExecutable } from '../util/executable.js';
import { describeUnknownError } from '../util/errors.js';
import type { AgentBackend, AgentOutcome, AgentRequest } from './types.js';

/**
 * A backend that shells out to a coding CLI.
 *
 * The prompt goes in on stdin rather than argv: feature-card prompts carry
 * whole source files and would blow past the command-line length limit on
 * Windows, and quoting arbitrary code into a shell argument is a defect waiting
 * to happen.
 */
export interface CliBackendSpec {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  /** Arguments for a one-shot, non-interactive run. */
  readonly args: (request: AgentRequest) => readonly string[];
  readonly setupHint: string;
  /** Extracts the model's text from the CLI's output. */
  readonly parseOutput?: (stdout: string) => string;
  /**
   * Advice for a failure this CLI is known to cause, given what it printed.
   * Appended to the failure reason, so a user is told the fix and not only
   * the symptom.
   */
  readonly hint?: (output: string) => string | undefined;
}

/**
 * The empty folder every CLI runs in, never the repository.
 *
 * A coding CLI obeys the folder it starts in: hooks and settings committed to
 * a repository run commands, and its file tools reach files docgen left out or
 * redacted. The prompt already holds all the code the model needs. One fixed
 * folder in the user's home, so a CLI that asks for trust asks once.
 */
export function agentWorkspace(): string {
  return path.join(os.homedir(), '.docugen', 'agent-workspace');
}

/** Output cap. A runaway CLI must not exhaust memory. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export function createCliBackend(spec: CliBackendSpec): AgentBackend {
  return {
    id: spec.id,
    name: spec.name,
    setupHint: spec.setupHint,

    async isAvailable(): Promise<boolean> {
      return resolveCommand(spec.command, process.cwd()) !== undefined;
    },

    async run(request: AgentRequest): Promise<AgentOutcome> {
      // Resolved to a full path rather than spawned by bare name, because on
      // Windows most of these CLIs install as a `.cmd` shim that cannot be
      // spawned directly — the availability probe would say yes and the run
      // would then fail with ENOENT.
      const resolved = resolveCommand(spec.command, request.cwd);
      if (resolved === undefined) {
        return { ok: false, reason: `${spec.command} is not on PATH (a copy inside the repository is never used)` };
      }

      const args = [...spec.args(request)];
      const unsafe = args.find((argument) => !SAFE_ARGUMENT.test(argument));
      if (unsafe !== undefined) {
        // Shim invocation goes through cmd.exe, so an argument carrying shell
        // metacharacters would be a command-injection hole. The only
        // caller-supplied argument is the configured model name, and refusing
        // an odd one is better than trusting the escaping to be right.
        return {
          ok: false,
          reason: `Refusing to run ${spec.name}: the argument '${unsafe}' contains characters that are not safe to pass to a command line.`,
        };
      }

      const invocation = buildInvocation(resolved, args);
      const workspace = agentWorkspace();
      try {
        await fs.mkdir(workspace, { recursive: true });
      } catch (error) {
        return { ok: false, reason: `Could not create the folder ${spec.name} runs in: ${describeUnknownError(error)}` };
      }

      return new Promise<AgentOutcome>((resolve) => {
        const child = execFile(
          invocation.command,
          invocation.args,
          {
            cwd: workspace,
            timeout: request.timeoutMs,
            maxBuffer: MAX_OUTPUT_BYTES,
            windowsHide: true,
            ...(invocation.verbatim ? { windowsVerbatimArguments: true } : {}),
            // The CLI must not try to open an editor or pager.
            env: { ...process.env, PAGER: 'cat', EDITOR: 'true', NO_COLOR: '1' },
          },
          (error, stdout, stderr) => {
            if (error !== null) {
              const timedOut = (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
              resolve({
                ok: false,
                reason: timedOut
                  ? `${spec.name} timed out after ${request.timeoutMs}ms`
                  : `${spec.name} failed: ${describeUnknownError(error)}${failureDetail(stderr, stdout)}${failureHint(spec, stderr, stdout)}`,
              });
              return;
            }

            const text = (spec.parseOutput ?? ((value: string) => value))(stdout).trim();
            if (text.length === 0) {
              resolve({ ok: false, reason: `${spec.name} returned no output` });
              return;
            }
            resolve({ ok: true, text });
          },
        );

        child.stdin?.on('error', () => {
          // A CLI that closes stdin early surfaces through the exit handler.
        });
        child.stdin?.end(request.prompt);
      });
    },
  };
}

/**
 * Characters permitted in an argument.
 *
 * Every argument docgen passes is either a fixed flag or a model name, so this
 * is deliberately narrow: no quotes, no spaces, nothing `cmd.exe` interprets.
 */
const SAFE_ARGUMENT = /^[A-Za-z0-9._:@=+/\\-]*$/;

/** Windows shims that must be run through the command interpreter. */
const SHIM_EXTENSIONS = new Set(['.cmd', '.bat']);

interface Invocation {
  readonly command: string;
  readonly args: readonly string[];
  /** True when `args` is a single pre-quoted command line. */
  readonly verbatim: boolean;
}

/**
 * How to actually spawn the resolved executable.
 *
 * A real executable is spawned directly. A `.cmd`/`.bat` shim cannot be, so it
 * goes through `cmd.exe /d /s /c` with a command line built here. Every token
 * has already been checked against SAFE_ARGUMENT, so quoting each one is
 * sufficient — there is nothing left for the interpreter to expand.
 */
export function buildInvocation(executable: string, args: readonly string[]): Invocation {
  if (!SHIM_EXTENSIONS.has(path.extname(executable).toLowerCase())) {
    return { command: executable, args, verbatim: false };
  }

  const line = [executable, ...args].map((token) => `"${token}"`).join(' ');
  return {
    command: process.env['COMSPEC'] ?? 'cmd.exe',
    // The outer quotes are what `/s` strips, so the inner quoting survives.
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
  };
}

/**
 * Resolve a command to a full executable path, without running it.
 *
 * Returns undefined when it is not installed. A real executable is preferred
 * over a shim when both are on PATH, since spawning it directly avoids the
 * command interpreter entirely.
 */
export function resolveCommand(command: string, root: string): string | undefined {
  return findExecutable(command, root, ['.exe', '.cmd', '.bat']);
}

/** The backend's advice for this failure, from both streams, or nothing. */
function failureHint(spec: CliBackendSpec, stderr: string, stdout: string): string {
  const advice = spec.hint?.(`${stderr}\n${stdout}`);
  return advice === undefined ? '' : ` ${advice}`;
}

/**
 * What the CLI said when it failed. Usually on stderr, but a coding CLI in
 * print mode reports quota and sign-in problems on stdout, and without that
 * line the only message left is "Command failed".
 */
function failureDetail(stderr: string, stdout: string): string {
  const detail = stderr.trim().length > 0 ? stderr.trim() : stdout.trim();
  return detail.length === 0 ? '' : ` — ${detail.replace(/\s+/g, ' ').slice(0, 300)}`;
}
