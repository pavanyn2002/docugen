import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Record which paths a piece of code touches through Node's `fs` module.
 *
 * The incremental extract cache (extract/cache/) may only reuse a stored
 * result when nothing the extractor looked at has changed, so it has to know
 * everything the extractor looked at, including files a reader opens on its
 * own, existence probes for files that are absent, and directory listings.
 * Asking every reader to report its reads would be unenforceable: one
 * forgotten `fs.readFileSync` and the cache silently serves stale output.
 *
 * Instead, while a trace is active, the read-side `fs` functions are replaced
 * by wrappers that note the path and call the original with the same `this`
 * and arguments, returning its result untouched. They never change what a
 * call does. The originals are put back as soon as the last active trace
 * ends; `syncBuiltinESMExports` keeps `import { readFile } from 'node:fs'`
 * bindings in step both ways.
 *
 * What cannot be traced is reported, never ignored: `fs.glob` and watchers
 * mark the trace incomplete and the cache then does not store the result.
 * fast-glob reads directories through function references it captured when
 * it loaded (its default fs adapter), so a walk is not seen by the `fs`
 * wrappers. The run's file view (util/repo-files.ts) records its own globs for
 * the cache and passes {@link untracedGlobFs} to fast-glob; any other
 * fast-glob walk during a trace, such as a reader importing `fast-glob`
 * directly instead of util/glob.js, reaches the adapter and marks the trace
 * incomplete.
 */

/** How a recorded path must be re-checked. */
export type AccessKind = 'content' | 'stat' | 'exists' | 'dir';

export interface FsTrace {
  /** Absolute paths by the strongest kind of access seen (content > dir > stat > exists). */
  readonly accesses: ReadonlyMap<string, AccessKind>;
  /**
   * Each path's {@link statSignature} when the traced code first touched it.
   * The cache compares it with the path's state when the result is stored: a
   * path that changed or vanished in between means the result may describe a
   * state the stored fingerprint does not, so it is not stored.
   */
  readonly seen: ReadonlyMap<string, string>;
  /** Calls whose inputs cannot be re-checked; non-empty means the trace is incomplete. */
  readonly untraceable: readonly string[];
}

interface Recorder {
  readonly accesses: Map<string, AccessKind>;
  readonly seen: Map<string, string>;
  readonly untraceable: string[];
}

const RANK: Readonly<Record<AccessKind, number>> = { exists: 0, stat: 1, dir: 2, content: 3 };

const recorders = new Set<Recorder>();

