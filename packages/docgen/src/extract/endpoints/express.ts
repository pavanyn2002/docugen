import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { readModuleBindings, resolveImport, resolveSymbolToFile } from '../../util/modules.js';
import { loadPathAliases } from '../../util/tsconfig.js';
import type { ModuleBindings } from '../../util/modules.js';
import { literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { compareStrings } from '../../util/sort.js';
import { redactSecrets } from '../../privacy/redact.js';
import { joinPath, paramsOf, stripParamPatterns } from './paths.js';
import { JS_TEST_SOURCE_GLOBS } from '../test-sources.js';
import type { Workspace } from '../../detect/workspaces.js';
import { applicationScope, owningWorkspace } from '../../detect/ownership.js';
import { evaluateStaticString, type StaticModule } from './static-string.js';
import { readRepoText } from '../../util/repo-files.js';

// `search` is a real Express method (the WebDAV SEARCH verb): directus serves
// every collection's batch read as `router.search('/', ...)`, 23 routes that
// were dropped without a trace while it was missing here.
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'search', 'all']);
const ROUTER_FACTORIES = new Set(['Router']);
const APP_FACTORIES = new Set(['express']);
const ROUTER_TYPE_NAMES = new Set(['Router', 'IRouter', 'express.Router', 'e.Router']);
const APP_TYPE_NAMES = new Set([
  'Application', 'Express', 'Express.Application', 'Express.Express',
  'express.Application', 'express.Express', 'e.Application', 'e.Express',
]);

interface Registration {
  readonly routerVariable: string;
  readonly method: HttpMethod;
  /** The route path when written as a plain string literal. */
  readonly path?: string;
  /** Otherwise the expression that computes it, evaluated statically later. */
  readonly pathExpression?: ts.Expression;
  readonly middleware: readonly string[];
  readonly requestShape?: ShapeRef;
  readonly line: number;
  readonly column: number;
}

interface Mount {
  readonly routerVariable: string;
  readonly prefix: string;
  readonly prefixExpression?: ts.Expression;
  readonly symbol: string;
  readonly line: number;
  /**
   * Functions whose return value is what gets mounted: the callee of
   * `use('/login', createLocalAuthRouter(...))`, or every call assigned to the
   * mounted variable (`authRouter = createOAuth2AuthRouter(...)` in each
   * `case`). Resolved later to the router each function builds and returns.
   */
  readonly factoryCalls?: readonly string[];
  /** The mount is the call itself, so `symbol` names a function, not a router. */
  readonly viaCall?: boolean;
  /** Identifies the `use(...)` call the mount came from. */
  readonly useCall?: string;
}

/**
 * A `use(path, ...handlers)` call whose last handler may end the request. It
 * becomes an `ALL path` endpoint once that handler is proven terminal.
 */
interface UseHandler {
  readonly routerVariable: string;
  readonly path?: string;
  readonly pathExpression?: ts.Expression;
  /** `true` when proven in this file; a symbol name when it must be resolved. */
  readonly terminal: true | { readonly symbol: string };
  readonly middleware: readonly string[];
  readonly useCall: string;
  readonly line: number;
  readonly column: number;
}

/** One `use(...)` call, every argument in order: middleware, routers, or both. */
interface UseCall {
  readonly routerVariable: string;
  readonly useCall: string;
  readonly prefix: string;
  readonly prefixExpression?: ts.Expression;
  readonly args: readonly { readonly symbol?: string; readonly label?: string }[];
  readonly line: number;
  readonly column: number;
}

/** Middleware a `use(...)` call applies to what is registered after it on the same router. */
interface ScopedMiddleware {
  readonly prefix: string;
  readonly labels: readonly string[];
  readonly line: number;
  readonly column: number;
}

interface ApplicationRoot {
  readonly owner: string;
  readonly discriminator: string;
}

interface FileAnalysis extends StaticModule {
  readonly routerVariables: ReadonlySet<string>;
  readonly applicationRoots: readonly ApplicationRoot[];
  readonly registrations: readonly Registration[];
  readonly mounts: readonly Mount[];
  readonly unconfirmedRouters: readonly string[];
  /** Functions that build a router and return it, by name: the router variable(s) returned. */
  readonly routerFactories: ReadonlyMap<string, readonly string[]>;
  readonly useHandlers: readonly UseHandler[];
  readonly useCalls: readonly UseCall[];
  /** `router[expr](...)` calls whose routes could not be read from a literal table. */
  readonly dynamicRegistrations: readonly { readonly line: number; readonly text: string }[];
}

export interface ExpressSourceOwnership {
  readonly file: string;
  readonly workspace: string;
  readonly applications: readonly {
    readonly application: string;
    readonly prefix: string;
    readonly finalPathResolved: boolean;
    readonly origin: 'router' | 'application';
  }[];
}

export interface ExpressResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  readonly found: boolean;
  /** Router/application ownership reused by inline OpenAPI cross-checking. */
  readonly sourceOwnership: readonly ExpressSourceOwnership[];
}

interface Location {
  readonly prefix: string;
  readonly resolved: boolean;
  /** Middleware the mounts on the way here run before this router's routes. */
  readonly middleware: readonly string[];
}

interface MountEdge {
  readonly to: string;
  readonly prefix: string;
  readonly resolved: boolean;
  readonly original?: string;
  readonly sourceFile: string;
  readonly line: number;
  readonly symbol: string;
  /** Middleware run before the mounted router: earlier arguments of the same `use`, and earlier `use(mw)` calls. */
  readonly middleware: readonly string[];
}

