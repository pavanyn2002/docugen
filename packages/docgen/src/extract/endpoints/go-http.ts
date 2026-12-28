import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { loadGrammar, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { joinPath } from './paths.js';
import { GoConstantTable, goConstantsOf } from './go-constants.js';
import type { GoConstantFile } from './go-constants.js';
import { frameworkFamilyOfImport } from './go-frameworks.js';
import type { GoFramework } from './go-frameworks.js';
import { GoDirResolver, goDirOf, importAliases } from './go-packages.js';
import { compareGaps, evaluateGoRouteGraph, provenWrapperDirs } from './go-routes.js';
import type { GoFileAnalysis, RawGoRoute } from './go-routes.js';
import { goFileModel } from './go-syntax.js';
import { fillGoShapes } from '../shapes/go.js';

/**
 * Go HTTP endpoints: Gin, Echo, Fiber, chi, gorilla/mux, httprouter and
 * `net/http` (with Go 1.22 method patterns).
 *
 * Each Go file is parsed with tree-sitter's Go grammar (`ast`, high
 * certainty). The declaration is the easy part; the mount prefix is the hard
 * one, because a Go route file almost never names its own URL — `main` builds
 * a group and hands it to a `Register` function in another package.
 * go-routes.ts follows that hand-off; this file reads the files and turns what
 * was found into entries.
 */

export interface GoEndpointsResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** Routers actually seen, e.g. `['gin']`. Sorted. */
  readonly frameworks: readonly string[];
  /** Structs only referred to from fields of the entries' shapes (shapes/go.ts). */
  readonly shapes?: readonly ShapeRef[];
}

/** Globs every Go extractor skips: tests and vendored third-party code are not the repo's own surfaces. */
export const GO_ENDPOINT_IGNORE: readonly string[] = Object.freeze(['**/*_test.go', '**/vendor/**', '**/testdata/**']);

const EMPTY: GoEndpointsResult = Object.freeze({ found: false, entries: [], gaps: [], frameworks: [] });

/** Names under which a framework is reported, e.g. in the tech-stack page. */
const FRAMEWORK_LABELS: Readonly<Record<GoFramework, string>> = {
  gin: 'gin',
  echo: 'echo',
  fiber: 'fiber',
  chi: 'chi',
  'net/http': 'net/http',
  gorilla: 'gorilla-mux',
  httprouter: 'httprouter',
};

/** A cheap test before parsing: a file that mentions no router package and declares no constant needs no tree. */
const WORTH_PARSING = /"(?:github\.com\/(?:gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorilla\/mux|julienschmidt\/httprouter)[^"]*|net\/http)"|\bconst\b|\[\]\s*string\s*\{/;

interface ParsedGoFile {
  readonly analysis?: GoFileAnalysis;
  readonly constants: GoConstantFile;
  readonly packageName: string | undefined;
  readonly imports: readonly string[];
}

/**
 * How a file that imports no router is read once wrapper types are proven:
 * `user` — it imports a wrapper's package, so it may register routes through
 * it (read and audited like a router file); `support` — it sits in a
 * wrapper's package, so its types and methods (a combo) are needed for
 * lookups only.
 */
type WrapperRole = 'user' | 'support';

function parseTree(file: string, root: SyntaxNode, role?: WrapperRole): ParsedGoFile {
  const model = goFileModel(file, root);
  const constants = goConstantsOf(model);
  const frameworks = detectFrameworks(model.imports, root);
  const imports = model.imports.map((item) => item.path);
  if (frameworks.length === 0 && role === 'user') {
    const syntaxGap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
    return {
      constants,
      packageName: model.packageName,
      imports,
      analysis: { file, dir: goDirOf(file), packageName: model.packageName, model, frameworks, ...(syntaxGap === undefined ? {} : { syntaxGap }) },
    };
  }
  if (frameworks.length === 0) {
    // Handlers kept apart from the routes (`func (h *Handler) list(w http.ResponseWriter, ...)`).
    if (role === undefined && !model.imports.some((item) => item.path === 'net/http')) return { constants, packageName: model.packageName, imports };
    return { constants, packageName: model.packageName, imports, analysis: { file, dir: goDirOf(file), packageName: model.packageName, model, frameworks, support: true } };
  }
  const syntaxGap = syntaxErrorGap('endpoints', file, root, 'Endpoints');
  return {
    constants,
    packageName: model.packageName,
    imports,
    analysis: {
      file,
      dir: goDirOf(file),
      packageName: model.packageName,
      model,
      frameworks,
      ...(syntaxGap === undefined ? {} : { syntaxGap }),
    },
  };
}

