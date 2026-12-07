import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readModuleBindings, resolveImport } from '../../util/modules.js';
import type { ModuleBindings } from '../../util/modules.js';
import { compareStrings } from '../../util/sort.js';
import { parseSourceFile, ts } from '../../util/ts-ast.js';
import { loadPathAliases } from '../../util/tsconfig.js';
import type { PathAlias } from '../../util/tsconfig.js';

/**
 * Finding the declaration a shape name refers to, across files.
 *
 * A DTO or schema is rarely declared next to the route that uses it: it is
 * imported, often through a barrel (`export * from './dto'`), a tsconfig
 * alias (`@/schemas`) or a workspace package (`@calcom/prisma/zod-utils`).
 * Only files are read; nothing is built, installed or run.
 */

export interface TsModule {
  readonly file: string;
  readonly source: ts.SourceFile;
  readonly bindings: ModuleBindings;
  /** Top-level declarations by name: classes, interfaces, type aliases, enums, variables. */
  readonly declarations: ReadonlyMap<string, ts.Node>;
}

/** A declaration found for a name, with the module it is in. */
export interface Found {
  readonly module: TsModule;
  readonly node: ts.Node;
  readonly name: string;
}

const TS_GLOB = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const MAX_HOPS = 12;
/** Tried after a workspace package path (`@calcom/prisma/zod-utils` → `packages/prisma/zod-utils.ts`). */
const PACKAGE_SUFFIXES = ['', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

export class TsProject {
  private readonly modules = new Map<string, TsModule | undefined>();

  private constructor(
    private readonly root: string,
    readonly files: ReadonlySet<string>,
    private readonly aliases: readonly PathAlias[],
    /** Workspace package name → its directory, longest names first. */
    private readonly packages: readonly (readonly [string, string])[],
  ) {}

  static async load(root: string, exclude: readonly string[]): Promise<TsProject> {
    const ignore = [...exclude, '**/node_modules/**', '**/*.d.ts'];
    const files = await fg(TS_GLOB, { cwd: root, ignore, dot: false, onlyFiles: true });
    const manifests = await fg('**/package.json', { cwd: root, ignore: [...exclude, '**/node_modules/**'], onlyFiles: true });
    const packages: [string, string][] = [];
    for (const manifest of manifests.sort(compareStrings)) {
      try {
        const name = (JSON.parse(await fs.readFile(path.join(root, manifest), 'utf8')) as { name?: unknown }).name;
        if (typeof name === 'string' && name !== '') packages.push([name, path.posix.dirname(manifest)]);
      } catch {
        // An unreadable manifest only means imports of that package are not followed.
      }
    }
    packages.sort((a, b) => b[0].length - a[0].length || compareStrings(a[0], b[0]));
    return new TsProject(root, new Set(files), await loadPathAliases(root), packages);
  }

  /** Parse a file once; undefined when it cannot be read. */
  async module(file: string): Promise<TsModule | undefined> {
    if (this.modules.has(file)) return this.modules.get(file);
    let module: TsModule | undefined;
    try {
      const source = parseSourceFile(file, await fs.readFile(path.join(this.root, file), 'utf8'));
      module = { file, source, bindings: readModuleBindings(source), declarations: declarationsOf(source) };
    } catch {
      module = undefined;
    }
    this.modules.set(file, module);
    return module;
  }

  /** A module specifier imported by `from`, to a scanned file. */
  resolveSpecifier(from: string, specifier: string): string | undefined {
    const direct = resolveImport(from, specifier, this.files, this.aliases);
    if (direct !== undefined || specifier.startsWith('.')) return direct;
    for (const [name, dir] of this.packages) {
      if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
      const rest = specifier.slice(name.length).replace(/^\//, '');
      const prefix = dir === '.' ? '' : `${dir}/`;
      const bases = rest === '' ? [`${prefix}index`, `${prefix}src/index`] : [`${prefix}${rest}`, `${prefix}src/${rest}`];
      for (const base of bases) {
        const stem = base.replace(/\.(js|jsx|mjs|cjs)$/, '');
        for (const suffix of PACKAGE_SUFFIXES) {
          if (this.files.has(`${stem}${suffix}`)) return `${stem}${suffix}`;
        }
      }
      return undefined;
    }
    return undefined;
  }

  /**
   * The declaration `name` refers to as seen from `file`: declared there,
   * imported (through any number of re-exports and `export *` barrels), or
   * undefined when the chain leaves the repository or cannot be followed.
   */
  async find(file: string, name: string): Promise<Found | undefined> {
    return this.findIn(file, name, 0, new Set());
  }

  private async findIn(file: string, name: string, hops: number, seen: Set<string>): Promise<Found | undefined> {
    const key = `${file}#${name}`;
    if (hops > MAX_HOPS || seen.has(key)) return undefined;
    seen.add(key);
    const module = await this.module(file);
    if (module === undefined) return undefined;
    const local = module.declarations.get(name);
    if (local !== undefined) return { module, node: local, name };
    const imported = module.bindings.imports.get(name);
    if (imported !== undefined && imported.importedName !== '*') {
      const target = this.resolveSpecifier(file, imported.specifier);
      return target === undefined ? undefined : this.findExport(target, imported.importedName, hops + 1, seen);
    }
    return undefined;
  }

  /** An exported name of `file`, following re-exports and `export *`. */
  async findExport(file: string, name: string, hops = 0, seen = new Set<string>()): Promise<Found | undefined> {
    const module = await this.module(file);
    if (module === undefined) return undefined;
    const exported = module.bindings.exports.get(name);
    if (exported?.kind === 'reexport') {
      const target = this.resolveSpecifier(file, exported.specifier);
      return target === undefined ? undefined : this.findExport(target, exported.importedName, hops + 1, seen);
    }
    const local = await this.findIn(file, exported?.kind === 'local' ? exported.localName : name, hops, seen);
    if (local !== undefined) return local;
    for (const specifier of module.bindings.starExports) {
      const target = this.resolveSpecifier(file, specifier);
      if (target === undefined) continue;
      const found = await this.findExport(target, name, hops + 1, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** `ns.Name` where `ns` is `import * as ns from '...'`: the module the namespace stands for. */
  namespaceTarget(module: TsModule, name: string): string | undefined {
    const imported = module.bindings.imports.get(name);
    if (imported === undefined || imported.importedName !== '*') return undefined;
    return this.resolveSpecifier(module.file, imported.specifier);
  }
}

/** Top-level named declarations of a source file. */
function declarationsOf(source: ts.SourceFile): ReadonlyMap<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if ((ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) && statement.name !== undefined) {
      // An interface may be declared more than once (merging); the first is kept and the rest are read with it.
      if (!out.has(statement.name.text)) out.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) out.set(declaration.name.text, declaration);
      }
    }
  }
  return out;
}
