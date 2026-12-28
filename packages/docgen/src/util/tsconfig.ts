import fg from './glob.js';
import path from 'node:path';
import { ts } from './ts-ast.js';
import { toPosix } from './paths.js';

/**
 * TypeScript path aliases, read from the target repo's tsconfig.
 *
 * Modern TypeScript repos import almost entirely through aliases — `@/lib/db`
 * rather than `../../lib/db`. A resolver that only understands relative
 * specifiers sees none of those edges, which makes the import graph look empty:
 * every aliased module appears to be imported by nothing, and any cross-file
 * chain that passes through an alias breaks silently and loses its result.
 *
 * Read with the TypeScript compiler's own config reader rather than
 * JSON.parse, because tsconfig is JSONC — comments and trailing commas are
 * routine and would otherwise throw on a perfectly valid file.
 */

/** One `paths` entry, pre-split around its wildcard. */
export interface PathAlias {
  /** Text before the `*`, or the whole pattern when there is no wildcard. */
  readonly prefix: string;
  /** Text after the `*`. Empty when the pattern ends in `*` or has none. */
  readonly suffix: string;
  /** True when the pattern contained a `*`. */
  readonly hasWildcard: boolean;
  /**
   * Substitution targets, repo-relative and POSIX, each pre-split the same way.
   * A pattern may map to several targets; TypeScript tries them in order.
   */
  readonly targets: readonly { readonly prefix: string; readonly suffix: string }[];
  /**
   * Repo-relative directory of the tsconfig that declared the alias, when it is
   * not the repository root's: the alias applies only to files inside it.
   */
  readonly scope?: string;
  /**
   * The `baseUrl` fallback (`*` to `<baseUrl>/*`). TypeScript uses it only for a
   * specifier that no `paths` pattern of the same config matches.
   */
  readonly fallback?: boolean;
}

/** How deep an `extends` chain may go before we stop following it. */
const MAX_EXTENDS_DEPTH = 8;

const CONFIG_NAMES = ['tsconfig.json', 'jsconfig.json'] as const;

interface RawCompilerOptions {
  readonly baseUrl?: unknown;
  readonly paths?: unknown;
}

/**
 * Read `compilerOptions.paths` from the repo root's tsconfig (or jsconfig),
 * following `extends`.
 *
 * Returns an empty list rather than throwing for every failure mode — no
 * config, unreadable config, no `paths` key. Alias resolution is an
 * enhancement to the import graph; a repo without it must still extract.
 */
