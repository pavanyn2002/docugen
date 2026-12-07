import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fastGlob from 'fast-glob';
import { ExtractCache, EXTRACT_CACHE_DIR, buildFingerprint } from '../src/extract/cache/index.js';
import { decodeFaithfully, encodeFaithfully } from '../src/extract/cache/encode.js';
import { RepoFiles, readRepoText, withRepoFiles } from '../src/util/repo-files.js';
import { traceFs } from '../src/util/fs-trace.js';
import fg from '../src/util/glob.js';
import { ALWAYS_EXCLUDE } from '../src/config/schema.js';
import type { ResolvedConfig } from '../src/config/schema.js';
import type { ExtractResult } from '../src/types/core.js';
import { runSyncCommand } from '../src/commands/sync.js';
import { CACHE_GITIGNORE } from '../src/graph/store.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];
const EXCLUDE = [...ALWAYS_EXCLUDE];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-extract-cache-')));
  created.push(dir);
  for (const [name, contents] of Object.entries(files)) await write(dir, name, contents);
  return dir;
}

/** Write a file with an mtime safely outside the cache's racy window. */
async function write(root: string, name: string, contents: string, ageSeconds = 60): Promise<void> {
  const target = path.join(root, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents, 'utf8');
  const when = new Date(Date.now() - ageSeconds * 1000);
  await fs.utimes(target, when, when);
}

function configFor(root: string, extra: Record<string, unknown> = {}): ResolvedConfig {
  return { root, effectiveExclude: EXCLUDE, outDir: 'docs/generated', ...extra } as unknown as ResolvedConfig;
}

/** A stand-in extractor: globs, reads through the shared view and through fs, and probes a path. */
function readerFor(root: string): () => Promise<ExtractResult> {
  return async () => {
    const files = (await fg('**/*.txt', { cwd: root, ignore: [...EXCLUDE] })).sort();
    const texts = await Promise.all(files.map((file) => readRepoText(path.join(root, file))));
    const settings = existsSync(path.join(root, 'settings.ini')) ? readFileSync(path.join(root, 'settings.ini'), 'utf8') : null;
    const vendored = existsSync(path.join(root, 'node_modules', 'flag'));
    const source = { file: files[0] ?? '', line: 1 };
    return {
      extractor: 'endpoints',
      applicable: true,
      detected: ['fake'],
      entries: texts.map((text, index) => ({ id: `e${index}`, text, settings, vendored, source, note: undefined })),
      gaps: [],
      skips: [],
      durationMs: 1,
    } as unknown as ExtractResult;
  };
}

interface Outcome {
  readonly hit: boolean;
  readonly reason?: string;
  readonly stored?: string;
  readonly result: ExtractResult;
}

async function runOnce(root: string, options: { config?: ResolvedConfig; build?: string; readOnly?: boolean } = {}): Promise<Outcome> {
  const config = options.config ?? configFor(root);
  const files = new RepoFiles({ root, exclude: config.effectiveExclude });
  await files.prepare();
  return withRepoFiles(files, async () => {
    const cache = new ExtractCache({
      config,
      workspaces: [],
      files,
      runStartedAt: Date.now(),
      build: options.build ?? 'build-1',
      ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    });
    const lookup = await cache.lookup('endpoints');
    if (lookup.hit) return { hit: true, result: lookup.result };
    const computed = await cache.compute('endpoints', readerFor(root));
    return { hit: false, reason: lookup.reason, stored: computed.stored, result: computed.result };
  });
}

async function uncached(root: string): Promise<ExtractResult> {
  const files = new RepoFiles({ root, exclude: EXCLUDE });
  await files.prepare();
  return withRepoFiles(files, readerFor(root));
}