export async function extractExpressEndpoints(args: {
  root: string;
  exclude: readonly string[];
  workspaces?: readonly Workspace[];
}): Promise<ExpressResult> {
  // Test files build throwaway apps and routers; directus' *.test.ts files
  // were documented as three endpoints nobody ships.
  const files = (await fg(['**/*.{ts,js,mjs}'], {
    cwd: args.root, ignore: [...args.exclude, ...JS_TEST_SOURCE_GLOBS], onlyFiles: true,
  })).map(toPosix).sort(compareStrings);
  const fileSet = new Set(files);
  const aliases = await loadPathAliases(args.root);
  const analyses = new Map<string, FileAnalysis>();
  const moduleCache = new Map<string, StaticModule | undefined>();

  const loadModule = async (file: string): Promise<StaticModule | undefined> => {
    if (moduleCache.has(file)) return moduleCache.get(file);
    try {
      const contents = await readRepoText(path.join(args.root, file));
      const source = parseSourceFile(file, contents);
      const module = { file, source, bindings: readModuleBindings(source) };
      moduleCache.set(file, module);
      return module;
    } catch {
      moduleCache.set(file, undefined);
      return undefined;
    }
  };
  const loadBindings = async (file: string): Promise<ModuleBindings | undefined> =>
    (await loadModule(file))?.bindings;

  for (const relative of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, relative));
    } catch {
      continue;
    }
    if (!/\b(?:Router|express)\s*\(|\.(?:get|post|put|patch|delete|head|options|search|all|use)\s*\(/.test(contents)) continue;
    const analysis = analyseFile(relative, contents);
    moduleCache.set(relative, analysis);
    if (analysis.registrations.length === 0 && analysis.mounts.length === 0 && analysis.useHandlers.length === 0 &&
      analysis.unconfirmedRouters.length === 0 && analysis.dynamicRegistrations.length === 0) continue;
    analyses.set(relative, analysis);
  }

  if (analyses.size === 0) return { entries: [], gaps: [], found: false, sourceOwnership: [] };

  const locationsByRouter = new Map<string, Map<string, Map<string, Location>>>();
  const mountEdges = new Map<string, MountEdge[]>();
  const gaps: Gap[] = [];
  const workspaces = args.workspaces ?? [{ dir: '', manifests: [] }];
  const routerKey = (file: string, variable: string): string => `${file}\u0000${variable}`;
  const targetVariable = (resolved: { file: string; exportedName: string }): string => {
    const target = analyses.get(resolved.file);
    if (target === undefined) return resolved.exportedName;
    if (resolved.exportedName === '*') {
      const defaultBinding = target.bindings.exports.get('default');
      if (defaultBinding?.kind === 'local') return defaultBinding.localName;
      if (target.mounts.some((mount) => mount.routerVariable === '$default')) return '$default';
      if (target.routerVariables.size === 1) return [...target.routerVariables][0] as string;
    }
    const binding = target.bindings.exports.get(resolved.exportedName);
    if (binding?.kind === 'local') return binding.localName;
    if (resolved.exportedName === 'default' && target.mounts.some((mount) => mount.routerVariable === '$default')) return '$default';
    return resolved.exportedName;
  };

  // Follows a function name to the in-repo function that builds and returns a
  // router, through imports, named re-exports and `export *` barrels (directus
  // imports its auth router factories from api/src/auth/drivers/index.ts,
  // which is five `export * from` lines).
  const resolveFactory = async (fromFile: string, symbol: string, depth = 0): Promise<string[]> => {
    if (depth > 4) return [];
    const resolved = await resolveSymbolToFile({ fromFile, symbol, loadBindings, files: fileSet, aliases });
    if (resolved === undefined) return [];
    const target = analyses.get(resolved.file);
    const binding = target?.bindings.exports.get(resolved.exportedName);
    const localName = binding?.kind === 'local' ? binding.localName : resolved.exportedName;
    const returned = target?.routerFactories.get(localName);
    if (returned !== undefined) return returned.map((variable) => routerKey(resolved.file, variable));
    // A name declared in the calling file itself is not looked up in its barrels.
    if (depth === 0 && resolved.file === fromFile) return [];
    const bindings = await loadBindings(resolved.file);
    const matches: string[][] = [];
    for (const specifier of bindings?.starExports ?? []) {
      const next = resolveImport(resolved.file, specifier, fileSet, aliases);
      if (next === undefined) continue;
      const found = await resolveFactory(next, resolved.exportedName, depth + 1);
      if (found.length > 0) matches.push(found);
    }
    // Two barrels exporting the same name make it ambiguous in JavaScript too.
    return matches.length === 1 ? matches[0] as string[] : [];
  };

  // `use(path, ..., handler)` calls whose last handler provably ends the
  // request become `ALL path` endpoints; their other arguments are that
  // endpoint's middleware, not mount targets.
  const terminalHandlerCache = new Map<string, Set<string>>();
  const useRegistrations = new Map<string, Registration[]>();
  const terminalUseCalls = new Set<string>();
  for (const analysis of analyses.values()) {
    for (const handler of analysis.useHandlers) {
      let terminal = handler.terminal === true;
      if (handler.terminal !== true) {
        const resolved = await resolveSymbolToFile({
          fromFile: analysis.file, symbol: handler.terminal.symbol, loadBindings, files: fileSet, aliases,
        });
        const module = resolved === undefined ? undefined : await loadModule(resolved.file);
        if (resolved !== undefined && module !== undefined) {
          const names = terminalHandlerCache.get(resolved.file) ?? terminalHandlerNames(module.source);
          terminalHandlerCache.set(resolved.file, names);
          const binding = module.bindings.exports.get(resolved.exportedName);
          terminal = names.has(binding?.kind === 'local' ? binding.localName : resolved.exportedName);
        }
      }
      if (!terminal) continue;
      terminalUseCalls.add(`${analysis.file}\u0000${handler.useCall}`);
      useRegistrations.set(analysis.file, [...(useRegistrations.get(analysis.file) ?? []), {
        routerVariable: handler.routerVariable, method: 'ALL',
        ...(handler.path === undefined ? { pathExpression: handler.pathExpression as ts.Expression } : { path: handler.path }),
        middleware: handler.middleware, line: handler.line, column: handler.column,
      }]);
    }
  }

  // Which arguments of which `use` calls turned out to be routers. Everything
  // else a `use` passes is middleware, and runs before what comes after it.
  const routerArguments = new Set<string>();
  const pendingEdges: { analysis: FileAnalysis; mount: Mount; from: string; edge: Omit<MountEdge, 'middleware'> }[] = [];
  for (const analysis of analyses.values()) {
    for (const mount of analysis.mounts) {
      const evaluated = mount.prefixExpression === undefined
        ? { value: mount.prefix, complete: true, original: mount.prefix }
        : await evaluateStaticString({
            module: analysis, expression: mount.prefixExpression, files: fileSet, aliases, loadModule,
          });
      const edge = {
        prefix: evaluated.value, resolved: evaluated.complete,
        ...(evaluated.complete ? {} : { original: redactSecrets(evaluated.original).text }),
        sourceFile: analysis.file, line: mount.line, symbol: mount.symbol,
      };
      const from = routerKey(analysis.file, mount.routerVariable);
      // Every router the mounted value may be — one per `case` that assigns
      // it — so each factory's routes hang under this mount.
      const factoryTargets = new Set<string>();
      for (const callee of mount.factoryCalls ?? []) {
        for (const target of await resolveFactory(analysis.file, callee)) factoryTargets.add(target);
      }
      if (factoryTargets.size > 0) {
        routerArguments.add(`${analysis.file}\u0000${mount.useCall ?? ''}\u0000${mount.symbol}`);
        for (const to of [...factoryTargets].sort(compareStrings)) pendingEdges.push({ analysis, mount, from, edge: { to, ...edge } });
        continue;
      }
      // A call that does not resolve to a router factory was never a mount
      // this extractor understood (`use('/x', cors())`); stay silent as before.
      if (mount.viaCall === true) continue;
      const resolved = await resolveSymbolToFile({
        fromFile: analysis.file, symbol: mount.symbol, loadBindings, files: fileSet, aliases,
      });
      if (terminalUseCalls.has(`${analysis.file}\u0000${mount.useCall ?? ''}`)) {
        // Middleware and the final handler of an endpoint written with `use`;
        // only an argument that really is a router is still mounted.
        const target = resolved === undefined ? undefined : analyses.get(resolved.file);
        const variable = resolved === undefined ? undefined : targetVariable(resolved);
        if (resolved === undefined || target === undefined || variable === undefined || !(target.routerVariables.has(variable) || variable === '$default')) continue;
      }
      if (resolved === undefined || !analyses.has(resolved.file)) {
        if (evaluated.value !== '' && evaluated.value !== '/') {
          gaps.push({
            extractor: 'endpoints', kind: 'mount-target-unresolved',
            message: `'${mount.symbol}' is mounted at '${evaluated.value}' but docgen could not resolve what it refers to.`,
            source: { file: analysis.file, line: mount.line },
          });
        }
        continue;
      }
      const variable = targetVariable(resolved);
      const to = routerKey(resolved.file, variable);
      if (analyses.get(resolved.file)?.routerVariables.has(variable) === true || variable === '$default') {
        routerArguments.add(`${analysis.file}\u0000${mount.useCall ?? ''}\u0000${mount.symbol}`);
      }
      pendingEdges.push({ analysis, mount, from, edge: { to, ...edge } });
    }
    for (const dynamic of analysis.dynamicRegistrations) {
      gaps.push({
        extractor: 'endpoints', kind: 'route-registered-dynamically',
        message: `${dynamic.text}(...) registers routes whose method or path is computed at runtime and could not be read from a literal table, so they are not documented.`,
        source: { file: analysis.file, line: dynamic.line },
      });
    }
    if (analysis.unconfirmedRouters.length > 0) {
      gaps.push({
        extractor: 'endpoints', kind: 'unconfirmed-router-variable',
        message: `${analysis.file} registers rooted paths on ${analysis.unconfirmedRouters.join(', ')}, which docgen could not confirm is an Express app or router. Those routes are not documented; annotate the variable with an Express type.`,
        source: { file: analysis.file },
      });
    }
  }

  // `router.use(authenticate)` applies to every route registered on that
  // router after it (under its path, when it has one), and to every router
  // mounted on it after it. Middleware written before a router in one
  // `use('/admin', requireAuth, adminRouter)` runs before all of that router's
  // routes. Neither was read, so routes protected this way showed no guard.
  const scopedMiddleware = new Map<string, ScopedMiddleware[]>();
  const mountMiddleware = new Map<string, readonly string[]>();
  for (const analysis of analyses.values()) {
    for (const use of analysis.useCalls) {
      if (terminalUseCalls.has(`${analysis.file}\u0000${use.useCall}`)) continue;
      const isRouter = (arg: UseCall['args'][number]): boolean =>
        arg.symbol !== undefined && routerArguments.has(`${analysis.file}\u0000${use.useCall}\u0000${arg.symbol}`);
      const labels: string[] = [];
      for (const arg of use.args) {
        if (isRouter(arg)) {
          mountMiddleware.set(`${analysis.file}\u0000${use.useCall}\u0000${arg.symbol}`, [...labels]);
          continue;
        }
        if (arg.label !== undefined && !INFRASTRUCTURE_MIDDLEWARE.test(arg.label)) labels.push(arg.label);
      }
      if (labels.length === 0 || use.args.some(isRouter)) continue;
      const prefix = use.prefixExpression === undefined
        ? use.prefix
        : (await evaluateStaticString({ module: analysis, expression: use.prefixExpression, files: fileSet, aliases, loadModule })).value;
      const key = routerKey(analysis.file, use.routerVariable);
      scopedMiddleware.set(key, [...(scopedMiddleware.get(key) ?? []), { prefix, labels, line: use.line, column: use.column }]);
    }
  }
  const scopedBefore = (key: string, line: number, column: number, routePath: string): string[] =>
    (scopedMiddleware.get(key) ?? [])
      .filter((scoped) => (scoped.line < line || (scoped.line === line && scoped.column < column)) && pathUnder(routePath, scoped.prefix))
      .flatMap((scoped) => scoped.labels);
  for (const pending of pendingEdges) {
    const middleware = [
      ...scopedBefore(pending.from, pending.mount.line, 0, pending.edge.prefix),
      ...(mountMiddleware.get(`${pending.analysis.file}\u0000${pending.mount.useCall ?? ''}\u0000${pending.mount.symbol}`) ?? []),
    ];
    mountEdges.set(pending.from, [...(mountEdges.get(pending.from) ?? []), { ...pending.edge, middleware }]);
  }

  const queue: Array<{ key: string; prefix: string; application: string; resolved: boolean; middleware: readonly string[] }> = [];
  for (const analysis of analyses.values()) {
    const workspace = owningWorkspace(analysis.file, workspaces);
    for (const root of analysis.applicationRoots) {
      queue.push({
        key: routerKey(analysis.file, root.owner), prefix: '', resolved: true, middleware: [],
        application: applicationScope(workspace, 'express', root.discriminator),
      });
    }
  }

  const visited = new Set<string>();
  const unresolvedFindingKeys = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;
    const visitKey = `${current.key}\u0000${current.application}\u0000${current.prefix}\u0000${current.resolved}\u0000${current.middleware.join('\u0001')}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    const byApplication = locationsByRouter.get(current.key) ?? new Map();
    const bucket = byApplication.get(current.application) ?? new Map();
    bucket.set(`${current.prefix}\u0000${current.resolved}\u0000${current.middleware.join('\u0001')}`, {
      prefix: current.prefix, resolved: current.resolved, middleware: current.middleware,
    });
    byApplication.set(current.application, bucket);
    locationsByRouter.set(current.key, byApplication);
    for (const edge of mountEdges.get(current.key) ?? []) {
      const prefix = joinPath(current.prefix, edge.prefix);
      const resolved = current.resolved && edge.resolved;
      if (!edge.resolved) {
        const findingKey = `${edge.sourceFile}\u0000${edge.line}\u0000${edge.symbol}\u0000${current.application}\u0000${prefix}`;
        if (!unresolvedFindingKeys.has(findingKey)) {
          unresolvedFindingKeys.add(findingKey);
          gaps.push({
            extractor: 'endpoints', kind: 'mount-prefix-unresolved',
            message: `Mount prefix expression '${edge.original ?? edge.prefix}' for router '${edge.symbol}' in application '${current.application}' was only partially resolvable; '${prefix}' is used as an explicit placeholder path.`,
            source: { file: edge.sourceFile, line: edge.line },
          });
        }
      }
      queue.push({ key: edge.to, prefix, application: current.application, resolved, middleware: [...current.middleware, ...edge.middleware] });
    }
  }

  const entries: EndpointEntry[] = [];
  for (const analysis of analyses.values()) {
    const registrations = [...analysis.registrations, ...(useRegistrations.get(analysis.file) ?? [])]
      .sort((a, b) => a.line - b.line || a.column - b.column);
    if (registrations.length === 0) continue;
    // Paths written as template literals or constants — directus writes
    // `/:pk(${UUID_REGEX})` on 11 routes — are evaluated with the same reader
    // as mount prefixes. One that cannot be evaluated is reported, not dropped.
    const routePaths = new Map<Registration, string>();
    for (const registration of registrations) {
      if (registration.path !== undefined) {
        routePaths.set(registration, registration.path);
        continue;
      }
      if (registration.pathExpression === undefined) continue;
      const evaluated = await evaluateStaticString({
        module: analysis, expression: registration.pathExpression, files: fileSet, aliases, loadModule,
      });
      const stripped = stripParamPatterns(evaluated.value);
      // An unknown piece inside a parameter's pattern does not change the path.
      if ((evaluated.complete || !stripped.includes('{')) && stripped.startsWith('/')) {
        routePaths.set(registration, stripped);
      } else if (!evaluated.complete) {
        gaps.push({
          extractor: 'endpoints', kind: 'route-path-unresolved',
          message: `A ${registration.method} route's path '${redactSecrets(evaluated.original).text}' could not be evaluated statically, so the route is not documented.`,
          source: { file: analysis.file, line: registration.line },
        });
      }
    }
    // Only routes that will be documented decide whether to warn about them.
    const documented = [...routePaths.keys()];
    const mountedVariables = new Set(
      documented
        .map((registration) => registration.routerVariable)
        .filter((variable) => (locationsByRouter.get(routerKey(analysis.file, variable))?.size ?? 0) > 0),
    );
    const unmountedVariables = new Set(
      documented
        .map((registration) => registration.routerVariable)
        .filter((variable) => analysis.routerVariables.has(variable) && !mountedVariables.has(variable)),
    );
    if (unmountedVariables.size > 0) {
      gaps.push({
        extractor: 'endpoints', kind: 'router-not-mounted',
        message: `${analysis.file} declares routes on a router that docgen did not find mounted anywhere. The paths shown are relative and may be incomplete.`,
        source: { file: analysis.file },
      });
    }
    for (const registration of registrations) {
      const routePath = routePaths.get(registration);
      if (routePath === undefined) continue;
      const locations = locationsByRouter.get(routerKey(analysis.file, registration.routerVariable)) ?? new Map();
      const effective = locations.size === 0
        ? [{ application: undefined, prefix: '', resolved: false, middleware: [] as readonly string[] }]
        : [...locations.entries()].flatMap(([application, values]) => [...values.values()].map((value) => ({ application, ...value })))
            .sort((a, b) => compareStrings(a.application ?? '', b.application ?? '') || compareStrings(a.prefix, b.prefix));
      for (const location of effective) {
        const fullPath = joinPath(location.prefix, routePath);
        const workspace = owningWorkspace(analysis.file, workspaces);
        entries.push({
          id: `endpoint:${registration.method}:${fullPath}`,
          source: { file: analysis.file, line: registration.line, column: registration.column },
          extractionMethod: 'ast', certainty: 'high', method: registration.method, path: fullPath,
          ...(args.workspaces !== undefined && args.workspaces.length > 1 ? { workspace } : {}),
          ...(location.application === undefined
            ? { finalPathResolved: false }
            : { application: location.application, finalPathResolved: location.resolved }),
          params: paramsOf(fullPath), handler: { file: analysis.file, line: registration.line },
          middleware: [...new Set([
            ...location.middleware,
            ...scopedBefore(routerKey(analysis.file, registration.routerVariable), registration.line, registration.column, routePath),
            ...registration.middleware,
          ])],
          ...(registration.requestShape === undefined ? {} : { requestShape: registration.requestShape }),
        });
      }
    }
  }

  const sourceOwnership: ExpressSourceOwnership[] = [];
  for (const analysis of analyses.values()) {
    const workspace = owningWorkspace(analysis.file, workspaces);
    const applications = new Map<string, ExpressSourceOwnership['applications'][number]>();
    const owners = new Set([
      ...analysis.routerVariables,
      ...analysis.applicationRoots.map((root) => root.owner),
      ...analysis.registrations.map((registration) => registration.routerVariable),
    ]);
    for (const owner of owners) {
      for (const [application, values] of locationsByRouter.get(routerKey(analysis.file, owner)) ?? []) {
        for (const value of values.values()) {
          const origin = analysis.routerVariables.has(owner) ? 'router' : 'application';
          applications.set(`${application}\u0000${value.prefix}\u0000${value.resolved}\u0000${origin}`, {
            application, prefix: value.prefix, finalPathResolved: value.resolved, origin,
          });
        }
      }
    }
    sourceOwnership.push({
      file: analysis.file, workspace,
      applications: [...applications.values()].sort((a, b) =>
        compareStrings(a.application, b.application) || compareStrings(a.prefix, b.prefix)),
    });
  }

  return { entries, gaps: dedupeGaps(gaps), found: true, sourceOwnership };
}

