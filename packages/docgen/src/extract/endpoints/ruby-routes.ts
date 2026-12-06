import type { SourceRef } from '../../types/core.js';
import type { EndpointEntry, EndpointProtocol, HttpMethod, ShapeRef } from '../../types/entries.js';
import type { RubyNode } from '../ruby-ast.js';

/**
 * The route record every Ruby reader produces (Rails, Grape, Sinatra,
 * ActionCable), and its conversion to an endpoint entry. All of them are read
 * from syntax trees, so every entry is `ast` / high certainty.
 */

export interface RubyRoute {
  readonly method: HttpMethod;
  readonly path: string;
  /** Where the route is declared. */
  readonly file: string;
  readonly line: number;
  readonly handler?: SourceRef;
  /** Guards in the order they run. */
  readonly guards: readonly string[];
  /** False when a prefix above the route could not be read. */
  readonly resolved: boolean;
  readonly constrained?: boolean;
  readonly protocol?: EndpointProtocol;
  readonly requestShape?: ShapeRef;
}

/** `:id`, `*path`, and the optional `(/:locale)` form. */
export function rubyRouteParams(routePath: string): readonly string[] {
  const hash = routePath.indexOf('#');
  const pathPart = hash === -1 ? routePath : routePath.slice(0, hash);
  return [...pathPart.matchAll(/[:*]([A-Za-z_]\w*)/g)].map((match) => match[1] as string);
}

export function rubyRouteEntry(route: RubyRoute): EndpointEntry {
  return {
    id: `endpoint:${route.method}:${route.path}`,
    source: { file: route.file, line: route.line },
    extractionMethod: 'ast',
    certainty: 'high',
    method: route.method,
    path: route.path,
    params: route.method === 'EVENT' ? [] : rubyRouteParams(route.path),
    ...(route.handler === undefined ? {} : { handler: route.handler }),
    middleware: [...new Set(route.guards)],
    ...(route.resolved ? {} : { finalPathResolved: false }),
    ...(route.constrained === true ? { requestConstrained: true } : {}),
    ...(route.requestShape === undefined ? {} : { requestShape: route.requestShape }),
    ...(route.protocol === undefined ? {} : { protocol: route.protocol }),
  };
}

/**
 * A filter given as a block or lambda, named by what it runs: its single call
 * (`authenticate!`, `doorkeeper_authorize! :read`), marked conditional when a
 * modifier guards it (`authenticate! unless ...`); a longer body is named
 * after the macro that declared it.
 */
export function blockLabel(fallback: string, body: readonly RubyNode[]): string {
  const only = body.length === 1 ? body[0] : undefined;
  if (only?.kind === 'call' && only.receiver === undefined && only.block === undefined) return only.text;
  if (only?.kind === 'ident') return only.name;
  if (only?.kind === 'branch' && only.branches.length === 1 && only.branches[0]?.length === 1) {
    const inner = blockLabel('', only.branches[0]);
    if (inner !== '') return `${inner} (conditional)`;
  }
  return fallback;
}
