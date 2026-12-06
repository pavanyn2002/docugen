import type { HttpMethod } from '../../types/entries.js';
import { dottedName, option, parseRubySync, visitRuby, withOptionsBody } from '../ruby-ast.js';
import type { ParsedRuby, RubyCall, RubyNode, RubyPair } from '../ruby-ast.js';
import { constantText, isFalsy, iterationValues, listValue } from '../ruby-values.js';
import {
  RESOURCE_OPTIONS,
  ROOT_SCOPE,
  VERBS,
  collectionScope,
  makeResource,
  memberScopeOf,
  mergePath,
  nestedScopeOf,
  newScope,
  pathForAction,
  qualifyController,
  splitModule,
} from './rails-route-scope.js';
import type { ActionOptions, ResourceFrame, RouteScope } from './rails-route-scope.js';
import { RouteEmitter } from './rails-route-emitter.js';
import type { Frame } from './rails-route-emitter.js';
import {
  INERT,
  LOOP_METHODS,
  OPAQUE_MACROS,
  PASS_THROUGH,
  REQUEST_GATES,
  describe,
  drawOwner,
  isApplicationOwner,
  opaqueMessage,
  procBody,
  withIndex,
} from './rails-route-dsl.js';
import type { RailsRouteEvaluation, RailsRouteOptions } from './rails-route-dsl.js';

export type { RouteScope } from './rails-route-scope.js';
export { ROOT_SCOPE } from './rails-route-scope.js';
export type { RailsRoute, RailsRouteEvaluation, RailsRouteOptions } from './rails-route-dsl.js';
export { drawOwner, isApplicationOwner } from './rails-route-dsl.js';

/**
 * An interpreter for the Rails routing DSL, on Ruby syntax trees.
 *
 * `config/routes.rb` is Ruby, but in practice it is a small declarative
 * language: nested blocks that add a path prefix or a controller namespace, and
 * leaf calls that declare routes. This walks those calls with the scoping rules
 * of ActionDispatch's Mapper (see rails-route-scope.ts). Anything it cannot
 * evaluate from literals — a computed path, a gem's route macro, a helper
 * method defined in the routes file — is recorded as a gap and never guessed.
 */

export function evaluateRailsRoutes(file: string, contents: string, options: RailsRouteOptions): RailsRouteEvaluation {
  const parsed = options.parsed ?? parseRubySync(file, contents);
  return new RouteInterpreter(options).readFile(parsed);
}

class RouteInterpreter extends RouteEmitter {
  readFile(parsed: ParsedRuby): RailsRouteEvaluation {
    if (parsed.syntaxError !== undefined) this.gaps.push(parsed.syntaxError);
    visitRuby(parsed.statements, (node) => {
      if (node.kind !== 'call') return true;
      const owner = drawOwner(node);
      if (owner === undefined) return true;
      this.readDraw(owner, node, parsed.file);
      return false;
    });
    return { routes: this.routes, gaps: this.gaps };
  }

  private readDraw(owner: string, call: RubyCall, file: string): void {
    const block = this.drawBlock(call, file, []);
    if (block === undefined) return;
    const frame: Frame = {
      file: block.file,
      env: new Map(),
      mapper: { concerns: new Map(), defs: new Map(), drawing: new Set([file]) },
      nesting: block.nesting,
    };
    const engine = this.options.engine;
    if (engine !== undefined) {
      if (owner === engine.name) this.run(block.body, engine.scope, frame);
      return;
    }
    if (isApplicationOwner(owner)) {
      this.run(block.body, ROOT_SCOPE, frame);
      return;
    }
    if (this.options.mountedEngines?.has(owner) === true) return;
    // An engine's own routes file: where the engine is mounted is not known here.
    this.gap(
      'rails-engine-routes-mount-unknown',
      `${owner}.routes.${call.name} declares an engine's routes; their URL depends on where the engine is mounted, so they are listed without that prefix.`,
      file,
      call.line,
    );
    this.run(block.body, { ...ROOT_SCOPE, resolved: false }, frame);
  }

