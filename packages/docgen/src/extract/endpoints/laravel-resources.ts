import type { HttpMethod } from '../../types/entries.js';
import { singularize } from '../inflect.js';
import { joinPath } from './paths.js';

/**
 * The routes `Route::resource()`, `apiResource()`, `singleton()` and
 * `apiSingleton()` register, computed the way Laravel's ResourceRegistrar
 * does: nested `photos.comments` names, `articles/{article}/comments` prefixes,
 * `->parameters([...])` renames and shallow nesting.
 */

export const RESOURCE_ACTIONS = ['index', 'create', 'store', 'show', 'edit', 'update', 'destroy'] as const;
export const API_RESOURCE_ACTIONS = ['index', 'store', 'show', 'update', 'destroy'] as const;
export const SINGLETON_ACTIONS = ['show', 'edit', 'update'] as const;
export const API_SINGLETON_ACTIONS = ['show', 'update'] as const;

export interface ResourceOptions {
  /** Resource segment to wildcard name, from `->parameters([...])`. */
  readonly parameters: ReadonlyMap<string, string>;
  readonly shallow: boolean;
}

/** One route of a resource: the action it calls, its method and its path below the group prefix. */
export interface ResourceRoute {
  readonly action: string;
  readonly method: HttpMethod;
  readonly path: string;
}

/** `photos` -> `photo`, `order-notes` -> `order_note`, unless `->parameters()` renames it. */
function wildcard(segment: string, options: ResourceOptions): string {
  return options.parameters.get(segment) ?? singularize(segment).replace(/-/g, '_');
}

/** `articles/{article}/comments` keeps its prefix as written; the last segment is the resource. */
function splitPrefix(name: string): { prefix: string; resource: string } {
  const slash = name.lastIndexOf('/');
  return slash === -1 ? { prefix: '', resource: name } : { prefix: name.slice(0, slash), resource: name.slice(slash + 1) };
}

/** `photos.comments` -> `photos/{photo}/comments`. */
function nestedUri(resource: string, options: ResourceOptions): string {
  const segments = resource.split('.');
  const last = segments.pop() as string;
  return [...segments.map((segment) => `${segment}/{${wildcard(segment, options)}}`), last].join('/');
}

export function resourceRoutes(
  name: string,
  actions: readonly string[],
  options: ResourceOptions,
): readonly ResourceRoute[] {
  const { prefix, resource } = splitPrefix(name);
  const last = resource.split('.').pop() as string;
  const base = wildcard(last, options);
  const collection = joinPath(prefix, nestedUri(resource, options));
  // Shallow nesting drops the parents from the routes that address one member.
  const memberRoot = options.shallow ? joinPath(prefix, last) : collection;
  const member = `${memberRoot}/{${base}}`;

  const routes: ResourceRoute[] = [];
  for (const action of actions) {
    switch (action) {
      case 'index':
        routes.push({ action, method: 'GET', path: collection });
        break;
      case 'create':
        routes.push({ action, method: 'GET', path: `${collection}/create` });
        break;
      case 'store':
        routes.push({ action, method: 'POST', path: collection });
        break;
      case 'show':
        routes.push({ action, method: 'GET', path: member });
        break;
      case 'edit':
        routes.push({ action, method: 'GET', path: `${member}/edit` });
        break;
      case 'update':
        routes.push({ action, method: 'PUT', path: member }, { action, method: 'PATCH', path: member });
        break;
      case 'destroy':
        routes.push({ action, method: 'DELETE', path: member });
        break;
      default:
        break;
    }
  }
  return routes;
}

/** A singleton resource has no collection: every action addresses `/profile` itself. */
export function singletonRoutes(
  name: string,
  actions: readonly string[],
  options: ResourceOptions,
): readonly ResourceRoute[] {
  const { prefix, resource } = splitPrefix(name);
  const path = joinPath(prefix, nestedUri(resource, options));
  const routes: ResourceRoute[] = [];
  for (const action of actions) {
    switch (action) {
      case 'show':
        routes.push({ action, method: 'GET', path });
        break;
      case 'create':
        routes.push({ action, method: 'GET', path: `${path}/create` });
        break;
      case 'store':
        routes.push({ action, method: 'POST', path });
        break;
      case 'edit':
        routes.push({ action, method: 'GET', path: `${path}/edit` });
        break;
      case 'update':
        routes.push({ action, method: 'PUT', path }, { action, method: 'PATCH', path });
        break;
      case 'destroy':
        routes.push({ action, method: 'DELETE', path });
        break;
      default:
        break;
    }
  }
  return routes;
}

/** Actions of a singleton, widened by `->creatable()` and `->destroyable()`. */
export function singletonActions(api: boolean, creatable: boolean, destroyable: boolean): readonly string[] {
  const actions: string[] = [...(api ? API_SINGLETON_ACTIONS : SINGLETON_ACTIONS)];
  if (creatable) actions.push(...(api ? ['store', 'destroy'] : ['create', 'store', 'destroy']));
  else if (destroyable) actions.push('destroy');
  return actions;
}
