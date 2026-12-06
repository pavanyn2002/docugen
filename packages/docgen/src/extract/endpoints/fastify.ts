import path from 'node:path';
import type { ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { literalString, ts } from '../../util/ts-ast.js';
import { exportValue, isFunctionLike, objectProperty, requireSpecifier, unwrap } from './js-router-ast.js';
import { extractWithAdapter, literalMethods, middlewareName, VERBS } from './js-routers.js';
import type { Adapter, CallContext, Instance, JsModule, RouterEngine, RouterResult } from './js-routers.js';

/**
 * Fastify endpoints.
 *
 * Fastify applications are trees of plugins. A plugin is a function that
 * receives its own instance, and `register(plugin, { prefix })` is what places
 * its routes under a URL. So the instance a route is declared on is almost
 * never the application itself — it is a parameter — and the reader has to
 * follow `register` calls across files to learn both that the parameter really
 * is a Fastify instance and where its routes are served.
 *
 * Hooks. A hook added with `addHook` applies to every route in its plugin's
 * scope and in the scopes registered beneath it, whatever order the calls are
 * written in: Fastify collects a route's hooks after the plugin has finished
 * loading. That is the behaviour implemented here. A hook added inside a plugin
 * wrapped with `fastify-plugin` escapes into the parent scope, where what it
 * covers depends on registration order; those are reported, not attributed.
 */

const ROUTE_HOOKS = ['onRequest', 'preValidation', 'preHandler'] as const;
const AUTOLOAD_PACKAGES = new Set(['@fastify/autoload', 'fastify-autoload']);
const METHODS = new Set([...Object.keys(VERBS), 'route', 'register', 'addHook']);

export type FastifyResult = RouterResult;

interface Autoload {
  readonly context: CallContext;
  readonly directory: string;
  readonly prefix: string;
  readonly useDirectoryNames: boolean;
  readonly conventional: boolean;
}

const INDEX_FILE = /^index[.][cm]?[jt]s$/;
const AUTOHOOKS_FILE = /^autohooks[.][cm]?[jt]s$/;
const AUTOLOAD_OVERRIDE = /(?:autoPrefix|prefixOverride)/;
const UNCONVENTIONAL_AUTOLOAD_OPTIONS = [
  'routeParams',
  'matchFilter',
  'ignoreFilter',
  'ignorePattern',
  'indexPattern',
  'maxDepth',
];

interface HookCall {
  readonly context: CallContext;
  readonly names: readonly string[];
}

function createAdapter(): Adapter {
  /** Instances that are the parameter of a `fastify-plugin` wrapped function. */
  const shared = new Set<Instance>();
  const hooks: HookCall[] = [];
  const autoloads: Autoload[] = [];

  return {
    id: 'fastify',
    repoHint: /\bfastify\b/i,
    methods: METHODS,
    unwrapMethods: new Set(['withTypeProvider']),
    wrapperPackages: new Set(['fastify-plugin']),

    creation(node, module, engine) {
      if (!ts.isCallExpression(node)) return undefined;
      const callee = unwrap(node.expression);
      // `require('fastify')({ logger: true })`
      if (requireSpecifier(callee) === 'fastify') return { kind: 'app', rootProven: true };
      if (!ts.isIdentifier(callee)) return undefined;
      return engine.importOf(module, callee.text)?.specifier === 'fastify' ? { kind: 'app', rootProven: true } : undefined;
    },

    async handle(context) {
      const { engine, module, call, method } = context;
      const verb = VERBS[method];

      if (verb !== undefined) {
        const routePath = literalString(call.arguments[0]);
        if (routePath === undefined) {
          if (call.arguments.length >= 2) pathGap(context);
          return;
        }
        const options = call.arguments.slice(1).map(unwrap).find(ts.isObjectLiteralExpression);
        // `fastify.get('/ws', { websocket: true }, handler)` (@fastify/websocket) upgrades the connection.
        const websocket = verb === 'GET' && options !== undefined && objectProperty(options, 'websocket')?.kind === ts.SyntaxKind.TrueKeyword;
        engine.addRoute(context, {
          methods: [websocket ? 'WS' : verb],
          path: routePath,
          ...routeOptions(options, module),
          ...(websocket ? { protocol: 'websocket' as const } : {}),
        });
        return;
      }

      if (method === 'route') {
        const options = call.arguments[0] === undefined ? undefined : unwrap(call.arguments[0]);
        if (options === undefined || !ts.isObjectLiteralExpression(options)) return;
        const routePath = literalString(objectProperty(options, 'url') ?? objectProperty(options, 'path'));
        const methods = literalMethods(objectProperty(options, 'method'));
        if (routePath === undefined) return pathGap(context);
        if (methods === undefined) {
          engine.gap(
            'fastify-route-method-unresolved',
            `The method of route('${routePath}') is not a literal, so the route is not documented.`,
            module,
            call,
            context.instance,
          );
          return;
        }
        engine.addRoute(context, { methods, path: routePath, ...routeOptions(options, module) });
        return;
      }

      if (method === 'addHook') {
        const hook = literalString(call.arguments[0]);
        const handler = call.arguments[1];
        if (hook === undefined || handler === undefined || !(ROUTE_HOOKS as readonly string[]).includes(hook)) return;
        // An inline hook has no name; the lifecycle stage still says a guard exists.
        hooks.push({ context, names: [middlewareName(handler, module.source) ?? `${hook} hook`] });
        return;
      }

      if (method === 'register') await register(context);
    },

    async finish(engine) {
      for (const loader of autoloads) await mountAutoloaded(engine, loader);

      for (const hook of hooks) {
        if (shared.has(hook.context.instance)) {
          engine.gap(
            'fastify-shared-hook-not-attributed',
            `${hook.names.join(', ')} is added inside a fastify-plugin wrapped plugin, so it applies to the ` +
              'enclosing scope. Which routes it covers depends on registration order and is not marked.',
            hook.context.module,
            hook.context.call,
            hook.context.instance,
          );
          continue;
        }
        engine.addUse(hook.context, { names: hook.names, orderMatters: false, prefixMatch: true });
      }

      // An application started with `fastify start app.js` never calls
      // fastify() itself: the CLI builds the instance and hands it to the
      // file's exported plugin, which is therefore the application root.
      for (const instance of engine.instances) {
        if (instance.proven || instance.fn === undefined) continue;
        const module = await engine.load(instance.file);
        if (module === undefined || !(await isCliEntry(instance, module, engine))) continue;
        instance.proven = true;
        instance.rootProven = true;
      }

      await settleUnprovenRoots(engine);

      // A parameter typed as a Fastify instance, or a function wrapped by
      // fastify-plugin, is a plugin even when nothing readable registers it.
      for (const instance of engine.instances) {
        if (instance.proven || instance.fn === undefined || !isFunctionLike(instance.fn)) continue;
        const module = await engine.load(instance.file);
        if (module !== undefined && isDeclaredPlugin(instance.fn, module, engine)) instance.orphanProof = true;
      }
    },
  };

  function pathGap(context: CallContext): void {
    context.engine.gap(
      'fastify-route-path-unresolved',
      `A route registered with .${context.method}(...) has a path that is not a string literal, so it is not documented.`,
      context.module,
      context.call,
      context.instance,
    );
  }

  async function register(context: CallContext): Promise<void> {
    const { engine, module, call } = context;
    const target = call.arguments[0];
    if (target === undefined) return;
    const value = await engine.resolveValue(target, module);
    const options = call.arguments[1] === undefined ? undefined : unwrap(call.arguments[1]);

    if (value?.packageSpecifier !== undefined) {
      if (AUTOLOAD_PACKAGES.has(value.packageSpecifier)) {
        autoload(context, options);
        return;
      }
      // A third-party plugin (cors, jwt, swagger) declares no application routes.
      if (!value.packageSpecifier.startsWith('.')) return;
    }

    if (value === undefined || !isFunctionLike(value.node)) {
      engine.gap(
        'fastify-plugin-unresolved',
        'A plugin passed to register(...) could not be followed to a function in this repository, so any ' +
          'routes it declares are not documented.',
        module,
        call,
        context.instance,
      );
      return;
    }

    const parameter = value.node.parameters[0];
    if (parameter === undefined || !ts.isIdentifier(parameter.name)) return;
    const child = engine.candidateFor(parameter, value.module);

    // fastify-plugin removes encapsulation: no new scope, and the prefix option is ignored.
    if (value.wrapped) {
      shared.add(child);
      engine.addMount(context, child, { prefix: '', resolved: true, orderMatters: false });
      return;
    }

    let prefix = '';
    let resolved = true;
    if (options !== undefined) {
      const declared = ts.isObjectLiteralExpression(options) ? objectProperty(options, 'prefix') : undefined;
      const literal = literalString(declared);
      if (literal !== undefined) prefix = literal;
      else if (declared !== undefined || !ts.isObjectLiteralExpression(options)) {
        resolved = false;
        engine.gap(
          'fastify-plugin-prefix-unresolved',
          'A plugin is registered with a prefix that is not a string literal, so its routes are listed without it.',
          module,
          call,
          context.instance,
        );
      }
    }
    engine.addMount(context, child, { prefix, resolved, orderMatters: false });
  }

  /** Record an `@fastify/autoload` registration; its directory is read once every file is known. */
  function autoload(context: CallContext, options: ts.Expression | undefined): void {
    const { engine, module, call } = context;
    const settings = options !== undefined && ts.isObjectLiteralExpression(options) ? options : undefined;
    const dir = settings === undefined ? undefined : objectProperty(settings, 'dir');
    // `path.join(__dirname, 'routes')`: the literal segments name the directory.
    const segments: string[] = [];
    const visit = (node: ts.Node): void => {
      const literal = literalString(node);
      if (literal !== undefined) segments.push(literal);
      node.forEachChild(visit);
    };
    if (dir !== undefined) visit(dir);

    if (settings === undefined || segments.length === 0) {
      engine.gap(
        'fastify-autoload-not-extracted',
        '@fastify/autoload is given a directory that is not written as literal path segments, so the plugins ' +
          'it loads could not be located.',
        module,
        call,
        context.instance,
      );
      return;
    }

    const pluginOptions = objectProperty(settings, 'options');
    const declaredPrefix =
      pluginOptions !== undefined && ts.isObjectLiteralExpression(unwrap(pluginOptions))
        ? objectProperty(unwrap(pluginOptions) as ts.ObjectLiteralExpression, 'prefix')
        : undefined;
    const dirNames = objectProperty(settings, 'dirNameRoutePrefix');
    const dirNamesLiteral =
      dirNames === undefined ||
      dirNames.kind === ts.SyntaxKind.FalseKeyword ||
      dirNames.kind === ts.SyntaxKind.TrueKeyword;
    autoloads.push({
      context,
      directory: path.posix.join(path.posix.dirname(module.file), ...segments).replace(/^[.][/]/, ''),
      prefix: literalString(declaredPrefix) ?? '',
      useDirectoryNames: dirNames === undefined || dirNames.kind !== ts.SyntaxKind.FalseKeyword,
      // Anything that changes which files load, or how a prefix is built, is beyond the default convention.
      conventional:
        (declaredPrefix === undefined || literalString(declaredPrefix) !== undefined) &&
        dirNamesLiteral &&
        UNCONVENTIONAL_AUTOLOAD_OPTIONS.every((name) => objectProperty(settings, name) === undefined),
    });
  }

  /**
   * Mount each plugin file of an autoload directory.
   *
   * The default convention is deterministic: a file is a plugin, each directory
   * name between the autoload root and the file is a prefix segment, and a
   * directory holding an index file loads only that index.
   */
  async function mountAutoloaded(engine: RouterEngine, loader: Autoload): Promise<void> {
    const inside = engine.files.filter((file) => file.startsWith(`${loader.directory}/`));
    const indexed = new Set(
      inside.filter((file) => INDEX_FILE.test(path.posix.basename(file))).map((file) => path.posix.dirname(file)),
    );
    let derived = 0;
    let unresolved = 0;
    let autohooks = false;

    for (const file of inside) {
      const name = path.posix.basename(file);
      if (AUTOHOOKS_FILE.test(name)) {
        autohooks = true;
        continue;
      }
      if (name.startsWith('.') || (indexed.has(path.posix.dirname(file)) && !INDEX_FILE.test(name))) continue;

      const module = await engine.load(file);
      const exported = module === undefined ? undefined : exportValue(module, 'default');
      const value =
        module === undefined || exported === undefined ? undefined : await engine.resolveValue(exported, module);
      const parameter = value !== undefined && isFunctionLike(value.node) ? value.node.parameters[0] : undefined;
      if (module === undefined || value === undefined || parameter === undefined || !ts.isIdentifier(parameter.name)) {
        continue;
      }

      const child = engine.candidateFor(parameter, value.module);
      if (value.wrapped) {
        shared.add(child);
        engine.addMount(loader.context, child, { prefix: '', resolved: true, orderMatters: false });
        continue;
      }

      const folders = path.posix
        .dirname(file.slice(loader.directory.length + 1))
        .split('/')
        .filter((part) => part !== '.');
      const overridden = AUTOLOAD_OVERRIDE.test(module.source.text);
      const resolved = loader.conventional && !overridden && !folders.some((folder) => folder.startsWith('_'));
      if (resolved) derived += 1;
      else unresolved += 1;
      engine.addMount(loader.context, child, {
        prefix: [loader.prefix, ...(loader.useDirectoryNames ? folders : [])].join('/'),
        resolved,
        orderMatters: false,
      });
    }

    const { module, call, instance } = loader.context;
    if (unresolved > 0) {
      engine.gap(
        'fastify-autoload-not-extracted',
        `${unresolved} plugin(s) under ${loader.directory}/ are loaded by @fastify/autoload with a prefix docgen ` +
          'could not derive (a custom option, an autoPrefix export, or a parameter folder), so their routes ' +
          'are listed without it.',
        module,
        call,
        instance,
      );
    }
    if (derived > 0) {
      engine.gap(
        'fastify-autoload-prefix-derived',
        `${derived} plugin(s) under ${loader.directory}/ are loaded by @fastify/autoload. Their prefixes were ` +
          'derived from the folder names, which is the default convention of that plugin; a prefix passed in at ' +
          'runtime through spread options is not visible here.',
        module,
        call,
        instance,
      );
    }
    if (autohooks) {
      engine.gap(
        'fastify-autohooks-not-attributed',
        `${loader.directory}/ contains autohooks files. The hooks they add apply to the routes beside and beneath ` +
          'them and are not marked on those routes.',
        module,
        call,
        instance,
      );
    }
  }
}

/** Route-level hooks and the request body schema from a route's options object. */
function routeOptions(
  options: ts.ObjectLiteralExpression | undefined,
  module: JsModule,
): { middleware: readonly string[]; requestShape?: ShapeRef } {
  if (options === undefined) return { middleware: [] };
  const middleware: string[] = [];
  for (const hook of ROUTE_HOOKS) {
    const value = objectProperty(options, hook);
    if (value === undefined) continue;
    const unwrapped = unwrap(value);
    const handlers = ts.isArrayLiteralExpression(unwrapped) ? [...unwrapped.elements] : [unwrapped];
    for (const handler of handlers) {
      const name = middlewareName(handler, module.source);
      if (name !== undefined) middleware.push(name);
    }
  }

  const schema = objectProperty(options, 'schema');
  const body = schema !== undefined && ts.isObjectLiteralExpression(unwrap(schema))
    ? objectProperty(unwrap(schema) as ts.ObjectLiteralExpression, 'body')
    : undefined;
  return {
    middleware,
    ...(body !== undefined && ts.isIdentifier(body) ? { requestShape: { name: body.text, kind: 'fastify-schema' } } : {}),
  };
}

/** Is this instance the parameter of the plugin a `fastify start <file>` script launches? */
async function isCliEntry(instance: Instance, module: JsModule, engine: RouterEngine): Promise<boolean> {
  const exported = exportValue(module, 'default');
  const value = exported === undefined ? undefined : await engine.resolveValue(exported, module);
  if (value === undefined || value.node !== instance.fn) return false;

  // The nearest package.json above the file is the one whose scripts start it.
  let directory = path.posix.dirname(instance.file);
  for (;;) {
    const manifest = await engine.readText(directory === '.' ? 'package.json' : `${directory}/package.json`);
    if (manifest !== undefined) return startsWithFastifyCli(manifest, directory, instance.file);
    if (directory === '.') return false;
    directory = path.posix.dirname(directory);
  }
}

function startsWithFastifyCli(manifest: string, directory: string, file: string): boolean {
  let scripts: unknown;
  try {
    scripts = (JSON.parse(manifest) as { scripts?: unknown }).scripts;
  } catch {
    return false;
  }
  if (scripts === null || typeof scripts !== 'object') return false;

  const relative = directory === '.' ? file : file.slice(directory.length + 1);
  const withoutExtension = relative.replace(/[.][cm]?[jt]s$/, '');
  for (const script of Object.values(scripts as Record<string, unknown>)) {
    if (typeof script !== 'string' || !/(?:^|[ /])fastify start(?: |$)/.test(script)) continue;
    const words = script.split(' ').map((word) => word.replace(/^[.][/]/, '').replace(/[.][cm]?[jt]s$/, ''));
    if (words.includes(withoutExtension)) return true;
  }
  return false;
}

/** Conventional entry files of a fastify-cli application, relative to its package. */
const CLI_ROOT_FILE = /^(?:(?:src|lib)[/])?(?:app|server|index|main)[.][cm]?[jt]s$/;

/**
 * A fastify-cli application whose start command is not in package.json.
 *
 * `fastify start app.js` often lives in a Dockerfile or a Procfile, so no
 * script names the entry file. The default-exported plugin of a conventional
 * entry file, in a package that depends on fastify and that nothing else
 * registers, is the application: when it is the only such file it is taken as
 * the root, and when there are several its routes are listed without claiming
 * where they are served.
 */
async function settleUnprovenRoots(engine: RouterEngine): Promise<void> {
  const built = new Set<string>();
  for (const instance of engine.instances) {
    if (!instance.proven) continue;
    built.add((await engine.nearestManifest(instance.file))?.directory ?? '.');
  }

  const groups = new Map<string, Instance[]>();
  for (const instance of engine.instances) {
    if (instance.proven || instance.fn === undefined || engine.isMounted(instance)) continue;
    const module = await engine.load(instance.file);
    if (module === undefined) continue;
    const exported = exportValue(module, 'default');
    const value = exported === undefined ? undefined : await engine.resolveValue(exported, module);
    if (value === undefined || value.node !== instance.fn) continue;

    const manifest = await engine.nearestManifest(instance.file);
    if (manifest === undefined || !dependsOnFastify(manifest.text)) continue;
    const relative = manifest.directory === '.' ? instance.file : instance.file.slice(manifest.directory.length + 1);
    if (!CLI_ROOT_FILE.test(relative)) continue;
    groups.set(manifest.directory, [...(groups.get(manifest.directory) ?? []), instance]);
  }

  for (const [directory, group] of [...groups.entries()].sort(([a], [b]) => compareStrings(a, b))) {
    const only = group.length === 1 ? group[0] : undefined;
    if (only !== undefined && !built.has(directory)) {
      only.proven = true;
      only.rootProven = true;
      continue;
    }
    for (const candidate of group) {
      candidate.orphanProof = true;
      engine.gaps.push({
        extractor: 'endpoints',
        kind: 'fastify-root-unproven',
        message:
          `${candidate.file} exports a Fastify plugin that looks like an application entry, but more than one ` +
          'candidate exists and nothing docgen could read says which is started, so its routes are listed ' +
          'without a confirmed prefix.',
        source: { file: candidate.file },
      });
    }
  }
}

function dependsOnFastify(manifest: string): boolean {
  try {
    const parsed = JSON.parse(manifest) as { dependencies?: unknown; devDependencies?: unknown };
    return [parsed.dependencies, parsed.devDependencies].some(
      (section) =>
        section !== null && typeof section === 'object' && ('fastify' in section || 'fastify-cli' in section),
    );
  } catch {
    return false;
  }
}

/** Is this function declared to be a Fastify plugin, independent of who registers it? */
function isDeclaredPlugin(fn: ts.Node, module: JsModule, engine: RouterEngine): boolean {
  if (!isFunctionLike(fn)) return false;
  const parameterType = fn.parameters[0]?.type?.getText(module.source) ?? '';
  if (/\bFastifyInstance\b/.test(parameterType)) return true;

  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) && /\bFastifyPlugin/.test(parent.type?.getText(module.source) ?? '')) return true;
  if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
    return engine.importOf(module, parent.expression.text)?.specifier === 'fastify-plugin';
  }
  return false;
}

export async function extractFastifyEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<FastifyResult> {
  return extractWithAdapter(createAdapter(), args);
}
