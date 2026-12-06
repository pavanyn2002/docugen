import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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
 * (fast-glob reads directories through function references it captured when
 * it loaded, so its walks are invisible here; the cache covers those with
 * the run's file-list fingerprint and its own glob records instead.)
 */

/** How a recorded path must be re-checked. */
export type AccessKind = 'content' | 'stat' | 'exists' | 'dir';

export interface FsTrace {
  /** Absolute paths by the strongest kind of access seen (content > dir > stat > exists). */
  readonly accesses: ReadonlyMap<string, AccessKind>;
  /** Calls whose inputs cannot be re-checked; non-empty means the trace is incomplete. */
  readonly untraceable: readonly string[];
}

interface Recorder {
  readonly accesses: Map<string, AccessKind>;
  readonly untraceable: string[];
}

const RANK: Readonly<Record<AccessKind, number>> = { exists: 0, stat: 1, dir: 2, content: 3 };

const recorders = new Set<Recorder>();
let restore: (() => void) | undefined;

function toAbsolute(target: unknown): string | undefined {
  if (typeof target === 'string') return path.resolve(target);
  if (target instanceof URL) return target.protocol === 'file:' ? path.resolve(fileURLToPath(target)) : undefined;
  if (Buffer.isBuffer(target)) return path.resolve(target.toString('utf8'));
  // A file descriptor or FileHandle: its path was recorded when it was opened.
  return undefined;
}

/** Note an access in every active trace. Exported for the run's file view, whose cached reads bypass `fs`. */
export function recordAccess(target: string, kind: AccessKind): void {
  if (recorders.size === 0) return;
  const absolute = path.resolve(target);
  for (const recorder of recorders) {
    const previous = recorder.accesses.get(absolute);
    if (previous === undefined || RANK[kind] > RANK[previous]) recorder.accesses.set(absolute, kind);
  }
}

function recordUntraceable(name: string): void {
  for (const recorder of recorders) recorder.untraceable.push(name);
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
  const recorder: Recorder = { accesses: new Map(), untraceable: [] };
  if (recorders.size === 0) restore = install();
  recorders.add(recorder);
  try {
    const value = await work();
    return { value, trace: { accesses: recorder.accesses, untraceable: recorder.untraceable } };
  } finally {
    recorders.delete(recorder);
    if (recorders.size === 0) {
      restore?.();
      restore = undefined;
    }
  }
}
