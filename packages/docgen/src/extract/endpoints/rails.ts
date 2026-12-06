import path from 'node:path';
import type { Gap } from '../../types/core.js';
import { underscore } from '../inflect.js';
import { visitRuby } from '../ruby-ast.js';
import type { RubyRepo } from '../ruby-repo.js';
import { constantText, isTrue } from '../ruby-values.js';
import { ControllerIndex } from './rails-controllers.js';
import { ROOT_SCOPE, drawOwner, evaluateRailsRoutes, isApplicationOwner } from './rails-routes.js';
import type { RailsRoute, RailsRouteEvaluation, RailsRouteOptions, RouteScope } from './rails-routes.js';
import { splitModule } from './rails-route-scope.js';
import { rubyRouteParams } from './ruby-routes.js';
import type { RubyRoute } from './ruby-routes.js';

export { evaluateRailsRoutes } from './rails-routes.js';
export { extractRailsEndpoints } from './ruby.js';

/**
 * Ruby on Rails applications.
 *
 * Routes come from every `routes.draw` / `append` / `prepend` block in the
 * repository (config/routes.rb, files it draws, and plugin files that append
 * to the application's routes); see rails-routes.ts. Engines mounted with
 * `mount Engine => '/x'` whose routes are in the repository are read at their
 * mount point. Each route is then tied to its controller action, whose
 * callback chain (inherited filters included) is listed as middleware, because
 * that chain is where a Rails application declares authentication.
 */

export interface RailsMount {
  readonly route: RailsRoute;
}

export interface RailsAppsResult {
  readonly found: boolean;
  readonly routes: readonly RubyRoute[];
  readonly gaps: readonly Gap[];
  /** Mounts of something other than an engine in the repository: Grape, Sinatra, ActionCable, gems. */
  readonly mounts: readonly RailsMount[];
}

interface DrawSite {
  readonly file: string;
  readonly owner: string;
}

interface RailsApp {
  readonly dir: string;
  readonly files: string[];
}

const DRAWN_DIR = /(?:^|\/)config\/routes\//;

/** `/x/config/routes.rb` → `x`; `plugins/chat/plugin.rb` → `plugins/chat`. */
function ownerDir(file: string): string {
  if (/(?:^|\/)config\/routes\.rb$/.test(file)) {
    const dir = path.posix.dirname(path.posix.dirname(file));
    return dir;
  }
  return path.posix.dirname(file);
}

function within(file: string, dir: string): boolean {
  return dir === '.' || file.startsWith(`${dir}/`);
}

export function readRailsApps(repo: RubyRepo): RailsAppsResult {
  const sites: DrawSite[] = [];
  for (const file of repo.filesWith('routes')) {
    if (DRAWN_DIR.test(file) || file.endsWith('config.ru')) continue;
    visitRuby(repo.parse(file)?.statements ?? [], (node) => {
      if (node.kind !== 'call') return true;
      const owner = drawOwner(node);
      if (owner === undefined) return true;
      sites.push({ file, owner });
      return false;
    });
  }
  const routeFiles = sites.filter((site) => /(?:^|\/)config\/routes\.rb$/.test(site.file));
  if (routeFiles.length === 0) return { found: false, routes: [], gaps: [], mounts: [] };

  // Applications: config/routes.rb files with an application draw block; other files that
  // append to an application's routes belong to the innermost application around them.
  const apps = new Map<string, RailsApp>();
  for (const site of routeFiles) {
    if (!isApplicationOwner(site.owner)) continue;
    const dir = ownerDir(site.file);
    if (!apps.has(dir)) apps.set(dir, { dir, files: [site.file] });
  }
  const sortedDirs = (): string[] => [...apps.keys()].sort((a, b) => b.length - a.length);
  for (const site of sites) {
    if (!isApplicationOwner(site.owner) || [...apps.values()].some((app) => app.files.includes(site.file))) continue;
    const dir = sortedDirs().find((candidate) => within(site.file, candidate)) ?? (apps.size === 1 ? [...apps.keys()][0] : undefined);
    if (dir === undefined) apps.set(ownerDir(site.file), { dir: ownerDir(site.file), files: [site.file] });
    else apps.get(dir)?.files.push(site.file);
  }

  const engines = new Map<string, string[]>();
  for (const site of sites) {
    if (isApplicationOwner(site.owner)) continue;
    const files = engines.get(site.owner) ?? [];
    if (!files.includes(site.file)) files.push(site.file);
    engines.set(site.owner, files);
  }

  const reader = new RailsReader(repo, engines);
  for (const app of [...apps.values()].sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0))) reader.readApp(app);
  reader.readUnmountedEngines();
  return { found: true, routes: reader.routes, gaps: reader.gaps, mounts: reader.mounts };
}

