import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { underscore } from '../inflect.js';
import {
  RUBY_IGNORE_GLOBS,
  parseRubyArgs,
  readRubySource,
  rubyLiteral,
  rubyLiteralList,
  rubyStatements,
} from '../ruby-source.js';
import { evaluateRailsRoutes } from './rails-routes.js';
import type { RailsRoute } from './rails-routes.js';

export { evaluateRailsRoutes } from './rails-routes.js';

/**
 * Ruby on Rails endpoints.
 *
 * Routes come from `config/routes.rb` (see rails-routes.ts). Each route is then
 * tied to its controller action, and the `before_action` chain that applies to
 * that action — inherited filters included — is listed as middleware, because
 * that chain is where a Rails application declares authentication.
 */

export interface RailsResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: RailsResult = { found: false, entries: [], gaps: [] };

export async function extractRailsEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<RailsResult> {
  const routeFiles = (
    await fg(['config/routes.rb', '**/config/routes.rb'], {
      cwd: args.root,
      ignore: [...args.exclude, ...RUBY_IGNORE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  let found = false;

  for (const routeFile of [...new Set(routeFiles)]) {
    const appDir = path.posix.dirname(path.posix.dirname(routeFile));
    const inApp = (relative: string): string => (appDir === '.' ? relative : `${appDir}/${relative}`);
    const read = (relative: string): Promise<string | undefined> =>
      fs.readFile(path.join(args.root, relative), 'utf8').then(
        (contents) => contents,
        () => undefined,
      );

    const contents = await read(routeFile);
    if (contents === undefined || !/\.routes\.draw\b/.test(contents)) continue;
    found = true;

    // `draw :admin` reads config/routes/admin.rb. Loaded up front so the
    // evaluator itself stays synchronous and free of file access.
    const drawn = new Map<string, { file: string; contents: string }>();
    const drawnFiles = (
      await fg([inApp('config/routes/**/*.rb')], { cwd: args.root, ignore: [...args.exclude], onlyFiles: true })
    )
      .map(toPosix)
      .sort(compareStrings);
    for (const file of drawnFiles) {
      const text = await read(file);
      if (text === undefined) continue;
      const name = file.slice(inApp('config/routes/').length).replace(/\.rb$/, '');
      drawn.set(name, { file, contents: text });
    }

    const application = (await read(inApp('config/application.rb'))) ?? '';
    const evaluation = evaluateRailsRoutes(routeFile, contents, {
      apiOnly: /^\s*config\.api_only\s*=\s*true\b/m.test(readRubySource(application).code),
      readDrawn: (name) => drawn.get(name),
    });
    gaps.push(...evaluation.gaps);

    const controllers = new ControllerIndex(read, inApp);
    for (const route of evaluation.routes) {
      entries.push(await toEntry(route, controllers));
    }
  }

  if (!found) return EMPTY;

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

async function toEntry(route: RailsRoute, controllers: ControllerIndex): Promise<EndpointEntry> {
  const controller = route.controller === undefined ? undefined : await controllers.load(route.controller);
  const actionLine = route.action === undefined ? undefined : controller?.actions.get(route.action);
  const filters =
    controller === undefined || route.action === undefined ? [] : filtersFor(controller.filters, route.action);

  return {
    id: `endpoint:${route.method}:${route.path}`,
    source: { file: route.file, line: route.line },
    extractionMethod: 'regex',
    certainty: 'low',
    method: route.method,
    path: route.path,
    params: railsParams(route.path),
    ...(controller === undefined || actionLine === undefined
      ? {}
      : { handler: { file: controller.file, line: actionLine } }),
    middleware: [...new Set([...route.routeGuards, ...filters])],
    ...(route.resolved ? {} : { finalPathResolved: false }),
    ...(route.constrained === true ? { requestConstrained: true } : {}),
  };
}

/** `:id`, `*path`, and the optional `(/:locale)` form. */
export function railsParams(routePath: string): readonly string[] {
  return [...routePath.matchAll(/[:*]([A-Za-z_]\w*)/g)].map((match) => match[1] as string);
}

interface Filter {
  readonly kind: 'add' | 'skip';
  readonly name: string;
  readonly only?: readonly string[];
  readonly except?: readonly string[];
  /** `if:` / `unless:`, or an `only:` that is not a literal list. */
  readonly conditional: boolean;
}

interface Controller {
  readonly file: string;
  readonly actions: ReadonlyMap<string, number>;
  /** Filters in the order Rails runs them: superclass first, then this class. */
  readonly filters: readonly Filter[];
}

function filtersFor(filters: readonly Filter[], action: string): readonly string[] {
  const active: string[] = [];
  const remove = (name: string): void => {
    for (let index = active.length - 1; index >= 0; index -= 1) {
      if (active[index] === name || active[index] === `${name} (conditional)`) active.splice(index, 1);
    }
  };

  for (const filter of filters) {
    const applies =
      (filter.only === undefined || filter.only.includes(action)) &&
      (filter.except === undefined || !filter.except.includes(action));

    if (filter.kind === 'skip') {
      // A conditional skip may or may not remove the filter; it is left in place.
      if (applies && !filter.conditional) remove(filter.name);
      continue;
    }

    // Declaring a callback again under the same name replaces the earlier
    // declaration, options included. So a subclass that writes
    // `before_action :authenticate_user!, except: [:index]` un-guards `index`
    // even though its superclass guards every action.
    remove(filter.name);
    if (applies) active.push(filter.conditional ? `${filter.name} (conditional)` : filter.name);
  }
  return [...new Set(active)];
}

const FILTER_CALL =
  /^(before_action|prepend_before_action|append_before_action|before_filter|skip_before_action|skip_before_filter)\b([\s\S]*)$/;

class ControllerIndex {
  private readonly cache = new Map<string, Promise<Controller | undefined>>();

  constructor(
    private readonly read: (relative: string) => Promise<string | undefined>,
    private readonly inApp: (relative: string) => string,
  ) {}

  /** Load `admin/reports` from app/controllers/admin/reports_controller.rb. */
  load(controllerPath: string): Promise<Controller | undefined> {
    return this.loadFile(this.inApp(`app/controllers/${controllerPath}_controller.rb`), new Set());
  }

  private loadFile(file: string, visiting: ReadonlySet<string>): Promise<Controller | undefined> {
    const cached = this.cache.get(file);
    if (cached !== undefined) return cached;
    const loading = this.parse(file, visiting);
    this.cache.set(file, loading);
    return loading;
  }

  private async parse(file: string, visiting: ReadonlySet<string>): Promise<Controller | undefined> {
    if (visiting.has(file)) return undefined;
    const contents = await this.read(file);
    if (contents === undefined) return undefined;
    const next = new Set([...visiting, file]);

    const source = readRubySource(contents);
    const actions = new Map<string, number>();
    const own: Filter[] = [];
    const inherited: Filter[] = [];

    for (const statement of rubyStatements(source)) {
      const def = /^def\s+([a-z_]\w*[?!]?)/.exec(statement.masked);
      if (def?.[1] !== undefined && !actions.has(def[1])) {
        actions.set(def[1], statement.line);
        continue;
      }

      const superclass = /^class\s+[\w:]+\s*<\s*([\w:]+)/.exec(statement.masked)?.[1];
      if (superclass !== undefined) {
        const parent = await this.resolveClass(superclass, file, next);
        if (parent !== undefined) inherited.push(...parent.filters);
        continue;
      }

      // A concern's `included do before_action ... end` runs in the including class.
      const included = /^include\s+([\w:]+)\s*$/.exec(statement.masked)?.[1];
      if (included !== undefined) {
        const concern = await this.loadFile(
          this.inApp(`app/controllers/concerns/${modulePath(included)}.rb`),
          next,
        );
        if (concern !== undefined) own.push(...concern.filters);
        continue;
      }

      const filter = FILTER_CALL.exec(statement.code);
      if (filter !== null) own.push(...readFilters(filter[1] as string, filter[2] as string));
    }

    return { file, actions, filters: [...inherited, ...own] };
  }

  /** `Api::BaseController` -> app/controllers/api/base_controller.rb, tried in the current namespace first. */
  private async resolveClass(
    className: string,
    fromFile: string,
    visiting: ReadonlySet<string>,
  ): Promise<Controller | undefined> {
    const root = this.inApp('app/controllers/');
    const relative = modulePath(className);
    const candidates: string[] = [];
    if (!className.includes('::') && fromFile.startsWith(root)) {
      let dir = path.posix.dirname(fromFile.slice(root.length));
      while (dir !== '.' && dir !== '') {
        candidates.push(`${root}${dir}/${relative}.rb`);
        dir = path.posix.dirname(dir);
      }
    }
    candidates.push(`${root}${relative}.rb`);

    for (const candidate of candidates) {
      if (candidate === fromFile) continue;
      const loaded = await this.loadFile(candidate, visiting);
      if (loaded !== undefined) return loaded;
    }
    return undefined;
  }
}

function modulePath(className: string): string {
  return className
    .replace(/^::/, '')
    .split('::')
    .map((part) => underscore(part))
    .join('/');
}

function readFilters(call: string, argumentCode: string): readonly Filter[] {
  const args = parseRubyArgs(argumentCode.trim().replace(/^\(([\s\S]*)\)$/, '$1'));
  const kind: Filter['kind'] = call.startsWith('skip_') ? 'skip' : 'add';

  const list = (key: string): { values?: readonly string[]; computed: boolean } => {
    const written = args.options.get(key);
    if (written === undefined) return { computed: false };
    const values = rubyLiteralList(written);
    return values === undefined ? { computed: true } : { values, computed: false };
  };
  const only = list('only');
  const except = list('except');
  const conditional =
    only.computed || except.computed || args.options.has('if') || args.options.has('unless');

  const filters: Filter[] = [];
  for (const positional of args.positional) {
    const name = rubyLiteral(positional);
    // A block or lambda filter has no name to report.
    if (name === undefined) continue;
    filters.push({
      kind,
      name,
      ...(only.values === undefined ? {} : { only: only.values }),
      ...(except.values === undefined ? {} : { except: except.values }),
      conditional,
    });
  }
  return filters;
}
