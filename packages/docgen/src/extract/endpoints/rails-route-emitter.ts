import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { option } from '../ruby-ast.js';
import type { RubyCall, RubyNode } from '../ruby-ast.js';
import { constantText, listValue, resolveNode, stringValue } from '../ruby-values.js';
import type { ValueScope } from '../ruby-values.js';
import type { RailsRoute, RailsRouteOptions } from './rails-route-dsl.js';
import { describe } from './rails-route-dsl.js';
import {
  VERBS,
  actionFromPath,
  collectionScope,
  memberScopeOf,
  mergePath,
  nestedScopeOf,
  newScope,
  parseTarget,
  pathForAction,
  qualifyController,
  shorthandTarget,
} from './rails-route-scope.js';
import type { RouteScope } from './rails-route-scope.js';

/**
 * The leaf calls of the Rails routes interpreter: verb helpers, `match`,
 * `root` and `mount`, and the routes they emit. The interpreter in
 * rails-routes.ts extends this with scopes, resources, concerns and loops.
 */


/** State of one Mapper: Rails keeps concerns and methods defined in a draw block per block. */
export interface MapperState {
  readonly concerns: Map<string, { readonly body: readonly RubyNode[]; readonly file: string } | 'opaque'>;
  readonly defs: Map<string, { readonly empty: boolean; readonly line: number; readonly file: string }>;
  readonly drawing: Set<string>;
}

export interface Frame {
  readonly file: string;
  readonly env: ReadonlyMap<string, RubyNode>;
  readonly mapper: MapperState;
  /** Namespaces around the code being read, for constants written relative to them. */
  readonly nesting: readonly string[];
}

export abstract class RouteEmitter {
  protected readonly routes: RailsRoute[] = [];
  protected readonly gaps: Gap[] = [];

  constructor(protected readonly options: RailsRouteOptions) {}

  protected gap(kind: string, message: string, file: string, line: number): void {
    this.gaps.push({ extractor: 'endpoints', kind, message, source: { file, line } });
  }

  protected values(frame: Frame): ValueScope {
    const constant = this.options.constant;
    return { env: frame.env, ...(constant === undefined ? {} : { constant: (name: string) => constant(name, frame.nesting) }) };
  }

  protected str(node: RubyNode | undefined, frame: Frame): string | undefined {
    return stringValue(node, this.values(frame));
  }

  protected verbAvailable(verb: string, frame: Frame, line: number): boolean {
    const defined = frame.mapper.defs.get(verb);
    if (defined === undefined) return true;
    if (!defined.empty) {
      this.gap(
        'rails-routes-helper-method-not-followed',
        `\`${verb}\` is redefined in the routes file (${defined.file}:${defined.line}), so the routes declared through it are not documented.`,
        frame.file,
        line,
      );
    }
    return false;
  }

  protected root(call: RubyCall, scope: RouteScope, frame: Frame): void {
    const target = option(call, 'to') ?? call.args[0];
    const parsed = parseTarget(this.str(target, frame));
    const base = scope.resource !== undefined && (scope.level === 'resources' || scope.level === 'resource')
      ? mergePath(scope.path, scope.resource.path)
      : scope.path;
    const controllerOption = this.str(option(call, 'controller'), frame);
    const controller = parsed?.controller ?? controllerOption ?? scope.controller;
    const action = parsed?.action ?? this.str(option(call, 'action'), frame) ?? scope.action;
    if (!this.verbAvailable('get', frame, call.line)) return;
    this.emit(
      scope,
      frame.file,
      call.line,
      'GET',
      mergePath(base, ''),
      controller === undefined ? undefined : qualifyController(scope, controller),
      action,
    );
  }

  protected match(call: RubyCall, scope: RouteScope, frame: Frame, verb?: HttpMethod): void {
    let methods: readonly HttpMethod[];
    if (verb === undefined) {
      const via = option(call, 'via');
      const listed = via === undefined ? undefined : listValue(via, this.values(frame));
      if (listed === undefined) {
        this.gap(
          'rails-match-without-via',
          '`match` is declared without a literal `via:` list, so the HTTP methods it accepts are not known and it is not documented.',
          frame.file,
          call.line,
        );
        return;
      }
      methods = listed.includes('all')
        ? ['ALL']
        : listed.map((name) => VERBS[name]).filter((method): method is HttpMethod => method !== undefined);
    } else {
      if (!this.verbAvailable(call.name, frame, call.line)) return;
      methods = [verb];
    }

    // `get 'path' => 'controller#action'`: a pair whose key is not a symbol names the path.
    const declared: { readonly path: RubyNode; readonly target?: RubyNode }[] = [];
    for (const pair of call.pairs) if (pair.symbolKey === undefined) declared.push({ path: pair.key, target: pair.value });
    for (const positional of call.args) declared.push({ path: positional });
    if (call.splat && declared.length === 0) {
      this.gap('rails-route-path-unresolved', `The arguments of \`${call.text.slice(0, 60)}\` are computed at runtime, so the route is not documented.`, frame.file, call.line);
      return;
    }

    for (const item of declared) this.declare(call, item.path, item.target, methods, scope, frame);
  }

