import type { HttpMethod } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, lineOf } from '../../parse/tree-sitter.js';
import { argumentAt, arrayGet, evaluate, stringListOf, stringOf } from '../php-tree.js';
import type { PhpArgument, PhpCallLink, PhpEvalContext, PhpValue } from '../php-tree.js';
import {
  API_RESOURCE_ACTIONS,
  RESOURCE_ACTIONS,
  resourceRoutes,
  singletonActions,
  singletonRoutes,
} from './laravel-resources.js';
import type { ResourceOptions } from './laravel-resources.js';
import type { LaravelAction, LaravelRoute, LaravelScope } from './laravel-routes.js';
import { joinPath } from './paths.js';

/**
 * What one link of a `Route::` chain means: attributes that shape the scope
 * (`prefix`, `middleware`, `namespace`, `controller`, `can`), the link that
 * declares routes (a verb, a resource, a group), and the modifiers after it.
 */

const VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  options: 'OPTIONS',
  any: 'ALL',
});

/** Links that declare something, as opposed to setting an attribute. */
export const TERMINALS: ReadonlySet<string> = new Set([
  ...Object.keys(VERBS),
  'match',
  'view',
  'redirect',
  'permanentRedirect',
  'inertia',
  'fallback',
  'resource',
  'apiResource',
  'resources',
  'apiResources',
  'singleton',
  'apiSingleton',
  'singletons',
  'apiSingletons',
  'group',
]);

/**
 * Every other link the reader knows. Attributes and modifiers that change no
 * path or guard (`name`, `where*`, `domain`) are known and ignored; calls that
 * declare no route (`pattern`, `bind`, `model`) are known and skipped. Any
 * other link is reported, since it may be a macro that registers routes.
 */
export const KNOWN_LINKS: ReadonlySet<string> = new Set([
  'prefix', 'middleware', 'withoutMiddleware', 'namespace', 'controller', 'name', 'as', 'domain', 'can',
  'where', 'whereNumber', 'whereAlpha', 'whereAlphaNumeric', 'whereUuid', 'whereUlid', 'whereIn', 'whereEnum',
  'scopeBindings', 'withoutScopedBindings', 'missing', 'withTrashed', 'defaults', 'block', 'lockSeconds',
  'waitSeconds', 'only', 'except', 'names', 'parameters', 'parameter', 'shallow', 'scoped', 'creatable',
  'destroyable', 'middlewareFor', 'withoutMiddlewareFor', 'setAction', 'uses', 'fallbackTo', 'excludedMiddleware',
  // Calls that declare nothing.
  'pattern', 'patterns', 'model', 'bind', 'current', 'currentRouteName', 'currentRouteAction', 'currentRouteNamed',
  'currentRouteUses', 'has', 'is', 'getRoutes', 'getCurrentRoute', 'macro', 'mixin', 'hasMacro', 'aliasMiddleware',
  'middlewareGroup', 'pushMiddlewareToGroup', 'prependMiddlewareToGroup', 'substituteBindings',
  'substituteImplicitBindings', 'resourceParameters', 'resourceVerbs', 'singularResourceParameters',
  'getFacadeRoot', 'input', 'getMiddleware', 'getMiddlewareGroups', 'getPatterns', 'gatherRouteMiddleware',
  'dispatch', 'dispatchToRoute', 'respondWithRoute', 'toResponse', 'uniqueMiddleware',
]);

export interface Declarer<C> {
  gap(context: C, kind: string, message: string, node: SyntaxNode): void;
  emit(route: LaravelRoute): void;
  /** Evaluate a group's target: a closure body, or a route file to include. */
  group(context: C, target: SyntaxNode, scope: LaravelScope, env: ReadonlyMap<string, PhpValue>, at: SyntaxNode): void;
  evalContext(context: C, env: ReadonlyMap<string, PhpValue>): PhpEvalContext;
  unrolling(): boolean;
}

interface FileLike {
  readonly file: string;
}