/**
 * Middleware that prepares or logs a request but never decides who may make
 * it. Listing it on every route would bury the guards the column is for.
 */
const INFRASTRUCTURE_MIDDLEWARE =
  /^(?:express\.)?(?:json|urlencoded|static|raw|text)\(\)$|^(?:bodyParser|body-parser)\.\w+\(\)$|^(?:cors|helmet|morgan|compression|cookieParser|methodOverride|responseTime|serveStatic|favicon)(?:\(\))?$|^helmet\.\w+\(\)$/;

/** How a `use` argument is shown as middleware. */
function useMiddlewareLabel(argument: ts.Expression, source: ts.SourceFile): string | undefined {
  const node = unwrapExpression(argument);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.getText(source).replace(/\s+/g, '');
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression)) return `${node.expression.text}()`;
    if (ts.isPropertyAccessExpression(node.expression)) return `${node.expression.getText(source).replace(/\s+/g, '')}()`;
  }
  return undefined;
}

/** Whether `use(prefix, ...)` covers a route path: Express matches whole segments. */
function pathUnder(routePath: string, prefix: string): boolean {
  const base = prefix.replace(/\/+$/, '');
  if (base === '') return true;
  return routePath === base || routePath.startsWith(`${base}/`);
}

function mountedSymbolName(argument: ts.Expression): string | undefined {
  if (ts.isIdentifier(argument)) return argument.text;
  if (ts.isPropertyAccessExpression(argument) && ts.isIdentifier(argument.expression) && argument.name.text === 'default') {
    return argument.expression.text;
  }
  return undefined;
}

