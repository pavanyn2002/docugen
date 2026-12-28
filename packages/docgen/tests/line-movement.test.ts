import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runCheckCommand } from '../src/commands/check.js';
import { runSyncCommand } from '../src/commands/sync.js';
import type { Logger } from '../src/util/logger.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

function capture(): { logger: Logger; output: string[] } {
  const output: string[] = [];
  const none = (): void => {};
  return { output, logger: { info: none, warn: none, error: none, debug: none, heading: none, output: (text: string) => { output.push(text); } } as unknown as Logger };
}

it('a comment above the code moves links without making the documentation out of date', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-moved-'));
  roots.push(root);
  await fs.cp(path.join(import.meta.dirname, 'fixtures/refund-fastapi'), root, { recursive: true });
  await runSyncCommand({ cwd: root, logger: capture().logger });
  const app = path.join(root, 'app.py');
  const source = await fs.readFile(app, 'utf8');
  await fs.writeFile(app, source.replace('app = FastAPI()\n', 'app = FastAPI()\n\n# Refund rules.\n'));

  const report = async (): Promise<{ ok: boolean; drift: unknown[]; moved?: string[] }> => {
    const { logger, output } = capture();
    await runCheckCommand({ cwd: root, json: true, logger }).catch(() => undefined);
    return JSON.parse(output.join('\n')) as { ok: boolean; drift: unknown[]; moved?: string[] };
  };
  const moved = await report();
  expect(moved).toMatchObject({ ok: true, drift: [] });
  expect(moved.moved).toEqual(['docs/generated/api.md', 'docs/generated/rules.md']);

  // `sync` still refreshes the links, and then nothing is left.
  await runSyncCommand({ cwd: root, logger: capture().logger });
  expect(await fs.readFile(path.join(root, 'docs/generated/rules.md'), 'utf8')).toContain('app.py#L17');
  expect(await report()).not.toHaveProperty('moved');

  // A page edited by hand is still out of date, even where only a digit differs.
  const rules = path.join(root, 'docs/generated/rules.md');
  await fs.writeFile(rules, (await fs.readFile(rules, 'utf8')).replace('responds with 422', 'responds with 423'));
  expect(await report()).toMatchObject({ ok: false, drift: [{ file: 'docs/generated/rules.md', kind: 'changed' }] });
});