export async function loadPathAliases(root: string): Promise<readonly PathAlias[]> {
  const rootAliases = aliasesOf(root, root);
  // A monorepo package with its own tsconfig `paths` (immich's `server/` maps
  // `src/*`) resolves its imports through that config, not the root one. Read
  // only from the root, every such import was unresolved: enum-named
  // controller prefixes, shared constants and the module graph all broke.
  const nested = (
    await fg(CONFIG_NAMES.map((name) => `**/${name}`), {
      cwd: root,
      ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/vendor/**'],
      onlyFiles: true,
      deep: 5,
    })
  )
    .map(toPosix)
    .map((file) => path.posix.dirname(file))
    .filter((dir) => dir !== '.')
    .sort();
  const scoped: PathAlias[] = [];
  for (const dir of [...new Set(nested)]) {
    for (const alias of aliasesOf(root, path.join(root, dir))) scoped.push({ ...alias, scope: dir });
  }
  // Deepest scope first, so the nearest package's config is tried first.
  scoped.sort((a, b) => (b.scope?.length ?? 0) - (a.scope?.length ?? 0));
  return [...scoped, ...rootAliases, ...(await workspacePackageAliases(root))];
}

/**
 * Packages of this repository, imported by name: `@acme/contracts` is
 * `packages/contracts`. Node finds them through the symlinks a package manager
 * writes to node_modules, which are never scanned, so each name maps to the
 * package's sources instead: its declared entry points, with a build directory
 * read as `src`, then `src/index` and `index`. A name that two packages claim is
 * left out, since neither can be shown to be the one installed.
 */
async function workspacePackageAliases(root: string): Promise<readonly PathAlias[]> {
  const manifests = (await fg(['**/package.json'], {
    cwd: root, ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/vendor/**'], onlyFiles: true, deep: 5,
  })).map(toPosix).sort();
  const byName = new Map<string, { dir: string; manifest: Record<string, unknown> }[]>();
  for (const file of manifests) {
    const dir = path.posix.dirname(file);
    if (dir === '.') continue;
    try {
      const manifest = JSON.parse(ts.sys.readFile(path.join(root, file)) ?? '') as Record<string, unknown> | null;
      if (manifest === null || typeof manifest !== 'object' || typeof manifest['name'] !== 'string' || manifest['name'] === '') continue;
      byName.set(manifest['name'], [...(byName.get(manifest['name']) ?? []), { dir, manifest }]);
    } catch {
      continue; // Not JSON: the package cannot be named, so its imports stay unresolved.
    }
  }
  const aliases: PathAlias[] = [];
  for (const [name, packages] of [...byName].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const only = packages.length === 1 ? packages[0] : undefined;
    if (only === undefined) continue;
    const entries = packageEntryPoints(only.manifest);
    const at = (relative: string): { prefix: string; suffix: string } => ({ prefix: path.posix.join(only.dir, relative), suffix: '' });
    const exact = (specifier: string, files: readonly string[]): void => {
      aliases.push({ prefix: specifier, suffix: '', hasWildcard: false, targets: [...new Set(files.flatMap(sourceCandidates))].map(at) });
    };
    exact(name, [...(entries.get('.') ?? []), 'src/index', 'index']);
    for (const [subpath, files] of entries) if (subpath !== '.') exact(`${name}/${subpath}`, files);
    aliases.push({ prefix: `${name}/`, suffix: '', hasWildcard: true, targets: [at('.'), at('src')] });
  }
  return aliases;
}

/** Entry points by subpath (`.` for the package itself), from `source`, `exports`, `module`, `main` and `types`. */
function packageEntryPoints(manifest: Record<string, unknown>): ReadonlyMap<string, readonly string[]> {
  const entries = new Map<string, string[]>();
  const add = (subpath: string, value: unknown): void => {
    if (typeof value === 'string') {
      if (!value.includes('*')) entries.set(subpath, [...(entries.get(subpath) ?? []), value]);
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const nested of Object.values(value)) add(subpath, nested);
    }
  };
  add('.', manifest['source']);
  const exported = manifest['exports'];
  if (exported !== null && typeof exported === 'object' && !Array.isArray(exported) && Object.keys(exported).some((key) => key.startsWith('.'))) {
    for (const [key, value] of Object.entries(exported)) if (!key.includes('*')) add(key === '.' ? '.' : key.replace(/^\.\//, ''), value);
  } else add('.', exported);
  for (const field of ['module', 'main', 'types']) add('.', manifest[field]);
  return entries;
}

/** A declared file, and the source a build directory's file was built from (`dist/a.js` from `src/a`). */
function sourceCandidates(file: string): readonly string[] {
  const relative = file.replace(/^\.\//, '');
  const bare = relative.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, '');
  const built = /^(?:dist|build|lib|out)\/(?:(?:esm|cjs|types|src)\/)?(.+)$/.exec(bare);
  return built?.[1] === undefined ? [bare] : [bare, `src/${built[1]}`, built[1]];
}

function aliasesOf(root: string, dir: string): readonly PathAlias[] {
  for (const name of CONFIG_NAMES) {
    const configPath = path.join(dir, name);
    const resolved = readConfigChain(configPath, 0);
    if (resolved === undefined) continue;

    // `paths` is resolved against baseUrl when set, and against the directory
    // of the config that declared `paths` otherwise — which is what Next.js and
    // Vite templates rely on, since they ship `paths` with no baseUrl at all.
    // A relative baseUrl is relative to the config that declares it.
    const baseDir = resolved.baseUrl === undefined ? undefined : path.resolve(path.dirname(resolved.baseUrl.file), resolved.baseUrl.value);
    const aliases: PathAlias[] = [];
    if (resolved.paths !== undefined) {
      aliases.push(...buildAliases(resolved.paths.value, root, baseDir ?? path.dirname(resolved.paths.file)));
    }
    // With baseUrl set, TypeScript resolves any bare specifier that no `paths`
    // entry maps against baseUrl: immich's server imports `src/enum` with
    // `baseUrl: "./"` and no `paths`. Tried last, after every `paths` entry.
    if (baseDir !== undefined) {
      const target = toPosix(path.relative(root, baseDir));
      if (!target.startsWith('..') && !path.isAbsolute(target)) {
        aliases.push({ prefix: '', suffix: '', hasWildcard: true, targets: [{ prefix: target, suffix: '' }], fallback: true });
      }
    }
    if (aliases.length > 0) return aliases;
  }
  return [];
}

interface ConfigChain {
  /** `compilerOptions.paths` and the config that declared it. */
  readonly paths?: { readonly file: string; readonly value: Record<string, unknown> };
  /** `compilerOptions.baseUrl` and the config that declared it. */
  readonly baseUrl?: { readonly file: string; readonly value: string };
}

/**
 * Read one config and merge in whatever it extends. Each option comes from the
 * nearest config that declares it: a child's `baseUrl` with a parent's `paths`
 * is a common split, and TypeScript resolves both.
 */
function readConfigChain(configPath: string, depth: number): ConfigChain | undefined {
  if (depth >= MAX_EXTENDS_DEPTH) return undefined;

  // TypeScript compares this against its own internally normalised form and
  // hard-fails the assertion when they differ, which on Windows they always do.
  const normalised = toPosix(configPath);

  let read: ReturnType<typeof ts.readConfigFile>;
  try {
    read = ts.readConfigFile(normalised, (file) => ts.sys.readFile(file));
  } catch {
    // A malformed tsconfig is the target repo's problem to fix, not a reason
    // to abandon extraction. Without aliases the import graph is poorer, and
    // that is already reported as unresolved imports.
    return undefined;
  }

  if (read.error !== undefined || read.config === null || typeof read.config !== 'object') {
    return undefined;
  }

  const config = read.config as { compilerOptions?: RawCompilerOptions; extends?: unknown };
  const own = config.compilerOptions ?? {};
  const chain: { paths?: ConfigChain['paths'] | undefined; baseUrl?: ConfigChain['baseUrl'] | undefined } = {};
  if (own.paths !== null && typeof own.paths === 'object') chain.paths = { file: configPath, value: own.paths as Record<string, unknown> };
  if (typeof own.baseUrl === 'string') chain.baseUrl = { file: configPath, value: own.baseUrl };

  if ((chain.paths === undefined || chain.baseUrl === undefined) &&
    typeof config.extends === 'string' && config.extends.startsWith('.')) {
    const parentPath = path.resolve(path.dirname(configPath), config.extends);
    for (const candidate of [parentPath, `${parentPath}.json`]) {
      const parent = readConfigChain(candidate, depth + 1);
      if (parent === undefined) continue;
      chain.paths ??= parent.paths;
      chain.baseUrl ??= parent.baseUrl;
      break;
    }
  }

  return {
    ...(chain.paths === undefined ? {} : { paths: chain.paths }),
    ...(chain.baseUrl === undefined ? {} : { baseUrl: chain.baseUrl }),
  };
}

function buildAliases(
  paths: Record<string, unknown>,
  root: string,
  baseDir: string,
): readonly PathAlias[] {
  const aliases: PathAlias[] = [];

  // Sorted so resolution order — and therefore output — does not depend on the
  // key order of the config file.
  for (const pattern of Object.keys(paths).sort()) {
    const rawTargets = paths[pattern];
    if (!Array.isArray(rawTargets)) continue;

    const split = splitPattern(pattern);
    const targets: { prefix: string; suffix: string }[] = [];

    for (const rawTarget of rawTargets) {
      if (typeof rawTarget !== 'string') continue;
      const target = splitPattern(rawTarget);

      // Make the target repo-relative, so it can be matched against the file
      // set the extractor scanned. A target outside the repo cannot resolve.
      const absolutePrefix = path.resolve(baseDir, target.prefix);
      const relativePrefix = toPosix(path.relative(root, absolutePrefix));
      if (relativePrefix.startsWith('..') || path.isAbsolute(relativePrefix)) continue;

      targets.push({ prefix: relativePrefix, suffix: target.suffix });
    }

    if (targets.length === 0) continue;
    aliases.push({ ...split, targets });
  }

  // Longest prefix first: `@/components/*` must win over `@/*` for a specifier
  // both could match, which is also how TypeScript picks.
  return aliases.sort((a, b) => b.prefix.length - a.prefix.length);
}

function splitPattern(pattern: string): { prefix: string; suffix: string; hasWildcard: boolean } {
  const star = pattern.indexOf('*');
  if (star === -1) return { prefix: pattern, suffix: '', hasWildcard: false };
  return { prefix: pattern.slice(0, star), suffix: pattern.slice(star + 1), hasWildcard: true };
}

/**
 * Substitute a specifier through the aliases, returning candidate
 * repo-relative paths in the order TypeScript would try them.
 *
 * Returns paths only — whether one exists is the caller's business, because
 * only the caller knows which files were actually scanned.
 */
export function aliasCandidates(
  specifier: string,
  aliases: readonly PathAlias[],
  /** The importing file; a scoped alias applies only inside its scope. */
  fromFile?: string,
): readonly string[] {
  const candidates: string[] = [];

  /** Scopes (`''` for the root config) in which a `paths` pattern matched the specifier. */
  const matchedScopes = new Set<string>();
  for (const alias of aliases) {
    if (alias.scope !== undefined && (fromFile === undefined || !toPosix(fromFile).startsWith(`${alias.scope}/`))) continue;
    if (!specifier.startsWith(alias.prefix)) continue;
    if (alias.fallback === true && matchedScopes.has(alias.scope ?? '')) continue;
    if (alias.fallback !== true && (!alias.hasWildcard ? specifier === alias.prefix : specifier.endsWith(alias.suffix) && specifier.length >= alias.prefix.length + alias.suffix.length)) {
      matchedScopes.add(alias.scope ?? '');
    }

    let matched: string;
    if (alias.hasWildcard) {
      if (!specifier.endsWith(alias.suffix)) continue;
      const start = alias.prefix.length;
      const end = specifier.length - alias.suffix.length;
      if (end < start) continue;
      matched = specifier.slice(start, end);
    } else {
      if (specifier !== alias.prefix) continue;
      matched = '';
    }

    for (const target of alias.targets) {
      const joined = alias.hasWildcard
        ? `${target.prefix}${target.prefix === '' || target.prefix.endsWith('/') ? '' : '/'}${matched}${target.suffix}`
        : `${target.prefix}${target.suffix}`;
      candidates.push(toPosix(path.posix.normalize(joined)));
    }
  }

  // `paths` and the baseUrl fallback can name the same file; try it once.
  return [...new Set(candidates)];
}