export function analyseFile(file: string, contents: string): FileAnalysis {
  const source = parseSourceFile(file, contents);
  const bindings = readModuleBindings(source);
  const importsExpress = [...bindings.imports.values()].some((binding) => binding.specifier === 'express');
  const routerVariables = new Set<string>();
  const appRoots = new Map<string, ApplicationRoot>();
  const aliases = new Map<string, string>();
  const registrations: Registration[] = [];
  const mounts: Mount[] = [];
  const unconfirmed = new Set<string>();
  const addAppRoot = (owner: string, discriminator = `${file}#${owner}`): void => {
    appRoots.set(owner, { owner, discriminator });
  };

  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const initializer = node.initializer;
      if (initializer !== undefined && ts.isCallExpression(initializer)) {
        if (isRouterChain(initializer)) routerVariables.add(node.name.text);
        else {
          const factory = factoryName(initializer, bindings);
          if (factory !== undefined && ROUTER_FACTORIES.has(factory)) routerVariables.add(node.name.text);
          else if (factory !== undefined && APP_FACTORIES.has(factory)) addAppRoot(node.name.text);
        }
      }
      if (node.type !== undefined) classifyTyped(node.name.text, node.type.getText(source), routerVariables, addAppRoot);
    }
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.type !== undefined) {
      classifyTyped(node.name.text, node.type.getText(source), routerVariables, addAppRoot);
    }
    if (ts.isPropertyDeclaration(node) && isSimplePropertyName(node.name)) {
      const className = enclosingClassName(node);
      if (className === undefined) return;
      const owner = classOwner(className, node.name.text);
      const typeText = node.type?.getText(source);
      if (typeText !== undefined && APP_TYPE_NAMES.has(typeText)) addAppRoot(owner, `${file}#${className}.${node.name.text}`);
      if (node.initializer !== undefined && ts.isCallExpression(node.initializer) && APP_FACTORIES.has(factoryName(node.initializer, bindings) ?? '')) {
        addAppRoot(owner, `${file}#${className}.${node.name.text}`);
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const owner = thisPropertyOwner(node.left);
      if (owner !== undefined && ts.isCallExpression(node.right) && APP_FACTORIES.has(factoryName(node.right, bindings) ?? '')) {
        const [className, property] = splitClassOwner(owner);
        addAppRoot(owner, `${file}#${className}.${property}`);
      }
    }
    if (ts.isExportAssignment(node) && node.isExportEquals !== true && isRouterChain(node.expression)) routerVariables.add('$default');
  });

  // `app.use('/admin', auth, express.Router().get('/stats', h))`: a router
  // built in place, never named. It gets a name of its own so its routes and
  // its mount are read like any other router's; they used to vanish.
  const inlineRouters = new Map<ts.Node, string>();
  walk(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'use') return;
    for (const argument of node.arguments) {
      if (!ts.isCallExpression(argument) || !ts.isPropertyAccessExpression(argument.expression) || !builtOnRouterFactory(argument)) continue;
      const position = positionOf(source, argument, file);
      const name = `$inline@${position.line}:${position.column ?? 0}`;
      inlineRouters.set(argument, name);
      routerVariables.add(name);
    }
  });
  const inlineOwner = (call: ts.CallExpression): string | undefined => {
    if (inlineRouters.size === 0) return undefined;
    let current: ts.Node = call;
    while (current !== undefined && !ts.isStatement(current)) {
      const name = inlineRouters.get(current);
      if (name !== undefined) return name;
      const parent: ts.Node | undefined = current.parent;
      if (parent === undefined || !(ts.isPropertyAccessExpression(parent) || (ts.isCallExpression(parent) && parent.expression === current))) return undefined;
      current = parent;
    }
    return undefined;
  };

  // What each name is assigned from a call to, which functions build and
  // return a router, and which handlers provably end the request. Scoping is
  // by name, like the router variables above.
  const assignedCalls = new Map<string, string[]>();
  const noteAssignment = (name: string, value: ts.Expression): void => {
    const call = unwrapExpression(value);
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return;
    const callees = assignedCalls.get(name) ?? [];
    if (!callees.includes(call.expression.text)) callees.push(call.expression.text);
    assignedCalls.set(name, callees);
  };
  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      noteAssignment(node.name.text, node.initializer);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      noteAssignment(node.left.text, node.right);
    }
  });
  const localTerminals = terminalHandlerNames(source);
  const routerFactories = new Map<string, string[]>();
  for (const fn of namedFunctions(source)) {
    const returned = returnedIdentifiers(fn.node).filter((name) => routerVariables.has(name));
    if (returned.length > 0) routerFactories.set(fn.name, [...new Set(returned)].sort(compareStrings));
  }
  const useHandlers: UseHandler[] = [];
  const useCalls: UseCall[] = [];
  const dynamicRegistrations: { line: number; text: string }[] = [];

  // Resolve harmless aliases such as `const server = this.app` before calls are
  // inspected. Fixed-point iteration also handles alias-of-alias chains.
  let changed = true;
  while (changed) {
    changed = false;
    walk(source, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || node.initializer === undefined) return;
      const target = expressionOwner(node.initializer, aliases);
      if (target !== undefined && (appRoots.has(target) || routerVariables.has(target)) && aliases.get(node.name.text) !== target) {
        aliases.set(node.name.text, target);
        changed = true;
      }
    });
  }

  walk(source, (node) => {
    if (!ts.isCallExpression(node)) return;
    const access = node.expression;
    // `app.get(...)` and `app['get'](...)` are the same call. A computed
    // `router[route.method](...)` is read from its route table, or reported.
    let receiver: ts.Expression;
    let calledName: string;
    if (ts.isPropertyAccessExpression(access)) {
      receiver = access.expression;
      calledName = access.name.text;
    } else if (ts.isElementAccessExpression(access)) {
      receiver = access.expression;
      const literal = literalString(access.argumentExpression);
      if (literal === undefined) {
        const owner = expressionOwner(receiver, aliases);
        if (owner !== undefined && (routerVariables.has(owner) || appRoots.has(owner))) {
          const fromTable = routesFromTable(node, access, source, file);
          if (fromTable === undefined) {
            dynamicRegistrations.push({ line: positionOf(source, node, file).line, text: access.getText(source).replace(/\s+/g, ' ') });
          } else {
            for (const route of fromTable) registrations.push({ routerVariable: owner, ...route });
          }
        }
        return;
      }
      calledName = literal;
    } else {
      return;
    }
    const chainedRoute = routeCallOf(receiver);
    const routerVariable = expressionOwner(receiver, aliases) ??
      (chainedRoute !== undefined && ts.isPropertyAccessExpression(chainedRoute.expression)
        ? expressionOwner(chainedRoute.expression.expression, aliases)
        : undefined) ??
      inlineOwner(node) ??
      ownerOfChain(node);
    if (routerVariable === undefined) return;
    const methodName = calledName.toLowerCase();
    const position = positionOf(source, node, file);
    if (!routerVariables.has(routerVariable) && !appRoots.has(routerVariable)) {
      const candidatePath = literalString(node.arguments[0]);
      if (importsExpress && (HTTP_METHODS.has(methodName) || methodName === 'use') && candidatePath?.startsWith('/') === true) unconfirmed.add(routerVariable);
      return;
    }
    if (methodName === 'use') {
      const first = node.arguments[0];
      const hasPrefix = first !== undefined && node.arguments.length > 1 && isPrefixExpression(first, source, bindings);
      const mounted = hasPrefix ? node.arguments.slice(1) : node.arguments;
      const useCall = `${position.line}:${position.column}`;
      const prefixFields = {
        prefix: hasPrefix ? literalString(first) ?? '' : '',
        ...(hasPrefix && literalString(first) === undefined ? { prefixExpression: first } : {}),
      };
      useCalls.push({
        routerVariable, useCall, ...prefixFields, line: position.line, column: position.column ?? 0,
        args: mounted.map((argument) => {
          const symbol = mountedSymbolName(argument) ?? inlineRouters.get(argument);
          const label = useMiddlewareLabel(argument, source);
          return { ...(symbol === undefined ? {} : { symbol }), ...(label === undefined ? {} : { label }) };
        }),
      });
      for (const argument of mounted) {
        const symbol = mountedSymbolName(argument) ?? inlineRouters.get(argument);
        if (symbol !== undefined) {
          // A variable that is not itself a router but holds what other
          // functions return: directus api/src/controllers/auth.ts assigns
          // `authRouter = createLocalAuthRouter(...)` (or the OAuth2/OpenID/
          // LDAP/SAML variant) in a switch and mounts it at `/login/${name}`.
          const callees = routerVariables.has(symbol) || appRoots.has(symbol) || aliases.has(symbol)
            ? [] : (assignedCalls.get(symbol) ?? []);
          mounts.push({
            routerVariable, ...prefixFields, symbol, line: position.line, useCall,
            ...(callees.length > 0 ? { factoryCalls: callees } : {}),
          });
          continue;
        }
        // `router.use('/login', createLocalAuthRouter(DEFAULT_AUTH_PROVIDER))`
        // mounts whatever the function returns (directus controllers/auth.ts).
        const callee = ts.isCallExpression(argument) && ts.isIdentifier(argument.expression)
          ? argument.expression.text : undefined;
        if (callee !== undefined && !ROUTER_FACTORIES.has(callee) && !APP_FACTORIES.has(callee)) {
          mounts.push({
            routerVariable, ...prefixFields, symbol: callee, line: position.line, useCall,
            factoryCalls: [callee], viaCall: true,
          });
        }
      }
      // `use` with a path whose last handler cannot pass control on is an
      // endpoint answering every method under that path, not a mount: directus
      // api/src/controllers/graphql.ts serves /graphql/system as
      // `router.use('/system', parseGraphQL, asyncHandler(fn), respond)`.
      const last = mounted[mounted.length - 1];
      if (hasPrefix && first !== undefined && last !== undefined) {
        const terminal: UseHandler['terminal'] | undefined =
          isTerminalHandlerExpression(last) || (ts.isIdentifier(last) && localTerminals.has(last.text)) ? true
          : ts.isIdentifier(last) && bindings.imports.has(last.text) ? { symbol: last.text }
          : undefined;
        if (terminal !== undefined) {
          const literalPath = literalString(first);
          useHandlers.push({
            routerVariable,
            ...(literalPath === undefined ? { pathExpression: first } : { path: stripParamPatterns(literalPath) }),
            terminal, middleware: mounted.slice(0, -1).flatMap(middlewareName), useCall,
            line: position.line, column: position.column,
          });
        }
      }
      return;
    }
    if (!HTTP_METHODS.has(methodName)) return;
    // `router.route('/users/:id').get(auth, show).put(auth, update)`: the path
    // is the route() call's, and every argument of the verb is a handler.
    // Read as an ordinary verb call, `auth` was taken for the path and both
    // routes vanished without a gap.
    const routeCall = chainedRoute;
    const pathArgument = routeCall === undefined ? node.arguments[0] : routeCall.arguments[0];
    if (pathArgument === undefined) return;
    // `router.get(['/a', '/b'], handler)`: Express serves the handler at each.
    const listedPaths = literalPathList(pathArgument);
    const literalPath = listedPaths === undefined ? literalString(pathArgument) : undefined;
    if (literalPath !== undefined && !literalPath.startsWith('/')) return;
    const handlerArguments = routeCall === undefined ? node.arguments.slice(1) : [...node.arguments];
    // `app.get('env')` reads a setting: a route always has a handler after its
    // path, and a computed path is never itself a function.
    if (literalPath === undefined && listedPaths === undefined &&
      (handlerArguments.length < 1 || isFunctionExpression(pathArgument))) return;
    const middleware: string[] = [];
    let requestShape: ShapeRef | undefined;
    const middlewareArguments = handlerArguments.length > 1 ? handlerArguments.slice(0, -1) : [];
    for (const argument of middlewareArguments) {
      if (ts.isIdentifier(argument)) middleware.push(argument.text);
      else if (ts.isCallExpression(argument) && ts.isIdentifier(argument.expression)) {
        middleware.push(`${argument.expression.text}()`);
        const shape = argument.arguments[0];
        if (requestShape === undefined && shape !== undefined && ts.isIdentifier(shape)) {
          requestShape = { name: shape.text, kind: 'validator-argument' };
        }
      }
    }
    const paths: readonly (string | undefined)[] = listedPaths ?? [literalPath];
    for (const routePath of paths) {
      registrations.push({
        routerVariable, method: methodName.toUpperCase() as HttpMethod,
        ...(routePath === undefined ? { pathExpression: pathArgument } : { path: stripParamPatterns(routePath) }),
        middleware,
        ...(requestShape === undefined ? {} : { requestShape }), line: position.line, column: position.column,
      });
    }
  });

  const defaultExport = bindings.exports.get('default');
  if (defaultExport?.kind === 'local' && routerVariables.has(defaultExport.localName)) {
    mounts.push({ routerVariable: '$default', prefix: '', symbol: defaultExport.localName, line: 1 });
  }
  for (const name of [...routerVariables, ...appRoots.keys(), ...aliases.keys()]) unconfirmed.delete(name);
  return {
    file, source, bindings, routerVariables, applicationRoots: [...appRoots.values()].sort((a, b) => compareStrings(a.owner, b.owner)),
    registrations, mounts, unconfirmedRouters: [...unconfirmed].sort(compareStrings),
    routerFactories, useHandlers, useCalls, dynamicRegistrations,
  };
}

