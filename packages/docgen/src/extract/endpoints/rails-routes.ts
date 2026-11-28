import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { pluralize, singularize } from '../inflect.js';
import {
  closesRubyBlock,
  opensRubyBlock,
  parseRubyArgs,
  readRubySource,
  rubyLiteral,
  rubyLiteralList,
  rubyStatements,
} from '../ruby-source.js';
import type { RubyCallArgs, RubyStatement } from '../ruby-source.js';
import { joinPath } from './paths.js';

/**
 * An interpreter for the Rails routing DSL.
 *
 * `config/routes.rb` is Ruby, but in practice it is a small declarative
 * language: nested blocks that add a path prefix or a controller namespace, and
 * leaf calls that declare routes. This walks those statements with the same
 * scoping rules Rails applies. Anything it cannot evaluate from literals — a
 * computed path, a mounted engine, a gem's route macro — is recorded as a gap
 * and never guessed.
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
}

interface ResourceScope {
  readonly member: string;
  readonly collection: string;
  /** Where nested resources and bare verbs hang. */
  readonly nested: string;
  readonly controller: string;
}

interface Scope {
  readonly path: string;
  readonly modules: readonly string[];
  readonly controller?: string;
  /** Set only directly inside a `resources` / `resource` block. */
  readonly resource?: ResourceScope;
  readonly on?: 'member' | 'collection' | 'new';
  readonly resolved: boolean;
  readonly guards: readonly string[];
  /** Inside a `constraints` block or under a `constraints:` option. */
  readonly constrained?: boolean;
}

const VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  options: 'OPTIONS',
  head: 'HEAD',
});

/** Blocks that change nothing about the path or the controller of what they contain. */
const PASS_THROUGH: ReadonlySet<string> = new Set([
  'constraints',
  'defaults',
  'with_options',
  'devise_scope',
  'authenticated',
  'unauthenticated',
  'as',
]);

/** Macros that register routes this reader cannot see. */
const OPAQUE_MACROS: Readonly<Record<string, string>> = Object.freeze({
  devise_for: 'rails-devise-routes-not-extracted',
  mount: 'rails-mounted-engine-not-extracted',
  use_doorkeeper: 'rails-route-macro-not-extracted',
  use_doorkeeper_openid_connect: 'rails-route-macro-not-extracted',
  mount_devise_token_auth_for: 'rails-route-macro-not-extracted',
  'ActiveAdmin.routes': 'rails-route-macro-not-extracted',
  health_check_routes: 'rails-route-macro-not-extracted',
  mount_graphql_devise_for: 'rails-route-macro-not-extracted',
});

const RESOURCES_ACTIONS = ['index', 'create', 'new', 'edit', 'show', 'update', 'destroy'] as const;
const RESOURCE_ACTIONS = ['create', 'new', 'edit', 'show', 'update', 'destroy'] as const;

