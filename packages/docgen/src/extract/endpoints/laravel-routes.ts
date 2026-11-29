import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { singularize } from '../inflect.js';
import {
  phpArrayItems,
  phpClassConstant,
  phpClosureBody,
  phpImports,
  phpLineOf,
  phpMatching,
  phpString,
  phpStringList,
  readPhpChain,
  readPhpSource,
  splitPhpArgs,
} from '../php-source.js';
import type { PhpArrayItem, PhpCall, PhpSource, PhpSpan } from '../php-source.js';
import { joinPath } from './paths.js';

/**
 * An evaluator for Laravel route files.
 *
 * A route file is a sequence of `Route::` call chains. Some links of a chain
 * set attributes (`prefix`, `middleware`), one link declares something (a verb,
 * a resource, a group), and a group's closure holds more chains that inherit
 * the attributes. This follows exactly that structure. Only a chain that starts
 * at the `Route` facade is read, so an HTTP client call or a cache lookup in the
 * same file can never become an endpoint.
 */

export interface LaravelAction {
  /** Class as written or resolved through `use`: `App\Http\Controllers\PostController`. */
  readonly className?: string;
  readonly method?: string;
}

export interface LaravelRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly action?: LaravelAction;
  readonly file: string;
  readonly line: number;
  readonly middleware: readonly string[];
  /** False when a prefix above this route could not be read. */
  readonly resolved: boolean;
}

export interface LaravelRouteEvaluation {
  readonly routes: readonly LaravelRoute[];
  readonly gaps: readonly Gap[];
  /** Route files pulled in through `group(base_path(...))` or `require`. */
  readonly loaded: readonly string[];
}

export interface LaravelScope {
  readonly prefix: string;
  readonly middleware: readonly string[];
  /** Controller namespace for string actions such as `'UserController@index'`. */
  readonly namespace: string;
  readonly controller?: string;
  readonly resolved: boolean;
}

export interface LaravelRouteOptions {
  readonly scope?: Partial<LaravelScope>;
  /** Reads another route file by repo-relative path. */
  readonly readFile?: (file: string) => string | undefined;
  /** Repo-relative directory of the Laravel application; '' at the repository root. */
  readonly appDir?: string;
  /** Value of `$this->namespace` when evaluating a service provider. */
  readonly providerNamespace?: string;
}

const VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  options: 'OPTIONS',
  any: 'ALL',
});

/**
 * A `foreach` over a literal array is unrolled at most this many times; a
 * longer list is left alone, and its routes get the usual computed-path gap.
 */
const MAX_LOOP_ITERATIONS = 500;

const RESOURCE_ACTIONS = ['index', 'create', 'store', 'show', 'edit', 'update', 'destroy'] as const;
const API_RESOURCE_ACTIONS = ['index', 'store', 'show', 'update', 'destroy'] as const;

/** Links that declare something, as opposed to setting an attribute. */
const TERMINALS: ReadonlySet<string> = new Set([
  ...Object.keys(VERBS),
  'match',
  'view',
  'redirect',
  'permanentRedirect',
  'inertia',
  'resource',
  'apiResource',
  'resources',
  'apiResources',
  'singleton',
  'apiSingleton',
  'group',
]);

