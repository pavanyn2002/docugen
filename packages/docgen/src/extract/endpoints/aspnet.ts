import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, ShapeRef } from '../../types/entries.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { CSHARP_TREE_IGNORE_GLOBS } from '../csharp-tree.js';
import { isAuthorizationLabel, readAuthorization } from './aspnet-auth.js';
import { expandCustomAttributes } from './aspnet-custom-attributes.js';
import { analyseControllers } from './aspnet-controllers.js';
import { analyseMinimalApis } from './aspnet-minimal.js';
import { buildModel } from './aspnet-model.js';
import type { Model, ProtoFile } from './aspnet-model.js';
import { isHub } from './aspnet-signalr.js';
import { readCsFile } from './aspnet-syntax.js';
import type { CsExpr, CsFile, CsFunction, CsType } from './aspnet-syntax.js';
import { visitExpressions, visitStatementExpressions } from './aspnet-values.js';
import { PROJECT_FILE_GLOBS } from '../schema/efcore-projects.js';
import { fillCSharpShapes } from '../shapes/csharp.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * ASP.NET Core endpoints: controllers, minimal APIs, SignalR hubs and gRPC
 * services, read from C# syntax trees (`ast`, high certainty).
 *
 * Each relevant file is parsed once into a plain-data model
 * (aspnet-syntax.ts). Controllers take their URLs from attributes on a class
 * hierarchy (aspnet-controllers.ts) or from conventional patterns
 * (aspnet-conventional.ts); minimal APIs, hubs and gRPC services from
 * following route builders through the program (aspnet-minimal.ts).
 *
 * Test projects and build output are never read. A test project routinely
 * declares a stub controller, and `obj/` holds generated copies of real ones.
 */

export interface AspNetResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** Types only referred to from fields of the entries' shapes (shapes/csharp.ts). */
  readonly shapes?: readonly ShapeRef[];
}

const EMPTY: AspNetResult = { found: false, entries: [], gaps: [] };

/**
 * Cheap pre-filter: a file with none of these cannot contribute an endpoint,
 * a route constant, a hub or gRPC service, or the configuration the readers use.
 */
