import { execFile } from 'node:child_process';
import type { ExecFileOptions } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isInside } from './paths.js';

const execFileAsync = promisify(execFile);

/**
 * Full path of a program on PATH, never one supplied by the repository being read.
 *
 * Docugen runs on code its user may not trust, and starting a program by bare
 * name is not safe there: Windows (`where` and process creation both) looks in
 * the current folder before PATH, so a `git.exe` committed to a repository
 * would run. PATH is therefore searched here: relative entries and entries
 * inside `root` (such as its `node_modules/.bin`) are skipped, and so is a
 * link elsewhere that leads back into it.
 *
 * `extensions` is only used on Windows, in order of preference: a match for the
 * first one anywhere on PATH beats a match for the second.
 */
export function findExecutable(command: string, root: string, extensions: readonly string[] = ['.exe']): string | undefined {
  const roots = [path.resolve(root), realPath(root)];
  const directories = (process.env['PATH'] ?? '')
    .split(path.delimiter)
    .map((entry) => entry.replace(/^"(.*)"$/, '$1'))
    .filter((entry) => path.isAbsolute(entry));
  for (const extension of process.platform === 'win32' ? extensions : ['']) {
    for (const directory of directories) {
      const candidate = path.join(directory, command + extension);
      if (!isRunnable(candidate)) continue;
      if (roots.some((base) => isInside(base, candidate) || isInside(base, realPath(candidate)))) continue;
      return candidate;
    }
  }
  return undefined;
}

/** Run git in `root`. A missing git rejects with `ENOENT`, as starting it by name would. */
export async function execGit(
  root: string,
  args: readonly string[],
  options: Omit<ExecFileOptions, 'cwd' | 'encoding'> = {},
): Promise<{ stdout: string; stderr: string }> {
  const git = findExecutable('git', root);
  if (git === undefined) throw Object.assign(new Error('git was not found on PATH'), { code: 'ENOENT' });
  // `core.fsmonitor` in a repository's own config names a program git would run.
  return execFileAsync(git, ['-c', 'core.fsmonitor=false', ...args], { ...options, cwd: root, windowsHide: true, encoding: 'utf8' });
}

function isRunnable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function realPath(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}