describe('faithful encoding', () => {
  it('round-trips undefined properties and shared objects with their sharing', () => {
    const shared = { file: 'a.ts', line: 3 };
    const value = { list: [shared, shared, { x: undefined, y: [1, undefined, 'z'] }], other: shared, empty: {} };
    const text = encodeFaithfully(value);
    expect(text).toBeDefined();
    const back = decodeFaithfully(text!) as typeof value;
    expect(back).toEqual(value);
    expect('x' in (back.list[2] as object)).toBe(true);
    expect(back.list[0]).toBe(back.list[1]);
    expect(back.other).toBe(back.list[0]);
  });

  it('refuses values JSON would alter', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    for (const value of [new Map(), new Set([1]), new Date(0), -0, Number.NaN, Infinity, cyclic, [1, , 3], { a: 1n }, '\u0000docgen:undefined', class {}]) {
      expect(encodeFaithfully({ value }), String(value)).toBeUndefined();
    }
  });
});

describe('extract cache', () => {
  it('stores on a cold run and reuses on a warm run with an identical result', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha', 'b.txt': 'beta' });
    const cold = await runOnce(root);
    expect(cold.hit).toBe(false);
    expect(cold.reason).toBe('absent');
    expect(cold.stored).toMatch(/^stored/);
    expect(existsSync(path.join(root, EXTRACT_CACHE_DIR, 'endpoints.json'))).toBe(true);
    expect(readFileSync(path.join(root, '.docgen', 'cache', '.gitignore'), 'utf8')).toBe(CACHE_GITIGNORE);

    const warm = await runOnce(root);
    expect(warm.hit).toBe(true);
    expect(warm.result).toEqual(cold.result);
    expect(encodeFaithfully(warm.result)).toBe(encodeFaithfully(cold.result));
  });

  it('misses when a read file changes, and the recomputed result matches an uncached run', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha', 'b.txt': 'beta' });
    await runOnce(root);
    await write(root, 'b.txt', 'BETA', 30);
    const touched = await runOnce(root);
    expect(touched).toMatchObject({ hit: false, reason: 'input-changed' });
    expect(touched.result).toEqual(await uncached(root));
    expect((await runOnce(root)).hit).toBe(true);
  });

  it('confirms by content when only the mtime changed', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    await runOnce(root);
    const when = new Date(Date.now() - 20_000);
    await fs.utimes(path.join(root, 'a.txt'), when, when);
    expect((await runOnce(root)).hit).toBe(true);
  });

  it('misses when a file is added or deleted', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha', 'b.txt': 'beta' });
    await runOnce(root);
    await write(root, 'c.txt', 'gamma');
    const added = await runOnce(root);
    expect(added).toMatchObject({ hit: false, reason: 'files-added-or-removed' });
    expect(added.result.entries).toHaveLength(3);
    await fs.rm(path.join(root, 'a.txt'));
    const deleted = await runOnce(root);
    expect(deleted).toMatchObject({ hit: false, reason: 'files-added-or-removed' });
    expect(deleted.result).toEqual(await uncached(root));
  });

  it('misses when a probed absent file appears, even outside the globbed set', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    await runOnce(root);
    expect((await runOnce(root)).hit).toBe(true);
    await write(root, 'settings.ini', 'mode=1');
    const probed = await runOnce(root);
    expect(probed.hit).toBe(false);
    expect(probed.result.entries[0]).toMatchObject({ settings: 'mode=1' });
  });

  it('misses when a probed path in an excluded directory appears (outside the walked tree)', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    await runOnce(root);
    await write(root, 'node_modules/flag', '1');
    const probed = await runOnce(root);
    expect(probed).toMatchObject({ hit: false, reason: 'input-changed' });
    expect(probed.result.entries[0]).toMatchObject({ vendored: true });
  });

  it('misses when the configuration, the docgen build or the grammars change', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    await runOnce(root);
    expect(await runOnce(root, { config: configFor(root, { outDir: 'docs/other' }) })).toMatchObject({ hit: false, reason: 'key' });
    expect(await runOnce(root, { build: 'build-2' })).toMatchObject({ hit: false, reason: 'key' });

    const grammars = await makeRepo({ 'MANIFEST.json': '{"grammars":[]}', 'go.wasm': 'x' });
    const before = buildFingerprint('2.0.0', [grammars], path.join(grammars, 'MANIFEST.json'));
    expect(buildFingerprint('2.0.1', [grammars], path.join(grammars, 'MANIFEST.json'))).not.toBe(before);
    await write(grammars, 'go.wasm', 'xy', 10);
    expect(buildFingerprint('2.0.0', [grammars], path.join(grammars, 'MANIFEST.json'))).not.toBe(before);
  });

  it('recomputes on an unreadable entry and never writes in read-only mode', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    const readOnly = await runOnce(root, { readOnly: true });
    expect(readOnly.stored).toBe('not stored: read-only run');
    expect(existsSync(path.join(root, EXTRACT_CACHE_DIR))).toBe(false);
    await runOnce(root);
    await fs.writeFile(path.join(root, EXTRACT_CACHE_DIR, 'endpoints.json'), '{not json', 'utf8');
    expect(await runOnce(root)).toMatchObject({ hit: false, reason: 'unreadable' });
    expect((await runOnce(root)).hit).toBe(true);
  });

  it('does not store a result whose inputs changed moments before the run', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    await write(root, 'a.txt', 'fresh', 0);
    const fresh = await runOnce(root);
    expect(fresh.stored).toMatch(/changed during the run/);
    expect((await runOnce(root)).hit).toBe(false);
  });
});