type Env = ReadonlyMap<string, PhpValue>;

/** The name of a link (`get` in `->get(...)`), where its line is. */
function nameOf(link: PhpCallLink): SyntaxNode {
  return field(link.node, 'name') ?? link.node;
}

/** Apply the attribute links before the declaration. */
export function evaluateWithScope<C extends FileLike>(
  declarer: Declarer<C>,
  context: C,
  links: readonly PhpCallLink[],
  outer: LaravelScope,
  env: Env,
): LaravelScope {
  let scope = outer;
  const removed: string[] = [];
  for (const link of links) scope = applyAttribute(declarer, context, link.name, link.args.map((arg) => arg.value), nameOf(link), scope, removed, env);
  return removed.length === 0 ? scope : { ...scope, middleware: scope.middleware.filter((name) => !removed.includes(name)) };
}

function applyAttribute<C extends FileLike>(
  declarer: Declarer<C>,
  context: C,
  name: string,
  args: readonly SyntaxNode[],
  at: SyntaxNode,
  scope: LaravelScope,
  removed: string[],
  env: Env,
  values?: readonly PhpValue[],
): LaravelScope {
  const evalContext = declarer.evalContext(context, env);
  const valueAt = (index: number): PhpValue => values?.[index] ?? evaluate(args[index], evalContext);
  const written = (index: number): string => (args[index]?.text ?? '').replace(/\s+/g, ' ').slice(0, 60);
  const count = values?.length ?? args.length;

  if (name === 'prefix') {
    const prefix = stringOf(valueAt(0));
    if (prefix !== undefined) return { ...scope, prefix: joinPath(scope.prefix, prefix) };
    declarer.gap(
      context,
      'laravel-route-prefix-unresolved',
      `prefix(${written(0)}) is not a literal, so the routes it covers are listed without it.`,
      at,
    );
    return { ...scope, resolved: false };
  }

  if (name === 'middleware' || name === 'withoutMiddleware' || name === 'excluded_middleware' || name === 'can') {
    const names: string[] = [];
    if (name === 'can') {
      const ability = stringOf(valueAt(0));
      const models = count < 2 ? [] : stringListOf(valueAt(1));
      if (ability === undefined || models === undefined) {
        declarer.gap(context, 'laravel-middleware-unresolved', `can(${written(0)}) is not a literal ability, so it is not listed on the routes it covers.`, at);
        return scope;
      }
      names.push(models.length === 0 ? `can:${ability}` : `can:${ability},${models.join(',')}`);
    } else {
      for (let index = 0; index < count; index += 1) {
        const read = middlewareNames(valueAt(index));
        if (read === undefined) {
          declarer.gap(
            context,
            'laravel-middleware-unresolved',
            `${name === 'excluded_middleware' ? 'withoutMiddleware' : name}(${written(index)}) is not a literal name, so it is not listed on the routes it covers.`,
            at,
          );
          continue;
        }
        names.push(...read);
      }
    }
    if (name === 'withoutMiddleware' || name === 'excluded_middleware') {
      removed.push(...names);
      return scope;
    }
    return { ...scope, middleware: [...new Set([...scope.middleware, ...names])] };
  }

  if (name === 'namespace') {
    const namespace = stringOf(valueAt(0));
    // A namespace only locates the controller file; an unreadable one costs the handler link, not the route.
    if (namespace === undefined) return { ...scope, namespace: '\u0000' };
    return { ...scope, namespace: joinNamespace(scope.namespace, namespace) };
  }

  if (name === 'controller') {
    const value = valueAt(0);
    const controller = value.kind === 'class' ? value.name : stringOf(value) === undefined ? undefined : qualify(scope, stringOf(value) as string);
    return controller === undefined ? scope : { ...scope, controller };
  }

  // name, as, domain, where*, scopeBindings: nothing that changes a path or a guard.
  return scope;
}

