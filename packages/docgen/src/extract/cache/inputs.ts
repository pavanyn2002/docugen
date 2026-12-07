import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AccessKind } from '../../util/fs-trace.js';
import { statSignature } from '../../util/fs-trace.js';
import type { RepoFiles } from '../../util/repo-files.js';
import { compareStrings } from '../../util/sort.js';

/**
 * What an extractor looked at, in a form a later run can re-check cheaply.
 *
 * Paths inside the repository are stored repo-relative (POSIX); paths outside
 * it (a tsconfig `extends` under node_modules, docgen's own grammars) are
 * stored absolute. Only sizes, modification times, kinds and sha256 digests
 * are stored, never file contents.
 */
export type InputRecord =
  /** Content read: size and mtime for the cheap check, sha256 of the bytes to confirm. Size -1: unreadable. */
  | { readonly p: string; readonly k: 'c'; readonly s: number; readonly m: number; readonly h: string | null }
  /** stat / lstat / realpath: what is there (file, directory, other, nothing) and a file's size. */
  | { readonly p: string; readonly k: 's'; readonly t: 'f' | 'd' | 'o' | '-'; readonly s: number }
  /** exists / access. */
  | { readonly p: string; readonly k: 'e'; readonly x: boolean }
  /** readdir / opendir: sha256 of the sorted listing with entry kinds; null when unreadable. */
  | { readonly p: string; readonly k: 'd'; readonly h: string | null };

/**
 * Files modified this close to (or after) the run's start are not trusted:
 * the extractor may have read an earlier version than the one fingerprinted,
 * or a later edit may keep the same mtime on a coarse-grained filesystem.
 * Such an extractor's result is simply not stored.
 */
export const RACY_WINDOW_MS = 3000;

const KIND_CODE: Readonly<Record<AccessKind, InputRecord['k']>> = { content: 'c', stat: 's', exists: 'e', dir: 'd' };

export function storedPath(root: string, absolute: string): string {
  const relative = path.relative(root, absolute);
  if (relative === '') return '.';
  if (relative.startsWith('..') || path.isAbsolute(relative)) return absolute;
  return relative.split(path.sep).join('/');
}

export function absolutePath(root: string, stored: string): string {
  return path.isAbsolute(stored) ? stored : path.join(root, ...stored.split('/'));
}

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function statOrUndefined(absolute: string): fs.Stats | undefined {
  try {
    return fs.statSync(absolute);
  } catch {
    return undefined;
  }
}

function hashBytes(absolute: string): string | null {
  try {
    return sha256(fs.readFileSync(absolute));
  } catch {
    return null;
  }
}

function listing(absolute: string): string | null {
  try {
    const entries = fs.readdirSync(absolute, { withFileTypes: true })
      .map((entry) => `${entry.name}\u0000${entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : 'o'}`)
      .sort(compareStrings);
    return sha256(entries.join('\n'));
  } catch {
    return null;
  }
}

/**
 * Fingerprints computed at most once per path per run, shared by every
 * extractor's store and lookup. `runStartedAt` bounds the racy window.
 */
export class InputFingerprints {
  private readonly current = new Map<string, InputRecord | null>();
  private readonly confirmed = new Map<string, boolean>();

  constructor(
    private readonly root: string,
    private readonly files: RepoFiles,
    private readonly runStartedAt: number,
  ) {}

  /**
   * The record for an access, or null when it cannot be trusted: the path
   * changed too recently, it changed since the extractor first touched it
   * (`seen`, its {@link statSignature} then), or the run read bytes from a
   * file that no longer exists. Records are memoised per path and state, not
   * per path: a file edited between two extractors' stores gets a new record,
   * and the later extractor's own `seen` decides whether it may be stored.
   */
  record(absolute: string, kind: AccessKind, seen?: string): InputRecord | null {
    const now = statSignature(absolute);
    if (seen !== undefined && seen !== now) return null;
    if (kind === 'content' && !now.startsWith('f:') && this.files.hashOf(absolute) !== undefined) return null;
    const key = `${KIND_CODE[kind]}\u0000${absolute}\u0000${now}`;
    const known = this.current.get(key);
    if (known !== undefined) return known;
    const value = this.compute(absolute, kind);
    this.current.set(key, value);
    return value;
  }

  private racy(stats: fs.Stats | undefined): boolean {
    return stats !== undefined && stats.mtimeMs >= this.runStartedAt - RACY_WINDOW_MS;
  }

  private compute(absolute: string, kind: AccessKind): InputRecord | null {
    const p = storedPath(this.root, absolute);
    const stats = statOrUndefined(absolute);
    if (this.racy(stats)) return null;
    switch (kind) {
      case 'content': {
        if (stats === undefined || !stats.isFile()) return { p, k: 'c', s: -1, m: 0, h: null };
        // The hash of the bytes the run actually read, when it read them through the file view.
        const h = this.files.hashOf(absolute) ?? hashBytes(absolute);
        return { p, k: 'c', s: stats.size, m: stats.mtimeMs, h };
      }
      case 'stat':
        return { p, k: 's', t: kindOf(stats), s: stats?.isFile() === true ? stats.size : 0 };
      case 'exists':
        return { p, k: 'e', x: stats !== undefined || fs.existsSync(absolute) };
      case 'dir':
        return { p, k: 'd', h: listing(absolute) };
    }
  }

  /** True when the stored record still describes the path. Memoised per run. */
  matches(stored: InputRecord): boolean {
    const key = JSON.stringify(stored);
    const known = this.confirmed.get(key);
    if (known !== undefined) return known;
    const value = this.check(stored);
    this.confirmed.set(key, value);
    return value;
  }

  private check(stored: InputRecord): boolean {
    const absolute = absolutePath(this.root, stored.p);
    const stats = statOrUndefined(absolute);
    switch (stored.k) {
      case 'c': {
        if (stats === undefined || !stats.isFile()) return stored.s === -1;
        if (stored.s === -1 || stored.h === null) return false;
        // Stored mtimes are older than the racy window of the run that stored them, so an equal
        // size and mtime means the same bytes; anything else is confirmed by content.
        if (stats.size === stored.s && stats.mtimeMs === stored.m) return true;
        return (this.files.hashOf(absolute) ?? hashBytes(absolute)) === stored.h;
      }
      case 's':
        return kindOf(stats) === stored.t && (stored.t !== 'f' || stats?.size === stored.s);
      case 'e':
        return (stats !== undefined || fs.existsSync(absolute)) === stored.x;
      case 'd':
        return listing(absolute) === stored.h;
    }
  }
}

function kindOf(stats: fs.Stats | undefined): 'f' | 'd' | 'o' | '-' {
  if (stats === undefined) return '-';
  if (stats.isFile()) return 'f';
  if (stats.isDirectory()) return 'd';
  return 'o';
}
