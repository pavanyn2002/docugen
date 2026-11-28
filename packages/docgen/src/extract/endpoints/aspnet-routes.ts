import { joinPath } from './paths.js';

/**
 * ASP.NET Core route template rules shared by the controller and minimal-API
 * readers.
 */

/**
 * Parameter names in a route template: `{id}`, `{id:int}`, `{id?}`,
 * `{*path}`, `{**path}`, `{page=1}`. A segment can hold more than one
 * (`{year}-{month}`), so the whole template is scanned rather than split.
 */
export function aspNetParams(template: string): readonly string[] {
  const names: string[] = [];
  for (const match of template.matchAll(/\{\*{0,2}([A-Za-z_]\w*)[^{}]*\}/g)) {
    if (match[1] !== undefined && !names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

export interface TokenValues {
  /** Class name without its `Controller` suffix. */
  readonly controller: string;
  /** Method name; undefined when the template is a class-level one being checked alone. */
  readonly action?: string;
  readonly area?: string;
}

export type TokenOutcome =
  | { readonly ok: true; readonly template: string }
  | { readonly ok: false; readonly token: string };

/**
 * Replace `[controller]`, `[action]` and `[area]`.
 *
 * The names are substituted as written. ASP.NET matches routes without regard
 * to case and only lower-cases generated URLs when `LowercaseUrls` is set,
 * which this reader does not look for, so `api/[controller]` on
 * `OrdersController` is documented as `api/Orders`.
 */
export function replaceRouteTokens(template: string, values: TokenValues): TokenOutcome {
  let missing: string | undefined;
  const replaced = template.replace(/\[(controller|action|area)\]/gi, (whole, token: string) => {
    const key = token.toLowerCase();
    const value = key === 'controller' ? values.controller : key === 'action' ? values.action : values.area;
    if (value === undefined) {
      missing ??= whole;
      return whole;
    }
    return value;
  });
  return missing === undefined ? { ok: true, template: replaced } : { ok: false, token: missing };
}

/**
 * Combine a controller-level template with an action-level one.
 *
 * An action template that starts with `/` or `~/` is absolute: it replaces the
 * controller's prefix instead of extending it.
 */
export function combineTemplates(prefix: string, template: string | undefined): string {
  if (template === undefined) return joinPath('', prefix);
  if (template.startsWith('~/')) return joinPath('', template.slice(2));
  if (template.startsWith('/')) return joinPath('', template);
  return joinPath(prefix, template);
}

/** `OrdersController` → `Orders`. */
export function controllerRouteName(className: string): string {
  return className.length > 10 && className.endsWith('Controller') ? className.slice(0, -10) : className;
}

/** `ExportAsync` → `Export`: ASP.NET Core trims the suffix from action names by default. */
export function actionRouteName(methodName: string): string {
  return methodName.length > 5 && methodName.endsWith('Async') ? methodName.slice(0, -5) : methodName;
}