/** Declare what the terminal link declares, with the modifiers after it. */
export function declareResource<C extends FileLike>(
  declarer: Declarer<C>,
  context: C,
  terminal: PhpCallLink,
  modifiers: readonly PhpCallLink[],
  scope: LaravelScope,
  env: Env,
): void {
  const evalContext = declarer.evalContext(context, env);
  const args = terminal.args;
  const line = lineOf(nameOf(terminal));

  if (terminal.name === 'group') {
    declareGroup(declarer, context, terminal, scope, env);
    return;
  }

  // Links after the declaration apply to the routes it declares.
  let routeScope = scope;
  const routeRemoved: string[] = [];
  for (const modifier of modifiers) {
    if (modifier.name === 'middleware' || modifier.name === 'withoutMiddleware' || modifier.name === 'can') {
      routeScope = applyAttribute(declarer, context, modifier.name, modifier.args.map((arg) => arg.value), nameOf(modifier), routeScope, routeRemoved, env);
    }
  }

  const emit = (method: HttpMethod, routePath: string, action: LaravelAction | undefined, extra: readonly string[] = [], without: readonly string[] = []): void => {
    const middleware = [...new Set([...routeScope.middleware, ...extra])].filter(
      (name) => !routeRemoved.includes(name) && !without.includes(name),
    );
    declarer.emit({
      method,
      path: normaliseBindingFields(joinPath(scope.prefix, routePath)),
      ...(action === undefined ? {} : { action }),
      file: context.file,
      line,
      middleware,
      resolved: scope.resolved,
    });
  };

  if (/^(?:api)?(?:[Rr]esource|[Ss]ingleton)s?$/.test(terminal.name)) {
    declareResources(declarer, context, terminal, modifiers, scope, env, emit);
    return;
  }

  let methods: readonly HttpMethod[];
  let pathArg: PhpArgument | undefined;
  let actionArg: PhpArgument | undefined;
  if (terminal.name === 'match') {
    const listed = args[0] === undefined ? undefined : stringListOf(evaluate(args[0].value, evalContext));
    if (listed === undefined) {
      declarer.gap(
        context,
        'laravel-route-methods-unresolved',
        'Route::match(...) is given HTTP methods that are not a literal list, so the route is not documented.',
        nameOf(terminal),
      );
      return;
    }
    methods = listed
      .map((verb) => VERBS[verb.toLowerCase()])
      .filter((verb): verb is HttpMethod => verb !== undefined && verb !== 'ALL');
    pathArg = argumentAt(args, 1, 'uri');
    actionArg = argumentAt(args, 2, 'action');
  } else if (terminal.name === 'redirect' || terminal.name === 'permanentRedirect') {
    // Laravel registers a redirect for every HTTP method.
    methods = ['ALL'];
    pathArg = argumentAt(args, 0, 'uri');
  } else if (terminal.name === 'view' || terminal.name === 'inertia') {
    methods = ['GET'];
    pathArg = argumentAt(args, 0, 'uri');
  } else if (terminal.name === 'fallback') {
    // Route::fallback() registers GET {fallbackPlaceholder}, matching any path.
    emit('GET', '{fallbackPlaceholder}', actionOf(declarer, context, argumentAt(args, 0, 'action'), scope, env).action);
    return;
  } else {
    methods = [VERBS[terminal.name] as HttpMethod];
    pathArg = argumentAt(args, 0, 'uri');
    actionArg = argumentAt(args, 1, 'action');
  }

  const routePath = pathArg === undefined ? undefined : stringOf(evaluate(pathArg.value, evalContext));
  if (routePath === undefined) {
    declarer.gap(
      context,
      'laravel-route-path-unresolved',
      `The path of Route::${terminal.name}(${(pathArg?.value.text ?? '').replace(/\s+/g, ' ').slice(0, 60)}) is computed at runtime, so the route is not documented.`,
      nameOf(terminal),
    );
    return;
  }
  const { action, middleware } = actionOf(declarer, context, actionArg, scope, env);
  for (const method of methods) emit(method, routePath, action, middleware);
}