  /**
   * The routes block of a draw call: its own block, or a `proc` / lambda passed
   * as `&CONSTANT`, read where the constant is declared. Undefined (with a gap)
   * when the passed value cannot be followed.
   */
  private drawBlock(
    call: RubyCall,
    file: string,
    nesting: readonly string[],
  ): { readonly body: readonly RubyNode[]; readonly file: string; readonly nesting: readonly string[] } | undefined {
    if (call.block !== undefined) return { body: call.block.body, file, nesting };
    const name = constantText(call.blockArgument);
    const found = name === undefined ? undefined : this.options.routeBlock?.(name, nesting);
    const body = found === undefined ? undefined : procBody(found.value);
    if (found === undefined || body === undefined) {
      this.gap(
        'rails-routes-block-not-followed',
        `\`${call.text.slice(0, 80)}\` passes its routes as a value that is not a proc this reader can find, so they are not documented.`,
        file,
        call.line,
      );
      return undefined;
    }
    return { body, file: found.file, nesting: found.nesting };
  }

  private run(statements: readonly RubyNode[], scope: RouteScope, frame: Frame): void {
    let current = frame;
    for (const statement of statements) current = this.evaluate(statement, scope, current);
  }

  /** Evaluate one statement; returns the frame for the next one (an assignment binds a name). */
  private evaluate(node: RubyNode, scope: RouteScope, frame: Frame): Frame {
    switch (node.kind) {
      case 'call':
        this.call(node, scope, frame);
        return frame;
      case 'ident':
        this.bareName(node.name, node.line, scope, frame);
        return frame;
      case 'branch':
        this.conditional(node.keyword, node.text, node.branches, node.line, scope, frame);
        return frame;
      case 'for':
        this.loop(node.text, node.line, node.iterable, 'each', [node.variable], node.body, scope, frame);
        return frame;
      case 'def':
        if (!node.singleton) {
          frame.mapper.defs.set(node.name, { empty: node.body.length === 0, line: node.line, file: frame.file });
        }
        return frame;
      case 'assign': {
        if (!/^[a-z_]\w*$/.test(node.target)) return frame;
        const env = new Map(frame.env);
        env.set(node.target, node.value);
        return { ...frame, env };
      }
      case 'other':
        if (node.type === 'begin') this.run(node.children, scope, frame);
        return frame;
      default:
        return frame;
    }
  }

  /**
   * `if Rails.env.development?` and friends: the routes inside are declared, so
   * they are read, but whether they exist at runtime is conditional.
   */
  private conditional(
    keyword: string,
    text: string,
    branches: readonly (readonly RubyNode[])[],
    line: number,
    scope: RouteScope,
    frame: Frame,
  ): void {
    const before = this.routes.length;
    const gapsBefore = this.gaps.length;
    for (const branch of branches) this.run(branch, scope, frame);
    if (this.routes.length === before) return;
    this.gaps.splice(gapsBefore, 0, {
      extractor: 'endpoints',
      kind: 'rails-conditional-routes',
      message: `Routes inside \`${text.slice(0, 60)}\` are registered only when the ${keyword === 'case' ? 'case matches' : 'condition holds'}.`,
      source: { file: frame.file, line },
    });
  }

  /** A bare name at statement level is a method call without arguments. */
  private bareName(name: string, line: number, scope: RouteScope, frame: Frame): void {
    if (frame.env.has(name) || INERT.has(name)) return;
    this.call({ kind: 'call', line, name, args: [], pairs: [], splat: false, text: name }, scope, frame);
  }

