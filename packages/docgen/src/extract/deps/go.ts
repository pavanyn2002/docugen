import type { Gap } from '../../types/core.js';
import type { ModuleEntry } from '../../types/entries.js';
import { descendants, field, lineOf, loadGrammar, namedChildren, withTreeSync } from '../../parse/tree-sitter.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ImportCollector, countInternal, directoryOf, moduleEntry, under, unresolvedImportGap } from './shared.js';
import type { LanguageContext, LanguageModules } from './shared.js';

/**
 * Go imports between packages of the repository.
 *
 * A Go import names a package, which is a directory, so the nodes are
 * directories. The import path is the module path of the nearest `go.mod`
 * followed by the directory. As in `go list`, `_test.go` files and files
 * excluded with `//go:build ignore` are not part of the package.
 */

export interface GoImport {
  readonly path: string;
  readonly line: number;
}

export function readGoImports(root: SyntaxNode): readonly GoImport[] {
  return namedChildren(root)
    .filter((node) => node.type === 'import_declaration')
    .flatMap((node) => descendants(node, 'import_spec'))
    .flatMap((spec) => {
      const value = field(spec, 'path')?.text.replace(/^["`]|["`]$/g, '');
      return value === undefined || value === '' ? [] : [{ path: value, line: lineOf(spec) }];
    });
}

/**
 * The part of a file that can hold imports. Go requires them before every
 * other declaration, and parsing only that part is several times faster on a
 * large repository. When a cut would fall inside a block comment, nothing is cut.
 */
export function goHeader(text: string): string {
  const cut = /^(?:func|type|var|const)\b/m.exec(text)?.index;
  if (cut === undefined) return text;
  const head = text.slice(0, cut);
  return head.split('/*').length === head.split('*/').length ? head : text;
}

const IGNORED = /^\/\/\s*(?:go:build\s+ignore|\+build\s+ignore)\s*$/m;

interface GoMod {
  readonly path: string;
  /** Module paths it requires, so `corp.dev/lib` is not taken for a missing directory of module `corp.dev`. */
  readonly requires: readonly string[];
}

function readGoMod(text: string): GoMod | undefined {
  const name = /^[ \t]*module[ \t]+"?([^\s"]+)"?/m.exec(text)?.[1];
  if (name === undefined) return undefined;
  const requires = [...text.matchAll(/^[ \t]*(?:require[ \t]+)?"?([^\s"()]+)"?[ \t]+v\d\S*/gm)].map((match) => match[1] as string);
  return { path: name, requires };
}

const contains = (module: string, importPath: string): boolean => importPath === module || importPath.startsWith(`${module}/`);

export async function readGoModules(context: LanguageContext): Promise<LanguageModules | undefined> {
  // `vendor` holds copies of other projects' packages, which Go resolves as external.
  const files = (await context.glob(['**/*.go'])).filter((file) => !/(?:^|\/)vendor\//.test(file));
  if (files.length === 0) return undefined;
  await loadGrammar('go');

  const moduleDirs = new Map<string, GoMod>();
  for (const file of await context.glob(['**/go.mod'])) {
    const mod = readGoMod((await context.read(file)) ?? '');
    if (mod !== undefined) moduleDirs.set(directoryOf(file), mod);
  }
  /** The directory of the go.mod a directory belongs to. */
  const owner = (dir: string): string | undefined => {
    for (let current = dir; ; current = directoryOf(current)) {
      if (moduleDirs.has(current)) return current;
      if (current === '') return undefined;
    }
  };

  const packages = new Map<string, { file: string; imports: readonly GoImport[] }[]>();
  let read = 0;
  for (const file of files) {
    if (file.endsWith('_test.go')) continue;
    const text = await context.read(file);
    if (text === undefined) continue;
    const header = goHeader(text);
    // A build constraint is only valid above the package clause.
    if (IGNORED.test(header.slice(0, Math.max(0, header.search(/^package\b/m))))) continue;
    read += 1;
    const imports = withTreeSync('go', header, readGoImports);
    const dir = directoryOf(file);
    packages.set(dir, [...(packages.get(dir) ?? []), { file, imports }]);
  }

  // The import path of every package, through the go.mod that owns its directory.
  const byImportPath = new Map<string, string[]>();
  for (const dir of packages.keys()) {
    const root = owner(dir);
    if (root === undefined) continue;
    const inside = root === '' ? dir : dir.slice(root.length + 1);
    const name = (moduleDirs.get(root) as GoMod).path;
    const importPath = inside === '' ? name : `${name}/${inside}`;
    byImportPath.set(importPath, [...(byImportPath.get(importPath) ?? []), dir]);
  }

  const id = (dir: string): string => (dir === '' ? '.' : dir);
  const entries: ModuleEntry[] = [];
  const gaps: Gap[] = [];
  let external = 0;
  let unresolvedCount = 0;
  for (const [dir, members] of packages) {
    const collector = new ImportCollector(id(dir));
    const root = owner(dir);
    const mod = root === undefined ? undefined : moduleDirs.get(root);
    const isOwn = (importPath: string): boolean => mod !== undefined && contains(mod.path, importPath) &&
      !mod.requires.some((required) => required.length > mod.path.length && contains(required, importPath));
    for (const { file, imports } of members) {
      const unresolved: { name: string; line: number }[] = [];
      for (const item of imports) {
        const candidates = byImportPath.get(item.path) ?? [];
        // Two copies of one module: the importer's own module wins.
        const target = candidates.length === 1 ? candidates[0] : candidates.find((candidate) => owner(candidate) === root);
        if (target !== undefined) collector.add(id(target), { file, line: item.line });
        else if (candidates.length > 0 || isOwn(item.path)) {
          unresolved.push({ name: item.path, line: item.line });
        } else external += 1;
      }
      if (unresolved.length > 0) {
        unresolvedCount += unresolved.length;
        gaps.push(unresolvedImportGap(file, unresolved.map((item) => item.name), unresolved[0]?.line));
      }
    }
    entries.push(moduleEntry({
      module: id(dir), language: 'go', unit: 'package',
      source: { file: members[0]?.file ?? under(dir, 'go.mod'), line: 1 },
      files: members.map((member) => member.file), imports: collector,
    }));
  }
  return {
    provider: 'go-imports',
    entries,
    gaps,
    coverage: [{
      language: 'Go', status: 'read', files: files.length, modules: entries.length,
      internal: countInternal(entries), external, unresolved: unresolvedCount,
      note:
        (moduleDirs.size === 0 ? 'No go.mod was found, so import paths cannot be matched to directories. ' : '') +
        `Each module is a package directory. Imports of ${files.length - read} test or build-ignored file(s) are left out.`,
    }],
  };
}
