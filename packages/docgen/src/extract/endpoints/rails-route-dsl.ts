import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { dottedName } from '../ruby-ast.js';
import type { ParsedRuby, RubyCall, RubyNode } from '../ruby-ast.js';
import { constantText } from '../ruby-values.js';
import type { RouteScope } from './rails-route-scope.js';

/**
 * The vocabulary of the Rails routes interpreter (rails-routes.ts): the route
 * record it produces, its options, the DSL calls it treats specially, and
 * small helpers on syntax nodes.
 */


export interface RailsRoute {
  readonly method: HttpMethod;
  readonly path: string;
  /** Controller path as Rails names it: `admin/reports`. */
  readonly controller?: string;
  readonly action?: string;
  readonly file: string;
  readonly line: number;
  /** False when a prefix above this route could not be read. */
  readonly resolved: boolean;
  /** Guards declared in the routes file itself, e.g. Devise's `authenticate`. */
  readonly routeGuards: readonly string[];
  /**
   * A request constraint (`constraints:` or a `constraints` block) gates this
   * route, so a request it rejects falls through to the next matching route.
   */
  readonly constrained?: boolean;
  /** For `mount`: the application mounted, as written (`Sidekiq::Web`, `ActionCable.server`). */
  readonly mount?: string;
}

export interface RailsRouteEvaluation {
  readonly routes: readonly RailsRoute[];
  readonly gaps: readonly Gap[];
}

export interface RailsRouteOptions {
  /** `config.api_only = true`: resources get no `new` and `edit` routes. */
  readonly apiOnly: boolean;
  /** Reads a file named by `draw :name`; undefined when it does not exist. */
  readonly readDrawn?: (name: string) => { readonly file: string; readonly contents: string } | undefined;
  /** Resolves a constant used as a path (`mount API => API::PREFIX`) to its literal value. */
  readonly constant?: (name: string, nesting?: readonly string[]) => RubyNode | undefined;
  /** Read only this engine's `routes.draw` blocks, inside this scope (where it is mounted). */
  readonly engine?: { readonly name: string; readonly scope: RouteScope };
  /** Engines read where they are mounted: their own draw blocks are skipped here. */
  readonly mountedEngines?: ReadonlySet<string>;
  /** The file, already parsed. */
  readonly parsed?: ParsedRuby;
  /** `routes.prepend(&Blog::Routes::DRAW)`: the constant's value and the namespaces it is declared in. */
  readonly routeBlock?: (
    name: string,
    nesting: readonly string[],
  ) => { readonly value: RubyNode; readonly file: string; readonly nesting: readonly string[] } | undefined;
  /** The full name of a constant written inside these namespaces, when the repository declares it. */
  readonly qualify?: (name: string, nesting: readonly string[]) => string | undefined;
}

/** Blocks that change nothing about the path or the controller of what they contain. */
export const PASS_THROUGH: ReadonlySet<string> = new Set(['defaults', 'devise_scope', 'as', 'format']);

/** Devise blocks whose routes match only for a signed-in (or signed-out) user, else fall through. */
export const REQUEST_GATES: ReadonlySet<string> = new Set(['constraints', 'authenticated', 'unauthenticated']);

/** Macros that register routes this reader cannot see. */
export const OPAQUE_MACROS: Readonly<Record<string, string>> = Object.freeze({
  devise_for: 'rails-devise-routes-not-extracted',
  use_doorkeeper: 'rails-route-macro-not-extracted',
  use_doorkeeper_openid_connect: 'rails-route-macro-not-extracted',
  mount_devise_token_auth_for: 'rails-route-macro-not-extracted',
  'ActiveAdmin.routes': 'rails-route-macro-not-extracted',
  health_check_routes: 'rails-route-macro-not-extracted',
  mount_graphql_devise_for: 'rails-route-macro-not-extracted',
  mount_opener: 'rails-route-macro-not-extracted',
  passwordless_for: 'rails-route-macro-not-extracted',
});

/** Calls that declare nothing and need no gap. */
export const INERT: ReadonlySet<string> = new Set([
  'require',
  'require_relative',
  'require_dependency',
  'default_url_options',
  'direct',
  'resolve',
  'puts',
  'warn',
  'extend',
  'include',
  'raise',
  'private',
  'freeze',
]);

export const LOOP_METHODS: ReadonlySet<string> = new Set([
  'each',
  'each_with_index',
  'each_with_object',
  'each_pair',
  'each_key',
  'each_value',
  'map',
  'flat_map',
  'times',
  'each_slice',
]);

/** The owner of a `routes.draw` / `append` / `prepend` call: `Rails.application`, `Chat::Engine`. */
export function drawOwner(call: RubyCall): string | undefined {
  if ((call.block === undefined && call.blockArgument === undefined) || !['draw', 'append', 'prepend'].includes(call.name)) return undefined;
  const receiver = dottedName(call.receiver);
  if (receiver === undefined || !(receiver === 'routes' || receiver.endsWith('.routes'))) return undefined;
  return receiver === 'routes' ? '' : receiver.slice(0, -'.routes'.length);
}

export function isApplicationOwner(owner: string): boolean {
  return owner === 'Rails.application' || owner === 'Application' || /::Application$/.test(owner) || owner === '';
}

/** `list.each_with_index { |item, index| }`: each element bound with its position. */
export function withIndex(values: readonly (readonly RubyNode[])[] | undefined, line: number): readonly (readonly RubyNode[])[] | undefined {
  return values?.map((value, index) => {
    const element = value[0] as RubyNode;
    const position: RubyNode = { kind: 'lit', line, type: 'number', text: String(index) };
    return [element, element, position];
  });
}

/** The body of `proc do ... end`, `lambda { }`, `Proc.new { }` or `-> { }`. */
export function procBody(node: RubyNode): readonly RubyNode[] | undefined {
  if (node.kind === 'lambda') return node.body;
  if (node.kind !== 'call' || node.block === undefined) return undefined;
  if ((node.name === 'proc' || node.name === 'lambda') && node.receiver === undefined) return node.block.body;
  if (node.name === 'new' && constantText(node.receiver) === 'Proc') return node.block.body;
  return undefined;
}

export function describe(node: RubyNode): string {
  switch (node.kind) {
    case 'sym':
      return `:${node.value}`;
    case 'str':
      return `'${node.value}'`;
    case 'dstr':
    case 'call':
    case 'other':
    case 'branch':
    case 'for':
      return node.text;
    case 'const':
    case 'ident':
      return node.name;
    case 'lit':
      return node.text;
    default:
      return node.kind;
  }
}

export function opaqueMessage(name: string, code: string): string {
  if (name === 'devise_for') {
    return `\`${code.slice(0, 80)}\` makes Devise generate sign-in, registration and password routes at runtime; they are not documented.`;
  }
  return `\`${code.slice(0, 80)}\` is a gem macro that registers routes at runtime; they are not documented.`;
}
