import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { PhpClassLocator, readPsr4 } from '../php-classes.js';
import { PATH_MARKER, PHP_TREE_IGNORE_GLOBS } from '../php-tree.js';
import { mergeShapes } from '../shapes/common.js';
import { fillPhpShapes } from '../shapes/php.js';
import { SymfonyControllers } from './symfony-attributes.js';
import type { AttributeRoute } from './symfony-attributes.js';
import { readRouteConfig, resolveParameters } from './symfony-config.js';
import type { ConfigReader, LocalizedPath, RouteContext } from './symfony-config.js';
import { readSecurityConfig, securityLabels } from './symfony-security.js';
import type { SecurityConfig } from './symfony-security.js';

/**
 * Symfony endpoints, read from the PHP syntax tree and the route and security
 * configuration.
 *
 * Routes are what the route configuration loads: explicit routes in
 * `config/routes*.{yaml,xml,php}`, and the `#[Route]` attributes of the
 * controllers it imports, each under the import's prefix. A controller with
 * routes that no import loads is not served, and gets a gap rather than an
 * entry. Guards are the controller's `#[IsGranted]` / `#[Security]`, and the
 * firewall and first matching `access_control` rule of `security.yaml`.
 */

export interface SymfonyResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** Classes only referred to from fields of the entries' shapes (shapes/php.ts). */
  readonly shapes?: readonly ShapeRef[];
}

const EMPTY: SymfonyResult = { found: false, entries: [], gaps: [] };
/** Samples of one route's placeholders tried against security patterns. */
const MAX_SAMPLES = 64;
/**
 * Values tried for a placeholder with no default and no listed alternatives: a
 * number, a locale-like code and a word, so a pattern that only some values
 * match (`^/[a-z]{2}/`, `^/\d+`) shows up as "depends on" rather than as a
 * rule that never applies.
 */
const GENERIC_SAMPLES: readonly string[] = ['1', 'en', 'item'];

export async function extractSymfonyEndpoints(args: { root: string; exclude: readonly string[] }): Promise<SymfonyResult> {
  const ignore = [...args.exclude, ...PHP_TREE_IGNORE_GLOBS];
  const manifests = (await fg(['composer.json', '**/composer.json'], { cwd: args.root, ignore: [...ignore], onlyFiles: true })).map(toPosix).sort(compareStrings);
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  let shapes: ShapeRef[] = [];
  let found = false;
  for (const manifest of manifests) {
    const appDir = path.posix.dirname(manifest) === '.' ? '' : path.posix.dirname(manifest);
    let composerText: string;
    try {
      composerText = await fs.readFile(path.join(args.root, manifest), 'utf8');
    } catch {
      continue;
    }
    if (!requiresFrameworkBundle(composerText)) continue;
    if (!found) await loadGrammar('php');
    found = true;
    const app = await readApplication(args.root, appDir, composerText, ignore);
    entries.push(...app.entries);
    gaps.push(...app.gaps);
    shapes = mergeShapes(shapes, app.shapes);
  }
  if (!found) return EMPTY;
  return {
    found: true,
    entries: entries.sort(
      (a, b) => compareStrings(a.path, b.path) || compareStrings(a.method, b.method) || compareStrings(a.source.file, b.source.file) || (a.source.line ?? 0) - (b.source.line ?? 0),
    ),
    gaps: gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    ),
    ...(shapes.length === 0 ? {} : { shapes }),
  };
}

function requiresFrameworkBundle(composerText: string): boolean {
  try {
    const composer = JSON.parse(composerText) as { require?: Record<string, unknown> };
    return composer.require !== undefined && composer.require !== null && 'symfony/framework-bundle' in composer.require;
  } catch {
    return false;
  }
}