class RailsReader {
  readonly routes: RubyRoute[] = [];
  readonly gaps: Gap[] = [];
  readonly mounts: RailsMount[] = [];
  private readonly mountedEngines = new Set<string>();
  private readonly controllerIndexes = new Map<string, ControllerIndex>();

  constructor(
    private readonly repo: RubyRepo,
    private readonly engines: ReadonlyMap<string, readonly string[]>,
  ) {}

  readApp(app: RailsApp): void {
    const apiOnly = this.apiOnly(app.dir);
    const controllers = this.controllers([app.dir]);
    for (const file of app.files) {
      const evaluation = this.evaluate(file, {
        apiOnly,
        readDrawn: this.drawnReader(app.dir),
        constant: (name) => this.repo.constant(name),
        mountedEngines: new Set(this.engines.keys()),
      });
      if (evaluation === undefined) continue;
      this.take(evaluation.routes, evaluation.gaps, controllers, apiOnly, [app.dir], new Set());
    }
  }

  /** Engines whose routes are in the repository but that nothing mounts: listed without a prefix. */
  readUnmountedEngines(): void {
    for (const [engine, files] of [...this.engines].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (this.mountedEngines.has(engine)) continue;
      for (const file of files) {
        const root = ownerDir(file);
        // Where the engine is mounted is not known here, so its routes lack that prefix.
        this.gaps.push({
          extractor: 'endpoints',
          kind: 'rails-engine-routes-mount-unknown',
          message: `${engine}.routes declares an engine's routes; no \`mount ${engine}\` was found, so they are listed without the prefix of their mount point.`,
          source: { file, line: this.drawLine(file, engine) },
        });
        const evaluation = this.evaluate(file, {
          apiOnly: false,
          readDrawn: this.drawnReader(root),
          constant: (name) => this.repo.constant(name),
          engine: { name: engine, scope: { ...ROOT_SCOPE, resolved: false } },
        });
        if (evaluation === undefined) continue;
        this.take(evaluation.routes, evaluation.gaps, this.controllers([root]), false, [root], new Set([engine]));
      }
    }
  }

  private drawLine(file: string, engine: string): number {
    let line = 1;
    visitRuby(this.repo.parse(file)?.statements ?? [], (node) => {
      if (node.kind === 'call' && drawOwner(node) === engine) {
        line = node.line;
        return false;
      }
      return line === 1;
    });
    return line;
  }

  /** Evaluate one file's draw blocks; its syntax error is reported once. */
  private evaluate(file: string, options: RailsRouteOptions): RailsRouteEvaluation | undefined {
    const parsed = this.repo.parse(file);
    if (parsed === undefined) return undefined;
    const syntax = this.repo.takeSyntaxGap(file);
    if (syntax !== undefined) this.gaps.push(syntax);
    const { syntaxError: _reported, ...clean } = parsed;
    return evaluateRailsRoutes(file, '', {
      ...options,
      parsed: clean,
      constant: (name, nesting) => this.repo.constant(name, nesting ?? []),
      routeBlock: (name, nesting) => this.repo.constantEntry(name, nesting),
      qualify: (name, nesting) => (nesting.length === 0 ? undefined : this.repo.resolve(name, nesting)),
    });
  }

  private take(
    routes: readonly RailsRoute[],
    gaps: readonly Gap[],
    controllers: ControllerIndex,
    apiOnly: boolean,
    roots: readonly string[],
    visiting: ReadonlySet<string>,
  ): void {
    this.gaps.push(...gaps);
    for (const route of routes) {
      if (route.mount === undefined) {
        this.routes.push(this.toRoute(route, controllers));
        continue;
      }
      const engine = this.engineFor(route.mount);
      if (engine === undefined || visiting.has(engine)) {
        this.mounts.push({ route });
        continue;
      }
      this.readEngine(engine, route, apiOnly, roots, new Set([...visiting, engine]));
    }
  }

