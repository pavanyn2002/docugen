import type { Gap } from '../../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../../types/entries.js';
import { joinPath } from '../paths.js';
import { endpoint } from './common.js';
import type { ReaderOutput } from './common.js';
import type { Expr, LambdaExpr, Stmt } from './model.js';
import type { JvmProgram, Scope } from './program.js';
import { exprText, lastName } from './program.js';
import type { CallExpr, CodeSite } from './walk.js';
import { chainOf, codeSites, lambdaOf, statementExprs, visitExprs } from './walk.js';

/**
 * Spring functional endpoints (WebFlux and WebMvc.fn): the
 * `RouterFunctions.route()` builder, the older `route(GET("/x"), handler)`
 * composition, and the Kotlin `router { }` / `coRouter { }` DSL, with `nest`,
 * `path(...)` and `"/prefix".nest { }` prefixes.
 *
 * A router built in a method that another router includes (`add(other())`,
 * `nest(path("/a"), this::other)`) is read through the including router, so
 * its routes carry the prefix they are served under and are not repeated
 * without it. A router held in a local variable
 * (`var posts = route(...); return nest(path("/posts"), posts);`) is read
 * where the variable is used, with the prefix it is used under.
 */

const VERBS: ReadonlyMap<string, HttpMethod> = new Map([
  ['GET', 'GET'],
  ['POST', 'POST'],
  ['PUT', 'PUT'],
  ['DELETE', 'DELETE'],
  ['PATCH', 'PATCH'],
  ['HEAD', 'HEAD'],
  ['OPTIONS', 'OPTIONS'],
]);

/** Builder calls that add no route. */
const NEUTRAL = new Set(['build', 'filter', 'before', 'after', 'onError', 'withAttribute', 'withAttributes', 'resources', 'resource', 'apply', 'also', 'let', 'run']);

interface Context {
  readonly program: JvmProgram;
  readonly site: CodeSite;
  readonly scope: Scope;
  readonly entries: EndpointEntry[];
  readonly gaps: Gap[];
  /** Methods already being expanded, to stop recursion. */
  readonly expanding: ReadonlySet<string>;
  /** Method keys included by another router. */
  readonly included: Set<string>;
  /** Local variables of the site assigned once, to a call. */
  readonly locals: ReadonlyMap<string, Expr>;
}

export function readFunctionalRoutes(program: JvmProgram): ReaderOutput {
  const sites = codeSites(program.files);
  const bySite = new Map<string, { entries: EndpointEntry[]; gaps: Gap[] }>();
  const included = new Set<string>();
  for (const site of sites) {
    const entries: EndpointEntry[] = [];
    const gaps: Gap[] = [];
    const locals = singleAssignedLocals(site.body);
    const context: Context = {
      program,
      site,
      scope: { file: site.file, ...(site.type === undefined ? {} : { type: site.type }) },
      entries,
      gaps,
      expanding: new Set([site.key]),
      included,
      locals,
    };
    // A local that is used is read where it is used, not where it is assigned.
    const used = usedLocals(site.body, locals);
    const roots = statementExprs(site.body).filter((expr) => ![...used].some((name) => locals.get(name) === expr));
    visitExprs(roots, (expr) => {
      if (expr.kind === 'name' && expr.path.length === 1 && used.has(expr.path[0] as string)) return readLocal(context, expr.path[0] as string, '');
      if (expr.kind !== 'call') return false;
      return readRouterRoot(context, expr, '');
    });
    bySite.set(site.key, { entries, gaps });
  }
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  for (const [key, result] of bySite) {
    if (included.has(key)) continue;
    entries.push(...result.entries);
    gaps.push(...result.gaps);
  }
  return { entries, gaps };
}

/** Top-level `let` statements of a body whose name is assigned exactly once, to a call. */
function singleAssignedLocals(body: readonly Stmt[]): ReadonlyMap<string, Expr> {
  const counts = new Map<string, number>();
  const values = new Map<string, Expr>();
  for (const statement of body) {
    if (statement.kind !== 'let') continue;
    counts.set(statement.name, (counts.get(statement.name) ?? 0) + 1);
    if (statement.value?.kind === 'call') values.set(statement.name, statement.value);
  }
  // Assignments are kept as raw text (`other`); any that writes the name disqualifies it.
  const texts: string[] = [];
  const collect = (statements: readonly Stmt[]): void => {
    for (const statement of statements) {
      if (statement.kind === 'other') texts.push(statement.text);
      else if (statement.kind === 'if') {
        collect(statement.then);
        collect(statement.otherwise);
      } else if (statement.kind === 'loop') collect(statement.body);
    }
  };
  collect(body);
  visitExprs(statementExprs(body), (expr) => {
    if (expr.kind === 'other') texts.push(expr.text);
    return false;
  });
  const reassigned = (name: string): boolean =>
    texts.some((text) => {
      const trimmed = text.trimStart();
      if (!trimmed.startsWith(name)) return false;
      return /^\s*[-+*/]?=(?!=)/.test(trimmed.slice(name.length));
    });
  return new Map([...values].filter(([name]) => counts.get(name) === 1 && !reassigned(name)));
}