/** fast-glob's default fs adapter, which it copies into the settings of every call made without an `fs` option. */
function loadFastGlobAdapter(): Record<string, unknown> | undefined {
  try {
    const settings = createRequire(import.meta.url)('fast-glob/out/settings.js') as { DEFAULT_FILE_SYSTEM_ADAPTER?: unknown };
    const adapter = settings.DEFAULT_FILE_SYSTEM_ADAPTER;
    return typeof adapter === 'object' && adapter !== null ? (adapter as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const fastGlobAdapter = loadFastGlobAdapter();
const FAST_GLOB_FS_CALLS: readonly string[] = ['lstat', 'lstatSync', 'stat', 'statSync', 'readdir', 'readdirSync'];

/**
 * fast-glob's own fs functions, captured before any trace. Passed as the `fs`
 * option by the run's file view, whose walks are recorded by the cache as glob
 * calls, so they do not count as untraceable. Undefined when fast-glob's
 * adapter cannot be found; then no walk is reported either way, as before.
 */
export const untracedGlobFs: Readonly<Record<string, unknown>> | undefined =
  fastGlobAdapter === undefined ? undefined : Object.freeze({ ...fastGlobAdapter });
let restore: (() => void) | undefined;

function toAbsolute(target: unknown): string | undefined {
  if (typeof target === 'string') return path.resolve(target);
  if (target instanceof URL) return target.protocol === 'file:' ? path.resolve(fileURLToPath(target)) : undefined;
  if (Buffer.isBuffer(target)) return path.resolve(target.toString('utf8'));
  // A file descriptor or FileHandle: its path was recorded when it was opened.
  return undefined;
}

// Captured before any trace wraps `fs`, so taking a signature is never itself recorded.
const rawStatSync = fs.statSync.bind(fs);

/**
 * A path's type, size and modification time, or `-` when it does not exist:
 * cheap (one stat) and enough to tell that a path changed between two moments
 * of one run. Not a content fingerprint.
 */
export function statSignature(absolute: string): string {
  try {
    const stats = rawStatSync(absolute);
    const type = stats.isFile() ? 'f' : stats.isDirectory() ? 'd' : 'o';
    return `${type}:${stats.size}:${stats.mtimeMs}`;
  } catch {
    return '-';
  }
}

/** Note an access in every active trace. Exported for the run's file view, whose cached reads bypass `fs`. */
export function recordAccess(target: string, kind: AccessKind): void {
  if (recorders.size === 0) return;
  const absolute = path.resolve(target);
  let signature: string | undefined;
  for (const recorder of recorders) {
    const previous = recorder.accesses.get(absolute);
    if (previous === undefined || RANK[kind] > RANK[previous]) recorder.accesses.set(absolute, kind);
    if (!recorder.seen.has(absolute)) {
      signature ??= statSignature(absolute);
      recorder.seen.set(absolute, signature);
    }
  }
}

function recordUntraceable(name: string): void {
  for (const recorder of recorders) {
    if (!recorder.untraceable.includes(name)) recorder.untraceable.push(name);
  }
}

type AnyFunction = (this: unknown, ...args: unknown[]) => unknown;

function wrap(target: object, name: string, onCall: (args: readonly unknown[]) => void): (() => void) | undefined {
  const holder = target as Record<string, unknown>;
  const original = holder[name];
  if (typeof original !== 'function') return undefined;
  const call = original as AnyFunction;
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    onCall(args);
    return call.apply(this, args);
  };
  // Keep properties such as `realpathSync.native` and `util.promisify.custom`.
  for (const key of Reflect.ownKeys(original)) {
    if (key === 'length' || key === 'name' || key === 'prototype') continue;
    const descriptor = Object.getOwnPropertyDescriptor(original, key);
    if (descriptor !== undefined) Object.defineProperty(wrapped, key, descriptor);
  }
  holder[name] = wrapped;
  return () => {
    holder[name] = original;
  };
}

const PATH_CALLS: readonly (readonly [AccessKind, readonly string[], readonly string[]])[] = [
  ['content', ['readFile', 'readFileSync', 'open', 'openSync', 'createReadStream'], ['readFile', 'open']],
  ['stat', ['stat', 'statSync', 'lstat', 'lstatSync', 'realpath', 'realpathSync', 'readlink', 'readlinkSync'], ['stat', 'lstat', 'realpath', 'readlink']],
  ['exists', ['exists', 'existsSync', 'access', 'accessSync'], ['access']],
  ['dir', ['readdir', 'readdirSync', 'opendir', 'opendirSync'], ['readdir', 'opendir']],
];

const UNTRACEABLE_CALLS: readonly string[] = ['glob', 'globSync', 'watch', 'watchFile'];

function install(): () => void {
  const undo: (() => void)[] = [];
  const add = (result: (() => void) | undefined): void => {
    if (result !== undefined) undo.push(result);
  };
  for (const [kind, syncAndCallback, promises] of PATH_CALLS) {
    const onCall = (args: readonly unknown[]): void => {
      const absolute = toAbsolute(args[0]);
      if (absolute !== undefined) recordAccess(absolute, kind);
    };
    for (const name of syncAndCallback) add(wrap(fs, name, onCall));
    for (const name of promises) add(wrap(fs.promises, name, onCall));
  }
  const nativeRealpath = (fs.realpathSync as unknown as { native?: unknown }).native;
  if (typeof nativeRealpath === 'function') {
    add(wrap(fs.realpathSync, 'native', (args) => {
      const absolute = toAbsolute(args[0]);
      if (absolute !== undefined) recordAccess(absolute, 'stat');
    }));
  }
  for (const name of UNTRACEABLE_CALLS) add(wrap(fs, name, () => recordUntraceable(`fs.${name}`)));
  add(wrap(fs.promises, 'glob', () => recordUntraceable('fs.promises.glob')));
  add(wrap(fs.promises, 'watch', () => recordUntraceable('fs.promises.watch')));
  if (fastGlobAdapter !== undefined) {
    for (const name of FAST_GLOB_FS_CALLS) {
      add(wrap(fastGlobAdapter, name, () => recordUntraceable('a fast-glob walk outside util/glob.js')));
    }
  }
  syncBuiltinESMExports();
  return () => {
    for (const step of undo.reverse()) step();
    syncBuiltinESMExports();
  };
}

/**
 * Run `work` and return what it touched. Traces may overlap (concurrent runs
 * in one process): each records every access made while it is active, which
 * can only over-report, and over-reporting only makes the cache miss more.
 */
export async function traceFs<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly trace: FsTrace }> {
  const recorder: Recorder = { accesses: new Map(), seen: new Map(), untraceable: [] };
  if (recorders.size === 0) restore = install();
  recorders.add(recorder);
  try {
    const value = await work();
    return { value, trace: { accesses: recorder.accesses, seen: recorder.seen, untraceable: recorder.untraceable } };
  } finally {
    recorders.delete(recorder);
    if (recorders.size === 0) {
      restore?.();
      restore = undefined;
    }
  }
}