describe('fs tracing', () => {
  it('records reads, probes and listings, and restores fs afterwards', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha', 'dir/b.txt': 'beta' });
    const original = (await import('node:fs')).readFileSync;
    const { trace } = await traceFs(async () => {
      readFileSync(path.join(root, 'a.txt'));
      existsSync(path.join(root, 'missing'));
      await fs.readdir(path.join(root, 'dir'));
      await fs.stat(path.join(root, 'dir', 'b.txt'));
    });
    expect(trace.accesses.get(path.join(root, 'a.txt'))).toBe('content');
    expect(trace.accesses.get(path.join(root, 'missing'))).toBe('exists');
    expect(trace.accesses.get(path.join(root, 'dir'))).toBe('dir');
    expect(trace.accesses.get(path.join(root, 'dir', 'b.txt'))).toBe('stat');
    expect(trace.untraceable).toEqual([]);
    expect((await import('node:fs')).readFileSync).toBe(original);
  });

  it('marks a fast-glob walk outside the shared facade as untraceable, and the facade walk as traced', async () => {
    const root = await makeRepo({ 'src/a.ts': '', 'src/b.ts': '' });
    const direct = await traceFs(() => fastGlob('**/*.ts', { cwd: path.join(root, 'src') }));
    expect([...direct.value].sort()).toEqual(['a.ts', 'b.ts']);
    expect(direct.trace.untraceable).toEqual(['a fast-glob walk outside util/glob.js']);

    const files = new RepoFiles({ root, exclude: EXCLUDE });
    await files.prepare();
    const viaFacade = await withRepoFiles(files, () =>
      // A cwd below the root does not qualify for the shared walk, so this runs fast-glob itself.
      traceFs(() => fg('**/*.ts', { cwd: path.join(root, 'src'), ignore: EXCLUDE })),
    );
    expect([...viaFacade.value].sort()).toEqual(['a.ts', 'b.ts']);
    expect(viaFacade.trace.untraceable).toEqual([]);
    expect(files.stats().emulatedGlobs).toBe(0);
  });
});

describe('sync with the extract cache', () => {
  it('writes byte-identical files cold, warm and after an edit', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({ name: 'app', dependencies: { express: '^4.0.0' } }),
      'src/app.ts': "import express from 'express';\nconst app = express();\napp.get('/users', (req, res) => res.json([]));\napp.post('/users', (req, res) => res.json({}));\n",
      'prisma/schema.prisma': 'model User {\n  id Int @id\n  email String\n}\n',
    });
    const logger = createLogger({ level: 'error' });
    const snapshot = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      const dir = path.join(root, 'docs', 'generated');
      for (const file of (await fs.readdir(dir, { recursive: true })).sort()) {
        const full = path.join(dir, file);
        if ((await fs.stat(full)).isFile()) out[file] = await fs.readFile(full, 'utf8');
      }
      await fs.rm(dir, { recursive: true, force: true });
      return out;
    };
    await runSyncCommand({ cwd: root, logger, cache: false });
    const plain = await snapshot();
    expect(existsSync(path.join(root, '.docgen'))).toBe(false);
    await runSyncCommand({ cwd: root, logger, cache: true });
    expect(await snapshot()).toEqual(plain);
    expect(existsSync(path.join(root, EXTRACT_CACHE_DIR, 'endpoints.json'))).toBe(true);
    await runSyncCommand({ cwd: root, logger, cache: true });
    expect(await snapshot()).toEqual(plain);

    await write(root, 'src/app.ts', "import express from 'express';\nconst app = express();\napp.get('/orders', (req, res) => res.json([]));\n", 30);
    await runSyncCommand({ cwd: root, logger, cache: false });
    const editedPlain = await snapshot();
    await runSyncCommand({ cwd: root, logger, cache: true });
    expect(await snapshot()).toEqual(editedPlain);
    expect(editedPlain).not.toEqual(plain);
  });
});

