import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractVercelEndpoints } from '../src/extract/endpoints/vercel.js';
import { endpointsExtractor } from '../src/extract/endpoints/index.js';
import { loadConfig } from '../src/config/load.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];
const logger = createLogger({ level: 'silent' });
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-vercel-'));
  created.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  return root;
}

const handler = 'export default function handler(req, res) { res.end(); }\n';
const paths = async (root: string, workspaces: readonly string[] = []) =>
  (await extractVercelEndpoints({ root, exclude: [], workspaces })).entries.map((entry) => entry.path).sort();

describe('Vercel function detection', () => {
  it('does not read an api/ workspace package as Vercel functions (directus)', async () => {
    const root = await repo({
      'package.json': JSON.stringify({ private: true }),
      'pnpm-workspace.yaml': 'packages:\n  - api\n',
      'api/package.json': JSON.stringify({ name: '@directus/api', dependencies: { express: '4' } }),
      'api/src/app.ts': `import express from 'express';\nexport default async function createApp() { return express(); }\n`,
      'api/src/cli/index.ts': 'export default function run() {}\n',
    });
    const result = await extractVercelEndpoints({ root, exclude: [], workspaces: ['api'] });
    expect(result).toMatchObject({ found: false, entries: [] });
    expect(result.gaps).toEqual([]);

    const config = await loadConfig({ root });
    const extracted = await endpointsExtractor.run({ root, config, logger });
    expect(extracted.detected).not.toContain('vercel');
    expect(extracted.entries.filter((entry) => entry.method === 'ALL')).toEqual([]);
  });

  it('does not treat a workspace api/ package as functions even when the repo deploys to Vercel', async () => {
    const root = await repo({
      'vercel.json': '{}',
      'api/package.json': '{}',
      'api/server.ts': handler,
    });
    expect(await paths(root)).toEqual([]);
  });

  it('reports, but does not document, function-shaped files with no Vercel evidence', async () => {
    const root = await repo({ 'package.json': '{}', 'api/health.ts': handler });
    const result = await extractVercelEndpoints({ root, exclude: [], workspaces: [] });
    expect(result.entries).toEqual([]);
    expect(result.gaps).toMatchObject([{ kind: 'vercel-functions-unconfirmed', source: { file: 'api/health.ts' } }]);
  });

  it.each([
    ['vercel.json', { 'vercel.json': '{}' }],
    ['a .vercel link', { '.vercel/project.json': '{}' }],
    ['a vercel dependency', { 'package.json': JSON.stringify({ devDependencies: { vercel: '32' } }) }],
    ['an @vercel/* dependency', { 'package.json': JSON.stringify({ dependencies: { '@vercel/node': '3' } }) }],
  ])('documents api/ functions given %s', async (_label, evidence) => {
    const root = await repo({ ...evidence, 'api/users/[id].ts': handler });
    expect(await paths(root)).toEqual(['/api/users/:id']);
  });

  it('accepts a handler that imports @vercel/node as evidence for its directory', async () => {
    const root = await repo({
      'api/health.ts': `import type { VercelRequest, VercelResponse } from '@vercel/node';\n${handler}`,
      'api/ping.ts': handler,
    });
    expect(await paths(root)).toEqual(['/api/health', '/api/ping']);
  });

  it('takes evidence from the workspace that owns the api/ directory', async () => {
    const root = await repo({
      'package.json': JSON.stringify({ private: true, workspaces: ['web', 'server'] }),
      'web/package.json': JSON.stringify({ dependencies: { '@vercel/analytics': '1' } }),
      'web/api/hello.ts': handler,
      'server/package.json': '{}',
      'server/api/hello.ts': handler,
    });
    const result = await extractVercelEndpoints({ root, exclude: [], workspaces: ['web', 'server'] });
    expect(result.entries.map((entry) => entry.source.file)).toEqual(['web/api/hello.ts']);
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual(['vercel-functions-unconfirmed', 'vercel-method-undetermined']);
  });
});
