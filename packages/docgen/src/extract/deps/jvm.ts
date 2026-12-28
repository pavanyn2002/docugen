import type { Gap } from '../../types/core.js';
import type { ModuleEntry } from '../../types/entries.js';
import { children, descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { buildModuleScope } from '../endpoints/jvm/modules.js';
import type { BuildFile } from '../endpoints/jvm/modules.js';
import { ImportCollector, countInternal, moduleEntry, unresolvedImportGap } from './shared.js';
import type { LanguageContext, LanguageModules } from './shared.js';

/**
 * Java and Kotlin imports between files of the repository.
 *
 * An import names a type, and a file declares its package and its top-level
 * types, so the two are matched by fully qualified name. Types of the same
 * package need no import and leave no edge: those files share a directory, so
 * the grouped diagram loses nothing.
 */

export interface JvmImport {
  /** Dotted name, without the trailing `.*`. */
  readonly path: string;
  readonly wildcard: boolean;
  readonly isStatic: boolean;
  readonly line: number;
}

export interface JvmFileHeader {
  readonly packageName: string;
  /** Top-level types; in Kotlin also functions, properties and type aliases, which are importable. */
  readonly declares: readonly string[];
  readonly imports: readonly JvmImport[];
  /** Capitalised names the file uses. Read only when a `.*` import has to be matched to a type. */
  readonly uses: ReadonlySet<string>;
}

const NAME_TYPES = new Set(['scoped_identifier', 'qualified_identifier', 'identifier']);
const compact = (text: string): string => text.replace(/\s+/g, '');

function declaredName(node: SyntaxNode): string | undefined {
  const name = field(node, 'name') ?? namedChildren(node).find((child) => child.type === 'identifier' || child.type === 'type_identifier' || child.type === 'simple_identifier');
  if (name !== undefined) return name.text;
  // Kotlin: `val x: T = ...` keeps its name in a variable_declaration.
  const variable = namedChildren(node).find((child) => child.type === 'variable_declaration');
  return variable === undefined ? undefined : namedChildren(variable)[0]?.text;
}

const DECLARATIONS = new Set([
  'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'annotation_type_declaration',
  'object_declaration', 'function_declaration', 'property_declaration', 'type_alias',
]);

export function readJvmHeader(root: SyntaxNode): JvmFileHeader {
  let packageName = '';
  const declares = new Set<string>();
  const imports: JvmImport[] = [];
  const visit = (parent: SyntaxNode): void => {
    for (const node of namedChildren(parent)) {
      if (node.type === 'package_declaration' || node.type === 'package_header') {
        packageName = compact(namedChildren(node).find((child) => NAME_TYPES.has(child.type))?.text ?? '');
      } else if (node.type === 'import_list') {
        visit(node);
      } else if (node.type === 'import_declaration' || node.type === 'import' || node.type === 'import_header') {
        const name = namedChildren(node).find((child) => NAME_TYPES.has(child.type));
        if (name === undefined) continue;
        imports.push({
          path: compact(name.text),
          wildcard: namedChildren(node).some((child) => child.type === 'asterisk') || /\.\s*\*\s*;?\s*$/.test(node.text),
          isStatic: children(node).some((child) => child.type === 'static'),
          line: lineOf(node),
        });
      } else if (DECLARATIONS.has(node.type)) {
        const name = declaredName(node);
        if (name !== undefined) declares.add(name);
      }
    }
  };
  visit(root);
  const uses = new Set<string>();
  if (imports.some((item) => item.wildcard)) {
    for (const node of descendants(root, ['type_identifier', 'identifier', 'simple_identifier'])) {
      if (/^\p{Lu}/u.test(node.text)) uses.add(node.text);
    }
  }
  return { packageName, declares: [...declares], imports, uses };
}

const qualified = (packageName: string, name: string): string => (packageName === '' ? name : `${packageName}.${name}`);

export async function readJvmModules(context: LanguageContext): Promise<LanguageModules | undefined> {
  const files = await context.glob(['**/*.java', '**/*.kt']);
  if (files.length === 0) return undefined;
  if (files.some((file) => file.endsWith('.java'))) await loadGrammar('java');
  if (files.some((file) => file.endsWith('.kt'))) await loadGrammar('kotlin');

  const headers = new Map<string, JvmFileHeader>();
  const gaps: Gap[] = [];
  for (const file of files) {
    const text = await context.read(file);
    if (text === undefined) continue;
    const { header, gap } = withTreeSync(file.endsWith('.kt') ? 'kotlin' : 'java', text, (root) => ({
      header: readJvmHeader(root),
      gap: syntaxErrorGap('deps', file, root, 'Imports'),
    }));
    if (gap !== undefined) gaps.push(gap);
    headers.set(file, header);
  }

  const declaredIn = new Map<string, string[]>();
  const packages = new Map<string, Set<string>>();
  for (const [file, header] of headers) {
    const names = packages.get(header.packageName) ?? new Set<string>();
    packages.set(header.packageName, names);
    for (const name of header.declares) {
      names.add(name);
      const key = qualified(header.packageName, name);
      declaredIn.set(key, [...(declaredIn.get(key) ?? []), file]);
    }
  }

  const buildFiles: BuildFile[] = [];
  for (const file of await context.glob(['**/pom.xml', '**/build.gradle', '**/build.gradle.kts'])) {
    const contents = await context.read(file);
    if (contents !== undefined) buildFiles.push({ path: file, contents });
  }
  const scope = buildModuleScope(buildFiles);

  /**
   * Two build modules may declare the same class. The importer sees its own,
   * then one it depends on; test sources never reach production code.
   */
  const visible = (from: string, candidates: readonly string[]): string | undefined => {
    const others = candidates.filter((file) => file !== from);
    if (others.length <= 1) return others[0] ?? candidates[0];
    const own = scope.moduleOf(from);
    const tiers = [
      others.filter((file) => scope.moduleOf(file) === own),
      others.filter((file) => scope.reaches(own, scope.moduleOf(file))),
      others,
    ];
    const tier = tiers.find((items) => items.length > 0) as readonly string[];
    if (tier.length === 1) return tier[0];
    const production = tier.filter((file) => !/(?:^|\/)src\/\w*[tT]est\w*\//.test(file));
    return production.length === 1 ? production[0] : undefined;
  };

  /** The file declaring the longest prefix of a dotted name: nested types and static members hang off it. */
  const fileOf = (from: string, name: string): string | 'ambiguous' | undefined => {
    for (let end = name.length; end > 0; end = name.lastIndexOf('.', end - 1)) {
      const candidates = declaredIn.get(name.slice(0, end));
      if (candidates !== undefined) return visible(from, candidates) ?? 'ambiguous';
    }
    return undefined;
  };

  /** Whether a name belongs to a package of this repository although no scanned file declares it. */
  const insideRepository = (name: string): boolean => {
    for (let end = name.lastIndexOf('.'); end > 0; end = name.lastIndexOf('.', end - 1)) {
      if (packages.has(name.slice(0, end))) return /^\p{Lu}/u.test(name.slice(end + 1));
    }
    return false;
  };

  const totals = { java: { external: 0, unresolved: 0 }, kotlin: { external: 0, unresolved: 0 } };
  const entries: ModuleEntry[] = [];
  for (const [file, header] of headers) {
    const language = file.endsWith('.kt') ? 'kotlin' : 'java';
    const collector = new ImportCollector(file);
    const unresolved: { name: string; line: number }[] = [];
    const explicit = new Set(header.imports.filter((item) => !item.wildcard).map((item) => item.path.slice(item.path.lastIndexOf('.') + 1)));
    const own = packages.get(header.packageName);
    for (const item of header.imports) {
      const source = { file, line: item.line };
      const names = item.wildcard && !declaredIn.has(item.path) ? packages.get(item.path) : undefined;
      if (names !== undefined) {
        // `import a.b.*` names a package. The types it brings in are the ones
        // the file uses and nothing nearer declares, so these edges are inferred.
        for (const name of names) {
          if (!header.uses.has(name) || explicit.has(name) || own?.has(name) === true) continue;
          const target = fileOf(file, qualified(item.path, name));
          if (target !== undefined && target !== 'ambiguous') collector.add(target, source, true);
        }
        continue;
      }
      const target = fileOf(file, item.path);
      if (target === 'ambiguous' || (target === undefined && insideRepository(item.path))) unresolved.push({ name: item.path, line: item.line });
      else if (target === undefined) totals[language].external += 1;
      else collector.add(target, source);
    }
    if (unresolved.length > 0) {
      totals[language].unresolved += unresolved.length;
      gaps.push(unresolvedImportGap(file, unresolved.map((item) => item.name), unresolved[0]?.line));
    }
    entries.push(moduleEntry({ module: file, language, source: { file, line: 1 }, imports: collector }));
  }

  const coverage = (['java', 'kotlin'] as const).flatMap((language) => {
    const count = files.filter((file) => file.endsWith(language === 'kotlin' ? '.kt' : '.java')).length;
    if (count === 0) return [];
    const own = entries.filter((entry) => entry.language === language);
    return [{
      language: language === 'java' ? 'Java' : 'Kotlin', status: 'read' as const, files: count, modules: own.length,
      internal: countInternal(own), ...totals[language],
      note: 'Classes of one package use each other without an import, so such uses are not shown.',
    }];
  });
  return { provider: 'jvm-imports', entries, gaps, coverage };
}