describe('extract cache: inputs that change during a run', () => {
  /** Two extractors in one run; `between` runs after the first stored its entry. */
  async function twoExtractors(root: string, read: () => string, between?: () => void): Promise<Record<string, string>> {
    const files = new RepoFiles({ root, exclude: EXCLUDE });
    await files.prepare();
    return withRepoFiles(files, async () => {
      const cache = new ExtractCache({ config: configFor(root), workspaces: [], files, runStartedAt: Date.now(), build: 'build-1' });
      const out: Record<string, string> = {};
      for (const id of ['routes', 'deps'] as const) {
        const lookup = await cache.lookup(id);
        const text = (result: ExtractResult): string => String((result.entries[0] as unknown as { text: string }).text);
        if (lookup.hit) {
          out[id] = `hit ${text(lookup.result)}`;
          continue;
        }
        const computed = await cache.compute(id, async () => ({
          extractor: id, applicable: true, detected: [], entries: [{ text: read() }], gaps: [], skips: [], durationMs: 0,
        }) as unknown as ExtractResult);
        out[id] = `miss ${text(computed.result)} [${computed.stored}]`;
        if (id === 'routes') between?.();
      }
      return out;
    });
  }

  it('does not store a later extractor against the fingerprint an earlier one recorded', async () => {
    const root = await makeRepo({ 'package.json': '{"a":"1"}' });
    const file = path.join(root, 'package.json');
    const first = await twoExtractors(root, () => readFileSync(file, 'utf8'), () => {
      writeFileSync(file, '{"b":"2"}');
    });
    expect(first.deps).toMatch(/^miss \{"b":"2"\} \[not stored/);
    // The edit is reverted to the original bytes; deps must not come back with what it read mid-run.
    await write(root, 'package.json', '{"a":"1"}');
    const second = await twoExtractors(root, () => readFileSync(file, 'utf8'));
    expect(second.deps).not.toContain('"b"');
  });

  it('does not store a result whose input vanished after it was read, outside the walked tree', async () => {
    const root = await makeRepo({ 'node_modules/fw/package.json': '{"version":"1.0.0"}', 'a.txt': 'alpha' });
    const manifest = path.join(root, 'node_modules', 'fw', 'package.json');
    // The first extractor reads the vendored manifest, which is then removed before its result is stored.
    const read = (): string => {
      if (!existsSync(manifest)) return 'absent';
      const text = readFileSync(manifest, 'utf8');
      rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
      return text;
    };
    const first = await twoExtractors(root, read);
    expect(first.routes).toMatch(/^miss \{"version":"1.0.0"\} \[not stored: .* changed during the run\]$/);
    const second = await twoExtractors(root, read);
    expect(second.routes).toMatch(/absent/);
  });

  it('recomputes on an entry whose glob records are malformed instead of failing the run', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha' });
    await runOnce(root);
    const entryFile = path.join(root, EXTRACT_CACHE_DIR, 'endpoints.json');
    const entry = JSON.parse(readFileSync(entryFile, 'utf8')) as { globs: unknown[] };
    entry.globs = [{ source: 5, h: 'x' }];
    await fs.writeFile(entryFile, JSON.stringify(entry), 'utf8');
    expect((await runOnce(root)).hit).toBe(false);
  });
});
