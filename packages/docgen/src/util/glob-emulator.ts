import { createRequire } from 'node:module';
import path from 'node:path';
import fastGlob from 'fast-glob';

/**
 * Answer fast-glob calls from a list of files walked once, with fast-glob's
 * own matching code.
 *
 * Only the directory walk is replaced. Task generation (brace expansion, base
 * directories, static versus dynamic patterns), the entry filter (positive
 * and ignore patterns, dot handling, uniqueness) and the output transform
 * (relative or absolute, POSIX slashes) are fast-glob's, loaded from the
 * installed package, so a pattern means exactly what it meant before.
 *
 * Why the walk can be shared: the run's walk lists every file under the root
 * that the run's effective excludes allow, with dot files and followed
 * symbolic links, which is what fast-glob itself lists with those ignores. A
 * call qualifies only when its cwd is that root and its own ignores include
 * every effective exclude, so its result is a subset of the walk: the files
 * that pass its entry filter. fast-glob's directory pruning only skips
 * directories whose files that filter would reject (ignored with `dot: true`
 * there, or unable to match a positive pattern), so it cannot add or remove a
 * file. Static patterns (`config/routes.rb`) are still stat-ed by fast-glob,
 * which also keeps its case behaviour on case-insensitive disks.
 *
 * Anything else (another cwd, missing excludes, `stats`, `objectMode`,
 * `deep`, `onlyDirectories`, not following links, a custom `fs`) returns no
 * plan and the caller runs fast-glob as before.
 */

export type GlobSource = string | readonly string[];
export type GlobOptions = fastGlob.Options;

export interface GlobPlan {
  /** Patterns fast-glob must resolve itself (no glob syntax). Empty when none. */
  readonly staticPatterns: readonly string[];
  /** Merge fast-glob's result for the static patterns with the walked matches, in fast-glob's task order. */
  run(staticResult: readonly string[]): string[];
}

export interface GlobEmulator {
  plan(source: GlobSource, options: GlobOptions | undefined): GlobPlan | undefined;
}

