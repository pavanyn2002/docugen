import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, lineOf, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import {
  argumentAt,
  evaluate,
  fileVariables,
  importsOf,
  namespaceOf,
  pathOf,
  resolveClassName,
  staticCallChain,
  variableCallChain,
} from '../php-tree.js';
import type { PhpCallLink, PhpEvalContext, PhpValue } from '../php-tree.js';
import { declareResource, evaluateWithScope, KNOWN_LINKS, TERMINALS } from './laravel-declare.js';
import type { Declarer } from './laravel-declare.js';

/**
 * An evaluator for Laravel route files, on the PHP syntax tree.
 *
 * A route file is a sequence of `Route::` call chains. Some links of a chain
 * set attributes (`prefix`, `middleware`), one link declares something (a verb,
 * a resource, a group), and a group's closure holds more chains that inherit
 * the attributes. This follows exactly that structure. Only a chain that starts
 * at the `Route` facade is read, so an HTTP client call or a cache lookup in the
 * same file can never become an endpoint; a string or comment that looks like a
 * route is not code in the tree, so it never becomes one either.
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
  /** `file#method` of static methods evaluated through a call with known arguments. */
  readonly inlined: readonly string[];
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
  /** Reads another file by repo-relative path. */
  readonly readFile?: (file: string) => string | undefined;
  /** Repo-relative directory of the Laravel application; '' at the repository root. */
  readonly appDir?: string;
  /** The repo-relative file of a class, to follow a static call into a method that declares routes. */
  readonly classFile?: (className: string) => string | undefined;
  /** `file#method` of methods not to evaluate on their own, because a call with known arguments does. */
  readonly skipMethods?: ReadonlySet<string>;
  /** Files whose `$router->...` calls are route declarations nobody reads (route files, not providers). */
  readonly isRouteFile?: boolean;
}

/**
 * A `foreach` over a literal array is unrolled at most this many times; a
 * longer list is left alone, and its routes get the usual computed-path gap.
 */
const MAX_LOOP_ITERATIONS = 500;
/** Static calls followed into other methods at most this deep. */
const MAX_INLINE_DEPTH = 4;

const FACADES: ReadonlySet<string> = new Set(['Route', 'Illuminate\\Support\\Facades\\Route']);

/** Facade calls that are not Laravel routes but name the facade the reader looks for. */
const ROUTER_VERBS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'any', 'match', 'resource', 'apiResource', 'group', 'addRoute']);

interface FileContext {
  readonly file: string;
  readonly base: Omit<PhpEvalContext, 'env'>;
  readonly isRouteFile: boolean;
}

