import type { HttpMethod, ShapeRef } from '../../types/entries.js';
import { literalString, ts } from '../../util/ts-ast.js';
import { chainRoot, declarationOf, unwrap } from './js-router-ast.js';
import { extractWithAdapter, literalMethods, middlewareName, VERBS } from './js-routers.js';
import type { Adapter, CallContext, Instance, JsModule, RouterEngine, RouterResult } from './js-routers.js';
import { joinPath } from './paths.js';

/**
 * Hono endpoints.
 *
 * Every Hono application and sub-application is a `new Hono()`. Sub-apps are
 * placed with `app.route('/prefix', sub)`, and `basePath('/api')` shifts
 * everything an instance declares.
 *
 * Middleware is matched in registration order: `app.use(...)` covers the
 * routes declared after it whose path fits its pattern, on that instance and on
 * sub-apps mounted after it. That order is what is implemented here.
 */

const HONO_PACKAGES = /^(?:hono(?:\/.*)?|@hono\/zod-openapi)$/;
const HONO_VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze(
  Object.fromEntries(Object.entries(VERBS).filter(([name]) => name !== 'head')),
);
const METHODS = new Set([...Object.keys(HONO_VERBS), 'on', 'use', 'route', 'basePath', 'openapi']);
/** Calls that hand an app to a runtime: `serve(app)`, `handle(app)`. */
const SERVING_CALLS = new Set(['serve', 'handle', 'createAdaptorServer', 'createServer', 'getRequestListener', 'toSSG']);
/** Members only reached for when an app is being run as the application: `app.fetch`. */
const SERVING_MEMBERS = new Set(['fetch', 'fire']);

export type HonoResult = RouterResult;