const RELEVANT =
  /\[\s*(?:Http[A-Z]|Route\b|ApiController\b|AcceptVerbs\b|Authorize\b|AllowAnonymous\b|Area\b|ApiExplorerSettings\b)|\.\s*Map[A-Z]\w*\s*[<(]|\bUse(?:Endpoints|Mvc)\b|\bconst\s+string\b|\bstatic\s+readonly\s+string\b|\bICarterModule\b|\bEndpoint(?:WithoutRequest)?\s*<|:\s*[\w.]*Controller(?:Base)?\b|\b(?:IEndpointRouteBuilder|RouteGroupBuilder|WebApplication|IApplicationBuilder)\b|:\s*(?:[\w.]*\.)?Hub\b|:\s*[\w.]+\.\w+Base\b|\bAddAuthorization|\bFallbackPolicy\b|\b(?:Try)?Add(?:Keyed)?(?:Scoped|Transient|Singleton)\s*</;

/** Load the C# grammar; {@link analyseAspNetSources} needs it loaded. */
export function loadAspNetGrammar(): Promise<void> {
  return loadGrammar('c_sharp');
}

/**
 * Analyse sources already in memory: repo-relative path → contents. `.cs`
 * files are read, `.proto` files give gRPC packages, and `.csproj` paths mark
 * project directories (their contents are not needed). The C# grammar must be
 * loaded first ({@link loadAspNetGrammar}).
 */
export function analyseAspNetSources(files: ReadonlyMap<string, string>): AspNetResult {
  const sorted = [...files].sort(([a], [b]) => compareStrings(a, b));
  const sources = sorted.filter(([file]) => file.endsWith('.cs'));
  const relevant = sources.filter(([, contents]) => RELEVANT.test(contents));
  if (relevant.length === 0) return EMPTY;
  const parsed = expandCustomAttributes(withBaseControllers(withMappedClasses(relevant.map(([file, contents]) => readCsFile(file, contents)), sources), sources), sources);
  const protos: ProtoFile[] = sorted.filter(([file]) => file.endsWith('.proto')).map(([file, text]) => ({ file, text }));
  const projects = sorted.filter(([file]) => file.endsWith('.csproj')).map(([file]) => path.posix.dirname(file)).map((dir) => (dir === '.' ? '' : dir));

  const model = buildModel(parsed, projects, protos);
  const functions = parsed.flatMap((file) => file.functions);
  const auth = readAuthorization(model, functions);
  const minimal = analyseMinimalApis(model, functions, auth, registeredServices(functions));
  const controllers = analyseControllers(model, auth, { conventional: minimal.conventional, conventions: minimal.controllerConventions });

  const authorized = new Set(minimal.authorizedProjects);
  const entries = [...controllers.entries, ...minimal.entries]
    .map((entry) => withFallback(entry, auth.fallbackFor(entry.source.file, authorized)))
    .sort(
      (a, b) =>
        compareStrings(a.path, b.path) ||
        compareStrings(a.method, b.method) ||
        compareStrings(a.source.file, b.source.file) ||
        (a.source.line ?? 0) - (b.source.line ?? 0),
    );
  const gaps = [
    ...controllers.gaps,
    ...minimal.gaps,
    ...unmappedClasses(model, parsed, minimal.mappedTypes),
    ...parsed.flatMap((file) => (file.syntaxGap === undefined ? [] : [file.syntaxGap])),
  ].sort(
    (a, b) =>
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
      (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
      compareStrings(a.message, b.message),
  );
  return entries.length === 0 && gaps.length === 0 ? EMPTY : { found: true, entries, gaps };
}

/**
 * A hub or gRPC service class need not match the pre-filter
 * (`class GreeterService : IGreeterService`), nor need its base classes. The
 * classes `MapHub<T>` / `MapGrpcService<T>` name, and their bases, are parsed
 * from the remaining files on demand, so they resolve to the right declaration.
 */
function withMappedClasses(parsed: readonly CsFile[], sources: readonly (readonly [string, string])[]): CsFile[] {
  const files = [...parsed];
  const done = new Set(files.map((file) => file.file));
  const needed = new Set<string>();
  const visit = (expression: CsExpr): void => {
    if (expression.k === 'call' && (expression.name === 'MapHub' || expression.name === 'MapGrpcService') && expression.generic[0] !== undefined) {
      needed.add(expression.generic[0].replace(/<[\s\S]*$/, '').split('.').pop() ?? expression.generic[0]);
    }
  };
  for (const fn of files.flatMap((file) => file.functions)) {
    if (fn.body?.kind === 'expr') visitExpressions(fn.body.expr, visit);
    else for (const statement of fn.body?.statements ?? []) visitStatementExpressions(statement, visit);
  }
  for (let round = 0; round < 6 && needed.size > 0; round += 1) {
    const names = [...needed].filter((name) => /^[A-Za-z_]\w*$/.test(name)).sort(compareStrings);
    needed.clear();
    if (names.length === 0) break;
    const declares = new RegExp(`\\b(?:class|record)\\s+(?:${names.join('|')})\\b`);
    const added = sources.filter(([file, contents]) => !done.has(file) && declares.test(contents)).map(([file, contents]) => readCsFile(file, contents));
    for (const file of added) {
      done.add(file.file);
      files.push(file);
      for (const type of file.types) for (const base of type.bases) needed.add(base.simple);
    }
  }
  return files.sort((a, b) => compareStrings(a.file, b.file));
}

/**
 * A controller's base class need not match the pre-filter either
 * (`abstract class OrderControllerBase<T> : RestController<T>`): the bases of
 * every controller are parsed on demand, so their routes and actions are read.
 */
function withBaseControllers(parsed: readonly CsFile[], sources: readonly (readonly [string, string])[]): CsFile[] {
  const files = [...parsed];
  const done = new Set(files.map((file) => file.file));
  const declared = new Set(files.flatMap((file) => file.types.map((type) => type.name)));
  let fresh: readonly CsFile[] = files;
  for (let round = 0; round < 6; round += 1) {
    const names = [...new Set(fresh.flatMap((file) => file.types).flatMap((type) => type.bases.map((base) => base.simple)))]
      .filter((name) => /Controller\w*$/.test(name) && /^[A-Za-z_]\w*$/.test(name) && !declared.has(name)).sort(compareStrings);
    if (names.length === 0) break;
    const declares = new RegExp(`\\bclass\\s+(?:${names.join('|')})\\b`);
    fresh = sources.filter(([file, contents]) => !done.has(file) && declares.test(contents)).map(([file, contents]) => readCsFile(file, contents));
    if (fresh.length === 0) break;
    for (const file of fresh) {
      done.add(file.file);
      files.push(file);
      for (const type of file.types) declared.add(type.name);
    }
  }
  return files.sort((a, b) => compareStrings(a.file, b.file));
}

/** The fallback policy guards an endpoint that declares no authorization of its own. */
function withFallback(entry: EndpointEntry, fallback: string | undefined): EndpointEntry {
  if (fallback === undefined || entry.middleware.some(isAuthorizationLabel)) return entry;
  return { ...entry, middleware: [fallback, ...entry.middleware] };
}

/** Types registered with the service container: a minimal-API parameter of such a type is a service, not the body. */
function registeredServices(functions: readonly CsFunction[]): ReadonlySet<string> {
  const services = new Set<string>();
  const visit = (expression: CsExpr): void => {
    if (expression.k !== 'call' || !/^(?:Try)?Add(?:Keyed)?(?:Scoped|Transient|Singleton)$|DbContext/.test(expression.name)) return;
    for (const type of expression.generic) services.add(type.replace(/<[\s\S]*$/, '').split('.').pop() ?? type);
  };
  for (const fn of functions) {
    if (fn.body?.kind === 'expr') visitExpressions(fn.body.expr, visit);
    else for (const statement of fn.body?.statements ?? []) visitStatementExpressions(statement, visit);
  }
  return services;
}

/** Hubs and gRPC services declared in the repository that no mapping docgen followed reaches. */
function unmappedClasses(model: Model, files: readonly CsFile[], mapped: ReadonlySet<CsType>): Gap[] {
  const gaps: Gap[] = [];
  for (const file of files) {
    for (const type of file.types) {
      if (type.keyword !== 'class' || type.modifiers.includes('abstract') || mapped.has(type) || model.partsOf(type)[0] !== type) continue;
      const base = type.bases[0];
      const grpc = base !== undefined && base.qualifier !== undefined && base.simple === `${base.qualifier}Base`;
      if (grpc) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-grpc-service-unmapped',
          message: `'${type.name}' implements the gRPC service '${base.qualifier as string}', but no MapGrpcService<${type.name}>() docgen could follow maps it. Its methods are not documented.`,
          source: { file: type.file, line: type.line },
        });
      } else if (type.bases.length > 0 && isHub(model, type)) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-hub-unmapped',
          message: `'${type.name}' is a SignalR hub, but no MapHub<${type.name}>(...) docgen could follow maps it. Its methods are not documented.`,
          source: { file: type.file, line: type.line },
        });
      }
    }
  }
  return gaps;
}