async function readApplication(root: string, appDir: string, composerText: string, ignore: readonly string[]): Promise<SymfonyResult> {
  const inApp = (relative: string): string => (appDir === '' ? relative : `${appDir}/${relative}`);
  const locator = new PhpClassLocator(root, readPsr4(composerText, appDir, [['App\\', `${inApp('src')}/`]]));
  const gaps: Gap[] = [];
  const parameters = await readParameters(root, inApp, ignore, appDir);
  const reader: ConfigReader = {
    read: (file) => locator.read(file),
    glob: (pattern) => fg.sync([pattern], { cwd: root, ignore: [...ignore], onlyFiles: true }).map(toPosix).sort(compareStrings),
    parameter: (name) => parameters.get(name),
  };

  // MicroKernelTrait loads config/routes/*.{php,yaml} first, then config/routes.{php,yaml}.
  const configFiles = [
    ...(await fg([inApp('config/routes/*.{yaml,yml,xml,php}')], { cwd: root, ignore: [...ignore], onlyFiles: true })).map(toPosix).sort(compareStrings),
    ...(await fg([inApp('config/routes.{yaml,yml,xml,php}')], { cwd: root, ignore: [...ignore], onlyFiles: true })).map(toPosix).sort(compareStrings),
  ];
  const config = readRouteConfig(configFiles, reader);
  gaps.push(...config.gaps);

  const securityFile = (await fg([inApp('config/packages/security.{yaml,yml,php,xml}')], { cwd: root, ignore: [...ignore], onlyFiles: true })).map(toPosix).sort(compareStrings)[0];
  let security: SecurityConfig | undefined;
  if (securityFile !== undefined) {
    const text = locator.read(securityFile);
    if (text !== undefined && /\.ya?ml$/.test(securityFile)) {
      const read = readSecurityConfig(securityFile, text, reader);
      security = read.config;
      gaps.push(...read.gaps);
    } else {
      gaps.push({
        extractor: 'endpoints',
        kind: 'symfony-security-config-not-read',
        message: `${securityFile} is not YAML, so its firewalls and access_control rules are not applied to the routes.`,
        source: { file: securityFile },
      });
    }
  }

  const controllers = new SymfonyControllers(locator);
  // Routes in load order. A later route with the same name replaces an earlier one, as RouteCollection::add does.
  const loaded: { name?: string; entries: readonly EndpointEntry[] }[] = [];
  const add = (name: string | undefined, routeEntries: readonly EndpointEntry[]): void => {
    const replaced = name === undefined ? -1 : loaded.findIndex((item) => item.name === name);
    if (replaced >= 0) loaded.splice(replaced, 1);
    loaded.push({ ...(name === undefined ? {} : { name }), entries: routeEntries });
  };
  const sampled = new Set<string>();
  const loadedFiles = new Set<string>();
  const filesOf = (target: string): readonly string[] => {
    if (target === 'routing.controllers') return reader.glob(inApp('src/**/*.php'));
    if (target.endsWith('.php')) return [target];
    return reader.glob(`${target.replace(/\/$/, '')}/**/*.php`);
  };

  for (const entry of config.entries) {
    if (entry.kind === 'attributes') {
      for (const file of filesOf(entry.target)) {
        loadedFiles.add(file);
        for (const route of controllers.routesOf(file)) {
          add(route.name === undefined ? undefined : entry.context.namePrefix + route.name, toEntries(route, entry.context, security, reader, sampled));
        }
      }
      continue;
    }
    const controller = entry.controller === undefined ? undefined : controllerAction(entry.controller);
    const action = controller === undefined ? { guards: [] } : controllers.action(controller.className, controller.method);
    add(
      entry.context.namePrefix + entry.name,
      toEntries(
        {
          paths: entry.paths,
          methods: entry.methods,
          requirements: new Map(),
          defaults: new Map(),
          guards: action.guards,
          conditional: entry.conditional,
          file: entry.file,
          line: entry.line,
          ...(action.handler === undefined ? {} : { handler: action.handler }),
          ...(action.requestShape === undefined ? {} : { requestShape: action.requestShape }),
        },
        entry.context,
        security,
        reader,
        sampled,
      ),
    );
  }
  gaps.push(...controllers.gaps);
  const shaped = fillPhpShapes(loaded.flatMap((item) => item.entries), locator);
  const entries = shaped.entries;

  // Controllers with routes that no import loads. API Platform and FOSRest
  // classes are read too, for their not-read gaps.
  const readGaps = controllers.gaps.length;
  const unloaded: string[] = [];
  for (const file of reader.glob(inApp('src/**/*.php'))) {
    if (loadedFiles.has(file)) continue;
    const text = locator.read(file);
    if (text === undefined || !/#\[\s*(?:\\?[\w\\]*\\)?(?:Route|ApiResource)\b|@Route\s*\(|@ApiResource\b|FOS\\RestBundle/.test(text)) continue;
    if (controllers.routesOf(file).length > 0) unloaded.push(file);
  }
  gaps.push(...controllers.gaps.slice(readGaps).filter((gap) => gap.kind === 'symfony-api-platform-not-read' || gap.kind === 'symfony-route-declaration-not-read'));
  if (unloaded.length > 0) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'symfony-routes-not-imported',
      message:
        `${unloaded.length} controller file(s) declare #[Route] attributes that no route configuration imports, so they are not ` +
        `documented as served: ${unloaded.slice(0, 5).join(', ')}${unloaded.length > 5 ? ', ...' : ''}.`,
      source: { file: unloaded[0] as string },
    });
  }
  if (sampled.size > 0 && security !== undefined) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'symfony-access-control-sampled',
      message:
        `access_control and firewall patterns were matched against routes with the placeholders ${[...sampled].sort(compareStrings).map((name) => `{${name}}`).join(', ')} ` +
        'set to their default values; a rule that matches only other values of them is not shown.',
      source: { file: security.file },
    });
  }
  return { found: true, entries, gaps, ...(shaped.shapes.length === 0 ? {} : { shapes: shaped.shapes }) };
}

