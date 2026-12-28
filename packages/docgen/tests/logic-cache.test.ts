import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runSyncCommand } from '../src/commands/sync.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];
afterEach(async () => { await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });

const FILES: Readonly<Record<string, string>> = {
  'package.json': '{ "name": "shop", "dependencies": { "express": "4.19.2" } }',
  'src/app.js': [
    "const express = require('express');",
    "const { refund } = require('./refund');",
    'const app = express();',
    "app.post('/refund', (req, res) => {",
    '  if (!req.body.order) return res.status(400).json({ error: "order is required" });',
    '  return refund(req, res);',
    '});',
    '',
  ].join('\n'),
  // Reached from the handler only: no extractor has a reason to read it.
  'src/refund.js': [
    'const LIMIT = 30;',
    'function refund(req, res) {',
    '  if (req.body.days > LIMIT) return res.status(422).json({ error: "too late" });',
    '  return res.json({ ok: true });',
    '}',
    'module.exports = { refund };',
    '',
  ].join('\n'),
};

/** The cache leaves out a file changed within seconds of the run, so files here are a minute old. */
async function write(root: string, name: string, text: string): Promise<void> {
  const target = path.join(root, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text);
  const when = new Date(Date.now() - 60_000);
  await fs.utimes(target, when, when);
}

async function repo(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-logic-cache-')));
  created.push(root);
  for (const [name, text] of Object.entries(FILES)) await write(root, name, text);
  return root;
}

/** What the run said about its cached logic. */
async function sync(root: string, cache = true): Promise<string> {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((text: string | Uint8Array) => { lines.push(String(text)); return true; }) as typeof process.stderr.write;
  try {
    await runSyncCommand({ cwd: root, logger: createLogger({ level: 'debug' }), cache });
  } finally {
    process.stderr.write = original;
  }
  return lines.join('').split('\n').find((line) => / logic: |^logic: /.test(line)) ?? '';
}

async function generated(root: string): Promise<Record<string, string>> {
  const dir = path.join(root, 'docs/generated');
  const names = (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter((item) => item.isFile());
  return Object.fromEntries(await Promise.all(names.map(async (item) => [item.name, await fs.readFile(path.join(item.parentPath, item.name), 'utf8')])));
}

describe('cached evidence and rules', () => {
  it('reuses them when nothing changed, with the files an uncached run writes', async () => {
    const root = await repo();
    await sync(root);
    // The first run created the generated files, which are not part of what is read.
    await sync(root);
    expect(await sync(root)).toContain('reused');
    const cached = await generated(root);
    expect(cached['rules.md']).toContain('422');
    const plain = await repo();
    await sync(plain, false);
    expect(cached).toEqual(await generated(plain));
  });

  it('reads them again when a helper only a handler reaches changes', async () => {
    const root = await repo();
    await sync(root);
    await sync(root);
    await write(root, 'src/refund.js', (FILES['src/refund.js'] as string).replace('LIMIT = 30', 'LIMIT = 45'));
    expect(await sync(root)).toContain('input-changed');
    expect((await generated(root))['rules.md']).toContain('45');
  });

  it('reads them again when the endpoints they start from change', async () => {
    const root = await repo();
    await sync(root);
    await sync(root);
    await write(root, 'src/app.js', (FILES['src/app.js'] as string).replace("'/refund'", "'/refunds'"));
    expect(await sync(root)).not.toContain('reused');
    expect((await generated(root))['rules.md']).toContain('POST /refunds');
  });
});