export async function extractAspNetEndpoints(args: { root: string; exclude: readonly string[] }): Promise<AspNetResult> {
  const files = (
    await fg(['**/*.cs', '**/*.proto', '**/*.csproj'], {
      cwd: args.root,
      ignore: [...args.exclude, ...CSHARP_TREE_IGNORE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);
  if (!files.some((file) => file.endsWith('.cs'))) return EMPTY;

  const contents = new Map<string, string>();
  for (const relative of files) {
    if (relative.endsWith('.csproj')) {
      contents.set(relative, '');
      continue;
    }
    try {
      contents.set(relative, await readRepoText(path.join(args.root, relative)));
    } catch {
      continue;
    }
  }
  await loadAspNetGrammar();
  const result = analyseAspNetSources(contents);
  if (!result.found) return result;
  // Request / response shapes get their fields from the types they name (shapes/csharp.ts).
  const shaped = fillCSharpShapes(result.entries, { sources: contents, projectFiles: await readProjectFiles(args) });
  return { ...result, entries: shaped.entries, ...(shaped.shapes.length === 0 ? {} : { shapes: shaped.shapes }) };
}

/** `.csproj` and `Directory.Build.props` contents: they set the nullable context shapes are read in. */
async function readProjectFiles(args: { root: string; exclude: readonly string[] }): Promise<Map<string, string>> {
  const files = (await fg([...PROJECT_FILE_GLOBS], { cwd: args.root, ignore: [...args.exclude, ...CSHARP_TREE_IGNORE_GLOBS], onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);
  const out = new Map<string, string>();
  for (const relative of files) {
    try {
      out.set(relative, await readRepoText(path.join(args.root, relative)));
    } catch {
      continue;
    }
  }
  return out;
}
