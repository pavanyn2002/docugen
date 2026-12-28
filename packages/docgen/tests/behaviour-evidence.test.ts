import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { runCheckCommand } from '../src/commands/check.js';
import { runDiffCommand } from '../src/commands/diff.js';
import { runSyncCommand } from '../src/commands/sync.js';
import type { Logger } from '../src/util/logger.js';

/**
 * Changes to what a handler does, with no route, guard, table or type changed.
 *
 * Before 2.1 every one of these left `docgen check`, `check --strict` and
 * `sync` reporting that the documentation was up to date.
 */

const run = promisify(execFile);
const FIXTURES = path.join(import.meta.dirname, 'fixtures');
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

async function repo(fixture: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-behaviour-'));
  roots.push(root);
  await fs.cp(path.join(FIXTURES, fixture), root, { recursive: true });
  await runSyncCommand({ cwd: root, logger: capture().logger });
  return root;
}

function capture(): { logger: Logger; output: string[]; lines: string[] } {
  const output: string[] = [];
  const lines: string[] = [];
  const line = (message: string): void => { lines.push(message); };
  return { output, lines, logger: { info: line, warn: line, error: line, debug: () => {}, heading: line, output: (text: string) => { output.push(text); } } as unknown as Logger };
}

async function edit(root: string, file: string, from: string, to: string): Promise<void> {
  const target = path.join(root, file);
  const text = await fs.readFile(target, 'utf8');
  expect(text).toContain(from);
  await fs.writeFile(target, text.replace(from, to));
}

interface Change { category: string; subject: string; evidence?: string; endpoints?: string[]; message: string; edits?: { kind: string; message: string }[] }
async function check(root: string, options: { strict?: boolean } = {}): Promise<{ ok: boolean; error?: string; changes: Change[] }> {
  const { logger, output } = capture();
  let error: string | undefined;
  try { await runCheckCommand({ cwd: root, json: true, logger, ...options }); } catch (thrown) { error = (thrown as { code?: string }).code ?? String(thrown); }
  const report = JSON.parse(output.join('\n')) as { ok: boolean; semantic?: { changes?: Change[] } };
  return { ok: report.ok, ...(error === undefined ? {} : { error }), changes: report.semantic?.changes ?? [] };
}
const behaviour = (changes: readonly Change[]): readonly Change[] => changes.filter((change) => change.category === 'behaviour');