/** Locals whose name appears in an expression of the body other than their own assignment. */
function usedLocals(body: readonly Stmt[], locals: ReadonlyMap<string, Expr>): ReadonlySet<string> {
  const used = new Set<string>();
  visitExprs(statementExprs(body), (expr) => {
    if (expr.kind === 'name' && expr.path.length === 1 && locals.has(expr.path[0] as string)) used.add(expr.path[0] as string);
    return false;
  });
  return used;
}

/** Read the router held in local `name` under `prefix`; false when it holds no router docgen reads. */
function readLocal(context: Context, name: string, prefix: string): boolean {
  const value = context.locals.get(name);
  const key = `${context.site.key}#local:${name}`;
  if (value?.kind !== 'call' || context.expanding.has(key)) return false;
  return readRouterRoot({ ...context, expanding: new Set([...context.expanding, key]) }, value, prefix);
}

/** If `expr` builds a router, read it whole and return true. */
function readRouterRoot(context: Context, expr: CallExpr, prefix: string): boolean {
  const chain = chainOf(expr);
  const first = chain.calls[0];
  if (first === undefined) return false;
  const rootName = chain.root === undefined ? undefined : lastName(chain.root);

  // Kotlin DSL: router { ... } / coRouter { ... }
  if ((first.name === 'router' || first.name === 'coRouter') && first.lambda !== undefined && chain.root === undefined) {
    readDsl(context, first.lambda, prefix);
    readChainTail(context, chain.calls.slice(1), prefix);
    return true;
  }
  // RouterFunctions.route() builder.
  if (first.name === 'route' && first.args.length === 0 && (chain.root === undefined || rootName === 'RouterFunctions')) {
    readBuilderCalls(context, chain.calls.slice(1), prefix);
    return true;
  }
  // route(GET("/x"), handler), nest(path("/a"), router)
  if ((first.name === 'route' || first.name === 'nest') && first.args.length === 2 && (chain.root === undefined || rootName === 'RouterFunctions')) {
    readComposed(context, first, prefix);
    readChainTail(context, chain.calls.slice(1), prefix);
    return true;
  }
  return false;
}

/** `.andRoute(pred, h)`, `.and(router)`, `.andNest(pred, router)`, `.andOther(router)` after a composed root. */
function readChainTail(context: Context, calls: readonly CallExpr[], prefix: string): void {
  for (const call of calls) {
    if (call.name === 'andRoute' && call.args.length === 2) readComposed(context, { ...call, name: 'route' }, prefix);
    else if (call.name === 'andNest' && call.args.length === 2) readComposed(context, { ...call, name: 'nest' }, prefix);
    else if ((call.name === 'and' || call.name === 'andOther' || call.name === 'plus') && call.args.length === 1) {
      readIncluded(context, call.args[0]?.value as Expr, prefix, call);
    }
  }
}

function readComposed(context: Context, call: CallExpr, prefix: string): void {
  const predicate = call.args[0]?.value as Expr;
  const target = call.args[1]?.value as Expr;
  const routes = readPredicate(context, predicate);
  if (routes === undefined) {
    unresolved(context, call, `the request predicate '${exprText(predicate)}'`);
    return;
  }
  if (call.name === 'nest') {
    for (const route of routes) readIncluded(context, target, joinPath(prefix, route.path ?? ''), call);
    return;
  }
  for (const route of routes) addRoute(context, route.methods, joinPath(prefix, route.path ?? ''), call);
}

interface PredicateRoute {
  readonly methods: readonly HttpMethod[];
  readonly path?: string;
}

/**
 * `GET("/x")`, `path("/a").and(accept(JSON))`, `method(HttpMethod.POST)`,
 * `GET("/a").or(GET("/b"))`. Content negotiation predicates narrow a route
 * without changing its method or path. Undefined when not readable.
 */