  private call(call: RubyCall, scope: RouteScope, frame: Frame): void {
    if (call.receiver !== undefined) {
      this.receiverCall(call, scope, frame);
      return;
    }
    const name = call.name;

    // A method defined in the routes file replaces the DSL method of that name.
    const defined = frame.mapper.defs.get(name);
    if (defined !== undefined) {
      if (!defined.empty) {
        this.gap(
          'rails-routes-helper-method-not-followed',
          `\`${call.text.slice(0, 60)}\` calls \`${name}\`, a method defined in the routes file (${defined.file}:${defined.line}); the routes it declares are not documented.`,
          frame.file,
          call.line,
        );
      }
      return;
    }

    // Everything a constraint covers is tried only when the request matches it.
    if (REQUEST_GATES.has(name) || option(call, 'constraints') !== undefined) scope = { ...scope, constrained: true };

    switch (name) {
      case 'draw':
        return this.draw(call, scope, frame);
      case 'namespace':
        return this.namespace(call, scope, frame);
      case 'scope':
        return this.scope(call, scope, frame);
      case 'controller':
        return this.controllerBlock(call, scope, frame);
      case 'authenticate': {
        // Devise: everything inside requires that scope to be signed in.
        const first = call.args[0];
        const written = first === undefined ? '' : first.kind === 'sym' ? ` :${first.value}` : ` ${this.str(first, frame) ?? ''}`;
        return this.block(call, { ...scope, guards: [...scope.guards, `authenticate${written.trimEnd()}`] }, frame);
      }
      case 'constraints':
      case 'authenticated':
      case 'unauthenticated':
        return this.block(call, scope, frame);
      case 'with_options':
        return this.withOptions(call, scope, frame);
      case 'instance_exec':
      case 'instance_eval': {
        // `instance_exec(&ARTICLES)`: a routes proc run in place.
        if (call.args.length > 0) break;
        const block = this.drawBlock(call, frame.file, frame.nesting);
        if (block !== undefined) this.run(block.body, scope, { ...frame, file: block.file, nesting: block.nesting });
        return;
      }
      case 'shallow':
        return this.block(call, { ...scope, shallow: true }, frame);
      case 'concern':
        return this.defineConcern(call, frame);
      case 'concerns':
        return this.applyConcerns(call.args, scope, frame, call.line);
      case 'member':
      case 'collection':
      case 'new':
      case 'nested':
        return this.resourceMethodScope(name, call, scope, frame);
      case 'resources':
      case 'resource':
        return this.resources(call, scope, frame);
      case 'root':
        return this.root(call, scope, frame);
      case 'match':
        return this.match(call, scope, frame);
      case 'mount':
        return this.mount(call, scope, frame);
      default:
        break;
    }
    if (VERBS[name] !== undefined) return this.match(call, scope, frame, VERBS[name]);
    if (PASS_THROUGH.has(name)) return this.block(call, scope, frame);
    if (INERT.has(name)) return;

    const opaque = OPAQUE_MACROS[name];
    if (opaque !== undefined) {
      this.gap(opaque, opaqueMessage(name, call.text), frame.file, call.line);
      return;
    }
    this.unknown(call, name, scope, frame);
  }

  private unknown(call: RubyCall, name: string, scope: RouteScope, frame: Frame): void {
    if (call.block !== undefined) {
      this.gap(
        'rails-route-block-not-understood',
        `The block \`${call.text.slice(0, 60)}\` is not a routing construct this reader knows; the routes inside it are read as if it were not there.`,
        frame.file,
        call.line,
      );
      this.run(call.block.body, scope, frame);
      return;
    }
    this.gap(
      'rails-route-call-not-understood',
      `\`${call.text.slice(0, 60)}\` calls \`${name}\`, which is not a routing method this reader knows; any routes it declares are not documented.`,
      frame.file,
      call.line,
    );
  }

