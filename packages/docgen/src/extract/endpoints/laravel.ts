import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, ShapeRef } from '../../types/entries.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { PhpClassLocator, readPsr4 } from '../php-classes.js';
import { PHP_TREE_IGNORE_GLOBS } from '../php-tree.js';
import { mergeShapes } from '../shapes/common.js';
import { fillPhpShapes } from '../shapes/php.js';
import { ControllerIndex } from './laravel-controllers.js';
import { readMounts } from './laravel-mounts.js';
import type { Mount } from './laravel-mounts.js';
import { evaluateLaravelRoutes } from './laravel-routes.js';
import type { LaravelRoute, LaravelScope } from './laravel-routes.js';

/**
 * Laravel endpoints, read from the PHP syntax tree.
 *
 * A route file does not know its own URL prefix: `routes/api.php` is served
 * under `/api` only because the route service provider (or, from Laravel 11,
 * `bootstrap/app.php`) mounts it there. So the mounting code is evaluated
 * first, and each route file is read in the scope it is actually loaded with.
 * A route file nothing visibly mounts is still listed, marked as unresolved.
 */

export interface LaravelResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** Classes only referred to from fields of the entries' shapes (shapes/php.ts). */
  readonly shapes?: readonly ShapeRef[];
}

const EMPTY: LaravelResult = { found: false, entries: [], gaps: [] };

/** Route files that declare no HTTP routes. */
const NON_HTTP_ROUTE_FILES: ReadonlySet<string> = new Set(['console.php', 'channels.php']);

/**
 * `routes/*.php` beside a composer.json that requires laravel/framework, with
 * no `artisan` file to mark an application root. Routes are read only from an
 * application, so they are not read; say so instead of leaving the page
 * empty. A Laravel package that ships routes looks the same, and the message
 * says that too.
 */
async function unrootedRouteFiles(root: string, exclude: readonly string[], markers: readonly string[]): Promise<LaravelResult> {
  if (markers.length > 0) return EMPTY;
  const routeFiles = (
    await fg(['routes/*.php', '**/routes/*.php'], { cwd: root, ignore: [...exclude, ...PHP_TREE_IGNORE_GLOBS], onlyFiles: true })
  ).map(toPosix).sort(compareStrings);
  const gaps: Gap[] = [];
  const seen = new Set<string>();
  for (const file of routeFiles) {
    const dir = path.posix.dirname(path.posix.dirname(file));
    const appDir = dir === '.' ? '' : dir;
    if (seen.has(appDir) || NON_HTTP_ROUTE_FILES.has(path.posix.basename(file))) continue;
    let composer = '';
    try {
      composer = await fs.readFile(path.join(root, appDir, 'composer.json'), 'utf8');
    } catch {
      continue;
    }
    if (!/"laravel\/framework"/.test(composer)) continue;
    seen.add(appDir);
    gaps.push({
      extractor: 'endpoints',
      kind: 'laravel-app-root-not-found',
      message:
        `${file} looks like a Laravel route file, but ${appDir === '' ? 'the repository root' : appDir} has no artisan ` +
        'file marking a Laravel application, so its routes were not read. A package that ships routes for ' +
        'an application to load looks the same.',
      source: { file },
    });
  }
  return gaps.length === 0 ? EMPTY : { found: true, entries: [], gaps };
}

export async function extractLaravelEndpoints(args: { root: string; exclude: readonly string[] }): Promise<LaravelResult> {
  const markers = (
    await fg(['artisan', '**/artisan'], { cwd: args.root, ignore: [...args.exclude, ...PHP_TREE_IGNORE_GLOBS], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  let shapes: ShapeRef[] = [];
  let found = false;

  for (const marker of markers) {
    const appDir = path.posix.dirname(marker) === '.' ? '' : path.posix.dirname(marker);
    const app = await readApplication(args.root, appDir, args.exclude);
    if (app.routeFiles.length === 0) continue;
    if (!found) await loadGrammar('php');
    found = true;

    const result = evaluateApplication(app);
    gaps.push(...result.gaps);
    const controllers = new ControllerIndex(app.classes);
    const shaped = fillPhpShapes(result.routes.map((route) => toEntry(route, controllers)), app.classes);
    entries.push(...shaped.entries);
    shapes = mergeShapes(shapes, shaped.shapes);
    gaps.push(...controllers.gaps);
    if (app.usesRouteAttributes) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'laravel-route-attributes-not-read',
        message:
          'composer.json requires spatie/laravel-route-attributes: routes declared with #[Get], #[Post] and similar ' +
          'attributes on controllers are not read, so they are missing from this page.',
        source: { file: app.inApp('composer.json') },
      });
    }
  }

  if (!found) return unrootedRouteFiles(args.root, args.exclude, markers);

  return {
    found: true,
    entries: entries.sort(
      (a, b) =>
        compareStrings(a.path, b.path) ||
        compareStrings(a.method, b.method) ||
        compareStrings(a.source.file, b.source.file) ||
        (a.source.line ?? 0) - (b.source.line ?? 0),
    ),
    gaps: [...dedupeGaps(gaps)].sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    ),
    ...(shapes.length === 0 ? {} : { shapes }),
  };
}

