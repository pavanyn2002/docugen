import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import fastGlob from 'fast-glob';
import { compareStrings } from './sort.js';
import { recordAccess } from './fs-trace.js';
import { createGlobEmulator, type GlobEmulator, type GlobOptions, type GlobSource } from './glob-emulator.js';

/**
 * One extraction run's shared view of the repository's files.
 *
 * Before this existed, every reader globbed and read the tree on its own: on
 * a large monorepo the same TypeScript file was read by a dozen readers and the
 * whole tree was walked about a hundred times per run, almost all of it spent
 * waiting on the filesystem rather than parsing (see release-notes/perf.md).
 *
 * A run now walks the tree once (`universe`), answers each reader's glob from
 * that list with fast-glob's own matching code, repeats an identical glob from
 * memory, and keeps file text it has already read within a fixed budget.
 * Nothing here changes what a reader sees: a glob returns the files fast-glob
 * would return, and a read returns the text on disk at first read, or the
 * error the read raised. The tree is treated as one snapshot per run.
 *
 * The view lives only for one run (an `AsyncLocalStorage` scope), so a long
 * lived process (the MCP server, tests) never serves a previous run's files.
 */

/** Chars of file text kept per run. Text past the budget is read again on demand. */
export const DEFAULT_TEXT_BUDGET = 192 * 1024 * 1024;
/** Files longer than this are never kept: they are rare and usually generated. */
export const MAX_CACHED_TEXT = 4 * 1024 * 1024;

/** A glob call and its result, as the incremental cache records it. */
export interface GlobCall {
  readonly source: GlobSource;
  readonly options: GlobOptions | undefined;
  /** True when answered from the run's walk, which the walk's fingerprint already covers. */
  readonly bounded: boolean;
  readonly result: readonly string[];
}

export interface RepoFilesOptions {
  /** Absolute repository root. */
  readonly root: string;
  /** The run's effective exclude globs (`config.effectiveExclude`). */
  readonly exclude: readonly string[];
  readonly textBudget?: number;
}

export interface RepoFilesStats {
  readonly reads: number;
  readonly textHits: number;
  readonly globs: number;
  readonly emulatedGlobs: number;
  readonly memoGlobs: number;
  readonly keptChars: number;
}

export class RepoFiles {
  readonly root: string;
  readonly exclude: readonly string[];
  private readonly textBudget: number;
  private readonly texts = new Map<string, string>();
  private readonly pending = new Map<string, Promise<string>>();
  /** sha256 of the bytes each file had when this run first read it. */
  private readonly hashes = new Map<string, string>();
  private readonly globMemo = new Map<string, GlobCall>();
  private readonly globObservers = new Set<(call: GlobCall) => void>();
  private keptChars = 0;
  private counters = { reads: 0, textHits: 0, globs: 0, emulatedGlobs: 0, memoGlobs: 0 };
  private universeFiles: readonly string[] | undefined;
  private universeHash: string | undefined;
  private emulator: GlobEmulator | undefined;

  constructor(options: RepoFilesOptions) {
    this.root = path.resolve(options.root);
    this.exclude = options.exclude;
    this.textBudget = options.textBudget ?? DEFAULT_TEXT_BUDGET;
  }

  /**
   * Walk the tree once. A walk that fails (permissions, a vanished directory)
   * leaves the view without a universe: every glob then runs on fast-glob as
   * before, so a failure here can cost time but never change a result.
   */
  async prepare(): Promise<void> {
    if (this.universeFiles !== undefined) return;
    try {
      const files = await fastGlob('**/*', { cwd: this.root, ignore: [...this.exclude], dot: true, onlyFiles: true });
      this.universeFiles = Object.freeze([...files].sort(compareStrings));
      this.universeHash = createHash('sha256').update(this.universeFiles.join('\n')).digest('hex');
      this.emulator = createGlobEmulator({ root: this.root, exclude: this.exclude, files: this.universeFiles });
    } catch {
      this.universeFiles = undefined;
      this.universeHash = undefined;
      this.emulator = undefined;
    }
  }

  /** Every file in the walked tree (repo-relative POSIX, sorted), or undefined when the walk failed. */
  universe(): readonly string[] | undefined {
    return this.universeFiles;
  }

  /** sha256 of the walked file list: changes when any file is added, deleted or renamed. */
  universeFingerprint(): string | undefined {
    return this.universeHash;
  }

  /** Be told about every glob answered from now on (including repeats served from memory). */
  observeGlobs(observer: (call: GlobCall) => void): () => void {
    this.globObservers.add(observer);
    return () => this.globObservers.delete(observer);
  }

  /** sha256 of a file's bytes as this run read them, when it was read through {@link readText}. */
  hashOf(absolute: string): string | undefined {
    return this.hashes.get(path.resolve(absolute));
  }

  stats(): RepoFilesStats {
    return { ...this.counters, keptChars: this.keptChars };
  }