  private receiverCall(call: RubyCall, scope: RouteScope, frame: Frame): void {
    const owner = drawOwner(call);
    if (owner !== undefined) {
      if (isApplicationOwner(owner) || this.options.engine?.name === owner) {
        const block = this.drawBlock(call, frame.file, frame.nesting);
        if (block !== undefined) this.run(block.body, scope, { ...frame, file: block.file, nesting: block.nesting });
      } else this.readDraw(owner, call, frame.file);
      return;
    }
    if (LOOP_METHODS.has(call.name) && call.block !== undefined) {
      this.loop(call.text, call.line, call.receiver as RubyNode, call.name, call.block.params, call.block.body, scope, frame);
      return;
    }
    const name = dottedName(call.receiver);
    const full = name === undefined ? call.name : `${name}.${call.name}`;
    const opaque = OPAQUE_MACROS[full];
    if (opaque !== undefined) {
      this.gap(opaque, opaqueMessage(full, call.text), frame.file, call.line);
      return;
    }
    // A query with no block (`Rails.env.test?`) declares nothing.
    if (call.block === undefined && call.args.length === 0 && call.pairs.length === 0) return;
    this.unknown(call, full, scope, frame);
  }

  private block(call: RubyCall, scope: RouteScope, frame: Frame): void {
    if (call.block !== undefined) this.run(call.block.body, scope, frame);
  }

  /**
   * `%w[a b].each do |name| get name, ... end`: the routes are declared once per
   * element. With a literal list (or hash) the loop is unrolled; with anything
   * else the routes exist only at runtime, and that is said rather than left as
   * a hole.
   */
  private loop(
    text: string,
    line: number,
    iterable: RubyNode,
    method: string,
    params: readonly (string | readonly string[])[],
    body: readonly RubyNode[],
    scope: RouteScope,
    frame: Frame,
  ): void {
    const values =
      method === 'each' || method === 'each_pair'
        ? iterationValues(iterable, this.values(frame))
        : method === 'each_with_index' && params.length === 2 && params.every((param) => typeof param === 'string')
          ? withIndex(iterationValues(iterable, this.values(frame)), line)
          : undefined;
    const bindable = params.length > 0 && params.every((param) => typeof param !== 'string' || !param.startsWith('?'));
    if (values === undefined || !bindable) {
      this.gap(
        'rails-dynamic-routes-not-extracted',
        `Routes declared inside \`${text.slice(0, 80)}\` are generated at runtime from a value that is not a literal list, so they are not documented.`,
        frame.file,
        line,
      );
      return;
    }
    for (const value of values) {
      const env = new Map(frame.env);
      const bind = (names: readonly string[], from: readonly RubyNode[]): void => {
        names.forEach((name, index) => {
          const bound = from[index];
          if (bound !== undefined) env.set(name, bound);
        });
      };
      if (params.length === 1) {
        const only = params[0] as string | readonly string[];
        if (typeof only === 'string') env.set(only, value[0] as RubyNode);
        else bind(only, value.slice(1));
      } else {
        bind(params.map((param) => (typeof param === 'string' ? param : '')), value.slice(1));
      }
      this.run(body, scope, { ...frame, env });
    }
  }

  private draw(call: RubyCall, scope: RouteScope, frame: Frame): void {
    const name = this.str(call.args[0], frame);
    const loaded = name === undefined ? undefined : this.options.readDrawn?.(name);
    if (name === undefined || loaded === undefined || frame.mapper.drawing.has(loaded.file)) {
      this.gap(
        'rails-drawn-routes-unresolved',
        `draw(${call.args[0] === undefined ? '' : call.text.replace(/^draw\s*\(?/, '').replace(/\)?\s*$/, '')}) could not be followed to a file under config/routes, so its routes are not documented.`,
        frame.file,
        call.line,
      );
      return;
    }
    const parsed = parseRubySync(loaded.file, loaded.contents);
    if (parsed.syntaxError !== undefined) this.gaps.push(parsed.syntaxError);
    frame.mapper.drawing.add(loaded.file);
    this.run(parsed.statements, scope, { ...frame, file: loaded.file, env: new Map() });
    frame.mapper.drawing.delete(loaded.file);
  }

