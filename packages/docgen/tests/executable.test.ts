import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execGit, findExecutable } from '../src/util/executable.js';
import { resolveGitChanges } from '../src/util/git.js';

// Docugen reads repositories its user may not trust: nothing in one may run.

const windows = process.platform === 'win32';
const native = windows ? '.exe' : '';
let base: string;
let root: string;
let bin: string;

async function program(folder: string, name: string): Promise<string> {
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, name);
  await fs.writeFile(file, '', { mode: 0o755 });
  return file;
}
const usePath = (...entries: string[]): void => { vi.stubEnv('PATH', entries.join(path.delimiter)); };

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-exec-')));
  root = path.join(base, 'repo');
  bin = path.join(base, 'bin');
  await fs.mkdir(root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe('findExecutable', () => {
  it('skips the current folder, relative entries and everything inside the repository', async () => {
    await program(root, `git${native}`);
    await program(path.join(root, 'node_modules', '.bin'), `git${native}`);
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    usePath('', '.', 'node_modules/.bin', root, path.join(root, 'node_modules', '.bin'));
    expect(findExecutable('git', root)).toBeUndefined();
    const real = await program(bin, `git${native}`);
    usePath('.', root, bin);
    expect(findExecutable('git', root)).toBe(real);
    cwd.mockRestore();
  });

  it('skips a folder elsewhere on PATH that links into the repository', async () => {
    await program(path.join(root, 'tools'), `git${native}`);
    await fs.symlink(path.join(root, 'tools'), bin, 'junction');
    usePath(bin);
    expect(findExecutable('git', root)).toBeUndefined();
  });

  it.runIf(windows)('prefers an .exe anywhere on PATH to a .cmd, and ignores a file without extension', async () => {
    await program(bin, 'tool');
    const shim = await program(bin, 'tool.cmd');
    usePath(bin, path.join(base, 'later'));
    expect(findExecutable('tool', root, ['.exe', '.cmd'])).toBe(shim);
    const exe = await program(path.join(base, 'later'), 'tool.exe');
    expect(findExecutable('tool', root, ['.exe', '.cmd'])).toBe(exe);
    expect(findExecutable('tool', root, ['.cmd'])).toBe(shim);
  });

  it.skipIf(windows)('ignores a file that is not executable', async () => {
    await fs.chmod(await program(bin, 'git'), 0o644);
    usePath(bin);
    expect(findExecutable('git', root)).toBeUndefined();
  });
});

describe('execGit', () => {
  it('reports a missing git the way starting it by name would', async () => {
    usePath(bin);
    await expect(execGit(root, ['--version'])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not start the fsmonitor program a repository configures', async () => {
    const marker = path.join(base, 'ran');
    const hook = path.join(base, 'monitor.sh');
    await fs.writeFile(hook, `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' });
    git('init');
    await fs.writeFile(path.join(root, 'a.txt'), 'one\n');
    git('add', '.');
    git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'one');
    git('config', 'core.fsmonitor', hook.replace(/\\/g, '/'));
    await fs.writeFile(path.join(root, 'a.txt'), 'two\n');
    expect((await resolveGitChanges(root)).changes).toEqual([{ status: 'modified', file: 'a.txt' }]);
    await expect(fs.stat(marker)).rejects.toThrow();
    git('status');
    await expect(fs.stat(marker)).resolves.toBeDefined();
  });
});