/** Container parameters from `parameters:` in config/services.yaml and config/packages/*.yaml. */
async function readParameters(root: string, inApp: (relative: string) => string, ignore: readonly string[], appDir: string): Promise<Map<string, string>> {
  const parameters = new Map<string, string>([['kernel.project_dir', PATH_MARKER + appDir]]);
  const files = (await fg([inApp('config/services.{yaml,yml}'), inApp('config/packages/*.{yaml,yml}')], { cwd: root, ignore: [...ignore], onlyFiles: true })).map(toPosix).sort(compareStrings);
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = YAML.parse(await fs.readFile(path.join(root, file), 'utf8'));
    } catch {
      continue;
    }
    const declared = (parsed as { parameters?: Record<string, unknown> } | null)?.parameters;
    if (declared === undefined || declared === null || typeof declared !== 'object') continue;
    for (const [name, value] of Object.entries(declared)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') parameters.set(name, String(value));
    }
  }
  return parameters;
}

/** `App\Controller\X::method`, `App\Controller\X:method` (legacy) or `App\Controller\X` (invokable). */
function controllerAction(written: string): { className: string; method: string } | undefined {
  const match = /^\\?([A-Za-z_][\w\\]*)(?:::?([A-Za-z_]\w*))?$/.exec(written.trim());
  if (match === null || !(match[1] as string).includes('\\')) return undefined;
  return { className: match[1] as string, method: match[2] ?? '__invoke' };
}

type RouteLike = Pick<AttributeRoute, 'paths' | 'methods' | 'requirements' | 'defaults' | 'guards' | 'conditional' | 'file' | 'line'> & {
  readonly handler?: AttributeRoute['handler'];
  readonly requestShape?: AttributeRoute['requestShape'];
};

function toEntries(route: RouteLike, context: RouteContext, security: SecurityConfig | undefined, reader: ConfigReader, sampled: Set<string>): EndpointEntry[] {
  const entries: EndpointEntry[] = [];
  const methods: readonly HttpMethod[] = route.methods.length === 0 ? ['ALL'] : (route.methods.filter(isHttpMethod) as HttpMethod[]);
  for (const rawPath of composePaths(route.paths, context)) {
    const { path: routePath, requirements, defaults } = normalisePlaceholders(rawPath);
    const allRequirements = new Map([...context.requirements, ...route.requirements, ...requirements]);
    const allDefaults = new Map([...context.defaults, ...route.defaults, ...defaults]);
    for (const method of methods) {
      const labels = security === undefined ? [] : securityFor(security, method, routePath, allRequirements, allDefaults, reader, sampled);
      entries.push({
        id: `endpoint:${method}:${routePath}`,
        source: { file: route.file, line: route.line },
        extractionMethod: 'ast',
        certainty: 'high',
        method,
        path: routePath,
        params: [...routePath.matchAll(/\{([A-Za-z_]\w*)\}/g)].map((match) => match[1] as string),
        ...(route.handler === undefined ? {} : { handler: route.handler }),
        middleware: [...new Set([...labels, ...route.guards])],
        ...(route.requestShape === undefined ? {} : { requestShape: route.requestShape }),
        ...(route.conditional ? { requestConstrained: true } : {}),
      });
    }
  }
  return entries;
}

const HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
function isHttpMethod(method: string): boolean {
  return HTTP_METHODS.has(method);
}

/**
 * The served paths: the route's path (Symfony normalises it to start with
 * `/`), then each import prefix from the innermost outwards as
 * `RouteCollection::addPrefix` applies it. Localised paths and prefixes give
 * one path per locale.
 */