  private unresolvedScope(call: RubyCall, scope: RouteScope, frame: Frame): void {
    this.gap(
      'rails-scope-prefix-unresolved',
      `\`${call.text.slice(0, 80)}\` takes a prefix or namespace that is not a literal, so the routes inside it are listed without it.`,
      frame.file,
      call.line,
    );
    this.block(call, { ...scope, resolved: false }, frame);
  }

  /** Inside a resource, a nested scope first moves under the resource's nested path. */
  private underResource(scope: RouteScope): RouteScope {
    if (scope.resource !== undefined && (scope.level === 'resources' || scope.level === 'resource')) {
      return nestedScopeOf(scope, scope.resource);
    }
    return scope;
  }

  private namespace(call: RubyCall, scope: RouteScope, frame: Frame): void {
    const namespace = this.str(call.args[0], frame);
    if (namespace === undefined) return this.unresolvedScope(call, scope, frame);
    const base = this.underResource(scope);
    const pathOption = option(call, 'path');
    const segment = pathOption === undefined ? namespace : this.str(pathOption, frame);
    const moduleOption = option(call, 'module');
    const module = moduleOption === undefined ? namespace : this.str(moduleOption, frame);
    if (segment === undefined || (module === undefined && !isFalsy(moduleOption))) return this.unresolvedScope(call, scope, frame);
    const inner: RouteScope = {
      ...plain(base),
      path: mergePath(base.path, segment),
      shallowPath: mergePath(base.shallowPath, segment),
      modules: module === undefined ? base.modules : [...base.modules, ...splitModule(module)],
    };
    this.block(call, this.scopeOptions(call, inner, frame, ['path', 'module', 'as', 'shallow_path', 'shallow_prefix']), frame);
  }

  private scope(call: RubyCall, scope: RouteScope, frame: Frame): void {
    const positional = call.args.length > 0 ? call.args.map((arg) => this.str(arg, frame)) : undefined;
    const pathOption = option(call, 'path');
    // `scope path: nil` adds no segment (Discourse uses it to scope constraints alone).
    const noPath = pathOption === undefined || (pathOption.kind === 'lit' && pathOption.type === 'nil');
    const segment = positional !== undefined ? (positional.includes(undefined) ? undefined : positional.join('/')) : noPath ? '' : this.str(pathOption, frame);
    if (segment === undefined) return this.unresolvedScope(call, scope, frame);
    const nested = scope.level === 'nested';
    const hasPath = positional !== undefined || !noPath;
    const inner: RouteScope = {
      ...scope,
      path: mergePath(scope.path, segment),
      ...(hasPath && !nested ? { shallowPath: mergePath(scope.shallowPath, segment) } : {}),
    };
    const applied = this.scopeOptions(call, inner, frame, ['path']);
    if (applied.resolved === false && scope.resolved) return this.unresolvedScope(call, scope, frame);
    this.block(call, applied, frame);
  }

  /** The options `scope` accepts: `module:`, `controller:`, `action:`, `only:`/`except:`, `shallow_path:`, `constraints:`. */
  private scopeOptions(call: { readonly pairs: readonly RubyPair[] }, scope: RouteScope, frame: Frame, skip: readonly string[]): RouteScope {
    let result = scope;
    const read = (key: string): string | undefined | null => {
      if (skip.includes(key)) return undefined;
      const written = option(call, key);
      if (written === undefined) return undefined;
      return this.str(written, frame) ?? null;
    };
    const module = read('module');
    const controller = read('controller');
    const action = read('action');
    const shallowPath = read('shallow_path');
    if (module === null || controller === null || action === null || shallowPath === null) return { ...scope, resolved: false };
    if (module !== undefined) result = { ...result, modules: [...result.modules, ...splitModule(module)] };
    if (controller !== undefined) result = { ...result, controller };
    if (action !== undefined) result = { ...result, action };
    if (shallowPath !== undefined) result = { ...result, shallowPath: mergePath(result.shallowPath, shallowPath) };
    if (option(call, 'shallow') !== undefined && !isFalsy(option(call, 'shallow'))) result = { ...result, shallow: true };
    if (option(call, 'constraints') !== undefined) result = { ...result, constrained: true };
    const actions = this.actionOptions(call, frame);
    if (actions !== undefined) result = { ...result, actionOptions: actions };
    return result;
  }