function declareGroup<C extends FileLike>(
  declarer: Declarer<C>,
  context: C,
  terminal: PhpCallLink,
  outer: LaravelScope,
  env: Env,
): void {
  let scope = outer;
  const args = terminal.args;
  let target = args[0]?.value;

  if (args.length >= 2 && args[0] !== undefined) {
    const attributes = evaluate(args[0].value, declarer.evalContext(context, env));
    if (attributes.kind !== 'array') {
      declarer.gap(
        context,
        'laravel-route-prefix-unresolved',
        'Route::group(...) is given attributes that are not a literal array, so the routes inside are listed without them.',
        nameOf(terminal),
      );
      scope = { ...scope, resolved: false };
    } else {
      const removed: string[] = [];
      for (const item of attributes.items) {
        const key = item.key === undefined ? undefined : stringOf(item.key);
        if (key === undefined) continue;
        scope = applyAttribute(declarer, context, key, [], nameOf(terminal), scope, removed, env, [item.value]);
      }
      if (removed.length > 0) scope = { ...scope, middleware: scope.middleware.filter((name) => !removed.includes(name)) };
    }
    target = args[1]?.value;
  }
  if (target === undefined) return;
  declarer.group(context, target, scope, env, nameOf(terminal));
}

function declareResources<C extends FileLike>(
  declarer: Declarer<C>,
  context: C,
  terminal: PhpCallLink,
  modifiers: readonly PhpCallLink[],
  scope: LaravelScope,
  env: Env,
  emit: (method: HttpMethod, routePath: string, action: LaravelAction | undefined, extra?: readonly string[], without?: readonly string[]) => void,
): void {
  const evalContext = declarer.evalContext(context, env);
  const api = terminal.name.startsWith('api');
  const singleton = /ingleton/.test(terminal.name);
  const plural = terminal.name.endsWith('s');
  const declared: { name: string; controller?: string }[] = [];
  const args = terminal.args;

  if (plural) {
    // `Route::resources(['photos' => PhotoController::class, ...], $options)`
    const listed = args[0] === undefined ? undefined : evaluate(args[0].value, evalContext);
    if (listed?.kind !== 'array') {
      declarer.gap(context, 'laravel-route-path-unresolved', `Route::${terminal.name}(...) is given resources that are not a literal array, so their routes are not documented.`, nameOf(terminal));
      return;
    }
    for (const item of listed.items) {
      const name = item.key === undefined ? undefined : stringOf(item.key);
      if (name === undefined) continue;
      const controller = controllerOf(item.value, scope);
      declared.push({ name, ...(controller === undefined ? {} : { controller }) });
    }
  } else {
    const name = args[0] === undefined ? undefined : stringOf(evaluate(args[0].value, evalContext));
    if (name === undefined) {
      declarer.gap(
        context,
        'laravel-route-path-unresolved',
        `Route::${terminal.name}(...) is given a name that is not a literal, so its routes are not documented.`,
        nameOf(terminal),
      );
      return;
    }
    const controller = args[1] === undefined ? undefined : controllerOf(evaluate(args[1].value, evalContext), scope);
    declared.push({ name, ...(controller === undefined ? {} : { controller }) });
  }

  // `only`, `except`, `parameters` and `middleware` come as chained calls or in the options array.
  let unreadable = false;
  const filters = new Map<string, readonly string[]>();
  const parameters = new Map<string, string>();
  const perAction: { actions: readonly string[]; names: readonly string[]; without: boolean }[] = [];
  let extraMiddleware: string[] = [];
  let shallow = false;
  let creatable = false;
  let destroyable = false;

  const readOption = (key: string, values: readonly PhpValue[]): void => {
    if (key === 'only' || key === 'except') {
      const lists = values.map(stringListOf);
      if (lists.some((list) => list === undefined)) unreadable = true;
      else filters.set(key, lists.flatMap((list) => list ?? []));
    } else if (key === 'parameters' || key === 'parameter') {
      const map = key === 'parameter' ? undefined : values[0];
      if (key === 'parameter') {
        const from = values[0] === undefined ? undefined : stringOf(values[0]);
        const to = values[1] === undefined ? undefined : stringOf(values[1]);
        if (from === undefined || to === undefined) unreadable = true;
        else parameters.set(from, to);
      } else if (map?.kind === 'array') {
        for (const item of map.items) {
          const from = item.key === undefined ? undefined : stringOf(item.key);
          const to = stringOf(item.value);
          if (from === undefined || to === undefined) unreadable = true;
          else parameters.set(from, to);
        }
      } else {
        // `->parameters('singular')` or a computed map.
        unreadable = true;
      }
    } else if (key === 'middleware') {
      for (const value of values) {
        const names = middlewareNames(value);
        if (names === undefined) unreadable = true;
        else extraMiddleware = [...extraMiddleware, ...names];
      }
    } else if (key === 'middlewareFor' || key === 'withoutMiddlewareFor') {
      const actions = values[0] === undefined ? undefined : stringListOf(values[0]);
      const names = values[1] === undefined ? undefined : middlewareNames(values[1]);
      if (actions === undefined || names === undefined) unreadable = true;
      else perAction.push({ actions, names, without: key === 'withoutMiddlewareFor' });
    } else if (key === 'shallow') {
      shallow = values[0] === undefined || (values[0].kind === 'bool' && values[0].value);
    } else if (key === 'creatable') {
      creatable = true;
    } else if (key === 'destroyable') {
      destroyable = true;
    }
  };

  for (const modifier of modifiers) {
    if (modifier.name === 'middleware' || modifier.name === 'withoutMiddleware' || modifier.name === 'can') continue;
    readOption(modifier.name, modifier.args.map((arg) => evaluate(arg.value, evalContext)));
  }
  const optionsArg = args[plural ? 1 : 2];
  if (optionsArg !== undefined) {
    const optionValues = evaluate(optionsArg.value, evalContext);
    if (optionValues.kind !== 'array') unreadable = true;
    else {
      for (const item of optionValues.items) {
        const key = item.key === undefined ? undefined : stringOf(item.key);
        if (key !== undefined) readOption(key, [item.value]);
      }
    }
  }
  if (unreadable) {
    declarer.gap(
      context,
      'laravel-resource-actions-unresolved',
      `Route::${terminal.name}(...) limits its actions or parameters with a value that is not a literal, so its routes are not documented.`,
      nameOf(terminal),
    );
    return;
  }

  const only = filters.get('only');
  const except = filters.get('except');
  const options: ResourceOptions = { parameters, shallow };
  const actions = (singleton ? singletonActions(api, creatable, destroyable) : api ? API_RESOURCE_ACTIONS : RESOURCE_ACTIONS).filter(
    (action) => (only === undefined || only.includes(action)) && (except === undefined || !except.includes(action)),
  );
  for (const resource of declared) {
    const routes = singleton ? singletonRoutes(resource.name, actions, options) : resourceRoutes(resource.name, actions, options);
    for (const route of routes) {
      const handler: LaravelAction | undefined =
        resource.controller === undefined ? undefined : { className: resource.controller, method: route.action };
      const extra = [...extraMiddleware, ...perAction.filter((rule) => !rule.without && rule.actions.includes(route.action)).flatMap((rule) => rule.names)];
      const without = perAction.filter((rule) => rule.without && rule.actions.includes(route.action)).flatMap((rule) => rule.names);
      emit(route.method, route.path, handler, extra, without);
    }
  }
}

