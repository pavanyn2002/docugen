import type { HttpMethod } from '../../types/entries.js';
import { pluralize, singularize } from '../inflect.js';
import { joinPath } from './paths.js';

/**
 * The routing scope Rails keeps while it evaluates `config/routes.rb`, and the
 * path arithmetic of its resources, after ActionDispatch::Routing::Mapper.
 *
 * Kept separate from the interpreter so the rules that decide a path — where
 * a member route hangs, what `shallow` cuts off, how `namespace` composes — sit
 * in one place and read like the Rails source they follow.
 */

export type ScopeLevel = 'resources' | 'resource' | 'nested' | 'member' | 'collection' | 'new' | 'root';

export interface ResourceFrame {
  readonly name: string;
  readonly singleton: boolean;
  /** The URL segment: `path:` or the name. */
  readonly path: string;
  /** Controller as written (`controller:` or derived), before the module is applied. */
  readonly controller: string;
  readonly param: string;
  /** Rails' `@shallow` on the resource: true when created inside a shallow scope. */
  readonly shallow: boolean;
  /** Undefined when `only:` / `except:` is not a literal list. */
  readonly actions: readonly string[] | undefined;
}

export interface ActionOptions {
  readonly only?: readonly string[];
  readonly except?: readonly string[];
  /** An `only:` / `except:` that is not a literal list. */
  readonly computed?: boolean;
}

export interface RouteScope {
  /** `@scope[:path]`: the prefix the next route path is appended to. */
  readonly path: string;
  /** `@scope[:shallow_path]`: where shallow member routes start. */
  readonly shallowPath?: string;
  readonly modules: readonly string[];
  readonly controller?: string;
  readonly action?: string;
  readonly level?: ScopeLevel;
  readonly resource?: ResourceFrame;
  /** `@scope[:shallow]`. */
  readonly shallow: boolean;
  /** Number of shallow resources this scope is nested in. */
  readonly shallowDepth: number;
  /** `only:` / `except:` given to an enclosing `scope`, applied to resources that state neither. */
  readonly actionOptions?: ActionOptions;
  /** False when a prefix above could not be read. */
  readonly resolved: boolean;
  /** Guards declared in the routes file itself, e.g. Devise's `authenticate`. */
  readonly guards: readonly string[];
  /** Inside a `constraints` block or under a `constraints:` option. */
  readonly constrained: boolean;
  /** Notes to attach to every route in this scope (a conditional, an engine mount). */
  readonly notes?: readonly string[];
}

export const ROOT_SCOPE: RouteScope = Object.freeze({
  path: '',
  modules: [],
  shallow: false,
  shallowDepth: 0,
  resolved: true,
  guards: [],
  constrained: false,
});

export const VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  options: 'OPTIONS',
  head: 'HEAD',
});

/** Actions whose route is the scope's own path (`resource_method_scope?` and these). */
const CANONICAL_ACTIONS: ReadonlySet<string> = new Set(['index', 'create', 'new', 'show', 'update', 'destroy']);

/** Options `resources` keeps for itself; every other option becomes a `scope` around it. */
export const RESOURCE_OPTIONS: ReadonlySet<string> = new Set([
  'as',
  'controller',
  'path',
  'only',
  'except',
  'param',
  'concerns',
  'shallow',
]);

/** `Mapper.normalize_path`: one leading slash, no trailing or doubled ones. */
export function mergePath(parent: string | undefined, child: string): string {
  return joinPath(parent ?? '', child);
}

export function defaultActions(singleton: boolean, apiOnly: boolean): readonly string[] {
  if (singleton) return apiOnly ? ['show', 'create', 'update', 'destroy'] : ['show', 'create', 'update', 'destroy', 'new', 'edit'];
  return apiOnly ? ['index', 'create', 'show', 'update', 'destroy'] : ['index', 'create', 'new', 'show', 'update', 'destroy', 'edit'];
}

