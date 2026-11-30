import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import {
  PHP_IGNORE_GLOBS,
  phpArrayItems,
  phpClassConstant,
  phpImports,
  phpLineOf,
  phpMatching,
  phpNamespace,
  phpString,
  phpStringList,
  readPhpChain,
  readPhpSource,
  splitPhpArgs,
} from '../php-source.js';
import type { PhpSource, PhpSpan } from '../php-source.js';
import { evaluateLaravelRoutes, resolveInclude } from './laravel-routes.js';
import type { LaravelRoute, LaravelScope } from './laravel-routes.js';

/**
 * Laravel endpoints.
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
}

const EMPTY: LaravelResult = { found: false, entries: [], gaps: [] };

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
    await fg(['routes/*.php', '**/routes/*.php'], { cwd: root, ignore: [...exclude, ...PHP_IGNORE_GLOBS], onlyFiles: true })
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

/** Route files that declare no HTTP routes. */
const NON_HTTP_ROUTE_FILES: ReadonlySet<string> = new Set(['console.php', 'channels.php']);

export async function extractLaravelEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<LaravelResult> {
  const markers = (
    await fg(['artisan', '**/artisan'], {
      cwd: args.root,
      ignore: [...args.exclude, ...PHP_IGNORE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  let found = false;

  for (const marker of markers) {
    const appDir = path.posix.dirname(marker) === '.' ? '' : path.posix.dirname(marker);
    const app = await readApplication(args.root, appDir, args.exclude);
    if (app.routeFiles.length === 0) continue;
    found = true;

    const result = evaluateApplication(app);
    gaps.push(...result.gaps);
    const controllers = new ControllerIndex(app);
    for (const route of result.routes) entries.push(toEntry(route, controllers));
    gaps.push(...controllers.gaps);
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
    gaps: gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    ),
  };
}

interface Application {
  readonly appDir: string;
  /** Every PHP file that may be needed, by repo-relative path. */
  readonly files: ReadonlyMap<string, string>;
  readonly routeFiles: readonly string[];
  /** Route files and providers of nwidart modules, when the repository uses them. */
  readonly moduleRouteFiles: readonly string[];
  readonly moduleProviders: readonly string[];
  /** PSR-4 prefixes from composer.json, longest first: `App\` -> `app/`. */
  readonly psr4: readonly (readonly [string, string])[];
}

async function readApplication(root: string, appDir: string, exclude: readonly string[]): Promise<Application> {
  const inApp = (relative: string): string => (appDir === '' ? relative : `${appDir}/${relative}`);
  const listed = (
    await fg([inApp('routes/**/*.php'), inApp('app/**/*.php'), inApp('bootstrap/app.php')], {
      cwd: root,
      ignore: [...exclude, ...PHP_IGNORE_GLOBS],
      onlyFiles: true,
    })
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
  const moduleManifests = await fg([inApp('Modules/*/module.json')], {
    cwd: root,
    ignore: [...exclude, ...PHP_IGNORE_GLOBS],
    onlyFiles: true,
  });
  const moduleRouteFiles: string[] = [];
  const moduleProviders: string[] = [];
  if (moduleManifests.length > 0 || /"nwidart\/laravel-modules"/.test(composerText)) {
    const moduleFiles = (
      await fg(
        [
          inApp('Modules/*/{routes,Routes}/*.php'),
          inApp('Modules/*/Providers/*.php'),
          inApp('Modules/*/app/Providers/*.php'),
        ],
        { cwd: root, ignore: [...exclude, ...PHP_IGNORE_GLOBS], onlyFiles: true },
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

  // A provider may load a route file from anywhere: `$this->loadRoutesFrom(__DIR__.'/../routes/x.php')`.
  for (const [file, contents] of [...files]) {
    if (!contents.includes('loadRoutesFrom')) continue;
    const source = readPhpSource(contents);
    for (const call of source.masked.matchAll(/->\s*loadRoutesFrom\s*\(/g)) {
      const open = call.index + call[0].length - 1;
      const close = phpMatching(source.masked, open);
      if (close === -1) continue;
      const target = resolveInclude(source.code.slice(open + 1, close), file, appDir);
      if (target !== undefined && !files.has(target)) await readInto(target);
    }
  }

  let psr4: (readonly [string, string])[] = [['App\\', inApp('app/')]];
  try {
    const composer: unknown = JSON.parse(composerText);
    const autoload = (composer as { autoload?: { 'psr-4'?: Record<string, unknown> } }).autoload?.['psr-4'];
    if (autoload !== undefined && autoload !== null) {
      const declared = Object.entries(autoload)
        .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
        .map(([prefix, dir]) => [prefix, inApp(dir.replace(/\/?$/, '/'))] as const);
      if (declared.length > 0) psr4 = declared;
    }
  } catch {
    // No composer.json: Laravel's default mapping stands.
  }
  psr4.sort((a, b) => b[0].length - a[0].length || compareStrings(a[0], b[0]));

  const routeDir = inApp('routes/');
  return {
    appDir,
    files,
    routeFiles: [...[...files.keys()].filter((file) => file.startsWith(routeDir)), ...moduleRouteFiles],
    moduleRouteFiles,
    moduleProviders,
    psr4,
  };
}

function evaluateApplication(app: Application): { routes: readonly LaravelRoute[]; gaps: readonly Gap[] } {
  const inApp = (relative: string): string => (app.appDir === '' ? relative : `${app.appDir}/${relative}`);
  const routes: LaravelRoute[] = [];
  const gaps: Gap[] = [];
  /** Lower-cased, because a provider may write `Routes/api.php` for a `routes/` directory. */
  const mounted = new Set<string>();
  const byLowerCase = new Map([...app.files.keys()].map((file) => [file.toLowerCase(), file]));
  const readFile = (file: string): string | undefined =>
    app.files.get(file) ?? app.files.get(byLowerCase.get(file.toLowerCase()) ?? '');

  const evaluate = (file: string, scope: Partial<LaravelScope>, providerNamespace?: string): void => {
    const contents = app.files.get(file);
    if (contents === undefined) return;
    const result = evaluateLaravelRoutes(file, contents, {
      scope,
      readFile,
      appDir: app.appDir,
      ...(providerNamespace === undefined ? {} : { providerNamespace }),
    });
    routes.push(...result.routes);
    gaps.push(...result.gaps);
    mounted.add(file.toLowerCase());
    for (const loaded of result.loaded) mounted.add(loaded.toLowerCase());
  };

  // 1. Code that mounts route files: providers and, from Laravel 11, bootstrap/app.php.
  const moduleProviders = new Set(app.moduleProviders);
  const mounters = [...app.files.keys()].filter(
    (file) => file.startsWith(inApp('app/Providers/')) || file === inApp('bootstrap/app.php') || moduleProviders.has(file),
  );
  for (const file of mounters) {
    const contents = app.files.get(file) as string;
    if (!/\bRoute\s*::|withRouting\s*\(|loadRoutesFrom\s*\(/.test(contents)) continue;
    const source = readPhpSource(contents);
    const namespace = /\$namespace\s*=\s*('(?:[^'\\]|\\.)*')/.exec(source.code)?.[1];
    evaluate(file, {}, namespace === undefined ? undefined : phpString(namespace));
    mounted.delete(file.toLowerCase());

    for (const mount of readWithRouting(source, file, gaps)) {
      if (app.files.has(mount.file) && !mounted.has(mount.file.toLowerCase())) evaluate(mount.file, mount.scope);
    }
  }

  // 2. Route files nothing visibly mounted.
  const moduleRouteFiles = new Set(app.moduleRouteFiles);
  // Only code that mounts the application's own routes/ files says anything
  // about how they are served. A module's provider, or a package provider
  // calling loadRoutesFrom, leaves the framework's defaults for them in place.
  const ownRoutes = inApp('routes/').toLowerCase();
  const sawMounter = [...mounted].some((file) => file.startsWith(ownRoutes));
  for (const file of app.routeFiles) {
    const base = path.posix.basename(file);
    if (mounted.has(file.toLowerCase()) || NON_HTTP_ROUTE_FILES.has(base)) continue;
    const inModule = moduleRouteFiles.has(file);
    // Only a file directly under routes/ is a candidate; deeper files are includes.
    if (!inModule && path.posix.dirname(file) !== inApp('routes')) continue;

    if (!inModule && !sawMounter && (base === 'web.php' || base === 'api.php')) {
      // No mounting code in the repository at all: the framework's own defaults apply.
      evaluate(file, base === 'api.php' ? { prefix: '/api', middleware: ['api'] } : { middleware: ['web'] });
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
    evaluate(file, { resolved: false });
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

interface Mount {
  readonly file: string;
  readonly scope: Partial<LaravelScope>;
}

/** Laravel 11: `->withRouting(web: __DIR__.'/../routes/web.php', api: ..., apiPrefix: 'v1')`. */
function readWithRouting(source: PhpSource, file: string, gaps: Gap[]): readonly Mount[] {
  const call = /->\s*withRouting\s*\(/.exec(source.masked);
  if (call === null) return [];
  const open = call.index + call[0].length - 1;
  const close = phpMatching(source.masked, open);
  if (close === -1) return [];

  const named = new Map<string, string>();
  for (const part of splitPhpArgs(source.masked, { start: open + 1, end: close })) {
    const match = /^([A-Za-z_]\w*)\s*:\s*([\s\S]*)$/.exec(source.code.slice(part.start, part.end));
    if (match?.[1] !== undefined) named.set(match[1], (match[2] as string).trim());
  }

  const directory = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
  const resolve = (expression: string | undefined): string | undefined => {
    const relative = expression === undefined ? undefined : /^__DIR__\s*\.\s*(['"][^'"]*['"])$/.exec(expression)?.[1];
    const literal = relative === undefined ? undefined : phpString(relative);
    if (literal === undefined) return undefined;
    const parts: string[] = [];
    for (const part of `${directory}/${literal}`.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    return parts.join('/');
  };

  const mounts: Mount[] = [];
  const web = resolve(named.get('web'));
  if (web !== undefined) mounts.push({ file: web, scope: { middleware: ['web'] } });

  const api = resolve(named.get('api'));
  if (api !== undefined) {
    const written = named.get('apiPrefix');
    const prefix = written === undefined ? 'api' : phpString(written);
    if (prefix === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'laravel-route-prefix-unresolved',
        message: `apiPrefix: ${written ?? ''} is not a literal, so the API routes are listed without their prefix.`,
        source: { file, line: phpLineOf(source.code, call.index) },
      });
    }
    mounts.push({
      file: api,
      scope: { prefix: prefix === undefined ? '' : `/${prefix}`, middleware: ['api'], resolved: prefix !== undefined },
    });
  }
  return mounts;
}

function toEntry(route: LaravelRoute, controllers: ControllerIndex): EndpointEntry {
  const controller = route.action?.className === undefined ? undefined : controllers.load(route.action.className);
  const method = route.action?.method;
  const line = method === undefined ? undefined : controller?.methods.get(method);
  const controllerMiddleware =
    controller === undefined || method === undefined
      ? []
      : controller.middleware
          .filter(
            (rule) =>
              (rule.only === undefined || rule.only.includes(method)) &&
              (rule.except === undefined || !rule.except.includes(method)),
          )
          .map((rule) => rule.name);

  return {
    id: `endpoint:${route.method}:${route.path}`,
    source: { file: route.file, line: route.line },
    extractionMethod: 'regex',
    certainty: 'low',
    method: route.method,
    path: route.path,
    params: laravelParams(route.path),
    ...(controller === undefined || line === undefined ? {} : { handler: { file: controller.file, line } }),
    middleware: [...new Set([...route.middleware, ...controllerMiddleware])],
    ...(route.resolved ? {} : { finalPathResolved: false }),
  };
}

/** `{id}` and the optional `{id?}`. */
export function laravelParams(routePath: string): readonly string[] {
  return [...routePath.matchAll(/\{([A-Za-z_]\w*)\??\}/g)].map((match) => match[1] as string);
}

interface MiddlewareRule {
  readonly name: string;
  readonly only?: readonly string[];
  readonly except?: readonly string[];
}

interface Controller {
  readonly file: string;
  readonly methods: ReadonlyMap<string, number>;
  /** From `$this->middleware(...)` in the constructor, parents first. */
  readonly constructorRules: readonly MiddlewareRule[];
  /** From a static `middleware()` (`HasMiddleware`). */
  readonly staticRules: readonly MiddlewareRule[];
  readonly middleware: readonly MiddlewareRule[];
}

class ControllerIndex {
  private readonly cache = new Map<string, Controller | undefined>();
  /** Controller middleware that could not be read. */
  readonly gaps: Gap[] = [];

  constructor(private readonly app: Application) {}

  load(className: string): Controller | undefined {
    if (this.cache.has(className)) return this.cache.get(className);
    this.cache.set(className, undefined);
    const controller = this.parse(className);
    this.cache.set(className, controller);
    return controller;
  }

  private fileOf(className: string): string | undefined {
    for (const [prefix, dir] of this.app.psr4) {
      if (!className.startsWith(prefix)) continue;
      const file = `${dir}${className.slice(prefix.length).replace(/\\/g, '/')}.php`;
      if (this.app.files.has(file)) return file;
    }
    return undefined;
  }

  private parse(className: string): Controller | undefined {
    const file = this.fileOf(className);
    if (file === undefined) return undefined;
    const source = readPhpSource(this.app.files.get(file) as string);

    const methods = new Map<string, number>();
    for (const match of source.masked.matchAll(/\bfunction\s+([A-Za-z_]\w*)\s*\(/g)) {
      if (!methods.has(match[1] as string)) methods.set(match[1] as string, phpLineOf(source.code, match.index));
    }

    const unreadable = (line: number, what: string): void => {
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'laravel-controller-middleware-unresolved',
        message:
          `${className} declares middleware in ${what} that is not a literal, so it is not listed on the ` +
          'routes this controller handles. They may be protected by more than is shown.',
        source: { file, line },
      });
    };

    const parentName = /\bclass\s+\w+\s+extends\s+(\\?[\w\\]+)/.exec(source.masked)?.[1];
    let parent: Controller | undefined;
    if (parentName !== undefined) {
      const imports = phpImports(source);
      const qualified = parentName.startsWith('\\')
        ? parentName.slice(1)
        : (imports.get(parentName.split('\\')[0] as string) ??
          [phpNamespace(source), parentName].filter((part) => part.length > 0).join('\\'));
      parent = this.load(qualified);
    }

    // A subclass runs its parent's constructor unless it defines its own without calling it.
    const definesConstructor = methods.has('__construct');
    const callsParent = /parent\s*::\s*__construct\s*\(/.test(source.masked);
    const constructorRules = [
      ...(!definesConstructor || callsParent ? (parent?.constructorRules ?? []) : []),
      ...constructorMiddleware(source, unreadable),
    ];
    // Laravel 11 `HasMiddleware`: a static method, so a subclass that defines
    // its own replaces the parent's list outright.
    const staticRules = staticMiddleware(source, unreadable) ?? parent?.staticRules ?? [];

    return { file, methods, constructorRules, staticRules, middleware: [...constructorRules, ...staticRules] };
  }
}

/**
 * `public static function middleware(): array { return ['auth', new Middleware('log', only: ['index'])]; }`
 *
 * Undefined when the class declares no such method.
 */
function staticMiddleware(
  source: PhpSource,
  unreadable: (line: number, what: string) => void,
): readonly MiddlewareRule[] | undefined {
  const declaration = /\bstatic\s+function\s+middleware\s*\(/.exec(source.masked);
  if (declaration === null) return undefined;
  const line = phpLineOf(source.code, declaration.index);
  const open = source.masked.indexOf('{', declaration.index);
  const close = open === -1 ? -1 : phpMatching(source.masked, open);
  const returned = close === -1 ? null : /\breturn\b/.exec(source.masked.slice(open, close));
  if (open === -1 || close === -1 || returned === null) {
    unreadable(line, 'middleware()');
    return [];
  }
  const start = open + returned.index + 'return'.length;
  const end = source.masked.indexOf(';', start);
  const items = end === -1 || end > close ? undefined : phpArrayItems(source, trimSpan(source.masked, { start, end }));
  if (items === undefined) {
    unreadable(line, 'middleware()');
    return [];
  }

  const rules: MiddlewareRule[] = [];
  for (const item of items) {
    const written = source.code.slice(item.value.start, item.value.end).trim();
    const plain = phpString(written) ?? phpClassConstant(written)?.split('\\').pop();
    if (plain !== undefined) {
      rules.push({ name: plain });
      continue;
    }

    const constructed = /^new\s+\\?(?:[\w\\]*\\)?Middleware\s*\(/.exec(source.masked.slice(item.value.start, item.value.end));
    const argsOpen = constructed === null ? -1 : item.value.start + constructed[0].length - 1;
    const argsClose = argsOpen === -1 ? -1 : phpMatching(source.masked, argsOpen);
    if (argsOpen === -1 || argsClose === -1) {
      unreadable(phpLineOf(source.code, item.value.start), 'middleware()');
      continue;
    }

    let names: readonly string[] | undefined;
    let only: readonly string[] | undefined;
    let except: readonly string[] | undefined;
    let computed = false;
    splitPhpArgs(source.masked, { start: argsOpen + 1, end: argsClose }).forEach((arg, position) => {
      const named = /^(only|except|middleware)\s*:\s*/.exec(source.masked.slice(arg.start, arg.end));
      const role = named?.[1] ?? (['middleware', 'only', 'except'][position] as string | undefined);
      const value = named === null ? arg : { start: arg.start + named[0].length, end: arg.end };
      const listed =
        role === 'middleware'
          ? middlewareNameList(source, value)
          : phpStringList(source, value);
      if (listed === undefined) computed = true;
      else if (role === 'middleware') names = listed;
      else if (role === 'only') only = listed;
      else if (role === 'except') except = listed;
    });
    if (computed || names === undefined) {
      unreadable(phpLineOf(source.code, item.value.start), 'middleware()');
      continue;
    }
    for (const name of names as readonly string[]) {
      rules.push({ name, ...(only === undefined ? {} : { only }), ...(except === undefined ? {} : { except }) });
    }
  }
  return rules;
}

/** Names given as `'auth'`, `Auth::class`, or an array of either. */
function middlewareNameList(source: PhpSource, span: PhpSpan): readonly string[] | undefined {
  const one = (expression: string): string | undefined =>
    phpString(expression) ?? phpClassConstant(expression)?.split('\\').pop();
  const items = phpArrayItems(source, span);
  if (items === undefined) {
    const single = one(source.code.slice(span.start, span.end));
    return single === undefined ? undefined : [single];
  }
  const names: string[] = [];
  for (const item of items) {
    const name = one(source.code.slice(item.value.start, item.value.end));
    if (name === undefined) return undefined;
    names.push(name);
  }
  return names;
}

function trimSpan(masked: string, span: PhpSpan): PhpSpan {
  let { start, end } = span;
  while (start < end && /\s/.test(masked[start] as string)) start += 1;
  while (end > start && /\s/.test(masked[end - 1] as string)) end -= 1;
  return { start, end };
}

/** `$this->middleware('auth')->only([...])` / `->except([...])` in a controller. */
function constructorMiddleware(
  source: PhpSource,
  unreadable: (line: number, what: string) => void,
): readonly MiddlewareRule[] {
  const rules: MiddlewareRule[] = [];
  const pattern = /\$this\s*->\s*middleware\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source.masked)) !== null) {
    const chain = readPhpChain(source.masked, match.index + '$this'.length);
    const first = chain.calls[0];
    if (first === undefined) continue;

    const names: string[] = [];
    let computed = false;
    for (const arg of splitPhpArgs(source.masked, first.args)) {
      const listed = middlewareNameList(source, arg);
      if (listed === undefined) computed = true;
      else names.push(...listed);
    }

    let only: readonly string[] | undefined;
    let except: readonly string[] | undefined;
    for (const call of chain.calls.slice(1)) {
      if (call.name !== 'only' && call.name !== 'except') continue;
      const values: string[] = [];
      for (const arg of splitPhpArgs(source.masked, call.args)) {
        const listed = phpStringList(source, arg);
        if (listed === undefined) computed = true;
        else values.push(...listed);
      }
      if (call.name === 'only') only = values;
      else except = values;
    }
    // A name or a limit that cannot be read leaves it unknown what covers which action.
    if (computed) {
      unreadable(phpLineOf(source.code, match.index), 'its constructor');
      continue;
    }

    for (const name of names) {
      rules.push({ name, ...(only === undefined ? {} : { only }), ...(except === undefined ? {} : { except }) });
    }
  }
  return rules;
}