/** The action of a route and any middleware its action array adds. */
function actionOf<C extends FileLike>(
  declarer: Declarer<C>,
  context: C,
  argument: PhpArgument | undefined,
  scope: LaravelScope,
  env: Env,
): { action?: LaravelAction; middleware: readonly string[] } {
  if (argument === undefined) return { middleware: [] };
  const value = evaluate(argument.value, declarer.evalContext(context, env));
  if (value.kind === 'array' && value.items.some((item) => item.key !== undefined)) {
    // `['uses' => 'X@m', 'as' => 'name', 'middleware' => 'auth']`
    const middlewareValue = arrayGet(value, 'middleware');
    const middleware = middlewareValue === undefined ? [] : middlewareNames(middlewareValue);
    if (middleware === undefined) {
      declarer.gap(context, 'laravel-middleware-unresolved', `The middleware in the action of this route is not a literal name, so it is not listed.`, argument.value);
    }
    const uses = arrayGet(value, 'uses') ?? arrayGet(value, 'controller');
    const action = uses === undefined ? undefined : readAction(uses, scope);
    return { ...(action === undefined ? {} : { action }), middleware: middleware ?? [] };
  }
  const action = readAction(value, scope);
  return { ...(action === undefined ? {} : { action }), middleware: [] };
}

