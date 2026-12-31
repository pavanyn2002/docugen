import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtractResult } from '../../types/core.js';
import type { ResolvedConfig } from '../../config/schema.js';
import type { Workspace } from '../../detect/workspaces.js';
import { ensureDefaultGraphCacheIgnored } from '../../graph/store.js';
import { writeFileAtomically } from '../../util/atomic.js';
import { traceFs, type FsTrace } from '../../util/fs-trace.js';
import type { GlobCall, RepoFiles } from '../../util/repo-files.js';
import { compareStrings } from '../../util/sort.js';
import { ENGINE_VERSION } from '../../util/version.js';
import { decodeFaithfully, encodeFaithfully } from './encode.js';
import { InputFingerprints, type InputRecord } from './inputs.js';

/**
 * The incremental extract cache: reuse an extractor's previous result when
 * nothing it read has changed.
 *
 * An entry (`.docgen/cache/extract/<extractor>.json`) holds the result and
 * what the extractor looked at while computing it:
 *
 * - a key over the docgen version, a fingerprint of docgen's own code and
 *   vendored grammars (so a rebuilt or upgraded docgen never reuses an older
 *   build's result), the grammar MANIFEST, the extractor id, the effective
 *   configuration and the detected workspaces;
 * - the fingerprint of the run's file list (any file added, deleted or
 *   renamed anywhere in the scanned tree misses every extractor: readers glob
 *   broadly and their walks are not individually traceable);
 * - every path it read, stat-ed, probed or listed through `fs`, recorded by
 *   util/fs-trace.ts, with size, mtime and sha256 (contents are re-hashed only
 *   when size or mtime changed);
 * - every glob it ran that the file list does not cover, with a digest of the
 *   result, re-run on lookup.
 *
 * A lookup that finds any difference, or any doubt (missing or unreadable
 * entry, other schema, a trace that saw an untraceable call, a result JSON
 * cannot reproduce exactly), recomputes. Results are stored only as values
 * JSON gives back identically (encode.ts), so a hit renders the same bytes.
 * Entries hold what the generated files (`snapshot.json`, `rules.md`, the
 * behaviour evidence) already hold plus paths, sizes, times and digests; no
 * whole files and no configuration values.
 *
 * `logic` is stored the same way: the evidence and rules read from handlers
 * (logic/evidence.ts), keyed also by the endpoints and jobs they start from.
 */

export const EXTRACT_CACHE_SCHEMA_VERSION = 1 as const;
export const EXTRACT_CACHE_DIR = '.docgen/cache/extract';

interface StoredGlob {
  readonly source: GlobCall['source'];
  readonly options: GlobCall['options'];
  readonly h: string;
}

interface CacheEntry {
  readonly schemaVersion: typeof EXTRACT_CACHE_SCHEMA_VERSION;
  readonly extractor: string;
  readonly key: string;
  readonly universe: string;
  readonly inputs: readonly InputRecord[];
  readonly globs: readonly StoredGlob[];
  readonly result: string;
}

export type CacheMissReason =
  | 'absent'
  | 'unreadable'
  | 'key'
  | 'files-added-or-removed'
  | 'input-changed'
  | 'glob-changed';

export type CacheLookup<T> =
  | { readonly hit: true; readonly result: T }
  | { readonly hit: false; readonly reason: CacheMissReason };

export interface ExtractCacheOptions {
  readonly config: ResolvedConfig;
  readonly workspaces: readonly Workspace[];
  readonly files: RepoFiles;
  /** When the run started (ms since epoch); bounds the racy window. */
  readonly runStartedAt: number;
  /** Look up entries but never write them (`--dry-run`). */
  readonly readOnly?: boolean;
  /** This docgen build's identity; defaults to {@link buildFingerprint} of the running build. Tests override it. */
  readonly build?: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** JSON with sorted keys, so equal values hash equally regardless of construction order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => compareStrings(a, b)));
  });
}

let codeFingerprint: string | undefined;

/** This docgen build's identity, computed once per process (see {@link buildFingerprint}). */
function docgenCodeFingerprint(): string {
  if (codeFingerprint !== undefined) return codeFingerprint;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // src/extract/cache or dist/extract/cache: the code directory is two up, the package three.
  const codeDir = path.resolve(here, '..', '..');
  const grammars = path.resolve(codeDir, '..', 'grammars');
  codeFingerprint = buildFingerprint(ENGINE_VERSION, [codeDir, grammars], path.join(grammars, 'MANIFEST.json'));
  return codeFingerprint;
}

/**
 * Version, grammar MANIFEST digest, and the sizes and mtimes of every file of
 * a docgen build (its compiled code or, under the test runner, its sources)
 * and its vendored grammars. Cheap (one stat per file, once per process) and
 * enough to tell two builds of one version apart.
 */