/**
 * The routers a file imports. Nearly every Go server imports net/http for
 * status codes, so it counts as a router only when the file builds a mux,
 * registers on the default one, or declares a `*http.ServeMux`.
 */
function detectFrameworks(imports: GoFileAnalysis['model']['imports'], root: SyntaxNode): GoFramework[] {
  const found = new Set<GoFramework>();
  const aliases = importAliases(imports);
  for (const [alias, importPath] of aliases) {
    const framework = frameworkFamilyOfImport(importPath);
    if (framework === undefined) continue;
    if (framework === 'net/http' && (importPath !== 'net/http' || !usesServeMux(root, alias))) continue;
    found.add(framework);
  }
  return [...found].sort(compareStrings);
}

function usesServeMux(root: SyntaxNode, alias: string): boolean {
  for (const node of root.descendantsOfType(['selector_expression', 'qualified_type'])) {
    if (node === null) continue;
    const operand = node.childForFieldName('operand') ?? node.childForFieldName('package');
    const name = node.childForFieldName('field') ?? node.childForFieldName('name');
    if (operand?.text !== alias || name === null) continue;
    if (/^(?:NewServeMux|Handle|HandleFunc|ServeMux)$/.test(name.text)) return true;
  }
  return false;
}

/**
 * Read one Go file. Returns undefined when it imports no supported router —
 * such a file cannot declare a route, and scanning it for `x.GET(` would only
 * find HTTP *clients*. The Go grammar must be loaded (`await loadGrammar('go')`).
 */
export function analyseGoFile(file: string, rawContents: string): GoFileAnalysis | undefined {
  const analysis = withTreeSync('go', rawContents, (root) => parseTree(file, root).analysis);
  return analysis?.support === true ? undefined : analysis;
}

/**
 * Like {@link analyseGoFile}, but also returns a file that imports only
 * `net/http`, marked `support`, so the handlers it declares can be found.
 */
export function analyseGoSupportFile(file: string, rawContents: string): GoFileAnalysis | undefined {
  return withTreeSync('go', rawContents, (root) => parseTree(file, root).analysis);
}

/**
 * Evaluate analysed files into endpoint entries. Pure: no file system.
 *
 * `constants` are the string constants of every Go file in the repository,
 * router-importing or not; without them only the analysed files' own are known.
 */
export function evaluateGoRoutes(
  analyses: readonly GoFileAnalysis[],
  constants: readonly GoConstantFile[] = analyses.map((analysis) => goConstantsOf(analysis.model)),
  packageNames: ReadonlyMap<string, string> = new Map(),
): {
  entries: readonly EndpointEntry[];
  gaps: readonly Gap[];
} {
  const ordered = [...analyses].sort((a, b) => compareStrings(a.file, b.file));
  const { routes, gaps } = evaluateGoRouteGraph(ordered, new GoConstantTable(constants), packageNames);

  const entries = uniqueEntries(collapseTrailingSlashTwins(dropHelperTwins(routes)).map(toEntry));
  return {
    entries: entries.sort(
      (a, b) =>
        compareStrings(a.method, b.method) ||
        compareStrings(a.path, b.path) ||
        compareStrings(a.source.file, b.source.file) ||
        (a.source.line ?? 0) - (b.source.line ?? 0),
    ),
    gaps: uniqueGaps(gaps).sort(compareGaps),
  };
}

function toEntry(route: RawGoRoute): EndpointEntry {
  const fullPath = joinPath('', route.rawPath);
  // A route whose handler upgrades the connection is one WebSocket endpoint, not a GET plus a WS.
  const method: HttpMethod = route.websocket === true ? 'WS' : route.method;
  return {
    id: `endpoint:${method}:${fullPath}`,
    source: route.source,
    extractionMethod: 'ast',
    certainty: 'high',
    method,
    path: fullPath,
    params: goParams(fullPath),
    middleware: route.middleware,
    ...(route.handler === undefined ? {} : { handler: route.handler }),
    ...(route.resolved ? {} : { finalPathResolved: false }),
    ...(route.websocket === true ? { protocol: 'websocket' as const } : {}),
    ...(route.constrained === true ? { requestConstrained: true } : {}),
    ...(route.requestShape === undefined ? {} : { requestShape: route.requestShape }),
    ...(route.responseShape === undefined ? {} : { responseShape: route.responseShape }),
  };
}