function readPredicate(context: Context, expr: Expr): PredicateRoute[] | undefined {
  if (expr.kind === 'string') {
    const value = context.program.evalString(expr, context.scope);
    return value === undefined ? undefined : [{ methods: ['ALL'], path: value }];
  }
  if (expr.kind !== 'call') return undefined;
  if ((expr.name === 'and' || expr.name === 'or') && expr.args.length === 1 && expr.target !== undefined) {
    const left = readPredicate(context, expr.target);
    const right = readPredicate(context, expr.args[0]?.value as Expr);
    if (left === undefined || right === undefined) return undefined;
    if (expr.name === 'or') return [...left, ...right];
    const merged: PredicateRoute[] = [];
    for (const a of left) {
      for (const b of right) {
        const methods = a.methods.includes('ALL') ? b.methods : b.methods.includes('ALL') ? a.methods : a.methods.filter((method) => b.methods.includes(method));
        if (a.path !== undefined && b.path !== undefined) return undefined;
        merged.push({ methods, ...(a.path ?? b.path) === undefined ? {} : { path: (a.path ?? b.path) as string } });
      }
    }
    return merged;
  }
  const targetName = expr.target === undefined ? undefined : lastName(expr.target);
  if (expr.target !== undefined && targetName !== 'RequestPredicates') return undefined;
  const verb = VERBS.get(expr.name);
  if (verb !== undefined) {
    if (expr.args.length === 0) return [{ methods: [verb] }];
    const value = context.program.evalString(expr.args[0]?.value, context.scope);
    return value === undefined ? undefined : [{ methods: [verb], path: value }];
  }
  if (expr.name === 'path' && expr.args.length === 1) {
    const value = context.program.evalString(expr.args[0]?.value, context.scope);
    return value === undefined ? undefined : [{ methods: ['ALL'], path: value }];
  }
  if (expr.name === 'method' && expr.args.length === 1) {
    const name = lastName(expr.args[0]?.value as Expr);
    const method = name === undefined ? undefined : VERBS.get(name.toUpperCase());
    return method === undefined ? undefined : [{ methods: [method] }];
  }
  if (['accept', 'contentType', 'headers', 'queryParam', 'param', 'all'].includes(expr.name)) return [{ methods: ['ALL'] }];
  return undefined;
}

/** Builder calls after `route()`: `.GET(...)`, `.path(...)`, `.nest(...)`, `.add(...)`. */
function readBuilderCalls(context: Context, calls: readonly CallExpr[], prefix: string): void {
  for (const call of calls) readBuilderCall(context, call, prefix);
}

function readBuilderCall(context: Context, call: CallExpr, prefix: string): void {
  const verb = VERBS.get(call.name);
  if (verb !== undefined) {
    readVerb(context, call, verb, prefix);
    return;
  }
  if (NEUTRAL.has(call.name)) return;
  if (call.name === 'route' && call.args.length === 2) {
    readComposed(context, call, prefix);
    return;
  }
  if (call.name === 'add' && call.args.length === 1) {
    readIncluded(context, call.args[0]?.value as Expr, prefix, call);
    return;
  }
  if ((call.name === 'path' || call.name === 'nest') && call.args.length === 2) {
    const first = call.args[0]?.value as Expr;
    const routes = call.name === 'path'
      ? (() => {
          const value = context.program.evalString(first, context.scope);
          return value === undefined ? undefined : [{ methods: ['ALL'] as HttpMethod[], path: value }];
        })()
      : readPredicate(context, first);
    if (routes === undefined) {
      unresolved(context, call, `the ${call.name}() prefix '${exprText(first)}'`);
      return;
    }
    for (const route of routes) readNested(context, call.args[1]?.value as Expr, joinPath(prefix, route.path ?? ''), call);
    return;
  }
  unresolved(context, call, `the builder call '${call.name}(...)'`);
}

/** `GET("/x", handler)`, `GET("/x", predicate, handler)`, `GET(handler)`, Kotlin `GET("/x") { }`. */
function readVerb(context: Context, call: CallExpr, verb: HttpMethod, prefix: string): void {
  const args = call.args.map((arg) => arg.value);
  const handlerCount = call.lambda === undefined ? 1 : 0;
  if (args.length === handlerCount && (args.length === 0 || (args[0] as Expr).kind !== 'string')) {
    // `GET(handler)`: every path under the current prefix.
    addRoute(context, [verb], prefix === '' ? '/' : prefix, call);
    return;
  }
  const first = args[0] as Expr;
  const routes = readPredicate(context, first);
  if (routes === undefined) {
    unresolved(context, call, `the path '${exprText(first)}'`);
    return;
  }
  for (const route of routes) addRoute(context, [verb], joinPath(prefix, route.path ?? ''), call);
}