const adapter: Adapter = {
  id: 'hono',
  repoHint: /\bhono\b/i,
  methods: METHODS,
  unwrapMethods: new Set(),
  wrapperPackages: new Set(),
  unmountedGapKind: 'hono-app-not-mounted',

  creation(node, module, engine) {
    if (ts.isCallExpression(node)) {
      // `createFactory().createApp()` from hono/factory builds an ordinary app.
      return isFactoryApp(node, module, engine) ? { kind: 'app', rootProven: false } : undefined;
    }
    if (!ts.isNewExpression(node)) return undefined;
    const callee = unwrap(node.expression);
    if (!ts.isIdentifier(callee)) return undefined;
    const specifier = engine.importOf(module, callee.text)?.specifier;
    return specifier !== undefined && HONO_PACKAGES.test(specifier) ? { kind: 'app', rootProven: false } : undefined;
  },

  async handle(context) {
    const { engine, module, call, method, instance } = context;
    const args = [...call.arguments];

    if (method === 'openapi') return openapiRoute(context);

    if (method === 'basePath') {
      const literal = literalString(args[0]);
      // On a variable, basePath() returns a new app and leaves the original
      // alone; only `new Hono().basePath(...)` shapes the instance being built.
      const callee = call.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(chainRoot(callee.expression))) {
        const derived = engine.derive(call, module, { kind: 'app', rootProven: false });
        if (literal === undefined) {
          engine.gap(
            'hono-base-path-unresolved',
            'basePath(...) is not a string literal, so the routes of the app it returns are listed without it.',
            module,
            call,
            instance,
          );
        }
        engine.addMount(context, derived, { prefix: literal ?? '', resolved: literal !== undefined, orderMatters: true });
        return;
      }
      if (literal !== undefined) instance.base = joinPath(instance.base, literal);
      else {
        instance.baseResolved = false;
        engine.gap(
          'hono-base-path-unresolved',
          'basePath(...) is not a string literal, so the routes of this app are listed without it.',
          module,
          call,
          instance,
        );
      }
      return;
    }

    if (method === 'route') {
      const prefix = literalString(args[0]);
      const child = args[1] === undefined ? undefined : await engine.resolveInstance(args[1], module);
      if (child === undefined) {
        engine.markUnresolvedMount(instance);
        engine.gap(
          'hono-mount-unresolved',
          'A sub-app passed to route(...) could not be followed to a Hono instance in this repository, so its ' +
            'routes are not placed under this prefix.',
          module,
          call,
          instance,
        );
        return;
      }
      if (prefix === undefined) {
        engine.gap(
          'hono-mount-prefix-unresolved',
          'A sub-app is mounted at a prefix that is not a string literal, so its routes are listed without it.',
          module,
          call,
          instance,
        );
      }
      engine.addMount(context, child, { prefix: prefix ?? '', resolved: prefix !== undefined, orderMatters: true });
      return;
    }

    if (method === 'use') {
      const pattern = literalString(args[0]);
      const names = (pattern === undefined ? args : args.slice(1))
        .map((argument) => middlewareName(argument, module.source))
        .filter((name): name is string => name !== undefined);
      engine.addUse(context, {
        ...(pattern === undefined ? {} : { pattern }),
        names,
        orderMatters: true,
        prefixMatch: false,
      });
      return;
    }

    if (method === 'on') {
      const methods = literalMethods(args[0]);
      const paths = literalPaths(args[1]);
      if (methods === undefined || paths === undefined) {
        engine.gap(
          methods === undefined ? 'hono-route-method-unresolved' : 'hono-route-path-unresolved',
          'A route registered with .on(...) has a method or path that is not a literal, so it is not documented.',
          module,
          call,
          instance,
        );
        return;
      }
      addRoutes(context, methods, paths, args.slice(2));
      return;
    }

    const verb = HONO_VERBS[method];
    if (verb === undefined || args.length === 0) return;
    const routePath = literalString(args[0]);
    if (routePath === undefined) {
      engine.gap(
        'hono-route-path-unresolved',
        `A route registered with .${method}(...) has no string literal path, so it is not documented.`,
        module,
        call,
        instance,
      );
      return;
    }
    addRoutes(context, [verb], [routePath], args.slice(1));
  },

  /**
   * Decide which apps are application roots.
   *
   * Every sub-app is a `new Hono()` too, so construction proves nothing. An
   * app is a root when the code hands it to a runtime: it is the default
   * export, it is passed to `serve` / `handle`, or its `fetch` is used. An app
   * that is the only unattached one in its package is taken to be the
   * application of that package.
   */
  async finish(engine) {
    for (const module of engine.loadedModules()) {
      for (const expression of servedExpressions(module)) {
        const served = await engine.instanceOf(expression, module);
        if (served !== undefined && served.proven) served.rootProven = true;
      }
    }

    const loose = new Map<string, Instance[]>();
    for (const instance of engine.instances) {
      if (!instance.proven || engine.isMounted(instance)) continue;
      const workspace = (await engine.nearestManifest(instance.file))?.directory ?? '.';
      loose.set(workspace, [...(loose.get(workspace) ?? []), instance]);
    }
    for (const group of loose.values()) {
      if (group.length === 1 && group[0] !== undefined) group[0].rootProven = true;
    }
  },
};

/** Expressions a module hands to a runtime, in source order. */
function servedExpressions(module: JsModule): readonly ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isExportAssignment(node)) found.push(...namedParts(node.expression));
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name !== undefined && SERVING_CALLS.has(name)) {
        for (const argument of node.arguments) found.push(...namedParts(argument));
      }
    }
    if (ts.isPropertyAccessExpression(node) && SERVING_MEMBERS.has(node.name.text)) found.push(node.expression);
    node.forEachChild(visit);
  };
  visit(module.source);
  return found;
}

/** The expression itself, or the values of an options object such as `{ fetch: app.fetch }`. */
function namedParts(expression: ts.Expression): readonly ts.Expression[] {
  const node = unwrap(expression);
  if (!ts.isObjectLiteralExpression(node)) return [node];
  return node.properties.flatMap((item): ts.Expression[] =>
    ts.isPropertyAssignment(item)
      ? [unwrap(item.initializer)]
      : ts.isShorthandPropertyAssignment(item)
        ? [item.name]
        : [],
  );
}

function isFactoryApp(node: ts.CallExpression, module: JsModule, engine: RouterEngine): boolean {
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'createApp') return false;
  let receiver = unwrap(callee.expression);
  if (ts.isIdentifier(receiver)) {
    const declaration = declarationOf(receiver);
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) {
      return false;
    }
    receiver = unwrap(declaration.initializer);
  }
  if (!ts.isCallExpression(receiver) || !ts.isIdentifier(receiver.expression)) return false;
  const imported = engine.importOf(module, receiver.expression.text);
  return imported !== undefined && imported.importedName === 'createFactory' && HONO_PACKAGES.test(imported.specifier);
}