function dedupeGaps(gaps: readonly Gap[]): readonly Gap[] {
  const seen = new Set<string>();
  return gaps.filter((gap) => {
    const key = `${gap.kind}\u0000${gap.source?.file ?? ''}\u0000${gap.source?.line ?? 0}\u0000${gap.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface Application {
  readonly appDir: string;
  readonly inApp: (relative: string) => string;
  /** PHP files listed up front, by repo-relative path. Others are read on demand. */
  readonly files: ReadonlyMap<string, string>;
  readonly routeFiles: readonly string[];
  /** Route files and providers of nwidart modules, when the repository uses them. */
  readonly moduleRouteFiles: readonly string[];
  readonly moduleProviders: readonly string[];
  readonly classes: PhpClassLocator;
  readonly usesRouteAttributes: boolean;
}

async function readApplication(root: string, appDir: string, exclude: readonly string[]): Promise<Application> {
  const inApp = (relative: string): string => (appDir === '' ? relative : `${appDir}/${relative}`);
  const ignore = [...exclude, ...PHP_TREE_IGNORE_GLOBS];
  const listed = (
    await fg([inApp('routes/**/*.php'), inApp('app/Providers/**/*.php'), inApp('bootstrap/app.php')], { cwd: root, ignore, onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);

  const files = new Map<string, string>();
  const readInto = async (file: string): Promise<void> => {
    try {
      files.set(file, await fs.readFile(path.join(root, file), 'utf8'));
    } catch {
      // Unreadable files are simply absent.
    }
  };
  for (const file of listed) await readInto(file);

  let composerText = '';
  try {
    composerText = await fs.readFile(path.join(root, inApp('composer.json')), 'utf8');
  } catch {
    // No composer.json: Laravel's defaults stand.
  }

  // nwidart/laravel-modules keeps each module's routes and providers under
  // Modules/<Name>/. They are read only when the repository shows it uses that
  // layout, so an unrelated `Modules` directory is never mistaken for one.
  const moduleManifests = await fg([inApp('Modules/*/module.json')], { cwd: root, ignore, onlyFiles: true });
  const moduleRouteFiles: string[] = [];
  const moduleProviders: string[] = [];
  if (moduleManifests.length > 0 || /"nwidart\/laravel-modules"/.test(composerText)) {
    const moduleFiles = (
      await fg(
        [inApp('Modules/*/{routes,Routes}/*.php'), inApp('Modules/*/Providers/*.php'), inApp('Modules/*/app/Providers/*.php')],
        { cwd: root, ignore, onlyFiles: true },
      )
    )
      .map(toPosix)
      .sort(compareStrings);
    for (const file of moduleFiles) {
      await readInto(file);
      if (!files.has(file)) continue;
      if (/\/Providers\/[^/]+$/.test(file)) moduleProviders.push(file);
      else moduleRouteFiles.push(file);
    }
  }

  const psr4 = readPsr4(composerText, appDir, [['App\\', `${inApp('app')}/`]]);
  const routeDir = inApp('routes/');
  return {
    appDir,
    inApp,
    files,
    routeFiles: [...[...files.keys()].filter((file) => file.startsWith(routeDir)), ...moduleRouteFiles],
    moduleRouteFiles,
    moduleProviders,
    classes: new PhpClassLocator(root, psr4, files),
    usesRouteAttributes: /"spatie\/laravel-route-attributes"/.test(composerText),
  };
}

function evaluateApplication(app: Application): { routes: readonly LaravelRoute[]; gaps: readonly Gap[] } {
  const routes: LaravelRoute[] = [];
  const gaps: Gap[] = [];
  /** Lower-cased, because a provider may write `Routes/api.php` for a `routes/` directory. */
  const mounted = new Set<string>();
  const byLowerCase = new Map([...app.files.keys()].map((file) => [file.toLowerCase(), file]));
  const readFile = (file: string): string | undefined =>
    app.files.get(file) ?? app.files.get(byLowerCase.get(file.toLowerCase()) ?? '') ?? app.classes.read(file);
  const skipMethods = new Set<string>();
  // Broadcast::routes() may be called by both bootstrap/app.php (`channels:`)
  // and a BroadcastServiceProvider; the second registration replaces the first.
  const frameworkRoutes = new Set<string>();

  const evaluate = (file: string, scope: Partial<LaravelScope>, isRouteFile: boolean): void => {
    const contents = readFile(file);
    if (contents === undefined) return;
    const result = evaluateLaravelRoutes(file, contents, {
      scope,
      readFile,
      appDir: app.appDir,
      classFile: (className) => app.classes.fileOf(className),
      skipMethods,
      isRouteFile,
    });
    routes.push(...result.routes);
    gaps.push(...result.gaps);
    for (const method of result.inlined) skipMethods.add(method);
    if (isRouteFile) mounted.add(file.toLowerCase());
    for (const loaded of result.loaded) mounted.add(loaded.toLowerCase());
  };

  // 1. Code that mounts route files: bootstrap/app.php first (Laravel 11), so a
  // provider method it calls with known arguments is evaluated through that
  // call, then the providers.
  const moduleProviders = new Set(app.moduleProviders);
  const bootstrap = app.inApp('bootstrap/app.php');
  const mounters = [...app.files.keys()]
    .filter((file) => file.startsWith(app.inApp('app/Providers/')) || file === bootstrap || moduleProviders.has(file))
    .sort((a, b) => Number(b === bootstrap) - Number(a === bootstrap) || compareStrings(a, b));
  for (const file of mounters) {
    const contents = app.files.get(file) as string;
    if (!/\bRoute\s*::|withRouting\s*\(|loadRoutesFrom\s*\(|Broadcast\s*::\s*routes|::\s*[A-Za-z_]\w*\s*\(/.test(contents)) continue;
    evaluate(file, {}, false);
    const mounts = readMounts(file, contents, app.appDir);
    gaps.push(...mounts.gaps);
    for (const mount of mounts.mounts) applyMount(mount);
  }

  function applyMount(mount: Mount): void {
    if (mount.kind === 'route') {
      const key = `${mount.route.method} ${mount.route.path}`;
      if (frameworkRoutes.has(key)) return;
      frameworkRoutes.add(key);
      routes.push(mount.route);
      return;
    }
    if (readFile(mount.file) !== undefined && !mounted.has(mount.file.toLowerCase())) evaluate(mount.file, mount.scope, true);
  }

  // 2. Route files nothing visibly mounted.
  const moduleRouteFiles = new Set(app.moduleRouteFiles);
  // Only code that mounts the application's own routes/ files says anything
  // about how they are served. A module's provider, or a package provider
  // calling loadRoutesFrom, leaves the framework's defaults for them in place.
  const ownRoutes = app.inApp('routes/').toLowerCase();
  const sawMounter = [...mounted].some((file) => file.startsWith(ownRoutes));
  for (const file of app.routeFiles) {
    const base = path.posix.basename(file);
    if (mounted.has(file.toLowerCase()) || NON_HTTP_ROUTE_FILES.has(base)) continue;
    const inModule = moduleRouteFiles.has(file);
    // Only a file directly under routes/ is a candidate; deeper files are includes.
    if (!inModule && path.posix.dirname(file) !== app.inApp('routes')) continue;

    if (!inModule && !sawMounter && (base === 'web.php' || base === 'api.php')) {
      // No mounting code in the repository at all: the framework's own defaults apply.
      evaluate(file, base === 'api.php' ? { prefix: '/api', middleware: ['api'] } : { middleware: ['web'] }, true);
      gaps.push({
        extractor: 'endpoints',
        kind: 'laravel-route-file-mount-assumed',
        message:
          `No route service provider or bootstrap/app.php routing was found, so ${file} is documented with ` +
          `Laravel's default mount (${base === 'api.php' ? "prefix 'api', middleware 'api'" : "middleware 'web'"}).`,
        source: { file },
      });
      continue;
    }

    const before = routes.length;
    evaluate(file, { resolved: false }, true);
    if (routes.length > before) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'laravel-route-file-mount-unresolved',
        message:
          `${file} declares routes, but nothing in the repository was found to mount it, so the prefix and ` +
          'middleware it is served with are not known.',
        source: { file },
      });
    }
  }

  return { routes, gaps };
}