/**
 * `routes.forEach((r) => router[r.method](r.path, ...(r.middleware ?? []), r.handler))`
 * and `for (const { method, path, handler } of routes) app[method](path, handler)`:
 * routes registered from a table. When the table is an array literal of object
 * literals in this file, every row is a route with its own line. Anything else
 * returns undefined and is reported by the caller.
 */
function routesFromTable(
  call: ts.CallExpression,
  access: ts.ElementAccessExpression,
  source: ts.SourceFile,
  file: string,
): Omit<Registration, 'routerVariable'>[] | undefined {
  // The loop the call sits in, and how its rows are bound.
  let rows: ts.Expression | undefined;
  let binding: ts.BindingName | undefined;
  for (let node: ts.Node | undefined = call.parent; node !== undefined && !ts.isSourceFile(node); node = node.parent) {
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isCallExpression(node.parent) &&
      ts.isPropertyAccessExpression(node.parent.expression) && node.parent.expression.name.text === 'forEach' && node.parent.arguments[0] === node) {
      rows = node.parent.expression.expression;
      binding = node.parameters[0]?.name;
      break;
    }
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      rows = node.expression;
      binding = node.initializer.declarations[0]?.name;
      break;
    }
  }
  if (rows === undefined || binding === undefined) return undefined;
  const table = tableLiteral(rows, source);
  if (table === undefined) return undefined;

  // What a loop expression reads from the current row: `r.method`, or a destructured `method`.
  const fieldOf = (expression: ts.Expression): string | undefined => {
    const node = unwrapExpression(expression);
    if (ts.isIdentifier(binding as ts.BindingName) && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
      node.expression.text === (binding as ts.Identifier).text) return node.name.text;
    if (ts.isObjectBindingPattern(binding as ts.BindingName) && ts.isIdentifier(node)) {
      for (const element of (binding as ts.ObjectBindingPattern).elements) {
        if (ts.isIdentifier(element.name) && element.name.text === node.text) {
          return element.propertyName !== undefined && ts.isIdentifier(element.propertyName) ? element.propertyName.text : node.text;
        }
      }
    }
    return undefined;
  };
  const methodField = fieldOf(access.argumentExpression);
  const pathArgument = call.arguments[0];
  const pathField = pathArgument === undefined ? undefined : fieldOf(pathArgument);
  if (methodField === undefined || pathField === undefined) return undefined;

  const routes: Omit<Registration, 'routerVariable'>[] = [];
  for (const row of table) {
    const fields = new Map<string, ts.Expression>();
    for (const property of row.properties) {
      if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) fields.set(property.name.text, property.initializer);
      else if (ts.isShorthandPropertyAssignment(property)) fields.set(property.name.text, property.name);
    }
    const method = literalString(fields.get(methodField))?.toLowerCase();
    const routePath = literalString(fields.get(pathField));
    if (method === undefined || !HTTP_METHODS.has(method) || routePath === undefined || !routePath.startsWith('/')) return undefined;
    // Middleware: the call's arguments between the path and the last, read from the row.
    const middleware: string[] = [];
    for (const argument of call.arguments.slice(1, -1)) {
      const spread = ts.isSpreadElement(argument) ? unwrapExpression(argument.expression) : undefined;
      const source = spread !== undefined && ts.isBinaryExpression(spread) ? spread.left : spread ?? argument;
      const field = fieldOf(source);
      const value = field === undefined ? undefined : fields.get(field);
      if (value === undefined) {
        if (ts.isIdentifier(argument)) middleware.push(argument.text);
        continue;
      }
      if (ts.isArrayLiteralExpression(value)) middleware.push(...value.elements.flatMap(middlewareName));
      else middleware.push(...middlewareName(value));
    }
    const position = positionOf(source, row, file);
    routes.push({
      method: method.toUpperCase() as HttpMethod, path: stripParamPatterns(routePath), middleware,
      line: position.line, column: position.column,
    });
  }
  return routes;
}

