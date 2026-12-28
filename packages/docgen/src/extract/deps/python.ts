import type { Gap } from '../../types/core.js';
import type { ModuleEntry } from '../../types/entries.js';
import { descendants, field, lineOf, loadGrammar, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ImportCollector, countInternal, directoryOf, moduleEntry, under, unresolvedImportGap } from './shared.js';
import type { LanguageContext, LanguageModules } from './shared.js';

/**
 * Python imports between files of the repository.
 *
 * An absolute import is looked up on `sys.path`, which the source does not
 * record. The directories that must be on it can still be proved: a package is
 * a directory with `__init__.py`, so the directory above the outermost package
 * is an import root (this covers `src/` layouts and Django projects), and so
 * are the repository root and a distribution's own directory. A name found on
 * no such root is an installed package.
 */

export interface PythonImport {
  /** Leading dots; 0 for an absolute import. */
  readonly level: number;
  /** Dotted name after the dots; empty for `from . import x`. */
  readonly module: string;
  /** Names after `import` in a `from` statement. Empty for `import a.b` and `from a import *`. */
  readonly names: readonly string[];
  readonly line: number;
}

const compact = (text: string): string => text.replace(/\s+/g, '');

/** Every import statement of a module, wherever it is written (functions, `try`, `if TYPE_CHECKING`). */
export function readPythonImports(root: SyntaxNode): readonly PythonImport[] {
  const imports: PythonImport[] = [];
  const nameOf = (node: SyntaxNode): string =>
    compact((node.type === 'aliased_import' ? field(node, 'name') : node)?.text ?? '');
  for (const statement of descendants(root, ['import_statement', 'import_from_statement'])) {
    const line = lineOf(statement);
    const names = statement
      .childrenForFieldName('name')
      .filter((node): node is SyntaxNode => node !== null)
      .map(nameOf)
      .filter((name) => name !== '');
    if (statement.type === 'import_statement') {
      for (const module of names) imports.push({ level: 0, module, names: [], line });
      continue;
    }
    const from = field(statement, 'module_name');
    if (from === undefined) continue;
    const text = compact(from.text);
    const level = /^\.*/.exec(text)?.[0].length ?? 0;
    imports.push({ level, module: text.slice(level), names, line });
  }
  return imports;
}

const DISTRIBUTION_FILES = ['pyproject.toml', 'setup.py', 'setup.cfg'] as const;

type Lookup =
  | { readonly kind: 'internal'; readonly targets: readonly string[]; readonly inferred: boolean }
  | { readonly kind: 'external' }
  | { readonly kind: 'unresolved' };

const EXTERNAL: Lookup = { kind: 'external' };
const UNRESOLVED: Lookup = { kind: 'unresolved' };

/** Resolves imports against the set of Python files, without reading any configuration. */
export class PythonModuleIndex {
  readonly #files: ReadonlySet<string>;
  /** Directories with a Python file somewhere below them. */
  readonly #directories = new Set<string>();
  /** Directories proved to be import roots. */
  readonly #roots = new Set<string>(['']);
  /** Roots of installable distributions, visible from the whole repository (a monorepo's sibling packages). */
  readonly #distributionRoots: readonly string[];

