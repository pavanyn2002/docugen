import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { withGapContext } from '../src/extract/gap-context.js';
import type { ExtractResult, Gap } from '../src/types/core.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function context(text: string, gap: Partial<Gap>, extra: Partial<ExtractResult> = {}): Promise<Gap> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-gap-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'a.py'), text);
  const base = { extractor: 'endpoints', applicable: true, detected: [], entries: [], skips: [], durationMs: 0, ...extra };
  const result = await withGapContext(root, { ...base, gaps: [{ extractor: base.extractor, kind: 'drf-action-unresolved', message: 'm', source: { file: 'a.py', line: 2 }, ...gap }] } as unknown as ExtractResult);
  return result.gaps[0] as Gap;
}

it('adds the framework, the line and the entries declared there', async () => {
  const entries = [{ method: 'GET', path: '/b', source: { file: 'a.py', line: 2 } }, { method: 'GET', path: '/c', source: { file: 'a.py', line: 3 } }];
  expect(await context('x\n  @action(  url_path=PATH)\ny\n', {}, { entries: entries as unknown as ExtractResult['entries'] }))
    .toMatchObject({ framework: 'django-rest-framework', expression: '@action( url_path=PATH)', affects: ['GET /b'], certainty: 'low' });
});

it('keeps what the reader said, and invents nothing', async () => {
  expect(await context('x\ny\n', { framework: 'own', expression: 'E', affects: ['z'], certainty: 'high' })).toMatchObject({ framework: 'own', expression: 'E', affects: ['z'], certainty: 'high' });
  expect(await context('x\n', { kind: 'something-new', source: { file: 'gone.py', line: 9 } })).toEqual({ extractor: 'endpoints', kind: 'something-new', message: 'm', source: { file: 'gone.py', line: 9 } });
});

it('repeats no secret from the line, and no line of configuration', async () => {
  const line = 'x\nregister("postgres://admin:hunter2secret@db.example.com/app", key="ghp_abcdefghijklmnopqrstuvwxyz0123456789")\n';
  const { expression } = await context(line, {});
  expect(expression).toMatch(/^register\(/);
  expect(expression).not.toMatch(/hunter2|ghp_abc/);
  expect((await context(line, {}, { extractor: 'config' })).expression).toBeUndefined();
});