export function makeResource(args: {
  readonly name: string;
  readonly singleton: boolean;
  readonly path?: string;
  readonly controller?: string;
  readonly param?: string;
  readonly shallow: boolean;
  readonly apiOnly: boolean;
  readonly options: ActionOptions;
}): ResourceFrame {
  const available = args.options.only ?? defaultActions(args.singleton, args.apiOnly);
  const actions = args.options.computed
    ? undefined
    : args.options.except === undefined
      ? available
      : available.filter((action) => !(args.options.except ?? []).includes(action));
  return {
    name: args.name,
    singleton: args.singleton,
    path: args.path ?? args.name,
    // A singular resource still routes to a plural controller.
    controller: args.controller ?? (args.singleton ? pluralize(args.name) : args.name),
    param: args.param ?? 'id',
    shallow: args.shallow,
    actions,
  };
}

function memberScope(resource: ResourceFrame): string {
  return resource.singleton ? resource.path : `${resource.path}/:${resource.param}`;
}

function nestedScope(resource: ResourceFrame): string {
  return resource.singleton ? resource.path : `${resource.path}/:${singularize(resource.name)}_${resource.param}`;
}

/** `shallow?`: shallow routes apply only under a plural resource in a shallow scope. */
function isShallow(scope: RouteScope): boolean {
  return scope.resource !== undefined && !scope.resource.singleton && scope.shallow;
}

/** `shallow_scope`: the path restarts at `shallow_path`. */
function shallowBase(scope: RouteScope): string {
  return scope.shallowPath ?? '';
}

export function collectionScope(scope: RouteScope, resource: ResourceFrame): RouteScope {
  return { ...scope, level: 'collection', path: mergePath(scope.path, resource.path) };
}

export function memberScopeOf(scope: RouteScope, resource: ResourceFrame): RouteScope {
  const base = isShallow(scope) ? shallowBase(scope) : scope.path;
  return { ...scope, level: 'member', path: mergePath(base, memberScope(resource)) };
}

export function newScope(scope: RouteScope, resource: ResourceFrame): RouteScope {
  return { ...scope, level: 'new', path: mergePath(scope.path, `${resource.path}/new`) };
}

export function nestedScopeOf(scope: RouteScope, resource: ResourceFrame): RouteScope {
  const base = isShallow(scope) && scope.shallowDepth >= 1 ? shallowBase(scope) : scope.path;
  return { ...scope, level: 'nested', path: mergePath(base, nestedScope(resource)) };
}

/** `path_for_action`: an explicit path, the scope itself for a canonical action, or `scope/action`. */
export function pathForAction(scope: RouteScope, action: string | undefined, explicit: string | undefined): string {
  if (explicit !== undefined) return mergePath(scope.path, explicit);
  const methodScope = scope.level === 'collection' || scope.level === 'member' || scope.level === 'new';
  if (action !== undefined && methodScope && CANONICAL_ACTIONS.has(action)) return mergePath(scope.path, '');
  return mergePath(scope.path, action ?? '');
}

/** The controller path Rails builds: the module applies unless the name starts with `/`. */
export function qualifyController(scope: RouteScope, controller: string): string {
  if (controller.startsWith('/')) return controller.slice(1);
  return [...scope.modules, controller].join('/');
}

export function splitModule(module: string): readonly string[] {
  return module.split('/').filter((part) => part.length > 0);
}

/** `'articles#show'`, `'#show'`, or a bare `'show'` given where a controller is already known. */
export function parseTarget(target: string | undefined): { controller?: string; action?: string } | undefined {
  if (target === undefined) return undefined;
  const hash = target.indexOf('#');
  if (hash === -1) return /^[a-z_]\w*$/.test(target) ? { action: target } : undefined;
  const controller = target.slice(0, hash);
  const action = target.slice(hash + 1);
  return {
    ...(controller.length === 0 ? {} : { controller }),
    ...(action.length === 0 ? {} : { action }),
  };
}

/** `get 'welcome/index'` routes to `welcome#index` when no target is given (`using_match_shorthand?`). */
export function shorthandTarget(routePath: string): string | undefined {
  const withoutFormat = routePath.replace(/\(\.:format\)$/, '');
  if (!/^\/?[-\w]+\/[-\w/]+$/.test(withoutFormat)) return undefined;
  return withoutFormat
    .replace(/^\//, '')
    .replace(/\/([^/]*)$/, '#$1')
    .replace(/-/g, '_');
}

/** The default action Rails derives from a route path or symbol (`add_route`). */
export function actionFromPath(action: string): string | undefined {
  if (!/^[\w\-/]+$/.test(action) || action.includes('/')) return undefined;
  return action.replace(/-/g, '_');
}