  constructor(files: readonly string[], distributionFiles: readonly string[] = []) {
    this.#files = new Set(files);
    for (const file of files) {
      for (let dir = directoryOf(file); dir !== '' && !this.#directories.has(dir); dir = directoryOf(dir)) this.#directories.add(dir);
    }
    for (const file of files) {
      if (!file.endsWith('__init__.py')) continue;
      const dir = directoryOf(file);
      if (dir !== '' && !this.#insidePackage(directoryOf(dir))) this.#roots.add(directoryOf(dir));
    }
    const distributions = new Set<string>();
    for (const file of distributionFiles) {
      const dir = directoryOf(file);
      for (const root of [dir, under(dir, 'src')]) {
        if (root !== '' && !this.#directories.has(root)) continue;
        if (this.#insidePackage(root)) continue;
        this.#roots.add(root);
        distributions.add(root);
      }
    }
    this.#distributionRoots = [...distributions].sort();
  }

  /** In a package, or in a plain directory below one. Such a directory is not an import root. */
  #insidePackage(start: string): boolean {
    for (let dir = start; ; dir = directoryOf(dir)) {
      if (this.#files.has(under(dir, '__init__.py'))) return true;
      if (dir === '') return false;
    }
  }

  /** The file of a module or package at a path; a package wins over a module of the same name, as in Python. */
  #fileAt(base: string): string | undefined {
    const init = under(base, '__init__.py');
    if (this.#files.has(init)) return init;
    return base !== '' && this.#files.has(`${base}.py`) ? `${base}.py` : undefined;
  }

  resolve(from: string, statement: PythonImport): Lookup {
    const own = directoryOf(from);
    if (statement.level > 0) {
      let base = own;
      for (let up = 1; up < statement.level; up += 1) {
        if (base === '') return UNRESOLVED;
        base = directoryOf(base);
      }
      return this.#members(under(base, statement.module.replaceAll('.', '/')).replace(/\/$/, ''), statement, false) ?? UNRESOLVED;
    }

    const segments = statement.module.split('.');
    const top = segments[0] as string;
    const rest = segments.slice(1).join('/');
    const at = (root: string, inferred: boolean): Lookup | undefined => {
      const base = under(root, top);
      const regular = this.#fileAt(base) !== undefined;
      if (!regular && !this.#directories.has(base)) return undefined;
      const found = this.#members(rest === '' ? base : `${base}/${rest}`, statement, inferred);
      // A directory without `__init__.py` only shadows an installed package
      // when it really holds the module: `alembic/` with migrations is not `alembic`.
      return found ?? (regular ? UNRESOLVED : undefined);
    };

    for (let dir = own; ; dir = directoryOf(dir)) {
      if (this.#roots.has(dir)) {
        const found = at(dir, false);
        if (found !== undefined) return found;
      }
      if (dir === '') break;
    }
    const siblings = this.#distributionRoots
      .map((root) => at(root, false))
      .filter((found): found is Lookup => found !== undefined);
    if (siblings.length === 1) return siblings[0] as Lookup;
    if (siblings.length > 1) return UNRESOLVED;
    // `python scripts/run.py` puts `scripts/` on the path, so a script can
    // import its neighbour. Nothing in the source says how it is run.
    if (this.#roots.has(own) || this.#insidePackage(own)) return EXTERNAL;
    const neighbour = at(own, true);
    return neighbour?.kind === 'internal' ? neighbour : EXTERNAL;
  }

  /** The files a statement names below `base`: submodules where they exist, otherwise the module itself. */
  #members(base: string, statement: PythonImport, inferred: boolean): Lookup | undefined {
    const self = this.#fileAt(base);
    if (statement.names.length === 0) return self === undefined ? undefined : { kind: 'internal', targets: [self], inferred };
    const targets = new Set<string>();
    for (const name of statement.names) {
      const target = this.#fileAt(under(base, name)) ?? self;
      if (target !== undefined) targets.add(target);
    }
    return targets.size === 0 ? undefined : { kind: 'internal', targets: [...targets], inferred };
  }
}

export async function readPythonModules(context: LanguageContext): Promise<LanguageModules | undefined> {
  const files = await context.glob(['**/*.py']);
  if (files.length === 0) return undefined;
  const index = new PythonModuleIndex(files, await context.glob(DISTRIBUTION_FILES.map((name) => `**/${name}`)));
  await loadGrammar('python');

  const entries: ModuleEntry[] = [];
  const gaps: Gap[] = [];
  let external = 0;
  let unresolvedCount = 0;
  for (const file of files) {
    const text = await context.read(file);
    if (text === undefined) continue;
    const collector = new ImportCollector(file);
    if (text.includes('import')) {
      const { imports, gap } = withTreeSync('python', text, (root) => ({
        imports: readPythonImports(root),
        gap: syntaxErrorGap('deps', file, root, 'Imports'),
      }));
      if (gap !== undefined) gaps.push(gap);
      const unresolved: { name: string; line: number }[] = [];
      for (const statement of imports) {
        const found = index.resolve(file, statement);
        if (found.kind === 'external') external += 1;
        else if (found.kind === 'unresolved') unresolved.push({ name: `${'.'.repeat(statement.level)}${statement.module}`, line: statement.line });
        else for (const target of found.targets) collector.add(target, { file, line: statement.line }, found.inferred);
      }
      if (unresolved.length > 0) {
        unresolvedCount += unresolved.length;
        gaps.push(unresolvedImportGap(file, unresolved.map((item) => item.name), unresolved[0]?.line));
      }
    }
    entries.push(moduleEntry({ module: file, language: 'python', source: { file, line: 1 }, imports: collector }));
  }
  return {
    provider: 'python-imports',
    entries,
    gaps,
    coverage: [{
      language: 'Python', status: 'read', files: files.length, modules: entries.length,
      internal: countInternal(entries), external, unresolved: unresolvedCount,
      note: 'Imports built at run time (`importlib.import_module`) are not read.',
    }],
  };
}