  private actionOptions(call: { readonly pairs: readonly RubyPair[] }, frame: Frame): ActionOptions | undefined {
    const onlyNode = option(call, 'only');
    const exceptNode = option(call, 'except');
    if (onlyNode === undefined && exceptNode === undefined) return undefined;
    const only = onlyNode === undefined ? undefined : listValue(onlyNode, this.values(frame));
    const except = exceptNode === undefined ? undefined : listValue(exceptNode, this.values(frame));
    const computed = (onlyNode !== undefined && only === undefined) || (exceptNode !== undefined && except === undefined);
    return { ...(only === undefined ? {} : { only }), ...(except === undefined ? {} : { except }), ...(computed ? { computed } : {}) };
  }

  private controllerBlock(call: RubyCall, scope: RouteScope, frame: Frame): void {
    if (call.block === undefined) return this.unknown(call, 'controller', scope, frame);
    const controller = this.str(call.args[0], frame);
    if (controller === undefined) return this.unresolvedScope(call, scope, frame);
    this.block(call, this.scopeOptions(call, { ...scope, controller }, frame, ['controller']), frame);
  }

  /**
   * `with_options only: [:index] do |o| o.resources :x end`: the options are
   * added to each call made through the block variable (or, with no variable, to
   * each call directly inside the block). An option the call states itself wins.
   */
  private withOptions(call: RubyCall, scope: RouteScope, frame: Frame): void {
    if (call.block === undefined) return;
    this.run(withOptionsBody(call), scope, frame);
  }

  private defineConcern(call: RubyCall, frame: Frame): void {
    const name = this.str(call.args[0], frame);
    if (name === undefined) return;
    frame.mapper.concerns.set(name, call.block === undefined ? 'opaque' : { body: call.block.body, file: frame.file });
  }

  private applyConcerns(written: readonly RubyNode[], scope: RouteScope, frame: Frame, line: number): void {
    for (const node of written) {
      const names = listValue(node, this.values(frame));
      if (names === undefined) {
        this.gap('rails-concern-unresolved', `concerns: ${describe(node)} is not a literal list.`, frame.file, line);
        continue;
      }
      for (const name of names) {
        const concern = frame.mapper.concerns.get(name);
        if (concern === undefined || concern === 'opaque') {
          this.gap(
            'rails-concern-unresolved',
            concern === 'opaque'
              ? `The routing concern '${name}' is defined by an object, not a block, so its routes are not documented.`
              : `The routing concern '${name}' is not defined above its use in this file, so its routes are not documented.`,
            frame.file,
            line,
          );
          continue;
        }
        this.run(concern.body, scope, { ...frame, file: concern.file });
      }
    }
  }

  private resourceMethodScope(name: string, call: RubyCall, scope: RouteScope, frame: Frame): void {
    const resource = scope.resource;
    if (resource === undefined || call.block === undefined) return;
    const inner =
      name === 'member'
        ? memberScopeOf(scope, resource)
        : name === 'collection'
          ? collectionScope(scope, resource)
          : name === 'new'
            ? newScope(scope, resource)
            : nestedScopeOf(scope, resource);
    this.run(call.block.body, inner, frame);
  }

  private resources(call: RubyCall, scope: RouteScope, frame: Frame): void {
    const singleton = call.name === 'resource';
    for (const written of call.args) this.resource(singleton, written, call, scope, frame);
  }

