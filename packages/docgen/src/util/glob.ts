import fastGlob from 'fast-glob';
import { activeRepoFiles } from './repo-files.js';
import type { GlobOptions, GlobSource } from './glob-emulator.js';

/**
 * fast-glob, shared across one extraction run.
 *
 * Readers import this instead of `fast-glob`; the call signature and every
 * static helper (`escapePath`, `generateTasks`, ...) are fast-glob's. Inside a
 * run (`withRepoFiles`) a qualifying call is answered from the run's single
 * directory walk instead of walking the tree again; outside a run, or for a
 * call that does not qualify (see glob-emulator.ts), it is plain fast-glob.
 *
 * `DOCGEN_GLOB_VERIFY=1` also runs fast-glob for every emulated call and
 * throws when the two file sets differ. It exists to check the emulation on
 * real repositories; it doubles the glob cost and is never needed otherwise.
 */

const verify = (): boolean => process.env['DOCGEN_GLOB_VERIFY'] === '1';

function assertSame(source: GlobSource, options: GlobOptions | undefined, emulated: readonly string[], actual: readonly string[]): void {
  const a = new Set(emulated);
  const b = new Set(actual);
  const missing = actual.filter((file) => !a.has(file));
  const extra = emulated.filter((file) => !b.has(file));
  if (missing.length === 0 && extra.length === 0 && a.size === emulated.length) return;
  throw new Error(
    `glob emulation differs from fast-glob for ${JSON.stringify(source)} ${JSON.stringify(options ?? {})}: ` +
      `missing ${JSON.stringify(missing.slice(0, 5))}, extra ${JSON.stringify(extra.slice(0, 5))}`,
  );
}

async function glob(source: GlobSource, options?: GlobOptions): Promise<string[]> {
  const files = activeRepoFiles();
  if (files === undefined || options?.objectMode === true || options?.stats === true) {
    return fastGlob(source as string | string[], options);
  }
  const result = await files.glob(source, options);
  if (verify()) assertSame(source, options, result, await fastGlob(source as string | string[], options));
  return result;
}

function globSync(source: GlobSource, options?: GlobOptions): string[] {
  const files = activeRepoFiles();
  if (files === undefined || options?.objectMode === true || options?.stats === true) {
    return fastGlob.sync(source as string | string[], options);
  }
  const result = files.globSync(source, options);
  if (verify()) assertSame(source, options, result, fastGlob.sync(source as string | string[], options));
  return result;
}

const shared = Object.assign(glob, fastGlob, {
  glob,
  async: glob,
  sync: globSync,
  globSync,
}) as unknown as typeof fastGlob;

export default shared;