/** `app.openapi(createRoute({ method: 'get', path: '/items/{id}' }), handler)` from @hono/zod-openapi. */
async function openapiRoute(context: CallContext): Promise<void> {
  const { engine, module, call, instance } = context;
  const first = call.arguments[0];
  if (first === undefined) return;
  const created = (await engine.resolveValue(first, module))?.node;
  const argument =
    created !== undefined && ts.isCallExpression(created) && created.arguments[0] !== undefined
      ? unwrap(created.arguments[0])
      : undefined;
  const options = argument !== undefined && ts.isObjectLiteralExpression(argument) ? argument : undefined;
  const methods = options === undefined ? undefined : literalMethods(property(options, 'method'));
  const routePath = options === undefined ? undefined : literalString(property(options, 'path'));
  if (methods === undefined || routePath === undefined) {
    engine.gap(
      'hono-openapi-route-unresolved',
      'A route registered with .openapi(...) takes its method and path from a definition docgen could not read ' +
        'as literals, so it is not documented.',
      module,
      call,
      instance,
    );
    return;
  }
  // The OpenAPI form `{id}` is served by Hono as `:id`.
  const honoPath = routePath.replace(/[{]([A-Za-z_][A-Za-z0-9_]*)[}]/g, ':$1');
  engine.addRoute(context, { methods, path: honoPath, middleware: [] });
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const item of object.properties) {
    if (!ts.isPropertyAssignment(item)) continue;
    const key = ts.isIdentifier(item.name) || ts.isStringLiteral(item.name) ? item.name.text : undefined;
    if (key === name) return item.initializer;
  }
  return undefined;
}

function addRoutes(
  context: CallContext,
  methods: readonly HttpMethod[],
  paths: readonly string[],
  handlers: readonly ts.Expression[],
): void {
  if (handlers.length === 0) return;
  const guards = handlers.slice(0, -1);
  const middleware = guards
    .map((guard) => middlewareName(guard, context.module.source))
    .filter((name): name is string => name !== undefined);
  const requestShape = validatorShape(guards);
  // `app.get('/ws', upgradeWebSocket(...))`: the handler upgrades the connection to a WebSocket.
  const last = unwrap(handlers[handlers.length - 1] as ts.Expression);
  const websocket = methods.length === 1 && methods[0] === 'GET' && ts.isCallExpression(last) &&
    /(?:^|\.)upgradeWebSocket$/.test(last.expression.getText(context.module.source));
  for (const routePath of paths) {
    context.engine.addRoute(context, {
      methods: websocket ? ['WS'] : methods,
      path: routePath,
      middleware,
      ...(requestShape === undefined ? {} : { requestShape }),
      ...(websocket ? { protocol: 'websocket' as const } : {}),
    });
  }
}

function literalPaths(node: ts.Expression | undefined): readonly string[] | undefined {
  if (node === undefined) return undefined;
  const unwrapped = unwrap(node);
  const single = literalString(unwrapped);
  if (single !== undefined) return [single];
  if (!ts.isArrayLiteralExpression(unwrapped) || unwrapped.elements.length === 0) return undefined;
  const paths = unwrapped.elements.map((element) => literalString(element));
  return paths.every((item): item is string => item !== undefined) ? paths : undefined;
}

/** `zValidator('json', CreateBook)`: the schema identifier names the request body. */
function validatorShape(guards: readonly ts.Expression[]): ShapeRef | undefined {
  for (const guard of guards) {
    const node = unwrap(guard);
    if (!ts.isCallExpression(node)) continue;
    const target = literalString(node.arguments[0]);
    const schema = node.arguments[1];
    if (target === 'json' && schema !== undefined && ts.isIdentifier(schema)) {
      return { name: schema.text, kind: 'validator-argument' };
    }
  }
  return undefined;
}

export async function extractHonoEndpoints(args: { root: string; exclude: readonly string[] }): Promise<HonoResult> {
  return extractWithAdapter(adapter, args);
}