  protected declare(
    call: RubyCall,
    pathNode: RubyNode,
    targetNode: RubyNode | undefined,
    methods: readonly HttpMethod[],
    scope: RouteScope,
    frame: Frame,
  ): void {
    const resolved = resolveNode(pathNode, this.values(frame));
    const isSymbol = resolved?.kind === 'sym';
    const literal = this.str(pathNode, frame);
    if (literal === undefined) {
      this.gap(
        'rails-route-path-unresolved',
        `The path of \`${call.name} ${describe(pathNode).slice(0, 60)}\` is computed at runtime, so the route is not documented.`,
        frame.file,
        call.line,
      );
      return;
    }
    // A rocket target: `'x#y'` is a target, a bare string a controller, a symbol an action.
    const target = targetNode === undefined ? undefined : resolveNode(targetNode, this.values(frame));
    const targetText = this.str(target, frame);
    const toNode = option(call, 'to') ?? (target?.kind === 'str' && targetText?.includes('#') === true ? target : undefined);
    const rocketController = target?.kind === 'str' && targetText !== undefined && !targetText.includes('#') ? targetText : undefined;
    const rocketAction = target?.kind === 'sym' ? target.value : undefined;

    const onOption = this.str(option(call, 'on'), frame);
    const at = this.placement(scope, onOption);
    const explicitPath = isSymbol ? this.str(option(call, 'path'), frame) : literal.replace(/\(\.:format\)$/, '');
    const routePath = pathForAction(at, isSymbol ? literal : undefined, explicitPath);

    const actionOption = this.str(option(call, 'action'), frame) ?? rocketAction ?? at.action;
    const defaultAction = actionOption ?? actionFromPath(literal);
    let to = this.str(toNode, frame);
    if (to === undefined && toNode === undefined && actionOption === undefined && !isSymbol) to = shorthandTarget(literal);
    const parsed = parseTarget(to);
    const controllerOption = this.str(option(call, 'controller'), frame) ?? rocketController;
    const controller = parsed?.controller ?? controllerOption ?? at.controller;
    const action = parsed?.action ?? (toNode === undefined ? defaultAction : undefined);

    for (const method of methods) {
      this.emit(at, frame.file, call.line, method, routePath, controller === undefined ? undefined : qualifyController(at, controller), action);
    }
  }

  /** `decomposed_match`: `on:` picks a resource scope; directly inside a resource, routes nest. */
  protected placement(scope: RouteScope, on: string | undefined): RouteScope {
    const resource = scope.resource;
    if (resource === undefined) return scope;
    if (on === 'member') return memberScopeOf(scope, resource);
    if (on === 'collection') return collectionScope(scope, resource);
    if (on === 'new') return newScope(scope, resource);
    if (scope.level === 'resources') return nestedScopeOf(scope, resource);
    if (scope.level === 'resource') return memberScopeOf(scope, resource);
    return scope;
  }

  protected mount(call: RubyCall, scope: RouteScope, frame: Frame): void {
    // `mount App => '/path'` or `mount App, at: '/path'`.
    const rocket = call.pairs.find((pair) => pair.symbolKey === undefined);
    const appNode = rocket?.key ?? call.args[0];
    const pathNode = rocket?.value ?? option(call, 'at');
    const written = constantText(appNode);
    const app = (written === undefined ? undefined : this.options.qualify?.(written, frame.nesting)) ?? written ?? (appNode === undefined ? undefined : describe(appNode));
    const path = this.str(pathNode, frame);
    if (app === undefined || path === undefined) {
      this.gap(
        'rails-mounted-engine-not-extracted',
        `\`${call.text.slice(0, 80)}\` mounts an application at a path that is not a literal, so neither the mount point nor the routes behind it are documented.`,
        frame.file,
        call.line,
      );
      return;
    }
    const via = option(call, 'via');
    const listed = via === undefined ? ['all'] : listValue(via, this.values(frame)) ?? ['all'];
    const methods: HttpMethod[] = listed.includes('all') ? ['ALL'] : listed.map((name) => VERBS[name]).filter((m): m is HttpMethod => m !== undefined);
    const at = this.placement(scope, undefined);
    for (const method of methods) {
      this.routes.push({
        method,
        path: mergePath(at.path, path),
        file: frame.file,
        line: call.line,
        resolved: at.resolved,
        routeGuards: at.guards,
        ...(at.constrained ? { constrained: true } : {}),
        mount: app,
      });
    }
  }

  protected emit(
    scope: RouteScope,
    file: string,
    line: number,
    method: HttpMethod,
    routePath: string,
    controller: string | undefined,
    action: string | undefined,
  ): void {
    this.routes.push({
      method,
      path: routePath.replace(/\(\.:format\)$/, '') || '/',
      ...(controller === undefined ? {} : { controller }),
      ...(action === undefined ? {} : { action }),
      file,
      line,
      resolved: scope.resolved,
      routeGuards: scope.guards,
      ...(scope.constrained ? { constrained: true } : {}),
    });
  }
}