/** An array literal of object literals, written in place or as a `const` in this file. */
function tableLiteral(expression: ts.Expression, source: ts.SourceFile): readonly ts.ObjectLiteralExpression[] | undefined {
  let value = unwrapExpression(expression);
  if (ts.isIdentifier(value)) {
    let initializer: ts.Expression | undefined;
    const name = value.text;
    walk(source, (node) => {
      if (initializer === undefined && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) initializer = node.initializer;
    });
    if (initializer === undefined) return undefined;
    value = unwrapExpression(initializer);
  }
  while (ts.isAsExpression(value) || ts.isSatisfiesExpression(value)) value = value.expression;
  if (!ts.isArrayLiteralExpression(value)) return undefined;
  const rows: ts.ObjectLiteralExpression[] = [];
  for (const element of value.elements) {
    if (!ts.isObjectLiteralExpression(element)) return undefined;
    rows.push(element);
  }
  return rows.length === 0 ? undefined : rows;
}

/** The `.route(path)` call a verb call is chained onto, through earlier verbs of the same chain. */
function routeCallOf(receiver: ts.Expression): ts.CallExpression | undefined {
  let link: ts.Expression = receiver;
  while (ts.isCallExpression(link) && ts.isPropertyAccessExpression(link.expression)) {
    const name = link.expression.name.text;
    if (name === 'route') return link;
    if (!HTTP_METHODS.has(name.toLowerCase()) && name !== 'all') return undefined;
    link = link.expression.expression;
  }
  return undefined;
}

