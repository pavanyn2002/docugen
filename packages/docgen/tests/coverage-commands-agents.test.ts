import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const processBoundary = vi.hoisted(() => ({ execFile: vi.fn() }));
const sdk = vi.hoisted(() => ({ create: vi.fn(), construct: vi.fn(), loadError: false }));
vi.mock('node:child_process', () => ({ execFile: processBoundary.execFile }));
vi.mock('@anthropic-ai/sdk', () => ({ default: class {
  constructor() { sdk.construct(); }
  messages = { create: sdk.create };
} }));

import { agentWorkspace, createCliBackend, resolveCommand, buildInvocation } from '../src/agents/cli-backend.js';
import { createApiBackend } from '../src/agents/api.js';
import { getBackends, getBackend, probeBackends, resolveBackend } from '../src/agents/registry.js';
import type { AgentId, AgentRequest } from '../src/agents/types.js';

const request: AgentRequest = { cwd: 'fixture-repo', prompt: 'Document this source.', timeoutMs: 100 };
const NATIVE = process.platform === 'win32' ? '.exe' : '';
const temporary: string[] = [];
function temporaryFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'docgen-agents-'));
  temporary.push(folder);
  return folder;
}
beforeEach(() => { const home = temporaryFolder(); vi.spyOn(os, 'homedir').mockReturnValue(home); });
afterEach(() => {
  vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();
  for (const folder of temporary.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

/** A folder on PATH holding the named programs, and a child process that answers as told. */
function mockProcess(options: { extension?: string; missing?: boolean; output?: string; stderr?: string; error?: Error; stdin?: boolean } = {}) {
  const bin = temporaryFolder();
  for (const name of options.missing === true ? [] : ['tool', 'claude', 'codex', 'cursor-agent']) {
    fs.writeFileSync(path.join(bin, name + (options.extension ?? NATIVE)), '', { mode: 0o755 });
  }
  vi.stubEnv('PATH', bin);
  const stdin = new EventEmitter() as EventEmitter & { end: ReturnType<typeof vi.fn> };
  stdin.end = vi.fn(() => stdin.emit('error', new Error('pipe closed')));
  processBoundary.execFile.mockImplementation((_command, _args, _options, callback) => {
    callback(options.error ?? null, options.output ?? '  Model output  ', options.stderr ?? '');
    return { stdin: options.stdin === false ? null : stdin };
  });
  return { stdin, bin };
}

describe('CLI inference process boundary', () => {
  const backend = () => createCliBackend({ id: 'fixture', name: 'Fixture CLI', command: 'tool', setupHint: 'Install it.', args: () => ['--model', 'safe-model'] });
  it('resolves a directly executable binary and streams prompts through stdin', async () => {
    const { stdin, bin } = mockProcess();
    expect(await backend().isAvailable()).toBe(true);
    expect(await backend().run(request)).toEqual({ ok: true, text: 'Model output' });
    expect(stdin.end).toHaveBeenCalledWith(request.prompt);
    expect(processBoundary.execFile).toHaveBeenLastCalledWith(path.join(bin, `tool${NATIVE}`), ['--model', 'safe-model'], expect.objectContaining({ cwd: agentWorkspace(), timeout: 100, windowsHide: true }), expect.any(Function));
  });
  it('runs in an empty folder of its own, never in the repository', async () => {
    mockProcess();
    await backend().run({ ...request, cwd: temporaryFolder() });
    const { cwd } = processBoundary.execFile.mock.calls[0]![2] as { cwd: string };
    expect(cwd.startsWith(os.homedir())).toBe(true);
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
  it('never runs a program the repository supplies', async () => {
    const { bin } = mockProcess();
    expect(resolveCommand('tool', bin)).toBeUndefined();
    expect(await backend().run({ ...request, cwd: bin })).toMatchObject({ ok: false, reason: expect.stringContaining('not on PATH') });
    expect(processBoundary.execFile).not.toHaveBeenCalled();
  });
  it('reports missing executables before spawning inference', async () => {
    mockProcess({ missing: true });
    expect(await backend().isAvailable()).toBe(false);
    expect(await backend().run(request)).toMatchObject({ ok: false, reason: expect.stringContaining('tool is not on PATH') });
  });
  it('rejects shell metacharacters from model arguments', async () => {
    mockProcess();
    const unsafe = createCliBackend({ id: 'unsafe', name: 'Unsafe', command: 'tool', setupHint: '', args: () => ['model&delete'] });
    expect(await unsafe.run(request)).toMatchObject({ ok: false, reason: expect.stringContaining('not safe') });
    expect(processBoundary.execFile).not.toHaveBeenCalled();
  });
  it.each([
    { output: '', expected: 'returned no output' },
    { error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), expected: 'timed out after 100ms' },
    { error: new Error('Exit failed'), stderr: '', expected: 'failed: Exit failed' },
    { error: new Error('Exit failed'), stderr: ' Error details ', expected: 'Error details' },
  ])('reports CLI failure $expected', async ({ expected, ...options }) => {
    mockProcess(options);
    expect(await backend().run(request)).toMatchObject({ ok: false, reason: expect.stringContaining(expected) });
  });
  it.runIf(process.platform === 'win32')('runs Windows shims verbatim and supports a process without stdin', async () => {
    const { bin } = mockProcess({ extension: '.cmd', stdin: false, output: '{"text":"Card"}' });
    const parsed = createCliBackend({ id: 'parsed', name: 'Parsed', command: 'tool', setupHint: '', args: () => [], parseOutput: (text) => (JSON.parse(text) as { text: string }).text });
    expect(await parsed.run(request)).toEqual({ ok: true, text: 'Card' });
    expect(processBoundary.execFile).toHaveBeenLastCalledWith(expect.any(String), ['/d', '/s', '/c', `""${path.join(bin, 'tool.cmd')}""`], expect.objectContaining({ windowsVerbatimArguments: true }), expect.any(Function));
  });
  it('selects shell invocation defaults', () => {
    vi.stubEnv('COMSPEC', undefined);
    expect(buildInvocation('tool.bat', ['-p']).command).toBe('cmd.exe');
    vi.stubEnv('COMSPEC', 'custom-shell.exe');
    expect(buildInvocation('tool.cmd', []).command).toBe('custom-shell.exe');
    expect(buildInvocation('tool.exe', ['-p'])).toEqual({ command: 'tool.exe', args: ['-p'], verbatim: false });
  });
});

describe('API inference service boundary', () => {
  it('recognizes the SDK and sends bounded inference requests', async () => {
    sdk.create.mockResolvedValue({ content: [{ type: 'thinking' }, { type: 'text', text: ' Card ' }, { type: 'text' }] });
    const backend = createApiBackend();
    expect(await backend.isAvailable()).toBe(true);
    expect(await backend.run(request)).toEqual({ ok: true, text: 'Card' });
    expect(sdk.create).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-opus-5', max_tokens: 16000, messages: [{ role: 'user', content: request.prompt }] }));
    await backend.run({ ...request, model: 'explicit-model' });
    expect(sdk.create).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'explicit-model' }));
  });
  it.each([
    { response: { stop_reason: 'refusal', content: [] }, expected: 'declined to answer' },
    { response: { content: [] }, expected: 'returned no text' },
    { response: { content: [{ type: 'text', text: ' ' }] }, expected: 'returned no text' },
  ])('reports unusable model responses', async ({ response, expected }) => {
    sdk.create.mockResolvedValue(response);
    expect(await createApiBackend().run(request)).toMatchObject({ ok: false, reason: expect.stringContaining(expected) });
  });
  it('surfaces SDK construction and HTTP errors', async () => {
    sdk.construct.mockImplementationOnce(() => { throw new Error('credential setup failed'); });
    expect(await createApiBackend().run(request)).toMatchObject({ ok: false, reason: expect.stringContaining('Could not load') });
    sdk.create.mockRejectedValueOnce(new Error('HTTP unavailable'));
    expect(await createApiBackend().run(request)).toEqual({ ok: false, reason: 'Anthropic API error: HTTP unavailable' });
  });
  it('times out when the model service never responds', async () => {
    vi.useFakeTimers();
    sdk.create.mockReturnValue(new Promise(() => {}));
    const result = createApiBackend().run(request);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual({ ok: false, reason: 'Anthropic API timed out after 100ms' });
  });
});

describe('backend policy selection', () => {
  it('probes all supported backends and rejects unknown ids', async () => {
    mockProcess();
    expect((await probeBackends()).map((item) => item.available)).toEqual([true, true, true, true]);
    expect(() => getBackend('missing' as AgentId)).toThrow("Unknown agent backend 'missing'");
  });
  it('tells the user how to trust the directory when Cursor Agent refuses an untrusted one', async () => {
    mockProcess({ error: new Error('Command failed'), stderr: '⚠ Workspace Trust Required\n  Pass --trust, --yolo, or -f if you trust this directory' });
    const outcome = await getBackend('cursor').run(request);
    const reason = outcome.ok ? '' : outcome.reason;
    expect(reason).toContain('run `agent` once');
    expect(reason).toContain(agentWorkspace());
    expect(reason).toContain('never passes --trust');
  });
  it('adds no trust advice to an unrelated Cursor Agent failure', async () => {
    mockProcess({ error: new Error('Command failed'), stderr: 'usage limit reached' });
    const outcome = await getBackend('cursor').run(request);
    expect(outcome.ok ? '' : outcome.reason).not.toContain('trust');
  });
  it.each(['claude', 'codex', 'cursor'] as const)('passes optional model arguments to %s', async (id) => {
    mockProcess();
    const backend = getBackend(id);
    expect(await resolveBackend(id)).toBe(backend);
    await backend.run(request);
    await backend.run({ ...request, model: 'model-id' });
    expect(processBoundary.execFile.mock.calls.some((call) => (call[1] as string[]).includes('model-id'))).toBe(true);
  });
  it('gives Claude Code no tools, no MCP servers and no repository settings', async () => {
    mockProcess();
    await getBackend('claude').run(request);
    const args = processBoundary.execFile.mock.calls[0]![1] as string[];
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
    expect(args).toContain('--strict-mcp-config');
  });
  it('turns the Codex shell off and holds it to a read-only sandbox', async () => {
    mockProcess();
    await getBackend('codex').run(request);
    const args = (processBoundary.execFile.mock.calls[0]![1] as string[]).join(' ');
    expect(args).toContain('--sandbox read-only');
    expect(args).toContain('--disable shell_tool');
  });
  it('selects the first available permitted provider', async () => {
    mockProcess();
    expect((await resolveBackend('auto', ['codex', 'cursor'])).id).toBe('codex');
    mockProcess({ missing: true });
    expect((await resolveBackend('auto')).id).toBe('api');
    expect(getBackends()).toHaveLength(4);
  });
  it('reports unavailable explicit providers and fully blocked policies', async () => {
    mockProcess({ missing: true });
    await expect(resolveBackend('claude')).rejects.toThrow('not available');
    await expect(resolveBackend('claude', ['codex'])).rejects.toThrow('not allowed');
    await expect(resolveBackend('claude', [])).rejects.toMatchObject({ remedy: expect.stringContaining('local-only policy blocks inference') });
    await expect(resolveBackend('auto', ['claude'])).rejects.toMatchObject({ remedy: expect.stringContaining('Claude Code') });
    await expect(resolveBackend('auto', [])).rejects.toThrow('No LLM backend');
  });
});