  private resource(singleton: boolean, written: RubyNode, call: RubyCall, scope: RouteScope, frame: Frame): void {
    const kind = singleton ? 'resource' : 'resources';
    const name = this.str(written, frame);
    const literal = (key: string): string | undefined | null => {
      const value = option(call, key);
      return value === undefined ? undefined : (this.str(value, frame) ?? null);
    };
    const path = literal('path');
    const controller = literal('controller');
    const param = literal('param');
    if (name === undefined || path === null || controller === null || param === null) {
      this.gap(
        'rails-resource-unresolved',
        `\`${kind} ${describe(written)}\` has a name or option that is not a literal, so its routes are not documented.`,
        frame.file,
        call.line,
      );
      return;
    }

    // `shallow: true` is a `shallow` block around the resource; inside a resource, it nests.
    let outer = scope;
    const shallowOption = option(call, 'shallow');
    if (shallowOption !== undefined && !isFalsy(shallowOption)) outer = { ...outer, shallow: true };
    outer = this.underResource(outer);
    // Options a resource does not keep for itself (module:, constraints:, ...) are a scope around it.
    const scopePairs = call.pairs.filter((pair) => pair.symbolKey !== undefined && !RESOURCE_OPTIONS.has(pair.symbolKey));
    if (scopePairs.length > 0) outer = this.scopeOptions({ pairs: scopePairs }, outer, frame, []);

    const own = this.actionOptions(call, frame);
    const resource = makeResource({
      name,
      singleton,
      ...(path === undefined ? {} : { path }),
      ...(controller === undefined ? {} : { controller }),
      ...(param === undefined ? {} : { param }),
      shallow: outer.shallow,
      apiOnly: this.options.apiOnly,
      options: own ?? outer.actionOptions ?? {},
    });
    const { actionOptions: _scopeActions, ...withoutActions } = outer;
    const inner: RouteScope = {
      ...withoutActions,
      level: singleton ? 'resource' : 'resources',
      resource,
      controller: resource.controller,
      shallowDepth: outer.shallowDepth + (resource.shallow ? 1 : 0),
    };

    if (call.block !== undefined) this.run(call.block.body, inner, frame);
    const concerns = option(call, 'concerns');
    if (concerns !== undefined) this.applyConcerns([concerns], inner, frame, call.line);
    this.standardRoutes(resource, inner, frame, call);
  }

  private standardRoutes(resource: ResourceFrame, scope: RouteScope, frame: Frame, call: RubyCall): void {
    if (resource.actions === undefined) {
      this.gap(
        'rails-resource-actions-unresolved',
        `\`${resource.singleton ? 'resource' : 'resources'} :${resource.name}\` limits its actions with a value that is not a literal list, so its standard routes are not documented.`,
        frame.file,
        call.line,
      );
      return;
    }
    const has = (action: string): boolean => (resource.actions ?? []).includes(action);
    const add = (target: RouteScope, verb: string, action: string): void => {
      if (!this.verbAvailable(verb, frame, call.line)) return;
      const method = VERBS[verb] as HttpMethod;
      this.emit(target, frame.file, call.line, method, pathForAction(target, action, undefined), qualifyController(target, resource.controller), action);
    };
    if (!resource.singleton) {
      const collection = collectionScope(scope, resource);
      if (has('index')) add(collection, 'get', 'index');
      if (has('create')) add(collection, 'post', 'create');
    } else if (has('create')) {
      add(memberScopeOf(scope, resource), 'post', 'create');
    }
    if (has('new')) add(newScope(scope, resource), 'get', 'new');
    const member = memberScopeOf(scope, resource);
    if (has('edit')) add(member, 'get', 'edit');
    if (has('show')) add(member, 'get', 'show');
    if (has('update')) {
      add(member, 'patch', 'update');
      add(member, 'put', 'update');
    }
    if (has('destroy')) add(member, 'delete', 'destroy');
  }

  /** A verb a method in the routes file redefines: empty means no route, anything else is not followed. */
}

/** A scope that is no longer directly inside a resource block. */
function plain(scope: RouteScope): RouteScope {
  const { resource: _resource, level: _level, actionOptions: _actions, ...rest } = scope;
  return rest;
}