export function buildFingerprint(version: string, dirs: readonly string[], manifestFile: string): string {
  const lines: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' });
    } catch {
      continue;
    }
    for (const name of names.sort(compareStrings)) {
      try {
        const stats = fs.statSync(path.join(dir, name));
        if (stats.isFile()) lines.push(`${name}\u0000${stats.size}\u0000${stats.mtimeMs}`);
      } catch {
        // Vanished between listing and stat: it is not part of this build.
      }
    }
  }
  let manifest = '';
  try {
    manifest = fs.readFileSync(manifestFile, 'utf8');
  } catch {
    manifest = '';
  }
  return sha256(`${version}\n${process.version}\n${dependencyVersions()}\n${sha256(manifest)}\n${lines.join('\n')}`);
}

/**
 * The installed version of each runtime dependency, one per line. The
 * dependencies take caret ranges, so `npm update` can change how TypeScript,
 * yaml or fast-glob read a repository without changing docgen's own files;
 * that must change the key too. A dependency that cannot be resolved counts
 * as `?`, which is still stable for one installation.
 */
function dependencyVersions(): string {
  // src/extract/cache or dist/extract/cache: the package directory is three up.
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  let manifest: { dependencies?: Record<string, string> } = {};
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as typeof manifest;
  } catch {
    return '';
  }
  return Object.keys(manifest.dependencies ?? {})
    .sort(compareStrings)
    .map((name) => `${name}@${installedVersion(packageDir, name)}`)
    .join('\n');
}

/** `node_modules/<name>/package.json` nearest to `from`, as Node resolves a bare import; `?` when absent. */
function installedVersion(from: string, name: string): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: string };
      return pkg.version ?? '?';
    } catch {
      if (dir === path.dirname(dir)) return '?';
    }
  }
}

export class ExtractCache {
  private readonly root: string;
  private readonly dir: string;
  private readonly files: RepoFiles;
  private readonly fingerprints: InputFingerprints;
  private readonly readOnly: boolean;
  /** Undefined when the configuration or workspaces cannot be hashed faithfully: the cache is then off. */
  private readonly baseKey: string | undefined;

  constructor(options: ExtractCacheOptions) {
    this.root = path.resolve(options.config.root);
    this.dir = path.join(this.root, ...EXTRACT_CACHE_DIR.split('/'));
    this.files = options.files;
    this.readOnly = options.readOnly === true;
    this.fingerprints = new InputFingerprints(this.root, options.files, options.runStartedAt);
    const config = encodeFaithfully(options.config);
    const workspaces = encodeFaithfully(options.workspaces);
    this.baseKey =
      config === undefined || workspaces === undefined
        ? undefined
        : sha256(
            canonical({
              schema: EXTRACT_CACHE_SCHEMA_VERSION,
              engine: ENGINE_VERSION,
              code: options.build ?? docgenCodeFingerprint(),
              config: canonical(options.config),
              workspaces: canonical(options.workspaces),
            }),
          );
  }

  private keyFor(extractor: string, basis: unknown): string | undefined {
    if (basis === undefined || this.baseKey === undefined) return this.baseKey === undefined ? undefined : sha256(`${this.baseKey}\u0000${extractor}`);
    const given = encodeFaithfully(basis);
    return given === undefined ? undefined : sha256(`${this.baseKey}\u0000${extractor}\u0000${given}`);
  }

  private entryFile(extractor: string): string {
    return path.join(this.dir, `${extractor}.json`);
  }