/** `['/a', '/b']`: every element a literal path; otherwise undefined. */
function literalPathList(expression: ts.Expression): readonly string[] | undefined {
  if (!ts.isArrayLiteralExpression(expression) || expression.elements.length === 0) return undefined;
  const paths: string[] = [];
  for (const element of expression.elements) {
    const value = literalString(element);
    if (value === undefined || !value.startsWith('/')) return undefined;
    paths.push(value);
  }
  return paths;
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isAwaitExpression(current) || ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
}

type FunctionLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

/** `function f() {}` and `const f = () => {}` / `const f = function () {}`, anywhere in the file. */
function namedFunctions(source: ts.SourceFile): Array<{ name: string; node: FunctionLike }> {
  const found: Array<{ name: string; node: FunctionLike }> = [];
  walk(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      found.push({ name: node.name.text, node });
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const initializer = unwrapExpression(node.initializer);
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) found.push({ name: node.name.text, node: initializer });
    }
  });
  return found;
}

/** Identifiers a function returns, ignoring returns of functions nested inside it. */
function returnedIdentifiers(fn: FunctionLike): string[] {
  if (fn.body === undefined) return [];
  if (!ts.isBlock(fn.body)) {
    const body = unwrapExpression(fn.body);
    return ts.isIdentifier(body) ? [body.text] : [];
  }
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      const value = unwrapExpression(node.expression);
      if (ts.isIdentifier(value)) names.push(value.text);
    }
    node.forEachChild(visit);
  };
  fn.body.forEachChild(visit);
  return names;
}

