import type { Gap } from '../../types/core.js';
import type { ModuleEntry } from '../../types/entries.js';
import { resolveImport } from '../../util/modules.js';
import { aliasCandidates, loadPathAliases } from '../../util/tsconfig.js';
import type { PathAlias } from '../../util/tsconfig.js';
import { literalString, parseSourceFile, ts } from '../../util/ts-ast.js';
import { countInternal, directoryOf, under, unresolvedImportGap } from './shared.js';
import type { LanguageContext, LanguageModules } from './shared.js';

/** Non-code imports: real in a bundler, but not edges in a module graph. */
const ASSET_EXTENSION =
  /\.(?:json|css|scss|sass|less|styl|pcss|postcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|md|mdx|txt|ya?ml|graphql|gql|wasm|html)$/i;

/**
 * Single-file components the graph does not parse. Importing one is an edge to
 * a module the graph cannot see, not an unresolved import: on directus and koel
 * these were 600 of 680 "unresolved" imports, burying the ones that matter.
 */
const COMPONENT_EXTENSION = /\.(?:vue|svelte|astro)$/i;

/** JavaScript and TypeScript imports, one module per file. */
export async function readJavaScriptModules(root: string, context: LanguageContext): Promise<LanguageModules | undefined> {
  const files = await context.glob(['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}']);
  if (files.length === 0) return undefined;

  const fileSet = new Set(files);
  let componentImports = 0;
  let external = 0;
  let unresolvedCount = 0;
  const componentKinds = new Set<string>();
  const aliases = await loadPathAliases(root);
  // `baseUrl` lets any bare specifier name a file under it, so it cannot tell
  // `react` from `src/app`: only a file that exists does.
  const declaredAliases = aliases.filter((alias) => alias.fallback !== true);
  const directories = new Set(files.flatMap((file) => ancestorsOf(file)));
  const baseUrls = aliases.filter((alias) => alias.fallback === true);
  /** `src/app/Modal.module.css` through `baseUrl`: a stylesheet or component below a directory that exists there. */
  const isFileUnderBaseUrl = (specifier: string, from: string): boolean =>
    specifier.includes('/') && (ASSET_EXTENSION.test(specifier) || COMPONENT_EXTENSION.test(specifier)) &&
    aliasCandidates(specifier, baseUrls, from).some((candidate) =>
      directories.has(candidate.slice(0, candidate.length - specifier.length + specifier.indexOf('/'))));
  const conventions = nuxtAliases(await context.glob(['**/nuxt.config.{ts,js,mjs}']));
  const entries: ModuleEntry[] = [];
  const gaps: Gap[] = [];

  for (const relative of files) {
    const contents = await context.read(relative);
    if (contents === undefined) continue;

    const source = parseSourceFile(relative, contents);
    const internal = new Set<string>();
    const inferred = new Set<string>();
    const externals = new Set<string>();
    const unresolved: string[] = [];

    for (const written of collectSpecifiers(source)) {
      // `./icon.svg?react` and `./job?worker` ask a bundler how to load the file before the `?`.
      const specifier = written.replace(/\?.*$/, '');
      const isRelative = specifier.startsWith('.');
      const isConventional = !isRelative && aliasCandidates(specifier, conventions, relative).length > 0;
      // An aliased specifier looks external but points inside the repo.
      // Counting `@/lib/db` as a package called `@/lib` invents a dependency
      // that does not exist and drops a real edge from the import graph.
      const isAliased = !isRelative && (isConventional || aliasCandidates(specifier, declaredAliases, relative).length > 0 ||
        isFileUnderBaseUrl(specifier, relative));
      const declared = isRelative || isAliased || aliases.length > declaredAliases.length
        ? resolveModule(relative, specifier, fileSet, aliases)
        : undefined;

      if (!isRelative && !isAliased && declared === undefined) {
        // Trim a deep import to its package name: '@scope/pkg/sub' -> '@scope/pkg'.
        externals.add(packageNameOf(specifier));
        external += 1;
        continue;
      }
      // An imported stylesheet or image is not a module-graph edge, and
      // reporting it as unresolved would bury the imports that matter.
      if (ASSET_EXTENSION.test(specifier)) continue;
      if (COMPONENT_EXTENSION.test(specifier)) {
        componentImports += 1;
        componentKinds.add((/\.(\w+)$/.exec(specifier)?.[1] ?? '').toLowerCase());
        continue;
      }

      const resolved = declared ?? (isConventional ? resolveModule(relative, specifier, fileSet, conventions) : undefined);
      if (resolved === undefined) unresolved.push(specifier);
      else if (resolved !== relative) (declared === undefined ? inferred : internal).add(resolved);
    }

    if (unresolved.length > 0) {
      // Naming the specifiers is what makes this actionable: an import of a
      // directory that does not exist is a real defect, and one of a JSON
      // fixture is noise. Only the reader can tell them apart.
      unresolvedCount += unresolved.length;
      gaps.push(unresolvedImportGap(relative, unresolved));
    }

    const onlyInferred = [...inferred].filter((target) => !internal.has(target)).sort();
    entries.push({
      id: `module:${relative}`,
      source: { file: relative, line: 1 },
      extractionMethod: 'ast',
      certainty: 'high',
      module: relative,
      imports: [...internal, ...onlyInferred].sort(),
      externals: [...externals].sort(),
      ...(onlyInferred.length === 0 ? {} : { inferredImports: onlyInferred }),
    });
  }

  if (componentImports > 0) {
    gaps.push({
      extractor: 'deps',
      kind: 'deps-component-files-not-read',
      message:
        `${componentImports} import(s) of ${[...componentKinds].sort().map((kind) => `.${kind}`).join(', ')} ` +
        'components are not part of the module graph, which reads JavaScript and TypeScript files only.',
    });
  }

  return {
    provider: 'typescript-imports',
    entries,
    gaps,
    coverage: [{
      language: 'JavaScript / TypeScript', status: 'read', files: files.length, modules: entries.length,
      internal: countInternal(entries), external, unresolved: unresolvedCount,
    }],
  };
}