export function evaluateLaravelRoutes(file: string, contents: string, options: LaravelRouteOptions): LaravelRouteEvaluation {
  const routes: LaravelRoute[] = [];
  const gaps: Gap[] = [];
  const loaded: string[] = [];
  const inlined = new Set<string>();
  const loading = new Set<string>([file]);
  const inlining: string[] = [];
  const appDir = options.appDir ?? '';

  const rootScope: LaravelScope = {
    prefix: options.scope?.prefix ?? '',
    middleware: options.scope?.middleware ?? [],
    namespace: options.scope?.namespace ?? '',
    ...(options.scope?.controller === undefined ? {} : { controller: options.scope.controller }),
    resolved: options.scope?.resolved ?? true,
  };

  // Depth of `foreach` unrolling in progress. Every iteration evaluates the same
  // source lines, so a gap they raise is reported once, not once per element.
  let unrolling = 0;

  const gap = (context: FileContext, kind: string, message: string, node: SyntaxNode): void => {
    const line = lineOf(node);
    if (gaps.some((seen) => seen.kind === kind && seen.source?.file === context.file && seen.source.line === line && (unrolling > 0 || seen.message === message))) {
      return;
    }
    gaps.push({ extractor: 'endpoints', kind, message, source: { file: context.file, line } });
  };

  /** Parse a file and scan it in `scope`; `read` runs on the root inside the tree's lifetime. */
  const withFile = (target: string, text: string, isRouteFile: boolean, read: (context: FileContext, root: SyntaxNode) => void): void => {
    withTreeSync('php', text, (root) => {
      const syntax = syntaxErrorGap('endpoints', target, root, 'Routes');
      if (syntax !== undefined && !gaps.some((seen) => seen.kind === syntax.kind && seen.source?.file === target)) gaps.push(syntax);
      const variables = fileVariables(root);
      const properties = propertyDefaults(root);
      const context: FileContext = {
        file: target,
        isRouteFile,
        base: {
          file: target,
          appDir,
          namespace: namespaceOf(root),
          imports: importsOf(root),
          fileVariable: (name, offset) => {
            const single = variables.single.get(name);
            if (single === undefined || single.offset >= offset) return undefined;
            // Evaluated without other file variables, so two variables can never define each other.
            const { fileVariable: _ignored, ...plain } = context.base;
            const value = evaluate(single.value, { ...plain, env: new Map() });
            return value.kind === 'unknown' ? undefined : value;
          },
          property: (name) => {
            const node = properties.get(name);
            if (node === undefined) return undefined;
            const value = evaluate(node, { ...context.base, env: new Map() });
            return value.kind === 'unknown' ? undefined : value;
          },
        },
      };
      read(context, root);
    });
  };

  const include = (context: FileContext, expression: SyntaxNode, scope: LaravelScope, env: Env, at: SyntaxNode): void => {
    const target = pathOf(evaluate(expression, { ...context.base, env }));
    const included = target === undefined ? undefined : options.readFile?.(target);
    if (target === undefined || included === undefined || loading.has(target)) {
      gap(
        context,
        'laravel-route-file-unresolved',
        `The route file loaded by \`${expression.text.replace(/\s+/g, ' ').slice(0, 80)}\` could not be found, so its routes are not documented.`,
        at,
      );
      return;
    }
    loading.add(target);
    if (!loaded.includes(target)) loaded.push(target);
    withFile(target, included, true, (inner, root) => scan(inner, root, scope, new Map()));
    loading.delete(target);
  };

  const scan = (context: FileContext, node: SyntaxNode, scope: LaravelScope, env: Env): void => {
    for (const child of namedChildren(node)) visit(context, child, scope, env);
  };

  const visit = (context: FileContext, node: SyntaxNode, scope: LaravelScope, env: Env): void => {
    switch (node.type) {
      case 'comment':
      case 'string':
      case 'encapsed_string':
      case 'heredoc':
      case 'nowdoc':
      case 'text':
        return;
      case 'require_expression':
      case 'require_once_expression':
      case 'include_expression':
      case 'include_once_expression': {
        const target = namedChildren(node)[0];
        if (target !== undefined) include(context, target, scope, env, node);
        return;
      }
      case 'foreach_statement':
        if (unrollLoop(context, node, scope, env)) return;
        break;
      case 'method_declaration': {
        const name = field(node, 'name')?.text;
        if (name !== undefined && options.skipMethods?.has(`${context.file}#${name}`) && inlining.length === 0) return;
        break;
      }
      case 'scoped_call_expression':
      case 'member_call_expression':
        if (visitCall(context, node, scope, env)) return;
        break;
      default:
        break;
    }
    scan(context, node, scope, env);
  };

  /** True when the call was handled and its children must not be visited again. */
  const visitCall = (context: FileContext, node: SyntaxNode, scope: LaravelScope, env: Env): boolean => {
    const chain = staticCallChain(node);
    if (chain !== undefined) {
      const facade = chain.scope.replace(/^\\/, '');
      const imported = context.base.imports.get(facade);
      if (FACADES.has(facade) || (imported !== undefined && FACADES.has(imported))) {
        evaluateChain(context, chain.links, scope, env);
        return true;
      }
      if (facade === 'Auth' && chain.links[0]?.name === 'routes') {
        gap(
          context,
          'laravel-auth-routes-not-extracted',
          'Auth::routes() registers login, registration and password routes from the framework at runtime; they are not documented.',
          node,
        );
        return true;
      }
      if (chain.links.length === 1 && inlineStaticCall(context, facade, chain.links[0] as PhpCallLink, scope, env)) return true;
      return false;
    }

    const onVariable = variableCallChain(node);
    if (onVariable === undefined) return false;
    const first = onVariable.links[0] as PhpCallLink;
    if (onVariable.variable === 'this' && first.name === 'loadRoutesFrom') {
      // A package or module provider loading its own route file.
      const target = argumentAt(first.args, 0);
      if (target !== undefined) include(context, target.value, scope, env, node);
      return true;
    }
    if (context.isRouteFile && onVariable.variable !== 'this' && onVariable.links.some((link) => ROUTER_VERBS.has(link.name))) {
      gap(
        context,
        'laravel-route-call-not-read',
        `$${onVariable.variable}->${onVariable.links.map((link) => link.name).join('()->')}() looks like a route registered on a router ` +
          'variable; only calls on the Route facade are read, so whatever it registers is not documented.',
        node,
      );
      return true;
    }
    return false;
  };

  /**
   * `RouteServiceProvider::loadVersionAwareRoutes('web')`: a static method of a
   * class in the repository that declares routes, called with arguments whose
   * values are known. Its body is evaluated with the parameters bound.
   */
  const inlineStaticCall = (context: FileContext, written: string, link: PhpCallLink, scope: LaravelScope, env: Env): boolean => {
    if (options.classFile === undefined || options.readFile === undefined || inlining.length >= MAX_INLINE_DEPTH) return false;
    const className = resolveClassName(written, context.base);
    const target = className === undefined ? undefined : options.classFile(className);
    const text = target === undefined ? undefined : options.readFile(target);
    if (target === undefined || text === undefined || !/\bRoute\s*::/.test(text)) return false;
    const key = `${target}#${link.name}`;
    if (inlining.includes(key)) return false;

    const args = new Map<string, PhpValue>();
    for (const [index, argument] of link.args.entries()) {
      if (argument.spread) return false;
      args.set(argument.name ?? String(index), evaluate(argument.value, { ...context.base, env }));
    }
    let handled = false;
    inlining.push(key);
    withFile(target, text, false, (inner, root) => {
      const shortName = (className as string).split('\\').pop();
      const declaration = root
        .descendantsOfType('method_declaration')
        .find(
          (method) =>
            method !== null &&
            field(method, 'name')?.text === link.name &&
            field(enclosingClass(method) ?? method, 'name')?.text === shortName,
        );
      if (declaration === undefined || declaration === null) return;
      const body = field(declaration, 'body');
      if (body === undefined) return;
      const bound = new Map<string, PhpValue>();
      const parameters = field(declaration, 'parameters');
      for (const [index, parameter] of (parameters === undefined ? [] : namedChildren(parameters)).entries()) {
        const name = field(parameter, 'name')?.text.replace(/^\$/, '');
        if (name === undefined) continue;
        const given = args.get(name) ?? args.get(String(index));
        const fallback = field(parameter, 'default_value');
        const value = given ?? (fallback === undefined ? undefined : evaluate(fallback, { ...inner.base, env: new Map() }));
        if (value !== undefined && value.kind !== 'unknown') bound.set(name, value);
      }
      handled = true;
      inlined.add(key);
      scan(inner, body, scope, bound);
    });
    inlining.pop();
    return handled;
  };

  /**
   * `foreach (['ping' => PingController::class, ...] as $endpoint => $controller) { Route::... }`
   * declares the routes in the body once per element. koel's routes/subsonic.php
   * registers its whole Subsonic API this way, from an array assigned to a
   * variable at the top of the file. When the subject is such a literal, the
   * body is evaluated once per element with the loop variables bound, so
   * interpolation (`"{$endpoint}.view"`), concatenation and `X::class` actions
   * resolve. Returns false when the loop was not unrolled.
   */
  const unrollLoop = (context: FileContext, node: SyntaxNode, scope: LaravelScope, env: Env): boolean => {
    const parts = namedChildren(node).filter((child) => child.type !== 'comment');
    const subject = parts[0];
    const body = field(node, 'body') ?? parts[parts.length - 1];
    const binding = parts[1];
    if (subject === undefined || body === undefined || binding === undefined || binding.id === body.id) return false;
    if (!/\bRoute\s*::/.test(body.text)) return false;

    let keyName: string | undefined;
    let valueName: string | undefined;
    if (binding.type === 'pair') {
      const [key, value] = namedChildren(binding);
      if (key?.type !== 'variable_name' || value?.type !== 'variable_name') return false;
      keyName = key.text.replace(/^\$/, '');
      valueName = value.text.replace(/^\$/, '');
    } else if (binding.type === 'variable_name') {
      valueName = binding.text.replace(/^\$/, '');
    } else {
      return false;
    }

    const items = evaluate(subject, { ...context.base, env });
    if (items.kind !== 'array' || items.items.length > MAX_LOOP_ITERATIONS) return false;
    // Positional and keyed elements mixed: the implicit keys are not worth guessing.
    const keyed = items.items.filter((item) => item.key !== undefined).length;
    if (keyName !== undefined && keyed !== 0 && keyed !== items.items.length) return false;
    if (items.items.some((item) => !isLiteral(item.value))) return false;

    unrolling += 1;
    for (const [index, item] of items.items.entries()) {
      const bound = new Map(env);
      bound.set(valueName, item.value);
      if (keyName !== undefined) bound.set(keyName, item.key ?? { kind: 'number', value: String(index) });
      visit(context, body, scope, bound);
    }
    unrolling -= 1;
    return true;
  };

  const declarer: Declarer<FileContext> = {
    gap,
    emit: (route) => routes.push(route),
    group: (context, target, scope, env, at) => {
      const value = evaluate(target, { ...context.base, env });
      if (value.kind === 'closure') {
        const body = field(value.node, 'body');
        if (body !== undefined) visit(context, body, scope, env);
        return;
      }
      include(context, target, scope, env, at);
    },
    evalContext: (context, env) => ({ ...context.base, env }),
    unrolling: () => unrolling > 0,
  };

  const evaluateChain = (context: FileContext, links: readonly PhpCallLink[], outer: LaravelScope, env: Env): void => {
    const unknown = links.filter((link) => !KNOWN_LINKS.has(link.name) && !TERMINALS.has(link.name));
    if (unknown.length > 0) {
      gap(
        context,
        'laravel-route-call-not-read',
        `Route::${links.map((link) => link.name).join('(...)->')}(...) uses ${unknown.map((link) => `${link.name}()`).join(', ')}, ` +
          'which this reader does not know as a route declaration, so whatever it registers is not documented.',
        field((unknown[0] as PhpCallLink).node, 'name') ?? (unknown[0] as PhpCallLink).node,
      );
    }
    const terminalIndex = links.findIndex((link) => TERMINALS.has(link.name));
    // `Route::pattern(...)`, `Route::model(...)`, `Route::bind(...)`: no route declared.
    if (terminalIndex === -1) return;

    const terminal = links[terminalIndex] as PhpCallLink;
    const scope = evaluateWithScope(declarer, context, links.slice(0, terminalIndex), outer, env);
    declareResource(declarer, context, terminal, links.slice(terminalIndex + 1), scope, env);
  };

  withFile(file, contents, options.isRouteFile ?? true, (context, root) => scan(context, root, rootScope, new Map()));
  return { routes, gaps, loaded, inlined: [...inlined] };
}

type Env = ReadonlyMap<string, PhpValue>;

function isLiteral(value: PhpValue): boolean {
  return value.kind === 'string' || value.kind === 'number' || value.kind === 'class';
}

function enclosingClass(node: SyntaxNode): SyntaxNode | undefined {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type === 'class_declaration' || current.type === 'trait_declaration') return current;
  }
  return undefined;
}

/** Literal property defaults of the classes in a file: `protected $namespace = 'App\Http';`. */
function propertyDefaults(root: SyntaxNode): ReadonlyMap<string, SyntaxNode> {
  const defaults = new Map<string, SyntaxNode>();
  for (const element of root.descendantsOfType('property_element')) {
    if (element === null) continue;
    const name = field(element, 'name')?.text.replace(/^\$/, '');
    const value = field(element, 'default_value');
    if (name !== undefined && value !== undefined && !defaults.has(name)) defaults.set(name, value);
  }
  return defaults;
}