export function evaluateLaravelRoutes(
  file: string,
  contents: string,
  options: LaravelRouteOptions,
): LaravelRouteEvaluation {
  const routes: LaravelRoute[] = [];
  const gaps: Gap[] = [];
  const loaded: string[] = [];
  const loading = new Set<string>([file]);

  const root: LaravelScope = {
    prefix: options.scope?.prefix ?? '',
    middleware: options.scope?.middleware ?? [],
    namespace: options.scope?.namespace ?? '',
    ...(options.scope?.controller === undefined ? {} : { controller: options.scope.controller }),
    resolved: options.scope?.resolved ?? true,
  };

  interface FileContext {
    readonly file: string;
    readonly source: PhpSource;
    readonly imports: ReadonlyMap<string, string>;
  }

  // Depth of `foreach` unrolling in progress. Every iteration evaluates the same
  // source lines, so a gap they raise is reported once, not once per element.
  let unrolling = 0;

  const gap = (context: FileContext, kind: string, message: string, offset: number): void => {
    const line = phpLineOf(context.source.code, offset);
    if (
      unrolling > 0 &&
      gaps.some((seen) => seen.kind === kind && seen.source?.file === context.file && seen.source.line === line)
    ) {
      return;
    }
    gaps.push({
      extractor: 'endpoints',
      kind,
      message,
      source: { file: context.file, line },
    });
  };

  const text = (context: FileContext, span: PhpSpan): string => context.source.code.slice(span.start, span.end);

  const include = (context: FileContext, written: string, scope: LaravelScope, offset: number): void => {
    // `module_path($this->name, '/routes/api.php')`: the property is a literal
    // declared on the provider, so it is read rather than treated as computed.
    const expression = written.replace(/\$this\s*->\s*([A-Za-z_]\w*)(?!\s*\()/g, (whole, property: string) => {
      const declared = new RegExp(`\\$${property}\\s*=\\s*('[^'\\\\]*'|"[^"\\\\$]*")\\s*;`).exec(context.source.code);
      return declared?.[1] ?? whole;
    });
    const target = resolveInclude(expression, context.file, options.appDir ?? '');
    const included = target === undefined ? undefined : options.readFile?.(target);
    if (target === undefined || included === undefined || loading.has(target)) {
      gap(
        context,
        'laravel-route-file-unresolved',
        `The route file loaded by \`${expression.trim().slice(0, 80)}\` could not be found, so its routes are not documented.`,
        offset,
      );
      return;
    }
    loading.add(target);
    loaded.push(target);
    const source = readPhpSource(included);
    scan({ file: target, source, imports: phpImports(source) }, { start: 0, end: source.masked.length }, scope);
    loading.delete(target);
  };

  const scan = (context: FileContext, span: PhpSpan, scope: LaravelScope): void => {
    const { masked } = context.source;
    const pattern =
      /(?<![\w$>\\])(\\?Route\s*::|Auth\s*::\s*routes\s*\(|(?:require|include)(?:_once)?\b|\$this\s*->\s*loadRoutesFrom\s*\(|foreach\s*\()/g;
    pattern.lastIndex = span.start;
    let cursor = span.start;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(masked)) !== null && match.index < span.end) {
      if (match.index < cursor) continue;
      const head = match[1] as string;

      if (head.startsWith('$this')) {
        // A package or module provider loading its own route file.
        const open = match.index + head.length - 1;
        const close = phpMatching(masked, open);
        if (close === -1 || close > span.end) continue;
        include(context, context.source.code.slice(open + 1, close), scope, match.index);
        cursor = close;
        continue;
      }

      if (head.startsWith('foreach')) {
        // Unrolled: continue after the loop body. Otherwise the body is scanned
        // as ordinary code, and a route built from the loop variable gets a gap.
        const end = unrollLoop(context, match.index + head.length - 1, span, scope);
        if (end !== undefined) {
          cursor = end;
          pattern.lastIndex = end;
        }
        continue;
      }

      if (/^Auth/.test(head)) {
        gap(
          context,
          'laravel-auth-routes-not-extracted',
          'Auth::routes() registers login, registration and password routes from the framework at runtime; they are not documented.',
          match.index,
        );
        continue;
      }

      if (/^(?:require|include)/.test(head)) {
        const end = masked.indexOf(';', match.index);
        if (end === -1 || end > span.end) continue;
        include(context, context.source.code.slice(match.index + head.length, end), scope, match.index);
        cursor = end;
        continue;
      }

      const chain = readPhpChain(masked, match.index + head.replace(/::$/, '').length);
      if (chain.calls.length === 0) continue;
      cursor = chain.end;
      pattern.lastIndex = chain.end;
      evaluateChain(context, chain.calls, scope);
    }
  };

  /**
   * `foreach (['ping' => PingController::class, ...] as $endpoint => $controller) { Route::... }`
   * declares the routes in the body once per element. koel's routes/subsonic.php
   * registers its whole Subsonic API this way, from an array assigned to a
   * variable at the top of the file. When the subject is such a literal, each
   * iteration evaluates the body with the loop variables replaced by the
   * element's literal text, so interpolation (`"{$endpoint}.view"`),
   * concatenation and `X::class` actions resolve. Returns the offset after the
   * body, or undefined when the loop was not unrolled.
   */
  const unrollLoop = (
    context: FileContext,
    open: number,
    span: PhpSpan,
    scope: LaravelScope,
  ): number | undefined => {
    const { code, masked } = context.source;
    const close = phpMatching(masked, open);
    if (close === -1 || close > span.end) return undefined;
    const header = /^([\s\S]+?)\s+as\s+(?:\$([A-Za-z_]\w*)\s*=>\s*)?\$([A-Za-z_]\w*)\s*$/.exec(
      masked.slice(open + 1, close),
    );
    if (header === null) return undefined;
    const subject: PhpSpan = { start: open + 1, end: open + 1 + (header[1] as string).length };
    const keyName = header[2];
    const valueName = header[3] as string;

    const bodyOpen = close + 1 + ((/^\s*/.exec(masked.slice(close + 1)) as RegExpExecArray)[0].length);
    if (masked[bodyOpen] !== '{') return undefined;
    const bodyClose = phpMatching(masked, bodyOpen);
    if (bodyClose === -1 || bodyClose > span.end) return undefined;

    const items = loopItems(context.source, subject, open);
    if (items === undefined || items.length > MAX_LOOP_ITERATIONS) return undefined;
    // Positional and keyed elements mixed: the implicit keys are not worth guessing.
    const keyed = items.filter((item) => item.key !== undefined).length;
    if (keyName !== undefined && keyed !== 0 && keyed !== items.length) return undefined;

    const iterations: Map<string, string>[] = [];
    for (const [index, item] of items.entries()) {
      const value = literalExpression(code.slice(item.value.start, item.value.end));
      if (value === undefined) return undefined;
      const bindings = new Map<string, string>([[valueName, value]]);
      if (keyName !== undefined) bindings.set(keyName, item.key === undefined ? String(index) : quotePhp(item.key));
      iterations.push(bindings);
    }

    unrolling += 1;
    for (const bindings of iterations) {
      const body = substituteVariables(context.source, { start: bodyOpen + 1, end: bodyClose }, bindings);
      // Values never hold a newline, so every line keeps its number.
      const source = readPhpSource(code.slice(0, bodyOpen + 1) + body + code.slice(bodyClose));
      scan({ ...context, source }, { start: bodyOpen + 1, end: bodyOpen + 1 + body.length }, scope);
    }
    unrolling -= 1;
    return bodyClose + 1;
  };

  const evaluateChain = (context: FileContext, calls: readonly PhpCall[], outer: LaravelScope): void => {
    const terminalIndex = calls.findIndex((call) => TERMINALS.has(call.name));
    // `Route::pattern(...)`, `Route::model(...)`, `Route::bind(...)`: no route declared.
    if (terminalIndex === -1) return;

    let scope = outer;
    const removed: string[] = [];
    for (const call of calls.slice(0, terminalIndex)) {
      const applied = applyAttribute(context, call, scope, removed);
      scope = applied;
    }
    if (removed.length > 0) scope = { ...scope, middleware: scope.middleware.filter((name) => !removed.includes(name)) };

    const terminal = calls[terminalIndex] as PhpCall;
    const modifiers = calls.slice(terminalIndex + 1);
    const args = splitPhpArgs(context.source.masked, terminal.args);

    if (terminal.name === 'group') {
      declareGroup(context, terminal, args, scope);
      return;
    }

    // Links after the declaration apply to the routes it declares.
    let routeScope = scope;
    const routeRemoved: string[] = [];
    for (const modifier of modifiers) {
      if (modifier.name === 'middleware' || modifier.name === 'withoutMiddleware') {
        routeScope = applyAttribute(context, modifier, routeScope, routeRemoved);
      }
    }
    const middleware = routeScope.middleware.filter((name) => !routeRemoved.includes(name));
    const emit = (method: HttpMethod, routePath: string, action: LaravelAction | undefined): void => {
      routes.push({
        method,
        path: joinPath(scope.prefix, routePath),
        ...(action === undefined ? {} : { action }),
        file: context.file,
        line: phpLineOf(context.source.code, terminal.at),
        middleware,
        resolved: scope.resolved,
      });
    };

    if (/^(?:resource|apiResource)s?$/.test(terminal.name)) {
      declareResources(context, terminal, args, modifiers, scope, emit);
      return;
    }
    if (/ingleton/.test(terminal.name)) {
      gap(
        context,
        'laravel-singleton-resource-not-extracted',
        `Route::${terminal.name}(...) declares a singleton resource; its routes are not documented.`,
        terminal.at,
      );
      return;
    }

    let methods: readonly HttpMethod[];
    let pathArg: PhpSpan | undefined;
    let actionArg: PhpSpan | undefined;
    if (terminal.name === 'match') {
      const listed = args[0] === undefined ? undefined : phpStringList(context.source, args[0]);
      if (listed === undefined) {
        gap(
          context,
          'laravel-route-methods-unresolved',
          'Route::match(...) is given HTTP methods that are not a literal list, so the route is not documented.',
          terminal.at,
        );
        return;
      }
      methods = listed
        .map((verb) => VERBS[verb.toLowerCase()])
        .filter((verb): verb is HttpMethod => verb !== undefined && verb !== 'ALL');
      pathArg = args[1];
      actionArg = args[2];
    } else if (terminal.name === 'redirect' || terminal.name === 'permanentRedirect') {
      // Laravel registers a redirect for every HTTP method.
      methods = ['ALL'];
      pathArg = args[0];
    } else if (terminal.name === 'view' || terminal.name === 'inertia') {
      methods = ['GET'];
      pathArg = args[0];
    } else {
      methods = [VERBS[terminal.name] as HttpMethod];
      pathArg = args[0];
      actionArg = args[1];
    }

    const routePath = pathArg === undefined ? undefined : phpLiteral(text(context, pathArg));
    if (routePath === undefined) {
      gap(
        context,
        'laravel-route-path-unresolved',
        `The path of Route::${terminal.name}(${pathArg === undefined ? '' : text(context, pathArg).slice(0, 60)}) is computed at runtime, so the route is not documented.`,
        terminal.at,
      );
      return;
    }
    const action = actionArg === undefined ? undefined : readAction(context, actionArg, scope);
    for (const method of methods) emit(method, routePath, action);
  };

  /** Apply one attribute link (`prefix`, `middleware`, ...) and return the resulting scope. */
  const applyAttribute = (
    context: FileContext,
    call: PhpCall,
    scope: LaravelScope,
    removed: string[],
  ): LaravelScope => {
    const args = splitPhpArgs(context.source.masked, call.args);
    const first = args[0];

    if (call.name === 'prefix') {
      const prefix = first === undefined ? undefined : phpLiteral(text(context, first));
      if (prefix !== undefined) return { ...scope, prefix: joinPath(scope.prefix, prefix) };
      gap(
        context,
        'laravel-route-prefix-unresolved',
        `prefix(${first === undefined ? '' : text(context, first).slice(0, 60)}) is not a literal, so the routes it covers are listed without it.`,
        call.at,
      );
      return { ...scope, resolved: false };
    }

    if (call.name === 'middleware' || call.name === 'withoutMiddleware') {
      const names: string[] = [];
      for (const arg of args) {
        const read = middlewareNames(context.source, arg);
        if (read === undefined) {
          gap(
            context,
            'laravel-middleware-unresolved',
            `${call.name}(${text(context, arg).slice(0, 60)}) is not a literal name, so it is not listed on the routes it covers.`,
            call.at,
          );
          continue;
        }
        names.push(...read);
      }
      if (call.name === 'withoutMiddleware') {
        removed.push(...names);
        return scope;
      }
      return { ...scope, middleware: [...new Set([...scope.middleware, ...names])] };
    }

    if (call.name === 'namespace') {
      const written = first === undefined ? '' : text(context, first).trim();
      const namespace =
        written === '$this->namespace' ? options.providerNamespace : first === undefined ? undefined : phpString(written);
      // A namespace only locates the controller file; an unreadable one costs the handler link, not the route.
      if (namespace === undefined) return { ...scope, namespace: '\u0000' };
      return { ...scope, namespace: joinNamespace(scope.namespace, namespace) };
    }

    if (call.name === 'controller') {
      const controller = first === undefined ? undefined : classReference(context.imports, text(context, first));
      return controller === undefined ? scope : { ...scope, controller };
    }

    // name, domain, where*, scopeBindings, as: nothing that changes a path or a guard.
    return scope;
  };

  const declareGroup = (
    context: FileContext,
    terminal: PhpCall,
    args: readonly PhpSpan[],
    outer: LaravelScope,
  ): void => {
    let scope = outer;
    let target = args[0];

    if (args.length >= 2 && args[0] !== undefined) {
      const attributes = phpArrayItems(context.source, args[0]);
      if (attributes === undefined) {
        gap(
          context,
          'laravel-route-prefix-unresolved',
          'Route::group(...) is given attributes that are not a literal array, so the routes inside are listed without them.',
          terminal.at,
        );
        scope = { ...scope, resolved: false };
      } else {
        const removed: string[] = [];
        for (const item of attributes) {
          if (item.key === undefined) continue;
          const name = item.key === 'excluded_middleware' ? 'withoutMiddleware' : item.key;
          scope = applyAttribute(context, { name, at: terminal.at, args: item.value }, scope, removed);
        }
        if (removed.length > 0) scope = { ...scope, middleware: scope.middleware.filter((name) => !removed.includes(name)) };
      }
      target = args[1];
    }
    if (target === undefined) return;

    const body = phpClosureBody(context.source.masked, target);
    if (body !== undefined) {
      scan(context, body, scope);
      return;
    }
    include(context, text(context, target), scope, terminal.at);
  };

  const declareResources = (
    context: FileContext,
    terminal: PhpCall,
    args: readonly PhpSpan[],
    modifiers: readonly PhpCall[],
    scope: LaravelScope,
    emit: (method: HttpMethod, routePath: string, action: LaravelAction | undefined) => void,
  ): void => {
    const api = terminal.name.startsWith('api');
    const declared: { name: string; controller?: string }[] = [];

    if (terminal.name.endsWith('s')) {
      // `Route::resources(['photos' => PhotoController::class, ...])`
      for (const item of (args[0] === undefined ? undefined : phpArrayItems(context.source, args[0])) ?? []) {
        if (item.key === undefined) continue;
        const controller = classReference(context.imports, text(context, item.value));
        declared.push({ name: item.key, ...(controller === undefined ? {} : { controller }) });
      }
    } else {
      const name = args[0] === undefined ? undefined : phpLiteral(text(context, args[0]));
      if (name === undefined) {
        gap(
          context,
          'laravel-route-path-unresolved',
          `Route::${terminal.name}(...) is given a name that is not a literal, so its routes are not documented.`,
          terminal.at,
        );
        return;
      }
      const controller = args[1] === undefined ? undefined : controllerOf(context, args[1], scope);
      declared.push({ name, ...(controller === undefined ? {} : { controller }) });
    }

    // `only` / `except` come as chained calls or as a third-argument array.
    const filters = new Map<string, readonly string[] | undefined>();
    for (const modifier of modifiers) {
      if (modifier.name !== 'only' && modifier.name !== 'except') continue;
      const parts = splitPhpArgs(context.source.masked, modifier.args);
      const lists = parts.map((part) => phpStringList(context.source, part));
      filters.set(
        modifier.name,
        lists.some((list) => list === undefined) ? undefined : lists.flatMap((list) => list ?? []),
      );
    }
    const optionItems = args[2] === undefined ? undefined : phpArrayItems(context.source, args[2]);
    for (const item of optionItems ?? []) {
      if (item.key === 'only' || item.key === 'except') filters.set(item.key, phpStringList(context.source, item.value));
    }
    if ([...filters.values()].includes(undefined) || (args[2] !== undefined && optionItems === undefined)) {
      gap(
        context,
        'laravel-resource-actions-unresolved',
        `Route::${terminal.name}(...) limits its actions with a value that is not a literal list, so its routes are not documented.`,
        terminal.at,
      );
      return;
    }
    if (modifiers.some((modifier) => modifier.name === 'shallow')) {
      gap(
        context,
        'laravel-shallow-routes-not-expanded',
        `Route::${terminal.name}(...) is declared shallow; its shortened paths are not computed, so the routes are listed with the full nesting.`,
        terminal.at,
      );
    }

    const only = filters.get('only');
    const except = filters.get('except');
    for (const resource of declared) {
      const { collection, member } = resourcePaths(resource.name);
      for (const action of api ? API_RESOURCE_ACTIONS : RESOURCE_ACTIONS) {
        if (only !== undefined && !only.includes(action)) continue;
        if (except !== undefined && except.includes(action)) continue;
        const handler: LaravelAction | undefined =
          resource.controller === undefined ? undefined : { className: resource.controller, method: action };
        for (const [method, routePath] of resourceRoutes(action, collection, member)) emit(method, routePath, handler);
      }
    }
  };

  /** `[X::class, 'm']`, `'X@m'`, `X::class`, or `'m'` under `Route::controller(...)`. */
  const readAction = (context: FileContext, span: PhpSpan, scope: LaravelScope): LaravelAction | undefined => {
    const written = text(context, span);
    const pair = phpArrayItems(context.source, span);
    if (pair !== undefined) {
      const className = pair[0] === undefined ? undefined : classReference(context.imports, text(context, pair[0].value));
      const method = pair[1] === undefined ? undefined : phpLiteral(text(context, pair[1].value));
      return className === undefined ? undefined : { className, ...(method === undefined ? {} : { method }) };
    }

    const invokable = classReference(context.imports, written);
    if (invokable !== undefined) return { className: invokable, method: '__invoke' };

    const literal = phpLiteral(written);
    if (literal === undefined) return undefined;
    const at = literal.indexOf('@');
    if (at === -1) {
      return scope.controller === undefined ? undefined : { className: scope.controller, method: literal };
    }
    const className = qualify(scope, literal.slice(0, at));
    return { ...(className === undefined ? {} : { className }), method: literal.slice(at + 1) };
  };

  const controllerOf = (context: FileContext, span: PhpSpan, scope: LaravelScope): string | undefined => {
    const written = text(context, span);
    const literal = phpLiteral(written);
    return literal === undefined ? classReference(context.imports, written) : qualify(scope, literal);
  };

  const source = readPhpSource(contents);
  scan({ file, source, imports: phpImports(source) }, { start: 0, end: source.masked.length }, root);
  return { routes, gaps, loaded };
}

/**
 * Elements of a loop subject: an array literal, or a variable assigned an
 * array literal exactly once, earlier in the file, and never otherwise written.
 */
function loopItems(source: PhpSource, subject: PhpSpan, before: number): readonly PhpArrayItem[] | undefined {
  const { masked } = source;
  const variable = /^\$([A-Za-z_]\w*)$/.exec(masked.slice(subject.start, subject.end).trim())?.[1];
  if (variable === undefined) return phpArrayItems(source, subject);

  const name = `\\$${variable}(?!\\w)`;
  const writes = [
    ...masked.matchAll(new RegExp(`(?<![\\w$])${name}\\s*(\\[[^\\]]*\\]\\s*)?(=(?![=>])|\\.=|\\+=|\\?\\?=)`, 'g')),
  ];
  // By reference, as another loop's variable, or handed to a function that changes it.
  const aliased = new RegExp(
    `&\\s*${name}|\\bas\\s+(?:&?\\$\\w+\\s*=>\\s*)?&?${name}|\\b(?:list|array_push|array_unshift|array_splice|unset)\\s*\\([^;]*${name}`,
  ).test(masked);
  const write = writes[0];
  if (writes.length !== 1 || write === undefined || aliased || write[1] !== undefined || write[2] !== '=') return undefined;
  if (write.index > before) return undefined;

  const start = write.index + write[0].length;
  const opener = /^\s*(?:\[|array\s*\()/.exec(masked.slice(start));
  if (opener === null) return undefined;
  const close = phpMatching(masked, start + opener[0].length - 1);
  if (close === -1 || !/^\s*;/.test(masked.slice(close + 1))) return undefined;
  return phpArrayItems(source, { start, end: close + 1 });
}

/**
 * A string literal, or literals and integers joined with `.`, such as
 * `'/' . 'users' . '/' . 0` once an unrolled loop has bound its variables.
 */
function phpLiteral(expression: string): string | undefined {
  const whole = phpString(expression);
  if (whole !== undefined) return whole;
  const operand = /\s*('(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|\d+)\s*(?:\.(?![.=])|$)/y;
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while (operand.lastIndex < expression.length && (match = operand.exec(expression)) !== null) {
    const written = match[1] as string;
    const value = /^\d+$/.test(written) ? written : phpString(written);
    if (value === undefined) return undefined;
    parts.push(value);
  }
  return parts.length > 1 && operand.lastIndex === expression.length && !/\.\s*$/.test(expression)
    ? parts.join('')
    : undefined;
}

/** A loop element that can stand in for its variable: a string, an integer or `X::class`. */
function literalExpression(written: string): string | undefined {
  const expression = written.trim();
  const string = phpString(expression);
  if (string !== undefined) return string.includes('\n') ? undefined : quotePhp(string);
  if (/^\d+$/.test(expression) || phpClassConstant(expression) !== undefined) return expression;
  return undefined;
}

function quotePhp(value: string): string {
  return `'${value.replace(/[\\']/g, '\\$&')}'`;
}

/**
 * The code of `span` with each bound variable replaced: by its literal outside
 * strings, and by its value inside a double-quoted string, where PHP would
 * interpolate it (`"$name"`, `"{$name}"`).
 */
function substituteVariables(source: PhpSource, span: PhpSpan, bindings: ReadonlyMap<string, string>): string {
  const { code, masked } = source;
  let out = '';
  let index = span.start;
  while (index < span.end) {
    const char = masked[index] as string;
    if (char === '"' || char === "'") {
      let end = masked.indexOf(char, index + 1);
      if (end === -1 || end >= span.end) end = span.end - 1;
      const inner = code.slice(index + 1, end);
      out += char + (char === '"' ? interpolate(inner, bindings) : inner) + code.slice(end, end + 1);
      index = end + 1;
      continue;
    }
    const variable = char === '$' ? /^\$([A-Za-z_]\w*)/.exec(masked.slice(index, index + 200)) : null;
    if (variable !== null) {
      out += bindings.get(variable[1] as string) ?? variable[0];
      index += variable[0].length;
      continue;
    }
    out += code[index] as string;
    index += 1;
  }
  return out;
}

function interpolate(inner: string, bindings: ReadonlyMap<string, string>): string {
  return inner.replace(
    /\{\$([A-Za-z_]\w*)\}|(?<!\\)\$([A-Za-z_]\w*)(?![\w[]|->)/g,
    (whole: string, braced: string | undefined, bare: string | undefined) => {
      const literal = bindings.get((braced ?? bare) as string);
      if (literal === undefined) return whole;
      const value = /^\d+$/.test(literal) ? literal : phpString(literal);
      // A class constant does not interpolate to its name; leave the string computed.
      return value === undefined ? whole : value.replace(/[\\"$]/g, '\\$&');
    },
  );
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

/** `X::class` to a full class name, through the file's `use` statements. */
function classReference(imports: ReadonlyMap<string, string>, expression: string): string | undefined {
  const written = phpClassConstant(expression);
  if (written === undefined) return undefined;
  if (expression.trim().startsWith('\\')) return written;
  const [head, ...rest] = written.split('\\');
  const imported = imports.get(head as string);
  return imported === undefined ? written : [imported, ...rest].join('\\');
}

/** Middleware named by a string, an array of strings, or `X::class` (reported by its short name). */
function middlewareNames(source: PhpSource, span: PhpSpan): readonly string[] | undefined {
  const one = (expression: string): string | undefined =>
    phpString(expression) ?? phpClassConstant(expression)?.split('\\').pop();

  const items = phpArrayItems(source, span);
  if (items === undefined) {
    const single = one(source.code.slice(span.start, span.end));
    return single === undefined ? undefined : [single];
  }
  const names: string[] = [];
  for (const item of items) {
    const name = one(source.code.slice(item.value.start, item.value.end));
    if (name === undefined) return undefined;
    names.push(name);
  }
  return names;
}

/**
 * `photos` -> /photos and /photos/{photo}; `photos.comments` nests the second
 * under the first; `articles/{article}/comments` is used as written.
 */
function resourcePaths(name: string): { collection: string; member: string } {
  const segments = name.split('.');
  const last = segments.pop() as string;
  let prefix = '';
  for (const segment of segments) prefix = `${prefix}/${segment}/{${parameterName(segment)}}`;
  const collection = joinPath(prefix, last);
  return { collection, member: `${collection}/{${parameterName(last)}}` };
}

function parameterName(segment: string): string {
  const tail = segment.split('/').pop() as string;
  return singularize(tail).replace(/-/g, '_');
}

function resourceRoutes(
  action: string,
  collection: string,
  member: string,
): readonly (readonly [HttpMethod, string])[] {
  switch (action) {
    case 'index':
      return [['GET', collection]];
    case 'create':
      return [['GET', `${collection}/create`]];
    case 'store':
      return [['POST', collection]];
    case 'show':
      return [['GET', member]];
    case 'edit':
      return [['GET', `${member}/edit`]];
    case 'update':
      return [
        ['PUT', member],
        ['PATCH', member],
      ];
    case 'destroy':
      return [['DELETE', member]];
    default:
      return [];
  }
}

/**
 * The repo-relative file named by `base_path('routes/api.php')`,
 * `__DIR__ . '/auth.php'`, or a plain relative string.
 */
export function resolveInclude(expression: string, fromFile: string, appDir: string): string | undefined {
  const written = expression.trim().replace(/^\(([\s\S]*)\)$/, '$1').trim();
  const inApp = (relative: string): string =>
    normalise(appDir === '' ? relative : `${appDir}/${relative}`);

  const basePath = /^base_path\s*\(\s*(['"][^'"]*['"])\s*\)$/.exec(written);
  if (basePath?.[1] !== undefined) return optionalPath(phpString(basePath[1]), inApp);

  // nwidart/laravel-modules: `module_path('Blog', '/routes/api.php')`.
  const modulePath = /^module_path\s*\(\s*(['"][^'"]*['"])\s*(?:,\s*(['"][^'"]*['"])\s*)?\)$/.exec(written);
  if (modulePath?.[1] !== undefined) {
    const module = phpString(modulePath[1]);
    const relative = modulePath[2] === undefined ? '' : phpString(modulePath[2]);
    if (module === undefined || relative === undefined) return undefined;
    return inApp(`Modules/${module}/${relative}`);
  }

  const dir = /^__DIR__\s*\.\s*(['"][^'"]*['"])$/.exec(written);
  if (dir?.[1] !== undefined) {
    const directory = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
    return optionalPath(phpString(dir[1]), (relative) => normalise(`${directory}/${relative}`));
  }
  return undefined;
}

function optionalPath(value: string | undefined, map: (relative: string) => string): string | undefined {
  return value === undefined ? undefined : map(value.replace(/^\/+/, ''));
}

function normalise(file: string): string {
  const parts: string[] = [];
  for (const part of file.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}