export async function extractGoEndpoints(args: { root: string; exclude: readonly string[] }): Promise<GoEndpointsResult> {
  const files = (await fg(['**/*.go'], { cwd: args.root, ignore: [...args.exclude, ...GO_ENDPOINT_IGNORE], onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);
  if (files.length === 0) return EMPTY;
  await loadGrammar('go');

  const analyses: GoFileAnalysis[] = [];
  // Constants come from every file: PhotoPrism's `config.ApiUri` lives in a
  // package that imports no router, yet names the prefix of the whole API.
  const constants: GoConstantFile[] = [];
  const packageNames = new Map<string, string>();
  // Files read without an analysis, with their imports, in case a wrapper type is proven.
  const unread: { relative: string; imports: readonly string[] }[] = [];
  for (const relative of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    const dir = goDirOf(relative);
    if (!WORTH_PARSING.test(contents)) {
      const packageName = /^package\s+([A-Za-z_]\w*)/m.exec(contents)?.[1];
      if (packageName !== undefined && !packageNames.has(dir)) packageNames.set(dir, packageName);
      unread.push({ relative, imports: importPathsOf(contents) });
      continue;
    }
    const parsed = withTreeSync('go', contents, (root) => parseTree(relative, root));
    if (parsed.packageName !== undefined && !packageNames.has(dir)) packageNames.set(dir, parsed.packageName);
    if (parsed.analysis !== undefined) analyses.push(parsed.analysis);
    else unread.push({ relative, imports: parsed.imports });
    constants.push(parsed.constants);
  }
  if (!analyses.some((analysis) => analysis.support !== true)) return EMPTY;
  await readWrapperFiles(args.root, analyses, constants, packageNames, unread);

  // Import aliases are resolved again with every package's real name.
  const evaluated = evaluateGoRoutes(analyses, constants, packageNames);
  const gaps = evaluated.gaps;
  // Request / response shapes get their fields from the structs they name (shapes/go.ts).
  const shaped = fillGoShapes(evaluated.entries, {
    files,
    packageNames,
    read: (file) => {
      try {
        return readFileSync(path.join(args.root, file), 'utf8');
      } catch {
        return undefined;
      }
    },
  });
  const entries = shaped.entries;
  // A router import with no registration at all (a middleware package, say) is
  // not an endpoint source; reporting it as one would produce an empty section.
  if (entries.length === 0 && gaps.filter((gap) => gap.kind !== 'source-syntax-error').length === 0) return EMPTY;

  const frameworks = [...new Set(analyses.flatMap((analysis) => analysis.frameworks.map((id) => FRAMEWORK_LABELS[id])))].sort(compareStrings);
  return { found: true, entries, gaps, frameworks, ...(shaped.shapes.length === 0 ? {} : { shapes: shaped.shapes }) };
}

/**
 * Once router wrapper types are proven (go-wrappers.ts), files that import a
 * wrapper's package register routes through it without importing any router,
 * and the wrapper's own package may keep needed types (a combo) in files with
 * no router import. Read those too: the first as router files, the second for
 * lookups. A support file (`net/http` only) that imports a wrapper's package
 * becomes a router file.
 */
async function readWrapperFiles(
  root: string,
  analyses: GoFileAnalysis[],
  constants: readonly GoConstantFile[],
  packageNames: ReadonlyMap<string, string>,
  unread: readonly { relative: string; imports: readonly string[] }[],
): Promise<void> {
  const dirs = provenWrapperDirs(analyses, constants, packageNames);
  if (dirs.size === 0) return;
  const resolver = new GoDirResolver(packageNames.keys());
  const usesWrapper = (imports: readonly string[]): boolean => imports.some((importPath) => dirs.has(resolver.resolve(importPath) ?? '\u0000'));
  analyses.forEach((analysis, index) => {
    if (analysis.support !== true || !usesWrapper(analysis.model.imports.map((item) => item.path))) return;
    const { support: _support, ...rest } = analysis;
    analyses[index] = rest;
  });
  for (const item of unread) {
    const role: WrapperRole | undefined = usesWrapper(item.imports) ? 'user' : dirs.has(goDirOf(item.relative)) ? 'support' : undefined;
    if (role === undefined) continue;
    let contents: string;
    try {
      contents = await fs.readFile(path.join(root, item.relative), 'utf8');
    } catch {
      continue;
    }
    const parsed = withTreeSync('go', contents, (tree) => parseTree(item.relative, tree, role));
    if (parsed.analysis !== undefined) analyses.push(parsed.analysis);
  }
}

/** The import paths of a Go file, read from its import declarations without parsing it. */
function importPathsOf(contents: string): string[] {
  const found: string[] = [];
  for (const match of contents.matchAll(/^import\s*\(([\s\S]*?)\)/gm)) for (const item of (match[1] ?? '').matchAll(/"([^"\n]+)"/g)) found.push(item[1] as string);
  for (const match of contents.matchAll(/^import\s+(?:[\w.]+\s+)?"([^"\n]+)"/gm)) found.push(match[1] as string);
  return found;
}

/**
 * A registration function reached twice — once per router handed to it, or
 * once from its caller and once more on its own — reports the same computed
 * path twice. One gap per kind, site and message is enough.
 */
function uniqueGaps(gaps: readonly Gap[]): Gap[] {
  const seen = new Set<string>();
  return gaps.filter((gap) => {
    const key = [gap.kind, gap.source?.file ?? '', gap.source?.line ?? 0, gap.message].join('\u0000');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** One WebSocket entry per site: `Match(["GET", "POST"], "/ws", upgrade)` is still one connection endpoint. */
function uniqueEntries(entries: readonly EndpointEntry[]): EndpointEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (entry.method !== 'WS') return true;
    const key = `${entry.path}\u0000${entry.source.file}\u0000${entry.source.line ?? 0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A route whose path went through a helper read as the identity, landing on
 * the same method and path as one written plainly, is that helper's other
 * case — PhotoPrism registers `/sw.js` and, only `if conf.BaseUri("") != ""`,
 * `conf.BaseUri("/sw.js")` again under the configured base path. Reporting the
 * pair as competing handlers would be a finding the code does not support; the
 * plain route is kept and the helper site keeps its `go-route-path-helper` gap.
 */
function dropHelperTwins(routes: readonly RawGoRoute[]): readonly RawGoRoute[] {
  const keyOf = (route: RawGoRoute): string => `${route.method}\u0000${joinPath('', route.rawPath)}\u0000${route.resolved}`;
  const plain = new Set(routes.filter((route) => route.viaHelper !== true).map(keyOf));
  return routes.filter((route) => route.viaHelper !== true || !plain.has(keyOf(route)));
}

/**
 * `router.POST("", h)` next to `router.POST("/", h)` is one endpoint written
 * twice so that both spellings answer without a redirect. docgen's paths drop
 * the trailing slash, so left alone the pair would collide and be reported as
 * competing handlers — a finding the code does not support. The earlier of the
 * two is kept. Two registrations of the *same* spelling are a real duplicate
 * and both survive.
 */
function collapseTrailingSlashTwins(routes: readonly RawGoRoute[]): readonly RawGoRoute[] {
  const ordered = [...routes].sort(
    (a, b) => compareStrings(a.source.file, b.source.file) || (a.source.line ?? 0) - (b.source.line ?? 0),
  );
  const kept = new Map<string, RawGoRoute[]>();
  for (const route of ordered) {
    const key = `${route.method}\u0000${joinPath('', route.rawPath)}\u0000${route.resolved}`;
    const bucket = kept.get(key) ?? [];
    const site = (item: RawGoRoute): string => `${item.source.file}:${item.source.line ?? 0}`;
    const endsWithSlash = (item: RawGoRoute): boolean => item.rawPath.endsWith('/');

    if (bucket.some((item) => site(item) === site(route))) continue;
    if (bucket.length > 0 && !bucket.some((item) => endsWithSlash(item) === endsWithSlash(route))) continue;
    bucket.push(route);
    kept.set(key, bucket);
  }
  return [...kept.values()].flat();
}

/**
 * Dynamic segment names across the Go routers:
 *
 *   Gin / Echo / Fiber / httprouter   /users/:id   /files/*filepath
 *   chi / net/http / gorilla/mux      /users/{id}  /users/{id:[0-9]+}  /files/{path...}
 *
 * A brace parameter may be part of a segment (`/{name}_{version}.deb`), and its
 * expression may hold braces and slashes of its own (`{id:(@[a-z]+/)?[a-z]+}`).
 */
export function goParams(routePath: string): readonly string[] {
  const names: string[] = [];
  let index = 0;
  while (index < routePath.length) {
    const char = routePath[index];
    if (char === '{') {
      const end = closingBrace(routePath, index);
      if (end < 0) break;
      const name = /^([A-Za-z_][\w-]*)(?::|\.\.\.$|$)/.exec(routePath.slice(index + 1, end))?.[1];
      if (name !== undefined) names.push(name);
      index = end + 1;
      continue;
    }
    if ((char === ':' || char === '*') && (index === 0 || routePath[index - 1] === '/')) {
      const name = /^[A-Za-z_]\w*/.exec(routePath.slice(index + 1))?.[0];
      if (name !== undefined) names.push(name);
    }
    index += 1;
  }
  return names;
}

function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}' && (depth -= 1) === 0) return index;
  }
  return -1;
}