export function evaluateRailsRoutes(
  file: string,
  contents: string,
  options: RailsRouteOptions,
): RailsRouteEvaluation {
  const routes: RailsRoute[] = [];
  const gaps: Gap[] = [];
  const concerns = new Map<string, { statements: readonly RubyStatement[]; file: string }>();
  const drawing = new Set<string>([file]);

  const gap = (kind: string, message: string, sourceFile: string, line: number): void => {
    gaps.push({ extractor: 'endpoints', kind, message, source: { file: sourceFile, line } });
  };

  const emit = (
    scope: Scope,
    sourceFile: string,
    line: number,
    method: HttpMethod,
    routePath: string,
    controller: string | undefined,
    action: string | undefined,
  ): void => {
    routes.push({
      method,
      path: joinPath('', routePath),
      ...(controller === undefined ? {} : { controller }),
      ...(action === undefined ? {} : { action }),
      file: sourceFile,
      line,
      resolved: scope.resolved,
      routeGuards: scope.guards,
      ...(scope.constrained === true ? { constrained: true } : {}),
    });
  };

  /** Controller path for a name given inside `scope`: the namespace applies unless it starts with `/`. */
  const qualify = (scope: Scope, controller: string): string =>
    controller.startsWith('/') ? controller.slice(1) : [...scope.modules, controller].join('/');

  const run = (statements: readonly RubyStatement[], scope: Scope, sourceFile: string): void => {
    let index = 0;
    while (index < statements.length) {
      const statement = statements[index] as RubyStatement;
      let body: readonly RubyStatement[] = [];
      let next = index + 1;

      if (opensRubyBlock(statement.masked)) {
        const end = matchingEnd(statements, index);
        body = statements.slice(index + 1, end);
        next = end + 1;
      } else if (closesRubyBlock(statement.masked)) {
        index += 1;
        continue;
      }

      evaluate(statement, body, scope, sourceFile);
      index = next;
    }
  };

  const evaluate = (
    statement: RubyStatement,
    body: readonly RubyStatement[],
    scope: Scope,
    sourceFile: string,
  ): void => {
    const loop = readLoop(statement);
    if (loop !== undefined) {
      expandLoop(loop, statement, body, scope, sourceFile);
      return;
    }

    const call = parseCall(statement);
    if (call === undefined) {
      // `if Rails.env.development?` and friends: the routes inside are declared,
      // so they are read, but whether they exist at runtime is conditional.
      if (body.length > 0 && /^(?:if|unless|case)\b/.test(statement.masked)) {
        gap(
          'rails-conditional-routes',
          `Routes inside \`${statement.code.slice(0, 60)}\` are registered only when the condition holds.`,
          sourceFile,
          statement.line,
        );
        run(body, scope, sourceFile);
      }
      return;
    }
    const { name, args } = call;
    const line = statement.line;
    // Everything a constraint covers is tried only when the request matches it.
    if (name === 'constraints' || args.options.has('constraints')) scope = { ...scope, constrained: true };

    if (/\.routes\.draw$/.test(name)) {
      // An engine's own routes file: where the engine is mounted is not known here.
      const isApplication = /^Rails\.application\.routes\.draw$/.test(name);
      if (!isApplication) {
        gap(
          'rails-engine-routes-mount-unknown',
          `${name} declares an engine's routes; their URL depends on where the engine is mounted, so they are listed without that prefix.`,
          sourceFile,
          line,
        );
      }
      run(body, { ...scope, resolved: scope.resolved && isApplication }, sourceFile);
      return;
    }

    if (name === 'draw') {
      const drawn = rubyLiteral(args.positional[0] ?? '');
      const loaded = drawn === undefined ? undefined : options.readDrawn?.(drawn);
      if (drawn === undefined || loaded === undefined || drawing.has(loaded.file)) {
        gap(
          'rails-drawn-routes-unresolved',
          `draw(${args.positional[0] ?? ''}) could not be followed to a file under config/routes, so its routes are not documented.`,
          sourceFile,
          line,
        );
        return;
      }
      drawing.add(loaded.file);
      run(rubyStatements(readRubySource(loaded.contents)), scope, loaded.file);
      drawing.delete(loaded.file);
      return;
    }

    if (name === 'namespace') {
      const namespace = rubyLiteral(args.positional[0] ?? '');
      if (namespace === undefined) return unresolvedScope(statement, body, scope, sourceFile);
      const pathOption = args.options.get('path');
      const moduleOption = args.options.get('module');
      const segment = pathOption === undefined ? namespace : rubyLiteral(pathOption);
      const module = moduleOption === undefined ? namespace : rubyLiteral(moduleOption);
      if (segment === undefined || module === undefined) return unresolvedScope(statement, body, scope, sourceFile);
      run(body, plain(scope, joinPath(basePath(scope), segment), [...scope.modules, ...splitModule(module)]), sourceFile);
      return;
    }

    if (name === 'scope') {
      const positional = args.positional[0];
      const pathOption = args.options.get('path');
      const written = positional ?? pathOption;
      const segment = written === undefined ? '' : rubyLiteral(written);
      const moduleOption = args.options.get('module');
      const module = moduleOption === undefined ? '' : rubyLiteral(moduleOption);
      const controllerOption = args.options.get('controller');
      const controller = controllerOption === undefined ? undefined : rubyLiteral(controllerOption);
      if (segment === undefined || module === undefined || (controllerOption !== undefined && controller === undefined)) {
        return unresolvedScope(statement, body, scope, sourceFile);
      }
      const inner = plain(scope, joinPath(basePath(scope), segment), [...scope.modules, ...splitModule(module)]);
      run(body, controller === undefined ? inner : { ...inner, controller }, sourceFile);
      return;
    }

    if (name === 'controller' && body.length > 0) {
      const controller = rubyLiteral(args.positional[0] ?? '');
      if (controller === undefined) return unresolvedScope(statement, body, scope, sourceFile);
      run(body, { ...scope, controller }, sourceFile);
      return;
    }

    if (name === 'authenticate') {
      // Devise: everything inside requires that scope to be signed in.
      const guard = `authenticate${args.positional[0] === undefined ? '' : ` ${args.positional[0]}`}`;
      run(body, { ...scope, guards: [...scope.guards, guard] }, sourceFile);
      return;
    }

    if (name === 'with_options') {
      run(applyWithOptions(statement, args, body), scope, sourceFile);
      return;
    }

    if (PASS_THROUGH.has(name)) {
      run(body, scope, sourceFile);
      return;
    }

    // URL-helper definitions; their blocks declare no routes.
    if (name === 'direct' || name === 'resolve') return;

    if (name === 'concern') {
      const concern = rubyLiteral(args.positional[0] ?? '');
      if (concern !== undefined) concerns.set(concern, { statements: body, file: sourceFile });
      return;
    }

    if (name === 'concerns') {
      applyConcerns(args.positional.join(', '), scope, sourceFile, line);
      return;
    }

    if (name === 'member' || name === 'collection' || name === 'new') {
      if (scope.resource === undefined) return;
      run(body, { ...scope, on: name }, sourceFile);
      return;
    }

    if (name === 'resources' || name === 'resource') {
      declareResources(name === 'resources', args, body, scope, sourceFile, line);
      return;
    }

    if (name === 'root') {
      const target = args.options.get('to') ?? args.positional[0];
      const parsed = target === undefined ? undefined : parseTarget(rubyLiteral(target));
      emit(
        scope,
        sourceFile,
        line,
        'GET',
        basePath(scope),
        parsed?.controller === undefined ? undefined : qualify(scope, parsed.controller),
        parsed?.action,
      );
      return;
    }

    if (name === 'match' || VERBS[name] !== undefined) {
      declareVerb(name, args, scope, sourceFile, line);
      return;
    }

    const opaque = OPAQUE_MACROS[name];
    if (opaque !== undefined) {
      gap(opaque, opaqueMessage(name, statement.code), sourceFile, line);
      return;
    }

    if (body.length > 0) {
      gap(
        'rails-route-block-not-understood',
        `The block \`${statement.code.slice(0, 60)}\` is not a routing construct this reader knows; the routes inside it are read as if it were not there.`,
        sourceFile,
        line,
      );
      run(body, scope, sourceFile);
    }
  };

  /**
   * `%w[a b].each do |name| get name, ... end`: the routes are declared once per
   * element. With a literal list the loop is unrolled; with anything else the
   * routes exist only at runtime, and that is said rather than left as a hole.
   */
  const expandLoop = (
    loop: RubyLoop,
    statement: RubyStatement,
    body: readonly RubyStatement[],
    scope: Scope,
    sourceFile: string,
  ): void => {
    const statements =
      loop.inline === undefined
        ? body
        : rubyStatements(readRubySource(loop.inline)).map((inner) => ({ ...inner, line: statement.line }));
    const values = loop.unrollable ? literalElements(loop.receiver) : undefined;
    const usable = values?.every((value) => !/['\\]/.test(value)) ?? false;

    if (values === undefined || loop.variable === undefined || !usable) {
      gap(
        'rails-dynamic-routes-not-extracted',
        `Routes declared inside \`${statement.code.slice(0, 80)}\` are generated at runtime from a value that is not a literal list, so they are not documented.`,
        sourceFile,
        statement.line,
      );
      return;
    }
    for (const value of values) {
      run(
        statements.map((inner) => substituteVariable(inner, loop.variable as string, value)),
        scope,
        sourceFile,
      );
    }
  };

  const unresolvedScope = (
    statement: RubyStatement,
    body: readonly RubyStatement[],
    scope: Scope,
    sourceFile: string,
  ): void => {
    gap(
      'rails-scope-prefix-unresolved',
      `\`${statement.code.slice(0, 80)}\` takes a prefix or namespace that is not a literal, so the routes inside it are listed without it.`,
      sourceFile,
      statement.line,
    );
    run(body, { ...plain(scope, basePath(scope), scope.modules), resolved: false }, sourceFile);
  };

  const applyConcerns = (written: string, scope: Scope, sourceFile: string, line: number): void => {
    const names = rubyLiteralList(written.includes(',') && !written.trim().startsWith('[') ? `[${written}]` : written);
    for (const concernName of names ?? []) {
      const concern = concerns.get(concernName);
      if (concern === undefined) {
        gap(
          'rails-concern-unresolved',
          `The routing concern '${concernName}' is not defined above its use in this file, so its routes are not documented.`,
          sourceFile,
          line,
        );
        continue;
      }
      run(concern.statements, scope, concern.file);
    }
    if (names === undefined) {
      gap('rails-concern-unresolved', `concerns: ${written} is not a literal list.`, sourceFile, line);
    }
  };

  const declareResources = (
    plural: boolean,
    args: RubyCallArgs,
    body: readonly RubyStatement[],
    scope: Scope,
    sourceFile: string,
    line: number,
  ): void => {
    const option = (key: string): string | undefined => args.options.get(key);
    const literalOption = (key: string): string | undefined | null => {
      const written = option(key);
      if (written === undefined) return undefined;
      return rubyLiteral(written) ?? null;
    };

    const pathOption = literalOption('path');
    const controllerOption = literalOption('controller');
    const paramOption = literalOption('param');
    const moduleOption = literalOption('module');
    const only = option('only') === undefined ? undefined : rubyLiteralList(option('only') as string);
    const except = option('except') === undefined ? undefined : rubyLiteralList(option('except') as string);
    const computedFilter =
      (option('only') !== undefined && only === undefined) || (option('except') !== undefined && except === undefined);
    const shallow = option('shallow') !== undefined && option('shallow') !== 'false';

    for (const written of args.positional) {
      const name = rubyLiteral(written);
      if (name === undefined || pathOption === null || controllerOption === null || paramOption === null || moduleOption === null) {
        gap(
          'rails-resource-unresolved',
          `\`${plural ? 'resources' : 'resource'} ${written}\` has a name or option that is not a literal, so its routes are not documented.`,
          sourceFile,
          line,
        );
        continue;
      }

      const modules = moduleOption === undefined ? scope.modules : [...scope.modules, ...splitModule(moduleOption)];
      // A singular resource still routes to a plural controller.
      const controller = [...modules, controllerOption ?? (plural ? name : pluralize(name))].join('/');
      const param = paramOption ?? 'id';
      const collection = joinPath(basePath(scope), pathOption ?? name);
      const member = plural ? joinPath(collection, `:${param}`) : collection;
      const nested = plural ? joinPath(collection, `:${singularize(name)}_${param}`) : collection;
      const inner: Scope = {
        path: nested,
        modules,
        resource: { member, collection, nested, controller },
        resolved: scope.resolved && !shallow,
        guards: scope.guards,
      };

      if (computedFilter) {
        gap(
          'rails-resource-actions-unresolved',
          `\`${plural ? 'resources' : 'resource'} :${name}\` limits its actions with a value that is not a literal list, so its standard routes are not documented.`,
          sourceFile,
          line,
        );
      } else {
        const actions = (plural ? RESOURCES_ACTIONS : RESOURCE_ACTIONS).filter((action) => {
          if (options.apiOnly && (action === 'new' || action === 'edit')) return false;
          if (only !== undefined) return only.includes(action);
          return except === undefined || !except.includes(action);
        });
        for (const action of actions) {
          for (const [method, routePath] of standardRoutes(action, collection, member)) {
            emit(scope, sourceFile, line, method, routePath, controller, action);
          }
        }
      }

      if (shallow) {
        gap(
          'rails-shallow-routes-not-expanded',
          `\`resources :${name}\` is declared shallow; the shortened paths of its nested resources are not computed, so they are listed with the full nesting.`,
          sourceFile,
          line,
        );
      }

      const concernOption = option('concerns');
      if (concernOption !== undefined) applyConcerns(concernOption, inner, sourceFile, line);
      run(body, inner, sourceFile);
    }
  };

  const declareVerb = (name: string, args: RubyCallArgs, scope: Scope, sourceFile: string, line: number): void => {
    let methods: readonly HttpMethod[];
    if (name === 'match') {
      const via = args.options.get('via');
      const listed = via === undefined ? undefined : rubyLiteralList(via);
      if (listed === undefined) {
        gap(
          'rails-match-without-via',
          '`match` is declared without a literal `via:` list, so the HTTP methods it accepts are not known and it is not documented.',
          sourceFile,
          line,
        );
        return;
      }
      methods = listed.includes('all')
        ? ['ALL']
        : listed.map((verb) => VERBS[verb]).filter((verb): verb is HttpMethod => verb !== undefined);
    } else {
      methods = [VERBS[name] as HttpMethod];
    }

    const declared: { path: string; target?: string }[] = [];
    for (const rocket of args.rockets) declared.push({ path: rocket.key, target: rocket.value });
    for (const positional of args.positional) declared.push({ path: positional });

    const onOption = args.options.get('on');
    const on = onOption === undefined ? scope.on : (rubyLiteral(onOption) as Scope['on'] | undefined);
    const base =
      scope.resource === undefined
        ? scope.path
        : on === 'member'
          ? scope.resource.member
          : on === 'collection'
            ? scope.resource.collection
            : on === 'new'
              ? joinPath(scope.resource.collection, 'new')
              : scope.resource.nested;

    for (const item of declared) {
      const literal = rubyLiteral(item.path);
      if (literal === undefined) {
        gap(
          'rails-route-path-unresolved',
          `The path of \`${name} ${item.path.slice(0, 60)}\` is computed at runtime, so the route is not documented.`,
          sourceFile,
          line,
        );
        continue;
      }
      // `(.:format)` is Rails' optional format suffix, not part of the path.
      const routePath = literal.replace(/\(\.:format\)$/, '');
      const to = args.options.get('to') ?? item.target;
      const parsed = parseTarget(to === undefined ? undefined : rubyLiteral(to));
      const controllerOption = args.options.get('controller');
      const actionOption = args.options.get('action');

      const controller =
        parsed?.controller !== undefined
          ? qualify(scope, parsed.controller)
          : controllerOption !== undefined
            ? optional(rubyLiteral(controllerOption), (value) => qualify(scope, value))
            : scope.resource !== undefined
              ? scope.resource.controller
              : scope.controller !== undefined
                ? qualify(scope, scope.controller)
                : optional(inferred(routePath), (value) => qualify(scope, value.controller));
      const action =
        parsed?.action ??
        (actionOption === undefined ? undefined : rubyLiteral(actionOption)) ??
        (to === undefined ? (inferred(routePath)?.action ?? simpleName(routePath)) : undefined);

      for (const method of methods) {
        emit(scope, sourceFile, line, method, joinPath(base, routePath), controller, action);
      }
    }
  };

  const root: Scope = { path: '', modules: [], resolved: true, guards: [] };
  run(rubyStatements(readRubySource(contents)), root, file);
  return { routes, gaps };
}

interface RubyLoop {
  /** The expression iterated over, as written. */
  readonly receiver: string;
  /** The single block variable; undefined when there are several or none. */
  readonly variable?: string;
  /** True for a plain `each`, the only iteration that can be unrolled. */
  readonly unrollable: boolean;
  /** Body of a one-line `{ |x| ... }` block. */
  readonly inline?: string;
}

const LOOP_DO =
  /^([\s\S]+?)\.(each|each_with_index|each_with_object|each_pair|each_key|each_value|map|flat_map|times)\b\s*(?:\([^)]*\))?\s*do\s*(?:\|([^|]*)\|)?\s*$/;
const LOOP_BRACE =
  /^([\s\S]+?)\.(each|each_with_index|each_with_object|each_pair|each_key|each_value|map|flat_map|times)\s*\{\s*(?:\|([^|]*)\|)?([\s\S]*)\}\s*$/;
const LOOP_FOR = /^for\s+([A-Za-z_]\w*)\s+in\s+([\s\S]+?)(?:\s+do)?\s*$/;

/** Recognise a statement that iterates, in block, brace, or `for` form. */
function readLoop(statement: RubyStatement): RubyLoop | undefined {
  const single = (written: string | undefined): string | undefined =>
    /^\s*([A-Za-z_]\w*)\s*$/.exec(written ?? '')?.[1];

  const forLoop = LOOP_FOR.exec(statement.masked);
  if (forLoop !== null) {
    const start = statement.masked.indexOf(' in ') + 4;
    return {
      receiver: statement.code.slice(start).replace(/\s+do\s*$/, ''),
      variable: forLoop[1] as string,
      unrollable: true,
    };
  }

  const block = LOOP_DO.exec(statement.masked);
  if (block !== null) {
    const variable = single(block[3]);
    return {
      receiver: statement.code.slice(0, (block[1] as string).length),
      ...(variable === undefined ? {} : { variable }),
      unrollable: block[2] === 'each',
    };
  }

  const brace = LOOP_BRACE.exec(statement.masked);
  if (brace !== null) {
    const variable = single(brace[3]);
    const inner = brace[4] as string;
    const innerStart = statement.masked.lastIndexOf('}') - inner.length;
    return {
      receiver: statement.code.slice(0, (brace[1] as string).length),
      ...(variable === undefined ? {} : { variable }),
      unrollable: brace[2] === 'each',
      inline: statement.code.slice(innerStart, innerStart + inner.length).trim(),
    };
  }
  return undefined;
}

/** Elements of `[:a, 'b']` or `%w[a b]`; undefined for anything that is not a literal array. */
function literalElements(receiver: string): readonly string[] | undefined {
  const written = receiver.trim().replace(/^\(([\s\S]*)\)$/, '$1').trim();
  return /^(?:\[|%[iwIW])/.test(written) ? rubyLiteralList(written) : undefined;
}

/**
 * One iteration of an unrolled loop: the block variable becomes its value,
 * both as a bare argument (`get name`) and inside `"#{name}"`.
 */
function substituteVariable(statement: RubyStatement, variable: string, value: string): RubyStatement {
  const bare = new RegExp(`(?<![\\w.:@$])${variable}(?![\\w:(])`, 'g');
  let code = '';
  let cursor = 0;
  // Positions come from `masked`, so a word inside a string is never touched.
  for (const match of statement.masked.matchAll(bare)) {
    code += `${statement.code.slice(cursor, match.index)}'${value}'`;
    cursor = match.index + variable.length;
  }
  code += statement.code.slice(cursor);
  code = code.split(`#{${variable}}`).join(value);
  return { code, masked: readRubySource(code).masked, line: statement.line };
}

/**
 * `with_options only: [:index] do |o| o.resources :x end`: the options are
 * added to each call made through the block variable (or, with no variable, to
 * each call directly inside the block). An option the call states itself wins.
 */
function applyWithOptions(
  statement: RubyStatement,
  args: RubyCallArgs,
  body: readonly RubyStatement[],
): readonly RubyStatement[] {
  const variable = /\bdo\s*\|\s*([A-Za-z_]\w*)\s*\|\s*$/.exec(statement.masked)?.[1];
  const rewritten: RubyStatement[] = [];
  let depth = 0;

  for (const inner of body) {
    const atTop = depth === 0;
    if (opensRubyBlock(inner.masked)) depth += 1;
    else if (closesRubyBlock(inner.masked)) depth -= 1;

    const prefix = variable === undefined ? undefined : `${variable}.`;
    const prefixed = prefix !== undefined && inner.masked.startsWith(prefix);
    const stripped: RubyStatement = prefixed
      ? { ...inner, code: inner.code.slice(prefix.length), masked: inner.masked.slice(prefix.length) }
      : inner;
    if (!prefixed && !(variable === undefined && atTop)) {
      rewritten.push(stripped);
      continue;
    }

    const call = parseCall(stripped);
    const missing = call === undefined ? [] : [...args.options].filter(([key]) => !call.args.options.has(key));
    if (call === undefined || missing.length === 0) {
      rewritten.push(stripped);
      continue;
    }

    const block = /\s*\bdo(?:\s*\|[^|]*\|)?\s*$/.exec(stripped.masked);
    const head = stripped.masked.slice(0, block === null ? stripped.masked.length : block.index).trimEnd();
    const parenthesised = head.endsWith(')') && stripped.masked.slice(call.name.length).trimStart().startsWith('(');
    const insertAt = parenthesised ? head.length - 1 : head.length;

    const hasArguments = call.args.positional.length + call.args.options.size + call.args.rockets.length > 0;
    const added = missing.map(([key, value]) => `${key}: ${value}`).join(', ');
    const code = `${stripped.code.slice(0, insertAt)}${hasArguments ? ', ' : ' '}${added}${stripped.code.slice(insertAt)}`;
    rewritten.push({ code, masked: readRubySource(code).masked, line: stripped.line });
  }
  return rewritten;
}

/** Where a new prefix attaches: under the enclosing resource when there is one. */
function basePath(scope: Scope): string {
  return scope.resource === undefined ? scope.path : scope.resource.nested;
}

/** A scope that is no longer directly inside a resource block. */
function plain(scope: Scope, path: string, modules: readonly string[]): Scope {
  return {
    path,
    modules,
    ...(scope.controller === undefined ? {} : { controller: scope.controller }),
    resolved: scope.resolved,
    guards: scope.guards,
  };
}

function splitModule(module: string): readonly string[] {
  return module.split('/').filter((part) => part.length > 0);
}

function optional<T, R>(value: T | undefined, map: (present: T) => R): R | undefined {
  return value === undefined ? undefined : map(value);
}

function standardRoutes(
  action: string,
  collection: string,
  member: string,
): readonly (readonly [HttpMethod, string])[] {
  switch (action) {
    case 'index':
      return [['GET', collection]];
    case 'create':
      return [['POST', collection]];
    case 'new':
      return [['GET', joinPath(collection, 'new')]];
    case 'edit':
      return [['GET', joinPath(member, 'edit')]];
    case 'show':
      return [['GET', member]];
    case 'update':
      return [
        ['PATCH', member],
        ['PUT', member],
      ];
    case 'destroy':
      return [['DELETE', member]];
    default:
      return [];
  }
}

/** `'articles#show'`, `'#show'`, or a bare `'show'` given where a controller is already known. */
function parseTarget(target: string | undefined): { controller?: string; action?: string } | undefined {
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

/** Rails maps `get 'welcome/index'` to `welcome#index` when no target is given. */
function inferred(routePath: string): { controller: string; action: string } | undefined {
  const match = /^\/?([a-z_][a-z0-9_]*(?:\/[a-z_][a-z0-9_]*)*)\/([a-z_][a-z0-9_]*)$/.exec(routePath);
  return match === null ? undefined : { controller: match[1] as string, action: match[2] as string };
}

function simpleName(routePath: string): string | undefined {
  return /^\/?([a-z_][a-z0-9_]*)$/.exec(routePath)?.[1];
}

function opaqueMessage(name: string, code: string): string {
  if (name === 'mount') {
    return `\`${code.slice(0, 80)}\` mounts an engine or Rack application; the routes it serves are defined outside this file and are not documented.`;
  }
  if (name === 'devise_for') {
    return `\`${code.slice(0, 80)}\` makes Devise generate sign-in, registration and password routes at runtime; they are not documented.`;
  }
  return `\`${code.slice(0, 80)}\` is a gem macro that registers routes at runtime; they are not documented.`;
}

interface ParsedCall {
  readonly name: string;
  readonly args: RubyCallArgs;
}

/** Split `name args do |x|` / `name(args)` into the call name and its arguments. */
function parseCall(statement: RubyStatement): ParsedCall | undefined {
  if (/^(?:if|unless|case|begin|while|until|for|def|class|module|end|else|elsif|when)\b/.test(statement.masked)) {
    return undefined;
  }
  const head = /^([A-Za-z_][\w]*(?:(?:\.|::)[A-Za-z_]\w*)*[?!]?)/.exec(statement.masked);
  if (head === null) return undefined;
  const name = head[1] as string;

  let end = statement.masked.length;
  const block = /\s*\bdo(?:\s*\|[^|]*\|)?\s*$/.exec(statement.masked);
  if (block !== null) end = block.index;
  // A trailing `if cond` / `unless cond` modifier is not part of the arguments.
  const modifier = /\s(?:if|unless)\s/.exec(statement.masked.slice(0, end));
  if (modifier !== null) end = modifier.index;

  let argumentCode = statement.code.slice(name.length, end).trim();
  const argumentMasked = statement.masked.slice(name.length, end).trim();
  if (argumentMasked.startsWith('(') && argumentMasked.endsWith(')')) argumentCode = argumentCode.slice(1, -1);
  // An assignment (`x = ...`) is not a routing call.
  if (/^=(?!=|>)/.test(argumentMasked)) return undefined;

  return { name, args: parseRubyArgs(argumentCode) };
}

function matchingEnd(statements: readonly RubyStatement[], open: number): number {
  let depth = 0;
  for (let index = open; index < statements.length; index += 1) {
    const masked = (statements[index] as RubyStatement).masked;
    if (opensRubyBlock(masked)) depth += 1;
    else if (closesRubyBlock(masked)) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return statements.length;
}