interface Dirent {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

interface Entry {
  readonly path: string;
  readonly name: string;
  readonly dirent: Dirent;
}

interface Settings {
  readonly dot: boolean;
  readonly baseNameMatch: boolean;
  readonly braceExpansion: boolean;
  readonly caseSensitiveMatch: boolean;
  readonly extglob: boolean;
  readonly globstar: boolean;
}

interface Internals {
  readonly Settings: new (options: GlobOptions) => Settings;
  readonly EntryFilter: new (settings: Settings, micromatch: object) => {
    getFilter(positive: readonly string[], negative: readonly string[]): (entry: Entry) => boolean;
  };
  readonly EntryTransformer: new (settings: Settings) => { getTransformer(): (entry: Entry) => unknown };
}

const FILE_DIRENT: Dirent = Object.freeze({
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
});

/** Options a qualifying call may set; any other key sends the call to fast-glob. */
const SUPPORTED_OPTIONS: ReadonlySet<string> = new Set([
  'cwd',
  'ignore',
  'onlyFiles',
  'dot',
  'followSymbolicLinks',
  'absolute',
  'unique',
  'caseSensitiveMatch',
  'suppressErrors',
  'braceExpansion',
  'extglob',
  'globstar',
  'concurrency',
]);

let internals: Internals | null | undefined;

/** fast-glob's filter classes, or null when the installed package does not have the expected shape. */
function loadInternals(): Internals | null {
  if (internals !== undefined) return internals;
  try {
    const require = createRequire(import.meta.url);
    const base = path.dirname(require.resolve('fast-glob/package.json'));
    const pick = (file: string): unknown => (require(path.join(base, 'out', file)) as { default: unknown }).default;
    const loaded = {
      Settings: pick('settings.js'),
      EntryFilter: pick(path.join('providers', 'filters', 'entry.js')),
      EntryTransformer: pick(path.join('providers', 'transformers', 'entry.js')),
    };
    internals = Object.values(loaded).every((value) => typeof value === 'function') ? (loaded as Internals) : null;
  } catch {
    internals = null;
  }
  return internals;
}

/** The micromatch options fast-glob's provider derives from its settings (providers/provider.js). */
function micromatchOptions(settings: Settings): object {
  return {
    dot: settings.dot,
    matchBase: settings.baseNameMatch,
    nobrace: !settings.braceExpansion,
    nocase: !settings.caseSensitiveMatch,
    noext: !settings.extglob,
    noglobstar: !settings.globstar,
    posix: true,
    strictSlashes: false,
  };
}

export function createGlobEmulator(options: {
  readonly root: string;
  readonly exclude: readonly string[];
  /** Repo-relative POSIX files from one walk with `ignore: exclude, dot: true, onlyFiles: true`. */
  readonly files: readonly string[];
}): GlobEmulator | undefined {
  const fg = loadInternals();
  if (fg === null) return undefined;
  const root = path.resolve(options.root);
  const excluded = new Set(options.exclude);
  const entries: readonly Entry[] = options.files.map((file) => ({
    path: file,
    name: file.slice(file.lastIndexOf('/') + 1),
    dirent: FILE_DIRENT,
  }));

  return {
    plan(source, callOptions) {
      const call = callOptions ?? {};
      if (!qualifies(call, root, excluded)) return undefined;
      const patterns = typeof source === 'string' ? [source] : [...source];
      if (patterns.some((pattern) => typeof pattern !== 'string' || pattern === '' || pattern.includes('\\'))) {
        return undefined;
      }
      // The walk already applied the effective excludes; only the call's extra ignores remain.
      const extraIgnore = (call.ignore ?? []).filter((pattern) => !excluded.has(pattern));
      const effective: GlobOptions = { ...call, ignore: extraIgnore };
      let tasks: ReturnType<typeof fastGlob.generateTasks>;
      try {
        tasks = fastGlob.generateTasks(patterns, effective);
      } catch {
        return undefined;
      }
      const dynamic = tasks.filter((task) => task.dynamic);
      if (dynamic.some((task) => !isInsideBase(task.base))) return undefined;
      const staticPatterns = tasks.filter((task) => !task.dynamic).flatMap((task) => task.positive);

      return {
        staticPatterns,
        run(staticResult) {
          const settings = new fg.Settings(effective);
          const filter = new fg.EntryFilter(settings, micromatchOptions(settings));
          const transform = new fg.EntryTransformer(settings).getTransformer();
          const seen = new Set<string>(staticResult);
          const result = [...staticResult];
          for (const task of dynamic) {
            const accept = filter.getFilter(task.positive, task.negative);
            const prefix = task.base === '.' ? '' : `${task.base}/`;
            for (const entry of entries) {
              if (prefix !== '' && !entry.path.startsWith(prefix)) continue;
              if (!accept(entry)) continue;
              const output = transform(entry) as string;
              if (seen.has(output)) continue;
              seen.add(output);
              result.push(output);
            }
          }
          return result;
        },
      };
    },
  };
}

function qualifies(call: GlobOptions, root: string, excluded: ReadonlySet<string>): boolean {
  for (const key of Object.keys(call)) {
    if (!SUPPORTED_OPTIONS.has(key)) return false;
  }
  if (call.onlyFiles === false || call.followSymbolicLinks === false || call.unique === false) return false;
  if (path.resolve(call.cwd ?? process.cwd()) !== root) return false;
  const ignore = new Set(call.ignore ?? []);
  for (const pattern of excluded) {
    if (!ignore.has(pattern)) return false;
  }
  return true;
}

/** A task base inside the cwd: not `..`-relative, not absolute, no escapes. */
function isInsideBase(base: string): boolean {
  if (base === '.') return true;
  if (base.startsWith('/') || base.startsWith('..') || /^[A-Za-z]:/.test(base) || base.includes('\\')) return false;
  return !base.split('/').includes('..');
}