/** `[X::class, 'm']`, `'X@m'`, `X::class`, `'X'` (invokable), or `'m'` under `Route::controller(...)`. */
export function readAction(value: PhpValue, scope: LaravelScope): LaravelAction | undefined {
  if (value.kind === 'array') {
    const [first, second] = value.items;
    const className = first === undefined ? undefined : controllerOf(first.value, scope);
    const method = second === undefined ? undefined : stringOf(second.value);
    return className === undefined ? undefined : { className, ...(method === undefined ? {} : { method }) };
  }
  if (value.kind === 'class') return { className: value.name, method: '__invoke' };
  const literal = stringOf(value);
  if (literal === undefined) return undefined;
  const at = literal.indexOf('@');
  if (at === -1) {
    if (scope.controller !== undefined) return { className: scope.controller, method: literal };
    // A bare class name is an invokable controller.
    const className = qualify(scope, literal);
    return className === undefined ? undefined : { className, method: '__invoke' };
  }
  const className = qualify(scope, literal.slice(0, at));
  return { ...(className === undefined ? {} : { className }), method: literal.slice(at + 1) };
}

function controllerOf(value: PhpValue, scope: LaravelScope): string | undefined {
  if (value.kind === 'class') return value.name;
  const literal = stringOf(value);
  return literal === undefined ? undefined : qualify(scope, literal);
}

/** Middleware named by a string, an array of strings, or `X::class` (reported by its short name). */
export function middlewareNames(value: PhpValue): readonly string[] | undefined {
  const one = (item: PhpValue): string | undefined =>
    item.kind === 'class' ? (item.name.split('\\').pop() as string) : stringOf(item);
  if (value.kind !== 'array') {
    const single = one(value);
    return single === undefined ? undefined : [single];
  }
  const names: string[] = [];
  for (const item of value.items) {
    const name = one(item.value);
    if (name === undefined) return undefined;
    names.push(name);
  }
  return names;
}

/** A string controller name under the group's namespace; undefined when that namespace was unreadable. */
function qualify(scope: LaravelScope, name: string): string | undefined {
  if (name.startsWith('\\')) return name.slice(1);
  if (scope.namespace.includes('\u0000')) return undefined;
  // A fully qualified name written without the leading backslash.
  if (/^App\\/.test(name)) return name;
  return joinNamespace(scope.namespace, name);
}

function joinNamespace(base: string, name: string): string {
  if (name.startsWith('\\')) return name.slice(1);
  return [base, name].filter((part) => part.length > 0).join('\\');
}

/**
 * `{post:slug}` binds the parameter `post` by its `slug` column; the URI
 * Laravel registers is `{post}` (RouteUri::parse strips the field).
 */
export function normaliseBindingFields(routePath: string): string {
  return routePath.replace(/\{([A-Za-z_]\w*):[A-Za-z_][\w]*(\??)\}/g, '{$1$2}');
}
