import type { HttpMethod, ShapeRef } from '../../types/entries.js';
import { literalString, ts } from '../../util/ts-ast.js';
import { declarationOf, objectProperty, requireSpecifier, unwrap } from './js-router-ast.js';
import { extractWithAdapter, middlewareName, VERBS } from './js-routers.js';
import type { Adapter, CallContext, JsModule, RouterEngine, RouterResult } from './js-routers.js';
import { joinPath } from './paths.js';

/**
 * Koa endpoints, declared with `@koa/router` (formerly `koa-router`).
 *
 * Koa itself has no routing. A router is built separately, optionally nested
 * inside other routers with `parent.use('/prefix', child.routes())`, and only
 * becomes reachable when the application does `app.use(router.routes())`.
 *
 * Middleware added with `router.use(fn)` runs in the order layers were
 * registered, so it protects only the routes declared after it; that order is
 * what is implemented here.
 */

const ROUTER_PACKAGES = new Set(['@koa/router', 'koa-router']);
const KOA_VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({ ...VERBS, del: 'DELETE' });
const METHODS = new Set([...Object.keys(KOA_VERBS), 'use', 'prefix']);
/** Calls that hand a router to its parent without changing what it is. */
const ROUTER_HANDOFF = new Set(['routes', 'middleware']);

export type KoaResult = RouterResult;

const adapter: Adapter = {
  id: 'koa',
  repoHint: /\bkoa\b/i,
  methods: METHODS,
  unwrapMethods: ROUTER_HANDOFF,
  wrapperPackages: new Set(),
  unmountedGapKind: 'koa-router-not-mounted',

  creation(node, module, engine) {
    if (!ts.isNewExpression(node) && !ts.isCallExpression(node)) return undefined;
    const callee = unwrap(node.expression);
    const specifier =
      requireSpecifier(callee) ?? (ts.isIdentifier(callee) ? engine.importOf(module, callee.text)?.specifier : undefined);
    if (specifier === undefined) return undefined;

    if (specifier === 'koa') return ts.isNewExpression(node) ? { kind: 'app', rootProven: true } : undefined;
    if (!ROUTER_PACKAGES.has(specifier)) return undefined;

    const options = node.arguments?.[0] === undefined ? undefined : unwrap(node.arguments[0]);
    const prefix = options !== undefined && ts.isObjectLiteralExpression(options) ? objectProperty(options, 'prefix') : undefined;
    const literal = literalString(prefix);
    return {
      kind: 'router',
      rootProven: false,
      base: literal ?? '',
      baseResolved: prefix === undefined || literal !== undefined,
    };
  },

  async handle(context) {
    const { engine, module, call, method, instance } = context;

    if (method === 'prefix') {
      const literal = literalString(call.arguments[0]);
      if (literal !== undefined) instance.base = literal;
      else {
        instance.baseResolved = false;
        engine.gap(
          'koa-router-prefix-unresolved',
          'A router prefix is not a string literal, so its routes are listed without it.',
          module,
          call,
          instance,
        );
      }
      return;
    }

    if (method === 'use') return use(context);

    const verb = KOA_VERBS[method];
    if (verb === undefined || instance.kind === 'app') return;

    // `router.get('name', '/path', handler)`: an optional route name comes first.
    const args = [...call.arguments];
    const named = literalString(args[0]) !== undefined && literalString(args[1]) !== undefined;
    const pathArgument = args[named ? 1 : 0];
    const handlers = args.slice(named ? 2 : 1);
    const paths = literalPaths(pathArgument);
    if (paths === undefined) {
      if (handlers.length > 0) {
        engine.gap(
          'koa-route-path-unresolved',
          `A route registered with .${method}(...) has a path that is not a string literal, so it is not documented.`,
          module,
          call,
          instance,
        );
      }
      return;
    }
    if (handlers.length === 0) return;

    const guards = handlers.slice(0, -1);
    const middleware = guards
      .map((guard) => middlewareName(guard, module.source))
      .filter((name): name is string => name !== undefined);
    const requestShape = validatorShape(guards);
    for (const routePath of paths) {
      engine.addRoute(context, {
        methods: [verb],
        path: routePath,
        middleware,
        ...(requestShape === undefined ? {} : { requestShape }),
      });
    }
  },
};