  /**
   * A stored result whose every recorded input is unchanged, or the reason it cannot be used.
   * `basis` is what the result was made from besides files, such as another extractor's entries.
   */
  async lookup<T = ExtractResult>(extractor: string, basis?: unknown): Promise<CacheLookup<T>> {
    const key = this.keyFor(extractor, basis);
    const universe = this.files.universeFingerprint();
    if (key === undefined || universe === undefined) return { hit: false, reason: 'key' };
    let entry: CacheEntry;
    try {
      entry = parseEntry(await fs.promises.readFile(this.entryFile(extractor), 'utf8'));
    } catch (error) {
      return { hit: false, reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable' };
    }
    if (entry.schemaVersion !== EXTRACT_CACHE_SCHEMA_VERSION || entry.extractor !== extractor || entry.key !== key) {
      return { hit: false, reason: 'key' };
    }
    if (entry.universe !== universe) return { hit: false, reason: 'files-added-or-removed' };
    for (const input of entry.inputs) {
      if (!this.fingerprints.matches(input)) return { hit: false, reason: 'input-changed' };
    }
    try {
      for (const glob of entry.globs) {
        const result = await this.files.glob(glob.source, glob.options ?? undefined);
        if (globDigest(result) !== glob.h) return { hit: false, reason: 'glob-changed' };
      }
    } catch {
      // A malformed glob record: recompute rather than fail the run.
      return { hit: false, reason: 'unreadable' };
    }
    try {
      return { hit: true, result: decodeFaithfully(entry.result) as T };
    } catch {
      return { hit: false, reason: 'unreadable' };
    }
  }

  /**
   * Run an extractor while tracing what it reads, then store its result when
   * the trace is complete, its inputs are not racy, and the result round-trips.
   * Returns the freshly computed result either way, with why it was or was not
   * stored; a failed write is ignored (the cache is an optimisation, never a
   * reason for a run to fail).
   */
  async compute<T>(
    extractor: string,
    run: () => Promise<T>,
    basis?: unknown,
  ): Promise<{ readonly result: T; readonly stored: string }> {
    const globs: GlobCall[] = [];
    const stopGlobs = this.files.observeGlobs((call) => {
      if (!call.bounded) globs.push(call);
    });
    let traced: Awaited<ReturnType<typeof traceFs<T>>>;
    try {
      traced = await traceFs(run);
    } finally {
      stopGlobs();
    }
    const result = traced.value;
    return { result, stored: await this.store(extractor, basis, result, traced.trace, globs) };
  }

  private async store(extractor: string, basis: unknown, result: unknown, trace: FsTrace, globs: readonly GlobCall[]): Promise<string> {
    if (this.readOnly) return 'not stored: read-only run';
    if (trace.untraceable.length > 0) return `not stored: untraceable ${trace.untraceable[0] ?? ''}`;
    const key = this.keyFor(extractor, basis);
    const universe = this.files.universeFingerprint();
    if (key === undefined || universe === undefined) return 'not stored: no key';
    const inputs: InputRecord[] = [];
    for (const [absolute, kind] of [...trace.accesses].sort(([a], [b]) => compareStrings(a, b))) {
      // docgen's own cache directory is not an input (and is rewritten by this very run).
      if (absolute === this.dir || absolute.startsWith(`${this.dir}${path.sep}`)) continue;
      const record = this.fingerprints.record(absolute, kind, trace.seen.get(absolute));
      if (record === null) return `not stored: ${absolute} changed during the run`;
      inputs.push(record);
    }
    const encoded = encodeFaithfully(result);
    if (encoded === undefined) return 'not stored: the result does not round-trip through JSON';
    const entry: CacheEntry = {
      schemaVersion: EXTRACT_CACHE_SCHEMA_VERSION,
      extractor,
      key,
      universe,
      inputs,
      globs: uniqueGlobs(globs),
      result: encoded,
    };
    try {
      await ensureDefaultGraphCacheIgnored(this.root);
      await writeFileAtomically(this.entryFile(extractor), `${JSON.stringify(entry)}\n`);
      return `stored (${inputs.length} inputs)`;
    } catch {
      // Read-only checkout, full disk, a locked file: the next run just recomputes.
      return 'not stored: write failed';
    }
  }
}

/**
 * A glob result as a set: fast-glob's own walk order varies between runs
 * (directories are read concurrently), and readers sort what they glob.
 */
function globDigest(files: readonly string[]): string {
  return sha256(JSON.stringify([...files].sort(compareStrings)));
}

function uniqueGlobs(calls: readonly GlobCall[]): StoredGlob[] {
  const byKey = new Map<string, StoredGlob>();
  for (const call of calls) {
    const key = JSON.stringify([call.source, call.options ?? null]);
    if (!byKey.has(key)) byKey.set(key, { source: call.source, options: call.options, h: globDigest(call.result) });
  }
  return [...byKey.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([, glob]) => glob);
}

/** Shape-check an entry; anything unexpected throws and the caller treats it as unreadable. */
function parseEntry(text: string): CacheEntry {
  const value = JSON.parse(text) as Partial<CacheEntry> | null;
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof value.key !== 'string' ||
    typeof value.universe !== 'string' ||
    typeof value.result !== 'string' ||
    !Array.isArray(value.inputs) ||
    !Array.isArray(value.globs) ||
    !value.inputs.every(isInputRecord)
  ) {
    throw new Error('malformed extract cache entry');
  }
  return value as CacheEntry;
}

function isInputRecord(value: unknown): value is InputRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record['p'] !== 'string') return false;
  switch (record['k']) {
    case 'c':
      return typeof record['s'] === 'number' && typeof record['m'] === 'number' && (record['h'] === null || typeof record['h'] === 'string');
    case 's':
      return typeof record['t'] === 'string' && typeof record['s'] === 'number';
    case 'e':
      return typeof record['x'] === 'boolean';
    case 'd':
      return record['h'] === null || typeof record['h'] === 'string';
    default:
      return false;
  }
}
