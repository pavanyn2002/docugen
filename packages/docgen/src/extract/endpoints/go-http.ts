import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  findGoFunctions,
  GO_IGNORE,
  goPackageName,
  maskGoStrings,
  readGoImports,
  stripGoComments,
} from '../go-source.js';
import { joinPath } from './paths.js';
import { GoConstantTable, readGoConstants } from './go-constants.js';
import type { GoConstantFile } from './go-constants.js';
import { evaluateGoRouteGraph, GO_FRAMEWORK_IMPORTS, goDirOf } from './go-routes.js';
import type { GoFileAnalysis, GoFramework, RawGoRoute } from './go-routes.js';

/**
 * Go HTTP endpoints: Gin, Echo, Fiber, chi, and net/http method patterns.
 *
 * Read without a Go parser, so every entry is `regex` / low certainty. The
 * declaration is the easy part; the mount prefix is the hard one, because a Go
 * route file almost never names its own URL — `main` builds a group and hands
 * it to a `Register` function in another package. `go-routes.ts` follows that
 * hand-off; this file does the file reading and turns what was found into
 * entries.
 */

export interface GoEndpointsResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** Routers actually seen, e.g. `['gin']`. Sorted. */
  readonly frameworks: readonly string[];
}

const EMPTY: GoEndpointsResult = Object.freeze({ found: false, entries: [], gaps: [], frameworks: [] });

/**
 * Read one Go file. Returns undefined when it imports no supported router —
 * such a file cannot declare a route, and scanning it for `x.GET(` would only
 * find HTTP *clients*.
 */
export function analyseGoFile(file: string, rawContents: string): GoFileAnalysis | undefined {
  const stripped = stripGoComments(rawContents);
  const imports = readGoImports(stripped);
  const masked = maskGoStrings(stripped);

  const frameworks = new Set<GoFramework>();
  for (const importPath of imports.values()) {
    for (const [fragment, framework] of GO_FRAMEWORK_IMPORTS) {
      if (importPath !== fragment && !importPath.startsWith(`${fragment}/`)) continue;
      // Nearly every Go server imports net/http for status codes. It only
      // counts as a router when the file builds a mux or registers on one.
      if (framework === 'net/http' && !/\bNewServeMux\s*\(|\bhttp\.Handle(?:Func)?\s*\(/.test(masked)) continue;
      frameworks.add(framework);
    }
  }
  if (frameworks.size === 0) return undefined;

  return {
    file,
    dir: goDirOf(file),
    packageName: goPackageName(stripped),
    stripped,
    masked,
    imports,
    functions: findGoFunctions(masked),
    frameworks: [...frameworks].sort(compareStrings),
  };
}

/**
 * Evaluate analysed files into endpoint entries. Pure: no file system.
 *
 * `constants` are the string constants of every Go file in the repository,
 * router-importing or not; without them only the analysed files' own are known.
 */
export function evaluateGoRoutes(
  analyses: readonly GoFileAnalysis[],
  constants: readonly GoConstantFile[] = analyses.map((analysis) => readGoConstants(analysis.file, analysis.stripped)),
): {
  entries: readonly EndpointEntry[];
  gaps: readonly Gap[];
} {
  const ordered = [...analyses].sort((a, b) => compareStrings(a.file, b.file));
  const { routes, gaps } = evaluateGoRouteGraph(ordered, new GoConstantTable(constants));

  const entries = collapseTrailingSlashTwins(dropHelperTwins(routes)).map((route): EndpointEntry => {
    const fullPath = joinPath('', route.rawPath);
    return {
      id: `endpoint:${route.method}:${fullPath}`,
      source: route.source,
      extractionMethod: 'regex',
      certainty: 'low',
      method: route.method,
      path: fullPath,
      params: goParams(fullPath),
      middleware: route.middleware,
      ...(route.handler === undefined ? {} : { handler: route.handler }),
      ...(route.resolved ? {} : { finalPathResolved: false }),
    };
  });

  return {
    entries: entries.sort(
      (a, b) =>
        compareStrings(a.method, b.method) ||
        compareStrings(a.path, b.path) ||
        compareStrings(a.source.file, b.source.file) ||
        (a.source.line ?? 0) - (b.source.line ?? 0),
    ),
    gaps: uniqueGaps(gaps).sort(
      (a, b) =>
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.message, b.message),
    ),
  };
}

export async function extractGoEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<GoEndpointsResult> {
  const files = (
    await fg(['**/*.go'], { cwd: args.root, ignore: [...args.exclude, ...GO_IGNORE], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);
  if (files.length === 0) return EMPTY;

  const analyses: GoFileAnalysis[] = [];
  // Constants come from every file: PhotoPrism's `config.ApiUri` lives in a
  // package that imports no router, yet names the prefix of the whole API.
  const constants: GoConstantFile[] = [];
  for (const relative of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    const analysis = analyseGoFile(relative, contents);
    if (analysis !== undefined) analyses.push(analysis);
    constants.push(readGoConstants(relative, analysis?.stripped ?? contents));
  }
  if (analyses.length === 0) return EMPTY;

  const { entries, gaps } = evaluateGoRoutes(analyses, constants);
  // A router import with no registration at all (a middleware package, say) is
  // not an endpoint source; reporting it as one would produce an empty section.
  if (entries.length === 0 && gaps.length === 0) return EMPTY;

  const frameworks = [...new Set(analyses.flatMap((analysis) => analysis.frameworks))].sort(compareStrings);
  return { found: true, entries, gaps, frameworks };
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
 *   Gin / Echo / Fiber   /users/:id   /files/*filepath
 *   chi / net/http       /users/{id}  /users/{id:[0-9]+}  /files/{path...}
 */
export function goParams(routePath: string): readonly string[] {
  const names: string[] = [];
  for (const segment of routePath.split('/')) {
    const colon = /^[:*]([A-Za-z_]\w*)/.exec(segment);
    if (colon?.[1] !== undefined) {
      names.push(colon[1]);
      continue;
    }
    const brace = /^\{([A-Za-z_]\w*)(?::[^}]*|\.\.\.)?\}$/.exec(segment);
    if (brace?.[1] !== undefined) names.push(brace[1]);
  }
  return names;
}