function toEntry(route: LaravelRoute, controllers: ControllerIndex): EndpointEntry {
  const controller = route.action?.className === undefined ? undefined : controllers.load(route.action.className);
  const method = route.action?.method;
  const action = method === undefined ? undefined : controller?.methods.get(method);
  const controllerMiddleware = controller === undefined || method === undefined ? [] : controllers.middlewareFor(controller, method);

  return {
    id: `endpoint:${route.method}:${route.path}`,
    source: { file: route.file, line: route.line },
    extractionMethod: 'ast',
    certainty: 'high',
    method: route.method,
    path: route.path,
    params: laravelParams(route.path),
    ...(action === undefined ? {} : { handler: { file: action.file, line: action.line } }),
    middleware: [...new Set([...route.middleware, ...controllerMiddleware])],
    ...(action?.requestShape === undefined ? {} : { requestShape: action.requestShape }),
    ...(action?.responseShape === undefined ? {} : { responseShape: action.responseShape }),
    ...(route.resolved ? {} : { finalPathResolved: false }),
  };
}

/** `{id}`, the optional `{id?}`, and `{post:slug}` (Laravel binds `post` by its `slug`). */
export function laravelParams(routePath: string): readonly string[] {
  return [...routePath.matchAll(/\{([A-Za-z_]\w*)(?::\w+)?\??\}/g)].map((match) => match[1] as string);
}