  /** `fs.readFile(file, 'utf8')`, served from the run's text cache when the file was read before. */
  async readText(file: string): Promise<string> {
    const absolute = path.resolve(file);
    this.counters.reads += 1;
    recordAccess(absolute, 'content');
    const kept = this.texts.get(absolute);
    if (kept !== undefined) {
      this.counters.textHits += 1;
      return kept;
    }
    const inFlight = this.pending.get(absolute);
    if (inFlight !== undefined) {
      this.counters.textHits += 1;
      return inFlight;
    }
    const read = this.readAndHash(absolute);
    this.pending.set(absolute, read);
    try {
      const text = await read;
      this.keep(absolute, text);
      return text;
    } finally {
      this.pending.delete(absolute);
    }
  }

  /** Same decoding as `fs.readFile(file, 'utf8')` (which is `buffer.toString('utf8')`), plus the bytes' hash. */
  private async readAndHash(absolute: string): Promise<string> {
    const bytes = await fs.readFile(absolute);
    if (!this.hashes.has(absolute)) this.hashes.set(absolute, createHash('sha256').update(bytes).digest('hex'));
    return bytes.toString('utf8');
  }

  /**
   * Keep text while the budget lasts, then stop admitting. Readers scan the
   * same file classes one after another, so an LRU would evict every file
   * just before the next reader asks for it; keeping the first files read
   * gives each later scan a hit rate of budget / total instead of zero.
   */
  private keep(absolute: string, text: string): void {
    if (text.length > MAX_CACHED_TEXT) return;
    if (this.keptChars + text.length > this.textBudget) return;
    this.texts.set(absolute, text);
    this.keptChars += text.length;
  }

  /** fast-glob's result for this call: from the walk when the call qualifies, else from fast-glob, once per run. */
  async glob(source: GlobSource, options: GlobOptions | undefined): Promise<string[]> {
    const memo = this.recall(source, options);
    if (memo !== undefined) return memo;
    const plan = this.emulator?.plan(source, options);
    if (plan !== undefined) {
      const staticFiles = plan.staticPatterns.length === 0 ? [] : await fastGlob([...plan.staticPatterns], options);
      return this.remember(source, options, true, plan.run(staticFiles));
    }
    return this.remember(source, options, false, await fastGlob(mutable(source), options));
  }

  globSync(source: GlobSource, options: GlobOptions | undefined): string[] {
    const memo = this.recall(source, options);
    if (memo !== undefined) return memo;
    const plan = this.emulator?.plan(source, options);
    if (plan !== undefined) {
      const staticFiles = plan.staticPatterns.length === 0 ? [] : fastGlob.sync([...plan.staticPatterns], options);
      return this.remember(source, options, true, plan.run(staticFiles));
    }
    return this.remember(source, options, false, fastGlob.sync(mutable(source), options));
  }

  private recall(source: GlobSource, options: GlobOptions | undefined): string[] | undefined {
    this.counters.globs += 1;
    const key = memoKey(source, options);
    const call = key === undefined ? undefined : this.globMemo.get(key);
    if (call === undefined) return undefined;
    this.counters.memoGlobs += 1;
    this.notify(call);
    return [...call.result];
  }

  private remember(source: GlobSource, options: GlobOptions | undefined, bounded: boolean, result: string[]): string[] {
    if (bounded) this.counters.emulatedGlobs += 1;
    const call: GlobCall = { source, options, bounded, result: Object.freeze([...result]) };
    const key = memoKey(source, options);
    if (key !== undefined) this.globMemo.set(key, call);
    this.notify(call);
    return result;
  }

  private notify(call: GlobCall): void {
    for (const observer of this.globObservers) observer(call);
  }
}

/** A stable key for a glob call, or undefined when its options cannot be compared as JSON (a custom `fs`). */
function memoKey(source: GlobSource, options: GlobOptions | undefined): string | undefined {
  if (options?.fs !== undefined) return undefined;
  return JSON.stringify([source, options ?? {}]);
}

function mutable(source: GlobSource): string | string[] {
  return typeof source === 'string' ? source : [...source];
}

const scope = new AsyncLocalStorage<RepoFiles>();

/** Run `work` with `files` as the active view; reads and globs inside it share one walk and one text cache. */
export function withRepoFiles<T>(files: RepoFiles, work: () => Promise<T>): Promise<T> {
  return scope.run(files, work);
}

export function activeRepoFiles(): RepoFiles | undefined {
  return scope.getStore();
}

/**
 * `fs.readFile(file, 'utf8')` for repository sources. Inside a run it shares
 * the run's text cache; outside one it is a plain read. Errors are the read's
 * own (never cached), so callers keep their existing gap handling.
 */
export function readRepoText(file: string): Promise<string> {
  const files = scope.getStore();
  return files === undefined ? fs.readFile(file, 'utf8') : files.readText(file);
}