  /** The engine a mount names, when its routes are drawn in the repository. */
  private engineFor(target: string): string | undefined {
    const name = target.replace(/^::/, '');
    if (this.engines.has(name)) return name;
    // `module Plugin; AdminEngine.routes.draw do ... end; end` draws `Plugin::AdminEngine`.
    for (const [written, files] of this.engines) {
      if (!name.endsWith(`::${written}`)) continue;
      const namespace = name.slice(0, -(written.length + 2));
      if (files.some((file) => this.repo.declarationsIn(file).some((declaration) => declaration.name === namespace))) return written;
    }
    return undefined;
  }

  private readEngine(engine: string, mount: RailsRoute, apiOnly: boolean, roots: readonly string[], visiting: ReadonlySet<string>): void {
    this.mountedEngines.add(engine);
    const module = this.isolatedNamespace(engine);
    const scope: RouteScope = {
      ...ROOT_SCOPE,
      path: mount.path,
      modules: module === undefined ? [] : splitModule(module),
      resolved: mount.resolved,
      guards: mount.routeGuards,
      constrained: mount.constrained === true,
    };
    for (const file of this.engines.get(engine) ?? []) {
      const root = ownerDir(file);
      const engineRoots = [root, ...roots];
      const evaluation = this.evaluate(file, {
        apiOnly,
        readDrawn: this.drawnReader(root),
        constant: (name) => this.repo.constant(name),
        engine: { name: engine, scope },
      });
      if (evaluation === undefined) continue;
      this.take(evaluation.routes, evaluation.gaps, this.controllers(engineRoots), apiOnly, engineRoots, visiting);
    }
  }

  /** `isolate_namespace Chat` in the engine class: its routes' controllers live under `chat/`. */
  private isolatedNamespace(engine: string): string | undefined {
    for (const declaration of this.repo.find(engine)) {
      for (const statement of declaration.body) {
        if (statement.kind !== 'call' || statement.name !== 'isolate_namespace') continue;
        const name = constantText(statement.args[0]);
        if (name !== undefined) return name.split('::').map((part) => underscore(part)).join('/');
      }
    }
    return undefined;
  }

  private controllers(roots: readonly string[]): ControllerIndex {
    const key = roots.join('\u0000');
    let index = this.controllerIndexes.get(key);
    if (index === undefined) {
      index = new ControllerIndex(this.repo, roots);
      this.controllerIndexes.set(key, index);
    }
    return index;
  }

  private drawnReader(dir: string): (name: string) => { file: string; contents: string } | undefined {
    const base = dir === '.' ? 'config/routes/' : `${dir}/config/routes/`;
    return (name) => {
      const file = `${base}${name}.rb`;
      const contents = this.repo.text(file);
      return contents === undefined ? undefined : { file, contents };
    };
  }

  /** `config.api_only = true` in config/application.rb. */
  private apiOnly(dir: string): boolean {
    const file = dir === '.' ? 'config/application.rb' : `${dir}/config/application.rb`;
    let apiOnly = false;
    visitRuby(this.repo.parse(file)?.statements ?? [], (node) => {
      if (node.kind === 'assign' && /(?:^|\.)config\.api_only$/.test(node.target) && isTrue(node.value)) apiOnly = true;
      return !apiOnly;
    });
    return apiOnly;
  }

  private toRoute(route: RailsRoute, controllers: ControllerIndex): RubyRoute {
    const facts = route.controller === undefined || route.action === undefined ? undefined : controllers.action(route.controller, route.action);
    return {
      method: route.method,
      path: route.path,
      file: route.file,
      line: route.line,
      ...(facts?.handler === undefined ? {} : { handler: facts.handler }),
      guards: [...route.routeGuards, ...(facts?.middleware ?? [])],
      resolved: route.resolved,
      ...(route.constrained === true ? { constrained: true } : {}),
      ...(facts?.requestShape === undefined
        ? {}
        : { requestShape: { name: facts.requestShape.name, kind: 'strong-params', source: facts.requestShape.source } }),
    };
  }
}

/** `:id`, `*path`, and the optional `(/:locale)` form. */
export function railsParams(routePath: string): readonly string[] {
  return rubyRouteParams(routePath);
}

/** Message for a mount whose application is not read. */
export function mountedEngineGap(route: RailsRoute): Gap {
  return {
    extractor: 'endpoints',
    kind: 'rails-mounted-engine-not-extracted',
    message: `\`mount ${route.mount ?? ''}\` at ${route.path} mounts an engine or Rack application whose routes are defined outside this repository (or are not readable), so only the mount point is documented.`,
    source: { file: route.file, line: route.line },
  };
}
