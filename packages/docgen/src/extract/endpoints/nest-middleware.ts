import type { Gap } from '../../types/core.js';
import type { SourceRef } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { getProperty, literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';

/**
 * Middleware bound in a NestJS module rather than on the controller.
 *
 *   consumer.apply(AuthMiddleware).forRoutes({ path: 'articles', method: RequestMethod.POST })
 *
 * This is where many Nest applications put authentication. A reader who sees
 * only `@UseGuards` finds none and documents every endpoint as unprotected,
 * which is the most damaging thing an API reference can get wrong.
 */

export interface MiddlewareBinding {
  /** Names passed to `.apply(...)`, in the order they run. */
  readonly middleware: readonly string[];
  /** Route path as written, normalised to a leading slash. Undefined for a controller target. */
  readonly path?: string;
  /** Upper-case HTTP method, or undefined when the binding covers every method. */
  readonly method?: string;
  /** Controller class the binding names: `forRoutes(CatsController)`. */
  readonly controller?: string;
  /** Routes carved out with `.exclude(...)`; the middleware does not run on these. */
  readonly excludes: readonly RouteTarget[];
  readonly source: SourceRef;
}

interface RouteTarget {
  readonly path: string;
  readonly method?: string;
}

export interface MiddlewareScan {
  readonly bindings: readonly MiddlewareBinding[];
  readonly gaps: readonly Gap[];
}

export function parseNestMiddleware(file: string, contents: string): MiddlewareScan {
  const source = parseSourceFile(file, contents);
  const bindings: MiddlewareBinding[] = [];
  const gaps: Gap[] = [];

  walk(source, (node) => {
    if (!ts.isCallExpression(node) || !isMethodCall(node, 'forRoutes')) return;

    const chain = readChain(node);
    const middleware = chain.middleware;
    if (middleware.length === 0) return;

    // An exclusion that cannot be read means the set of protected routes is
    // unknown. Marking every route as protected would overstate the guard.
    if (chain.excludesUnreadable) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'nest-middleware-target-unresolved',
        message:
          `${middleware.join(', ')} is applied with an exclude(...) list that is not made of literal paths ` +
          'or route objects, so the endpoints it protects are not marked.',
        source: positionOf(source, node, file),
      });
      return;
    }

    for (const argument of node.arguments) {
      const target = readTarget(argument, middleware);
      if (target !== undefined) {
        bindings.push({ ...target, excludes: chain.excludes, source: positionOf(source, argument, file) });
        continue;
      }
      gaps.push({
        extractor: 'endpoints',
        kind: 'nest-middleware-target-unresolved',
        message:
          `${middleware.join(', ')} is applied with forRoutes(...) to a target that is not a literal ` +
          'path, route object, or controller class, so the endpoints it protects are not marked.',
        source: positionOf(source, argument, file),
      });
    }
  });

  return { bindings, gaps };
}

function isMethodCall(node: ts.CallExpression, name: string): boolean {
  return ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name;
}

interface Chain {
  readonly middleware: readonly string[];
  readonly excludes: readonly RouteTarget[];
  readonly excludesUnreadable: boolean;
}

/** Walk back down the call chain, collecting `.exclude(...)` and the `.apply(A, B)` names. */
function readChain(forRoutes: ts.CallExpression): Chain {
  const excludes: RouteTarget[] = [];
  let excludesUnreadable = false;
  let current: ts.Expression = forRoutes.expression;

  while (ts.isPropertyAccessExpression(current) || ts.isCallExpression(current)) {
    if (ts.isCallExpression(current) && isMethodCall(current, 'exclude')) {
      for (const argument of current.arguments) {
        const target = readTarget(argument, []);
        if (target?.path === undefined) excludesUnreadable = true;
        else excludes.push({ path: target.path, ...(target.method === undefined ? {} : { method: target.method }) });
      }
    }
    if (ts.isCallExpression(current) && isMethodCall(current, 'apply')) {
      const middleware = current.arguments
        .map((argument) => (ts.isIdentifier(argument) ? argument.text : undefined))
        .filter((name): name is string => name !== undefined);
      return { middleware, excludes, excludesUnreadable };
    }
    current = current.expression;
  }
  return { middleware: [], excludes, excludesUnreadable };
}

type Target = Omit<MiddlewareBinding, 'excludes' | 'source'>;

function readTarget(argument: ts.Expression, middleware: readonly string[]): Target | undefined {
  const literal = literalString(argument);
  if (literal !== undefined) return { middleware, path: normalise(literal) };

  if (ts.isIdentifier(argument)) return { middleware, controller: argument.text };

  if (ts.isObjectLiteralExpression(argument)) {
    const routePath = literalString(getProperty(argument, 'path'));
    if (routePath === undefined) return undefined;
    const method = getProperty(argument, 'method');
    // `RequestMethod.POST` — the member name is the HTTP method.
    const methodName =
      method !== undefined && ts.isPropertyAccessExpression(method) ? method.name.text.toUpperCase() : undefined;
    return {
      middleware,
      path: normalise(routePath),
      ...(methodName === undefined || methodName === 'ALL' ? {} : { method: methodName }),
    };
  }
  return undefined;
}

function normalise(routePath: string): string {
  const trimmed = routePath.replace(/^\/+|\/+$/g, '');
  return `/${trimmed}`;
}

/** Does a binding's path cover an endpoint path? Supports `*` and `(.*)` wildcards. */
function pathCovers(pattern: string, endpointPath: string): boolean {
  if (pattern === '/*' || pattern === '/(.*)') return true;
  const wildcard = /^(.*?)\/?(?:\*|\(\.\*\)|\*[A-Za-z_]\w*)$/.exec(pattern);
  if (wildcard !== null) {
    const prefix = wildcard[1] as string;
    return endpointPath === prefix || endpointPath.startsWith(`${prefix}/`);
  }
  return pattern === endpointPath;
}

/**
 * Add module-bound middleware to the endpoints it covers.
 *
 * `controllerOf` maps an endpoint to the controller class that declares it, so
 * a `forRoutes(CatsController)` binding can be resolved.
 */
export function applyNestMiddleware(
  entries: readonly EndpointEntry[],
  bindings: readonly MiddlewareBinding[],
  controllerOf: (entry: EndpointEntry) => string | undefined,
): readonly EndpointEntry[] {
  if (bindings.length === 0) return entries;

  return entries.map((entry) => {
    const extra = bindings
      .filter((binding) => {
        const excluded = binding.excludes.some(
          (target) =>
            pathCovers(target.path, entry.path) && (target.method === undefined || target.method === entry.method),
        );
        if (excluded) return false;
        if (binding.controller !== undefined) return controllerOf(entry) === binding.controller;
        if (binding.path === undefined || !pathCovers(binding.path, entry.path)) return false;
        return binding.method === undefined || entry.method === 'ALL' || binding.method === entry.method;
      })
      .flatMap((binding) => binding.middleware);

    if (extra.length === 0) return entry;
    return { ...entry, middleware: [...new Set([...entry.middleware, ...extra])].sort(compareStrings) };
  });
}