/** The second argument of `path` / `nest`: a builder lambda, or a supplier of a router. */
function readNested(context: Context, target: Expr | undefined, prefix: string, call: CallExpr): void {
  if (target === undefined) {
    if (call.lambda !== undefined) readDsl(context, call.lambda, prefix);
    return;
  }
  if (target.kind === 'lambda' && target.params.length === 1) {
    const builder = target.params[0] as string;
    for (const expr of statementExprs(target.body)) {
      if (expr.kind !== 'call') continue;
      const chain = chainOf(expr);
      if (chain.root !== undefined && lastName(chain.root) === builder) readBuilderCalls(context, chain.calls, prefix);
      else readIncluded(context, expr, prefix, call);
    }
    return;
  }
  readIncluded(context, target, prefix, call);
}

/**
 * A router included in another: an inline router expression, a supplier
 * lambda returning one, or a call / reference to a method in the same class
 * that builds one.
 */
function readIncluded(context: Context, target: Expr | undefined, prefix: string, call: CallExpr): void {
  if (target === undefined) return;
  if (target.kind === 'lambda' && target.params.length === 0) {
    for (const expr of statementExprs(target.body)) readIncluded(context, expr, prefix, call);
    return;
  }
  if (target.kind === 'call' && readRouterRoot(context, target, prefix)) return;
  if (target.kind === 'name' && target.path.length === 1 && readLocal(context, target.path[0] as string, prefix)) return;
  const methodName = target.kind === 'ref'
    ? target.name
    : target.kind === 'call' && target.args.length === 0 && (target.target === undefined || lastName(target.target) === 'this')
      ? target.name
      : undefined;
  const methods = context.site.type?.methods ?? context.site.file.functions;
  const method = methodName === undefined ? undefined : methods.find((candidate) => candidate.name === methodName && candidate.body !== undefined);
  if (method?.body !== undefined) {
    const key = context.site.type === undefined
      ? `${context.site.file.file}#${method.name}#${method.line}`
      : `${context.site.file.file}#${context.site.type.nestedName}.${method.name}#${method.line}`;
    if (context.expanding.has(key)) return;
    context.included.add(key);
    const inner: Context = { ...context, expanding: new Set([...context.expanding, key]) };
    visitExprs(statementExprs(method.body), (expr) => expr.kind === 'call' && readRouterRoot(inner, expr, prefix));
    return;
  }
  unresolved(context, call, `the included router '${exprText(target)}'`);
}

/** Kotlin `router { }` DSL body. */
function readDsl(context: Context, lambda: LambdaExpr, prefix: string): void {
  for (const expr of statementExprs(lambda.body)) {
    if (expr.kind !== 'call') continue;
    readDslCall(context, expr, prefix);
  }
}

function readDslCall(context: Context, call: CallExpr, prefix: string): void {
  const verb = VERBS.get(call.name);
  if (verb !== undefined && call.target === undefined) {
    readVerb(context, call, verb, prefix);
    return;
  }
  if (call.name === 'nest' && call.lambda !== undefined && call.target !== undefined) {
    const routes = readPredicate(context, call.target);
    if (routes === undefined) {
      unresolved(context, call, `the nest() prefix '${exprText(call.target)}'`);
      return;
    }
    for (const route of routes) readDsl(context, call.lambda, joinPath(prefix, route.path ?? ''));
    return;
  }
  if ((call.name === 'add' || call.name === 'plus') && call.args.length === 1) {
    readIncluded(context, call.args[0]?.value as Expr, prefix, call);
    return;
  }
  if (NEUTRAL.has(call.name) || call.target !== undefined) return;
  // An unknown call carrying a lambda may wrap routes; they are read, and the
  // wrapper is reported because its effect on them is unknown.
  const lambda = lambdaOf(call);
  if (lambda !== undefined) {
    const before = context.entries.length;
    readDsl(context, lambda, prefix);
    if (context.entries.length > before) unresolved(context, call, `the wrapping call '${call.name}(...)', whose effect on the routes inside is not modelled`);
  }
}

function addRoute(context: Context, methods: readonly HttpMethod[], routePath: string, call: CallExpr): void {
  for (const method of methods) {
    context.entries.push(
      endpoint({
        method,
        path: routePath,
        file: context.site.file.file,
        line: call.line,
        middleware: [],
      }),
    );
  }
}

function unresolved(context: Context, call: CallExpr, what: string): void {
  context.gaps.push({
    extractor: 'endpoints',
    kind: 'functional-route-unresolved',
    message:
      `A functional router uses ${what}, which docgen could not evaluate, so the route(s) it declares are not documented ` +
      'or are documented without this part.',
    source: { file: context.site.file.file, line: call.line },
  });
}
