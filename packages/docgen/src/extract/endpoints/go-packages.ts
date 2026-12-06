import path from 'node:path';
import type { GoImport } from './go-syntax.js';

/**
 * Go packages are directories, and an import is resolved to one by its path.
 * These helpers turn a file's import list into the names its code uses.
 */

/** Directory of a repo-relative POSIX file, '' for the root. */
export function goDirOf(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
}

/**
 * The name an unnamed import is used by: the package's own name when the
 * directory is in the repository, otherwise the last path element, skipping a
 * major-version suffix (`echo/v4` → `echo`) and a `gopkg.in` version
 * (`yaml.v3` → `yaml`).
 */
export function defaultImportName(importPath: string, localPackageName?: string): string {
  if (localPackageName !== undefined) return localPackageName;
  const parts = importPath.split('/');
  let last = parts[parts.length - 1] ?? importPath;
  if (/^v\d+$/.test(last) && parts.length > 1) last = parts[parts.length - 2] ?? last;
  return last.replace(/^go-/, '').replace(/\.v\d+$/, '');
}

/**
 * Alias → import path for one file. Blank (`_`) and dot imports are left out:
 * a blank import is never referenced, and a dot import's names are bare.
 */
export function importAliases(
  imports: readonly GoImport[],
  packageNameOf: (importPath: string) => string | undefined = () => undefined,
): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  for (const item of imports) {
    if (item.name === '_' || item.name === '.') continue;
    aliases.set(item.name ?? defaultImportName(item.path, packageNameOf(item.path)), item.path);
  }
  return aliases;
}

/**
 * The scanned directory an import path names: the longest one the path ends
 * with. The module prefix in go.mod is deliberately not needed — a suffix match
 * finds `example.com/shop/users` at `users/` whatever the module is called.
 * The repo root is never matched; nothing imports package main.
 */
export function resolveGoImportDir(importPath: string, dirs: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const dir of dirs) {
    if (dir === '') continue;
    const matches = importPath === dir || importPath.endsWith(`/${dir}`);
    if (matches && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best;
}

/** Resolves import paths to directories, memoised: real repositories import the same paths thousands of times. */
export class GoDirResolver {
  private readonly cache = new Map<string, string | undefined>();
  private readonly bySuffix = new Map<string, string[]>();

  constructor(dirs: Iterable<string>) {
    for (const dir of dirs) {
      if (dir === '') continue;
      const last = dir.split('/').pop() ?? dir;
      this.bySuffix.set(last, [...(this.bySuffix.get(last) ?? []), dir]);
    }
  }

  resolve(importPath: string): string | undefined {
    if (this.cache.has(importPath)) return this.cache.get(importPath);
    const last = importPath.split('/').pop() ?? importPath;
    const resolved = resolveGoImportDir(importPath, this.bySuffix.get(last) ?? []);
    this.cache.set(importPath, resolved);
    return resolved;
  }
}