async function use(context: CallContext): Promise<void> {
  const { engine, module, call, instance } = context;
  const args = [...call.arguments];
  if (args.length === 0) return;

  // `use('/a', fn)` and `use(['/a', '/b'], fn)` both scope what follows to those paths.
  const listed = literalPaths(args[0]);
  let prefixes: readonly (string | undefined)[] = listed ?? [undefined];
  let prefixResolved = true;
  let rest = listed === undefined ? args : args.slice(1);

  // `router.use(API_PREFIX, child.routes())`: a string held in a variable.
  const first = unwrap(args[0] as ts.Expression);
  if (listed === undefined && args.length > 1 && ts.isIdentifier(first)) {
    const held = stringVariable(first);
    if (held !== undefined) {
      rest = args.slice(1);
      if (held.literal !== undefined) prefixes = [held.literal];
      else prefixResolved = false;
    }
  }

  const names: string[] = [];
  let mounted = false;
  for (const argument of rest) {
    const node = unwrap(argument);

    // `mount('/v2', api.routes())` from koa-mount places whatever it wraps under a prefix.
    if (isKoaMount(node, module, engine)) {
      const prefixed = node.arguments.length > 1;
      const mountPrefix = prefixed ? literalString(node.arguments[0]) : '';
      const inner = node.arguments[prefixed ? 1 : 0];
      const child = inner === undefined ? undefined : await engine.resolveInstance(unwrap(inner), module);
      if (child === undefined) {
        engine.markUnresolvedMount(instance);
        engine.gap(
          'koa-mount-unresolved',
          'What is passed to mount(...) could not be followed to a router or app in this repository, so the ' +
            'routes it mounts are not placed under this prefix.',
          module,
          call,
          instance,
        );
        continue;
      }
      if (mountPrefix === undefined) {
        engine.gap(
          'koa-mount-prefix-unresolved',
          'mount(...) is given a prefix that is not a string literal, so the routes it mounts are listed without it.',
          module,
          call,
          instance,
        );
      }
      for (const prefix of prefixes) {
        engine.addMount(context, child, {
          prefix: joinPrefixes(prefix ?? '', mountPrefix ?? ''),
          resolved: prefixResolved && mountPrefix !== undefined,
          orderMatters: true,
        });
      }
      mounted = true;
      continue;
    }

    const handoff =
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
    // `router.allowedMethods()` answers OPTIONS and 405; it mounts nothing and guards nothing.
    if (handoff === 'allowedMethods') continue;

    const child = handoff !== undefined && !ROUTER_HANDOFF.has(handoff) ? undefined : await engine.resolveInstance(node, module);
    if (child !== undefined && child.kind !== 'app') {
      mounted = true;
      for (const prefix of prefixes) {
        engine.addMount(context, child, { prefix: prefix ?? '', resolved: prefixResolved, orderMatters: true });
      }
      continue;
    }
    if (handoff !== undefined && ROUTER_HANDOFF.has(handoff)) {
      engine.markUnresolvedMount(instance);
      engine.gap(
        'koa-mount-unresolved',
        'A router passed to use(...) could not be followed to a router in this repository, so the routes it ' +
          'mounts are not placed under this prefix.',
        module,
        call,
        instance,
      );
      continue;
    }
    const name = middlewareName(node, module.source);
    if (name !== undefined) names.push(name);
  }

  if (mounted && !prefixResolved) {
    engine.gap(
      'koa-mount-prefix-unresolved',
      'A router is nested under a prefix that is not a string literal, so its routes are listed without it.',
      module,
      call,
      instance,
    );
  }
  // Application-level middleware (body parsing, logging, CORS) is not a route guard.
  if (instance.kind === 'app' || names.length === 0) return;
  for (const prefix of prefixes) {
    engine.addUse(context, {
      ...(prefix === undefined ? {} : { pattern: prefix }),
      names,
      orderMatters: true,
      prefixMatch: true,
    });
  }
}

/** Is this a call to the default export of `koa-mount`? */
function isKoaMount(node: ts.Expression, module: JsModule, engine: RouterEngine): node is ts.CallExpression {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
  if (engine.importOf(module, node.expression.text)?.specifier === 'koa-mount') return true;
  const declaration = declarationOf(node.expression);
  return (
    declaration !== undefined &&
    ts.isVariableDeclaration(declaration) &&
    declaration.initializer !== undefined &&
    requireSpecifier(unwrap(declaration.initializer)) === 'koa-mount'
  );
}

function joinPrefixes(outer: string, inner: string): string {
  if (outer === '') return inner;
  return inner === '' ? outer : joinPath(outer, inner);
}

/** A local `const` that holds a string: its literal value, or just the fact it is a string. */
function stringVariable(identifier: ts.Identifier): { readonly literal?: string } | undefined {
  const declaration = declarationOf(identifier);
  if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) {
    return undefined;
  }
  const initializer = unwrap(declaration.initializer);
  const literal = literalString(initializer);
  if (literal !== undefined) return { literal };
  return ts.isTemplateExpression(initializer) || ts.isBinaryExpression(initializer) ? {} : undefined;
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

/** `validate(CreateUser)`: the first identifier argument of a guard call names the body shape. */
function validatorShape(guards: readonly ts.Expression[]): ShapeRef | undefined {
  for (const guard of guards) {
    const node = unwrap(guard);
    if (!ts.isCallExpression(node)) continue;
    const shape = node.arguments.find((argument) => ts.isIdentifier(argument));
    if (shape !== undefined && ts.isIdentifier(shape)) return { name: shape.text, kind: 'validator-argument' };
  }
  return undefined;
}

export async function extractKoaEndpoints(args: { root: string; exclude: readonly string[] }): Promise<KoaResult> {
  return extractWithAdapter(adapter, args);
}