function ancestorsOf(file: string): readonly string[] {
  const found: string[] = [];
  for (let dir = directoryOf(file); dir !== ''; dir = directoryOf(dir)) found.push(dir);
  return found;
}

/** Tried after what `resolveImport` tries: declaration files and the explicit module kinds. */
const MORE_SUFFIXES = ['.d.ts', '.mts', '.cts', '.cjs', '/index.mjs', '/index.mts', '/index.cjs', '/index.d.ts'];

function resolveModule(from: string, specifier: string, files: ReadonlySet<string>, aliases: readonly PathAlias[]): string | undefined {
  const found = resolveImport(from, specifier, files, aliases);
  if (found !== undefined) return found;
  const bare = specifier.replace(/\.[cm]?js$/, '').replace(/\/$/, '');
  for (const suffix of MORE_SUFFIXES) {
    const other = resolveImport(from, `${bare}${suffix}`, files, aliases);
    if (other !== undefined) return other;
  }
  return undefined;
}

/**
 * The aliases Nuxt defines for every project: `~/` and `@/` are the source
 * directory, `~~/` and `@@/` the project root. Its tsconfig says so only after
 * `nuxt prepare` has generated it, and generated files are rarely committed.
 * The source directory is `app/` in Nuxt 4 and the root before it; the file
 * that exists decides. These edges come from a convention, so they are inferred.
 */
function nuxtAliases(configFiles: readonly string[]): readonly PathAlias[] {
  const aliases: PathAlias[] = [];
  for (const dir of [...new Set(configFiles.map(directoryOf))]) {
    const target = (name: string): { prefix: string; suffix: string } => ({ prefix: under(dir, name), suffix: '' });
    const root = { prefix: dir === '' ? '' : `${dir}/`, suffix: '' };
    const base = { suffix: '', hasWildcard: true, ...(dir === '' ? {} : { scope: dir }) };
    for (const prefix of ['~/', '@/']) aliases.push({ ...base, prefix, targets: [target('app/'), target('src/'), root] });
    for (const prefix of ['~~/', '@@/']) aliases.push({ ...base, prefix, targets: [root] });
  }
  // The nearest project first, as for tsconfig scopes.
  return aliases.sort((a, b) => (b.scope?.length ?? 0) - (a.scope?.length ?? 0));
}

/** Static imports, re-exports, `import x = require()`, dynamic imports, and require calls. */
function collectSpecifiers(source: ts.SourceFile): readonly string[] {
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const value = literalString(node.moduleSpecifier);
      if (value !== undefined) specifiers.push(value);
    } else if (ts.isExternalModuleReference(node)) {
      const value = literalString(node.expression);
      if (value !== undefined) specifiers.push(value);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynamicImport || isRequire) {
        const value = literalString(node.arguments[0]);
        if (value !== undefined) specifiers.push(value);
      }
    }
    node.forEachChild(visit);
  };

  visit(source);
  return specifiers;
}

export function packageNameOf(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}
