import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fastGlob from 'fast-glob';
import { DEFAULT_TEXT_BUDGET, RepoFiles, activeRepoFiles, defaultTextBudget, readRepoText, withRepoFiles } from '../src/util/repo-files.js';
import { createGlobEmulator } from '../src/util/glob-emulator.js';
import fg from '../src/util/glob.js';
import { ALWAYS_EXCLUDE } from '../src/config/schema.js';

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-repo-files-')));
  created.push(dir);
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const TREE: Record<string, string> = {
  'package.json': '{}',
  'config/routes.rb': 'routes',
  'config/sidekiq.yml': 'x',
  'app/controllers/users_controller.rb': 'class UsersController; end',
  'app/models/user.rb': 'class User; end',
  'spec/user_spec.rb': 'spec',
  'src/index.ts': 'export {}',
  'src/api/[id].ts': 'export {}',
  'src/api/(group)/page.tsx': 'export {}',
  'src/util.js': '',
  'src/legacy.mjs': '',
  '.github/workflows/ci.yml': 'on: push',
  '.env.example': 'A=1',
  '.hidden/node_modules/pkg/index.js': '',
  'node_modules/pkg/index.js': '',
  'vendor/lib/a.rb': '',
  'packages/web/tsconfig.json': '{}',
  'packages/web/src/App.TSX': '',
  'docs/generated/api.md': '',
};

const EXCLUDE = [...ALWAYS_EXCLUDE, 'docs/generated/**'];

/** Patterns and options shaped like the readers' own calls. */
const CASES: readonly (readonly [string | string[], Record<string, unknown>])[] = [
  ['**/*.rb', {}],
  [['**/*.rb', '**/config.ru'], { ignore: ['**/spec/**', '**/vendor/**'], dot: false }],
  ['**/*.{ts,tsx,js,jsx,mjs,cjs}', {}],
  ['**/*.{ts,tsx}', { caseSensitiveMatch: false }],
  [['config/sidekiq.yml', 'config/schedule.yml', '**/config/sidekiq.yml'], {}],
  [['config/routes.rb', '**/SpringBootApplication.java', 'package.json'], {}],
  ['**/*', { dot: true }],
  ['**/*', {}],
  ['.github/**/*.yml', {}],
  ['**/.env.*', { dot: true }],
  ['src/**/*.ts', { absolute: true }],
  ['src/api/**', {}],
  [['**/tsconfig.json', '**/package.json'], { onlyFiles: true }],
  ['**/*.js', { dot: true, ignore: ['**/pkg/**'] }],
];

describe('glob emulation', () => {
  it('returns exactly what fast-glob returns for qualifying calls', async () => {
    const root = await makeRepo(TREE);
    const universe = (await fastGlob('**/*', { cwd: root, ignore: EXCLUDE, dot: true, onlyFiles: true })).sort();
    const emulator = createGlobEmulator({ root, exclude: EXCLUDE, files: universe });
    expect(emulator).toBeDefined();
    for (const [source, extra] of CASES) {
      const options = { cwd: root, ...extra, ignore: [...EXCLUDE, ...((extra['ignore'] as string[] | undefined) ?? [])] };
      const plan = emulator?.plan(source, options);
      expect(plan, JSON.stringify(source)).toBeDefined();
      const staticResult = plan!.staticPatterns.length === 0 ? [] : await fastGlob([...plan!.staticPatterns], options);
      const emulated = plan!.run(staticResult);
      const actual = await fastGlob(source, options);
      expect([...emulated].sort(), JSON.stringify([source, extra])).toEqual([...actual].sort());
      expect(new Set(emulated).size).toBe(emulated.length);
    }
  });

  it('declines calls it cannot prove are inside the walked tree', async () => {
    const root = await makeRepo(TREE);
    const universe = (await fastGlob('**/*', { cwd: root, ignore: EXCLUDE, dot: true, onlyFiles: true })).sort();
    const emulator = createGlobEmulator({ root, exclude: EXCLUDE, files: universe })!;
    expect(emulator.plan('**/*.ts', { cwd: path.join(root, 'src'), ignore: EXCLUDE })).toBeUndefined();
    expect(emulator.plan('**/*.ts', { cwd: root, ignore: ['**/node_modules/**'] })).toBeUndefined();
    expect(emulator.plan('**/*.ts', { cwd: root, ignore: EXCLUDE, deep: 2 })).toBeUndefined();
    expect(emulator.plan('**/*.ts', { cwd: root, ignore: EXCLUDE, followSymbolicLinks: false })).toBeUndefined();
    expect(emulator.plan('**/*.ts', { cwd: root, ignore: EXCLUDE, objectMode: true })).toBeUndefined();
    expect(emulator.plan('../**/*.ts', { cwd: root, ignore: EXCLUDE })).toBeUndefined();
    expect(emulator.plan('src\\*.ts', { cwd: root, ignore: EXCLUDE })).toBeUndefined();
  });
});

