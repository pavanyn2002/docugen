import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import type { ControllerInfo } from './aspnet-controllers.js';
import type { ConventionalRoute } from './aspnet-minimal-output.js';
import { aspNetParams, controllerRouteName } from './aspnet-routes.js';
import type { CsAttribute, CsFunction, CsType } from './aspnet-syntax.js';
import { joinPath } from './paths.js';

/**
 * Conventional routing: `MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}")`.
 *
 * A controller without attribute routes is reachable through every pattern
 * its project maps that can select it: a pattern with a `{controller}`
 * parameter selects any controller (or, without one, only the controller its
 * defaults name), and likewise for `{action}`. A controller in an `[Area]` is
 * selected only by a pattern with an `{area}` parameter, an area route
 * (`MapAreaControllerRoute`) for that area, or defaults naming it.
 *
 * Each action is listed once per pattern at the full form of the pattern
 * (`/Home/Index/{id?}`). Defaults also make shorter URLs reach it (`/`,
 * `/Home`); those are not listed separately. `[ApiController]` controllers
 * cannot be conventionally routed (ASP.NET refuses to start), so none are.
 */

interface Action {
  readonly fn: CsFunction;
  readonly methods: readonly HttpMethod[];
  readonly middleware: readonly string[];
  readonly attributes: readonly CsAttribute[];
}

interface Shapes {
  readonly requestShape: (fn: CsFunction) => ShapeRef | undefined;
  readonly responseShape: (fn: CsFunction) => ShapeRef | undefined;
}

const TOKEN = /\{(\*{0,2})(controller|action|area)\b[^{}]*\}/gi;

function hasParameter(pattern: string, name: string): boolean {
  return new RegExp(`\\{\\*{0,2}${name}\\b`, 'i').test(pattern);
}

/** An area route or area defaults select one area; an `{area}` parameter any; otherwise only area-less controllers. */
function selectsArea(route: ConventionalRoute, area: string | undefined): boolean {
  if (route.area !== undefined) return area === route.area;
  if (hasParameter(route.pattern, 'area')) return area !== undefined;
  if (route.defaults.area !== undefined) return area === route.defaults.area;
  return area === undefined;
}

export function conventionalEntries(
  type: CsType,
  info: ControllerInfo,
  actions: readonly Action[],
  routes: readonly ConventionalRoute[],
  actionName: (fn: CsFunction) => string,
  shapes: Shapes,
): { readonly entries: readonly EndpointEntry[]; readonly gaps: readonly Gap[] } {
  const reported = (message: string): { entries: EndpointEntry[]; gaps: Gap[] } => ({
    entries: [],
    gaps: [{ extractor: 'endpoints', kind: 'aspnet-conventional-routes-not-extracted', message, source: { file: type.file, line: type.line } }],
  });
  if (info.apiController) {
    return reported(`'${type.name}' is an [ApiController] whose actions declare no route template; ASP.NET requires attribute routes there, so they are not documented.`);
  }
  if (routes.length === 0) {
    return reported(
      `Actions of '${type.name}' have no route attributes and the controller has no [Route]. They are reachable only through a ` +
        'conventional route pattern, and none is mapped in this project where docgen can read it.',
    );
  }

  const controller = controllerRouteName(type.name);
  const entries: EndpointEntry[] = [];
  for (const route of routes) {
    if (!selectsArea(route, info.area)) continue;
    const area = route.area ?? info.area;
    if (!hasParameter(route.pattern, 'controller') && route.defaults.controller !== controller) continue;
    for (const action of actions) {
      const name = actionName(action.fn);
      if (!hasParameter(route.pattern, 'action') && route.defaults.action !== name) continue;
      const path = joinPath(
        '',
        route.pattern.replace(TOKEN, (_whole, _star: string, token: string) => {
          const key = token.toLowerCase();
          return key === 'controller' ? controller : key === 'action' ? name : (area ?? '');
        }),
      );
      const requestShape = shapes.requestShape(action.fn);
      const responseShape = shapes.responseShape(action.fn);
      for (const method of action.methods) {
        entries.push({
          id: `endpoint:${method}:${path}`,
          source: { file: action.fn.file, line: action.fn.line },
          extractionMethod: 'ast',
          certainty: 'high',
          method,
          path,
          params: aspNetParams(path),
          handler: { file: action.fn.file, line: action.fn.line },
          middleware: action.middleware,
          ...(requestShape === undefined ? {} : { requestShape }),
          ...(responseShape === undefined ? {} : { responseShape }),
          ...(info.unresolvedBase === undefined ? {} : { finalPathResolved: false }),
        });
      }
    }
  }
  return { entries, gaps: [] };
}