/**
 * Whether a handler provably ends the request rather than passing it on.
 * Express hands control onward only through the third `next` parameter, so a
 * function declared with fewer than three parameters (and no rest parameter or
 * `arguments`) cannot call it. directus' `respond` is
 * `asyncHandler(async (req, res) => {...})`; its `parseGraphQL` takes `next`
 * and so stays middleware. A wrapper call counts only when its sole argument
 * is such an inline function, as `asyncHandler(fn)` is.
 */
function isTerminalHandlerExpression(expression: ts.Expression): boolean {
  const value = unwrapExpression(expression);
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return isTerminalFunction(value);
  if (ts.isCallExpression(value) && ts.isIdentifier(value.expression) && value.arguments.length === 1) {
    const inner = unwrapExpression(value.arguments[0] as ts.Expression);
    return (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) && isTerminalFunction(inner);
  }
  return false;
}

function isTerminalFunction(fn: FunctionLike): boolean {
  if (fn.parameters.length >= 3 || fn.parameters.some((parameter) => parameter.dotDotDotToken !== undefined)) return false;
  let usesArguments = false;
  walk(fn, (node) => {
    if (ts.isIdentifier(node) && node.text === 'arguments') usesArguments = true;
  });
  return !usesArguments;
}

/** Names in a file bound to a handler that provably ends the request. */
function terminalHandlerNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  walk(source, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined && isTerminalFunction(node)) names.add(node.name.text);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isTerminalHandlerExpression(node.initializer)) {
      names.add(node.name.text);
    }
  });
  return names;
}

function middlewareName(argument: ts.Expression): string[] {
  if (ts.isIdentifier(argument)) return [argument.text];
  if (ts.isCallExpression(argument) && ts.isIdentifier(argument.expression)) return [`${argument.expression.text}()`];
  return [];
}

function isFunctionExpression(expression: ts.Expression): boolean {
  return ts.isFunctionExpression(expression) || ts.isArrowFunction(expression);
}

function classifyTyped(
  name: string,
  typeText: string,
  routers: Set<string>,
  addApp: (owner: string) => void,
): void {
  if (ROUTER_TYPE_NAMES.has(typeText)) routers.add(name);
  else if (APP_TYPE_NAMES.has(typeText)) addApp(name);
}

/**
 * The function a call names. A name bound to the express module, whatever it
 * is (`const e = require('express')`, `import createApp from 'express'`), and
 * `require('express')` called in place are all `express`.
 */
function factoryName(call: ts.CallExpression, bindings?: ModuleBindings): string | undefined {
  const callee = call.expression;
  if (ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'require') {
    return literalString(callee.arguments[0]);
  }
  const imported = ts.isIdentifier(callee) ? bindings?.imports.get(callee.text) : undefined;
  if (imported?.specifier === 'express') return ['default', '*'].includes(imported.importedName) ? 'express' : imported.importedName;
  return ts.isIdentifier(callee) ? callee.text
    : ts.isPropertyAccessExpression(callee) ? callee.name.text
    : undefined;
}

function classOwner(className: string, property: string): string {
  return `this:${className}:${property}`;
}

function splitClassOwner(owner: string): [string, string] {
  const [, className = 'Anonymous', property = 'app'] = owner.split(':');
  return [className, property];
}

function enclosingClassName(node: ts.Node): string | undefined {
  let current: ts.Node | undefined = node;
  while (current !== undefined) {
    if ((ts.isClassDeclaration(current) || ts.isClassExpression(current)) && current.name !== undefined) return current.name.text;
    current = current.parent;
  }
  return undefined;
}

function thisPropertyOwner(node: ts.Expression): string | undefined {
  if (!ts.isPropertyAccessExpression(node) || node.expression.kind !== ts.SyntaxKind.ThisKeyword) return undefined;
  const className = enclosingClassName(node);
  return className === undefined ? undefined : classOwner(className, node.name.text);
}

function expressionOwner(expression: ts.Expression, aliases: ReadonlyMap<string, string>): string | undefined {
  if (ts.isIdentifier(expression)) return aliases.get(expression.text) ?? expression.text;
  return thisPropertyOwner(expression);
}

function isSimplePropertyName(name: ts.PropertyName): name is ts.Identifier | ts.StringLiteral {
  return ts.isIdentifier(name) || ts.isStringLiteral(name);
}

function isPrefixExpression(expression: ts.Expression, source: ts.SourceFile, bindings: ModuleBindings): boolean {
  const literal = literalString(expression);
  if (literal !== undefined) return literal.startsWith('/');
  if (
    ts.isTemplateExpression(expression) || ts.isBinaryExpression(expression) ||
    ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression) ||
    ts.isCallExpression(expression) || ts.isParenthesizedExpression(expression)
  ) return true;
  if (!ts.isIdentifier(expression)) return false;
  if (bindings.imports.has(expression.text)) return /(?:path|prefix|base|mount|url)$/i.test(expression.text);
  let initializer: ts.Expression | undefined;
  walk(source, (node) => {
    if (initializer !== undefined || !ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
    if (node.name.text === expression.text) initializer = node.initializer;
  });
  return initializer !== undefined;
}

/**
 * `express.Router().get(...)` or `Router().get(...).post(...)`: a chain of verb
 * calls on a router created in the same expression. (isRouterChain stops one
 * link too far for `express.Router()`; named routers are also confirmed by
 * their factory, inline ones have nothing else.)
 */
function builtOnRouterFactory(expression: ts.Expression): boolean {
  let current: ts.Expression = expression;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    if (ROUTER_FACTORIES.has(current.expression.name.text)) return true;
    current = current.expression.expression;
  }
  return ts.isCallExpression(current) && ts.isIdentifier(current.expression) && ROUTER_FACTORIES.has(current.expression.text);
}

function isRouterChain(expression: ts.Expression): boolean {
  let current = expression;
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) current = current.expression.expression;
  return ts.isCallExpression(current) && (
    (ts.isIdentifier(current.expression) && ROUTER_FACTORIES.has(current.expression.text)) ||
    (ts.isPropertyAccessExpression(current.expression) && ROUTER_FACTORIES.has(current.expression.name.text))
  );
}

function ownerOfChain(node: ts.CallExpression): string | undefined {
  let current: ts.Node = node;
  while (current.parent !== undefined) {
    const parent = current.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    if (ts.isExportAssignment(parent) && parent.isExportEquals !== true) return '$default';
    if (ts.isStatement(parent)) return undefined;
    current = parent;
  }
  return undefined;
}

function dedupeGaps(gaps: readonly Gap[]): readonly Gap[] {
  const unique = new Map<string, Gap>();
  for (const gap of gaps) unique.set(`${gap.kind}\u0000${gap.source?.file ?? ''}\u0000${gap.source?.line ?? 0}\u0000${gap.message}`, gap);
  return [...unique.values()].sort((a, b) =>
    compareStrings(a.kind, b.kind) || compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
    (a.source?.line ?? 0) - (b.source?.line ?? 0) || compareStrings(a.message, b.message));
}