describe('reader imports', () => {
  it('route every extractor and detector glob through the shared facade', async () => {
    // A reader that imports fast-glob directly walks the tree again on every
    // run and its walk is invisible to the extract cache's glob records.
    const src = path.resolve(__dirname, '..', 'src');
    const offenders: string[] = [];
    for (const dir of ['extract', 'detect']) {
      for (const file of await fs.readdir(path.join(src, dir), { recursive: true })) {
        if (!file.endsWith('.ts')) continue;
        const text = await fs.readFile(path.join(src, dir, file), 'utf8');
        if (/from 'fast-glob'/.test(text)) offenders.push(`${dir}/${file}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('RepoFiles', () => {
  it('answers globs inside a run exactly as fast-glob, and plain fast-glob outside one', async () => {
    const root = await makeRepo(TREE);
    const files = new RepoFiles({ root, exclude: EXCLUDE });
    await files.prepare();
    expect(files.universe()).toContain('src/index.ts');
    expect(files.universe()).not.toContain('node_modules/pkg/index.js');
    const options = { cwd: root, ignore: [...EXCLUDE, '**/spec/**'] };
    const inside = await withRepoFiles(files, async () => {
      expect(activeRepoFiles()).toBe(files);
      const first = await fg('**/*.rb', options);
      const again = await fg('**/*.rb', options);
      const sync = fg.sync('**/*.rb', options);
      expect(again).toEqual(first);
      expect(sync).toEqual(first);
      return first;
    });
    expect(activeRepoFiles()).toBeUndefined();
    expect([...inside].sort()).toEqual((await fg('**/*.rb', options)).sort());
    const stats = files.stats();
    expect(stats.emulatedGlobs).toBe(1);
    expect(stats.memoGlobs).toBe(2);
  });

  it('serves repeated reads from memory and keeps read errors', async () => {
    const root = await makeRepo({ 'a.txt': 'alpha', 'b.txt': 'beta' });
    const files = new RepoFiles({ root, exclude: EXCLUDE });
    await files.prepare();
    await withRepoFiles(files, async () => {
      expect(await readRepoText(path.join(root, 'a.txt'))).toBe('alpha');
      await fs.writeFile(path.join(root, 'a.txt'), 'changed', 'utf8');
      // One snapshot per run: the first read is what every reader sees.
      expect(await readRepoText(path.join(root, 'a.txt'))).toBe('alpha');
      await expect(readRepoText(path.join(root, 'missing.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    });
    expect(files.stats().textHits).toBe(1);
    expect(files.hashOf(path.join(root, 'a.txt'))).toMatch(/^[a-f0-9]{64}$/);
    expect(await readRepoText(path.join(root, 'a.txt'))).toBe('changed');
  });

  it('stops keeping text once the budget is spent', async () => {
    const root = await makeRepo({ 'a.txt': 'aaaa', 'b.txt': 'bbbb' });
    const files = new RepoFiles({ root, exclude: EXCLUDE, textBudget: 5 });
    await files.prepare();
    await withRepoFiles(files, async () => {
      await readRepoText(path.join(root, 'a.txt'));
      await readRepoText(path.join(root, 'b.txt'));
      await readRepoText(path.join(root, 'b.txt'));
    });
    expect(files.stats().keptChars).toBe(4);
    expect(files.stats().textHits).toBe(0);
  });

  it('scales the default text budget down for a small heap', () => {
    const mb = 1024 * 1024;
    expect(defaultTextBudget(4096 * mb)).toBe(DEFAULT_TEXT_BUDGET);
    expect(defaultTextBudget(384 * mb)).toBe(24 * mb);
    expect(defaultTextBudget()).toBeLessThanOrEqual(DEFAULT_TEXT_BUDGET);
  });

  it('decodes text exactly as fs.readFile with utf8 does, byte order mark included', async () => {
    const root = await makeRepo({});
    const file = path.join(root, 'bom.ts');
    await fs.writeFile(file, Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x62]));
    const files = new RepoFiles({ root, exclude: EXCLUDE });
    const text = await withRepoFiles(files, () => readRepoText(file));
    expect(text).toBe(await fs.readFile(file, 'utf8'));
  });
});