describe('behavioural evidence', { timeout: 30_000 }, () => {
  const single: readonly [string, string, string, string, string][] = [
    ['the refund window', '30)', '14)', 'numeric-literal', 'Numeric literal changed from 30 to 14'],
    ['the premium window', '(60 if', '(45 if', 'numeric-literal', 'Numeric literal changed from 60 to 45'],
    ['the fee in a helper', '- 500', '- 700', 'numeric-literal', 'Numeric literal changed from 500 to 700'],
    ['the final-sale rule reversed', 'if final_sale or', 'if not final_sale or', 'condition', 'Condition changed from'],
    ['an exclusive boundary made inclusive', 'days > (60', 'days >= (60', 'comparison', 'Comparison operator changed from `>` to `>=`'],
    ['a rejection status', 'HTTPException(409', 'HTTPException(400', 'status-code', 'Status code changed from 409 to 400'],
    ['an input check', 'total_cents <= 0 or', 'total_cents < 0 or', 'comparison', 'Comparison operator changed from `<=` to `<`'],
    ['the zero floor removed', 'max(0, total_cents - 500)', 'total_cents - 500', 'return', 'Return expression changed from'],
    ['a boolean operator', '<= 0 or days', '<= 0 and days', 'boolean-operator', 'Boolean operator changed from `or` to `and`'],
    ['an error message', '"Not eligible"', '"Too late"', 'string-literal', 'String literal changed'],
  ];
  it.each(single)('reports %s', async (_, from, to, kind, message) => {
    const root = await repo('refund-fastapi');
    expect((await check(root)).ok).toBe(true);
    await edit(root, 'app.py', from, to);

    const report = await check(root);
    expect(report.error).toBe('documentation-drift');
    const [change, ...others] = behaviour(report.changes);
    expect(others).toEqual([]);
    expect(change?.evidence).toBe('app.py');
    expect(change?.endpoints).toEqual(['POST /refund']);
    expect(change?.edits?.map((item) => item.kind)).toEqual([kind]);
    expect(change?.edits?.[0]?.message).toContain(message);
    expect(change?.message).toContain('Review required');

    // `sync` accepts the change as the new baseline; undoing it is a change again.
    await runSyncCommand({ cwd: root, logger: capture().logger });
    expect((await check(root)).ok).toBe(true);
    await edit(root, 'app.py', to, from);
    expect((await check(root)).ok).toBe(false);
  });

  const split: readonly [string, string, string, string, string, readonly string[]][] = [
    ['a constant in another module', 'policy.py', '= 30', '= 14', 'STANDARD_WINDOW_DAYS', ['POST /refund']],
    ['a constant two calls away', 'policy.py', '= 500', '= 700', 'STANDARD_FEE_CENTS', ['POST /refund']],
    ['an imported helper', 'pricing.py', 'max(0, ', 'max(1, ', 'refund', ['POST /refund']],
    ['what an auth dependency does', 'auth.py', 'if not token', 'if token is None', 'get_member', ['POST /refund']],
    ['an auth dependency swapped', 'app.py', 'Depends(get_member)', 'Depends(get_admin)', 'submit_refund', ['POST /refund']],
  ];
  it.each(split)('follows imports to %s', async (_, file, from, to, symbol, endpoints) => {
    const root = await repo('refund-fastapi-split');
    await edit(root, file, from, to);
    const changes = behaviour((await check(root)).changes);
    expect(changes.map((change) => change.subject)).toEqual([symbol]);
    expect(changes[0]?.endpoints).toEqual(endpoints);
    expect(changes[0]?.evidence).toBe(file);
  });

  it('names a swapped auth dependency as an access-control change', async () => {
    const root = await repo('refund-fastapi-split');
    await edit(root, 'app.py', 'Depends(get_member)', 'Depends(get_admin)');
    expect(behaviour((await check(root)).changes)[0]?.edits).toMatchObject([{ kind: 'authentication', before: 'get_member', after: 'get_admin' }]);
  });

  it('ignores formatting, comments and code no handler reaches', async () => {
    const root = await repo('refund-fastapi-split');
    await fs.writeFile(path.join(root, 'pricing.py'), [
      '"""Module notes."""',
      'from policy import (',
      '    STANDARD_FEE_CENTS,',
      ')',
      '',
      '# How much to give back.',
      'def refund(',
      '    total_cents: int,',
      '    premium: bool,',
      ') -> int:',
      '    if (premium):  # full amount',
      '        return total_cents',
      '',
      '    return max(',
      '        0, total_cents - STANDARD_FEE_CENTS,',
      '    )',
      '',
    ].join('\n'));
    await edit(root, 'policy.py', 'UNRELATED_LIMIT = 10', 'UNRELATED_LIMIT = 99');
    expect(await check(root)).toEqual({ ok: true, changes: [] });
  });

  it('still reports structural changes as structural', async () => {
    const root = await repo('refund-fastapi');
    await edit(root, 'app.py', '@app.get("/health")', '@app.get("/healthz")');
    const { changes } = await check(root);
    expect(changes.filter((change) => change.category === 'endpoint').map((change) => change.subject).sort()).toEqual(['GET /health', 'GET /healthz']);
  });

  it('writes no credential into the evidence', async () => {
    const root = await repo('refund-fastapi');
    const secret = `sk_live_${'4eC39HqLyjWDarjtT1zdp7dc'}`;
    await edit(root, 'app.py', '    return {"status": "ok"}', `    api_key = "${secret}"\n    return {"status": call(api_key)}`);
    await runSyncCommand({ cwd: root, logger: capture().logger });
    const evidence = await fs.readFile(path.join(root, 'docs/generated/evidence.json'), 'utf8');
    expect(evidence).toContain('api_key');
    expect(evidence).not.toContain(secret);
  });

  it('says nothing new when the feature is turned off, and tolerates a missing or damaged baseline', async () => {
    const root = await repo('refund-fastapi');
    const file = path.join(root, 'docs/generated/evidence.json');
    await fs.writeFile(file, `${(await fs.readFile(file, 'utf8')).slice(0, 200)}`);
    await edit(root, 'app.py', '30)', '14)');
    expect(await check(root)).toMatchObject({ ok: false, error: 'documentation-drift' });
    await fs.writeFile(path.join(root, 'docgen.config.json'), JSON.stringify({ evidence: { enabled: false } }));
    await runSyncCommand({ cwd: root, logger: capture().logger });
    await expect(fs.stat(file)).rejects.toThrow();
    await edit(root, 'app.py', '14)', '21)');
    expect((await check(root)).ok).toBe(true);
  });

  it('compares with a Git revision through `docgen diff`', async () => {
    const root = await repo('refund-fastapi');
    const git = (...args: string[]): Promise<unknown> => run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    await git('init', '-q');
    await git('add', '-A');
    await git('commit', '-qm', 'base');
    await edit(root, 'app.py', '- 500', '- 700');
    const { logger, output } = capture();
    await expect(runDiffCommand({ cwd: root, json: true, failOn: 'behaviour', logger })).rejects.toMatchObject({ code: 'semantic-change-blocked' });
    const report = JSON.parse(output.join('\n')) as { counts: Record<string, number>; changes: Change[] };
    expect(report.counts['behaviour']).toBe(1);
    expect(report.changes[0]).toMatchObject({ subject: 'refund', evidence: 'app.py', before: '500', after: '700' });
  });

  it('writes the same bytes twice', async () => {
    const root = await repo('refund-fastapi-split');
    const file = path.join(root, 'docs/generated/evidence.json');
    const first = await fs.readFile(file, 'utf8');
    await fs.rm(file);
    await runSyncCommand({ cwd: root, logger: capture().logger });
    expect(await fs.readFile(file, 'utf8')).toBe(first);
  });
});
