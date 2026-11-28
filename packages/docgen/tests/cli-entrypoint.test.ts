import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isEntrypoint } from '../src/cli.js';

const created: string[] = [];
afterAll(async () => {
  await Promise.all(created.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('CLI entrypoint detection', () => {
  it('runs when invoked through the symlink npm installs as the binary', async () => {
    // npm links node_modules/.bin/docgen -> ../@pavanyn/docugen/dist/cli.js on Linux
    // and macOS. argv[1] is the link; the module loads by its real path. Comparing
    // the two unresolved made `npx @pavanyn/docugen ...` exit 0 having done nothing.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-bin-'));
    created.push(dir);
    const real = path.join(dir, 'pkg', 'dist', 'cli.js');
    await fs.mkdir(path.dirname(real), { recursive: true });
    await fs.writeFile(real, '');
    const bin = path.join(dir, '.bin', 'docgen');
    await fs.mkdir(path.dirname(bin), { recursive: true });
    try {
      await fs.symlink(path.relative(path.dirname(bin), real), bin);
    } catch {
      return; // Symlinks need privileges on some Windows runners; the direct cases below still run.
    }

    expect(isEntrypoint(bin, real)).toBe(true);
  });

  it('runs when invoked directly, and not when imported by something else', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-bin-'));
    created.push(dir);
    const real = path.join(dir, 'cli.js');
    const other = path.join(dir, 'vitest.mjs');
    await fs.writeFile(real, '');
    await fs.writeFile(other, '');

    expect(isEntrypoint(real, real)).toBe(true);
    expect(isEntrypoint(path.join(dir, '.', 'cli.js'), real)).toBe(true);
    expect(isEntrypoint(other, real)).toBe(false);
    expect(isEntrypoint(undefined, real)).toBe(false);
    // A path that does not exist falls back to plain resolution rather than throwing.
    expect(isEntrypoint(path.join(dir, 'missing.js'), real)).toBe(false);
  });
});