export function composePaths(paths: LocalizedPath, context: RouteContext): readonly string[] {
  let variants = [...paths].map(([locale, value]) => ({ locale, path: `/${value.trim().replace(/^\/+/, '')}` }));
  for (const prefixes of context.prefixes) {
    const next: { locale: string; path: string }[] = [];
    for (const variant of variants) {
      const applicable = prefixes.has('')
        ? [['', prefixes.get('') as string] as const]
        : variant.locale === ''
          ? [...prefixes]
          : prefixes.has(variant.locale)
            ? [[variant.locale, prefixes.get(variant.locale) as string] as const]
            : [];
      for (const [locale, prefix] of applicable) {
        const trimmed = prefix.trim().replace(/^\/+|\/+$/g, '');
        let composed = trimmed === '' ? variant.path : `/${trimmed}${variant.path}`;
        if (!context.trailingSlashOnRoot && composed === `/${trimmed}/`) composed = `/${trimmed}`;
        next.push({ locale: variant.locale === '' ? locale : variant.locale, path: composed });
      }
    }
    variants = next;
  }
  return [...new Set(variants.map((variant) => variant.path))].sort(compareStrings);
}

/** `{id<\d+>}`, `{page?1}`, `{id:post}` -> `{id}`, `{page}`, with the inline requirement and default. */
export function normalisePlaceholders(routePath: string): { path: string; requirements: Map<string, string>; defaults: Map<string, string> } {
  const requirements = new Map<string, string>();
  const defaults = new Map<string, string>();
  const path = routePath.replace(/\{!?([A-Za-z_]\w*)(?::[\w.]+)?(?:<([^>]*)>)?(?:\?([^}]*))?\}/g, (_whole, name: string, requirement?: string, fallback?: string) => {
    if (requirement !== undefined) requirements.set(name, requirement);
    if (fallback !== undefined) defaults.set(name, fallback);
    return `{${name}}`;
  });
  return { path, requirements, defaults };
}

/**
 * Security labels for a route path with placeholders. The path is tried with
 * concrete values: the alternatives of a requirement such as `en|fr`, else the
 * placeholder's default, else generic values. When the values disagree the
 * label says so.
 */
function securityFor(
  security: SecurityConfig,
  method: HttpMethod,
  routePath: string,
  requirements: ReadonlyMap<string, string>,
  defaults: ReadonlyMap<string, string>,
  reader: ConfigReader,
  sampled: Set<string>,
): readonly string[] {
  const names = [...routePath.matchAll(/\{([A-Za-z_]\w*)\}/g)].map((match) => match[1] as string);
  const candidates = names.map((name) => {
    const requirement = requirements.get(name) === undefined ? undefined : resolveParameters(requirements.get(name) as string, reader);
    if (requirement !== undefined && /^[\w-]+(?:\|[\w-]+)*$/.test(requirement)) return requirement.split('|').slice(0, 16);
    const fallback = defaults.get(name) === undefined ? undefined : resolveParameters(defaults.get(name) as string, reader);
    if (fallback !== undefined && fallback.length > 0 && !fallback.includes(PATH_MARKER)) {
      sampled.add(name);
      return [fallback];
    }
    if (requirement === undefined) return GENERIC_SAMPLES;
    let matcher: RegExp | undefined;
    try {
      matcher = new RegExp(`^(?:${requirement})$`);
    } catch {
      matcher = undefined;
    }
    const fitting = matcher === undefined ? [] : GENERIC_SAMPLES.filter((value) => matcher.test(value));
    return fitting.length > 0 ? fitting : GENERIC_SAMPLES;
  });

  const results = new Map<string, readonly string[]>();
  let tried = 0;
  const combine = (index: number, built: string): void => {
    if (tried >= MAX_SAMPLES) return;
    if (index === names.length) {
      tried += 1;
      const labels = securityLabels(security, method, built);
      results.set(labels.join('\u0000'), labels);
      return;
    }
    const name = names[index] as string;
    for (const value of candidates[index] ?? []) combine(index + 1, built.replace(`{${name}}`, value));
  };
  combine(0, routePath);
  if (results.size <= 1) return [...results.values()][0] ?? [];
  return [`symfony-security: depends on ${names.map((name) => `{${name}}`).join(', ')} (${[...results.values()].map((labels) => labels.join(' + ') || 'no rule').join(' | ')})`];
}
