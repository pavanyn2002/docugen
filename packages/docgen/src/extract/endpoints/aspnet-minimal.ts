import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { policyOfConvention } from './aspnet-auth.js';
import type { Authorization } from './aspnet-auth.js';
import { isEndpointHandler, readHandler } from './aspnet-handlers.js';
import { grpcEndpoints } from './aspnet-grpc.js';
import type { MappedEndpoint, MappedResult } from './aspnet-mapped.js';
import { nearest } from './aspnet-model.js';
import type { Model } from './aspnet-model.js';
import { aspNetParams } from './aspnet-routes.js';
import { conventionalRoute, routesToEntries } from './aspnet-minimal-output.js';
import type { ConventionalRoute, MinimalApiResult, Route, Router, Value } from './aspnet-minimal-output.js';
import { shapeOfProducesAttributes } from './aspnet-shapes.js';
import { hubEndpoints } from './aspnet-signalr.js';
import { isRouterType } from './aspnet-syntax.js';
import type { CsArg, CsCall, CsExpr, CsFunction, CsStmt, CsType } from './aspnet-syntax.js';
import { evaluateString, positional, visitExpressions, visitStatementExpressions } from './aspnet-values.js';

/**
 * ASP.NET Core minimal APIs: `app.MapGet("/x", handler)`, route groups, and
 * the hubs and gRPC services mapped the same way.
 *
 * The declaration is one call, but its URL is not: a group contributes a
 * prefix, groups nest, and real projects hand a group to an extension method in
 * another file (`app.MapGroup("/api").MapTodoEndpoints()`). So this is a small
 * evaluator over the syntax trees. It starts where an application object is
 * provably created (and at `Startup.Configure`), follows route builders through
 * variables, `return`s and registrar calls, and emits a route only when the
 * receiver is a builder it has actually followed there. `mapper.MapGet(...)` on
 * an unrelated object is never a route; it is reported, because it might be one.
 */

const VERBS: ReadonlyMap<string, HttpMethod> = new Map([
  ['MapGet', 'GET'],
  ['MapPost', 'POST'],
  ['MapPut', 'PUT'],
  ['MapPatch', 'PATCH'],
  ['MapDelete', 'DELETE'],
]);
const HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
/** Chained calls that say who may reach an endpoint, or what runs before it. */
const CONVENTIONS: ReadonlySet<string> = new Set([
  'RequireAuthorization', 'AllowAnonymous', 'AddEndpointFilter', 'AddEndpointFilterFactory', 'RequireRateLimiting', 'RequireCors',
]);
/** Endpoint kinds recognised but not listed as rows. */
const UNSUPPORTED: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['MapIdentityApi', ['aspnet-framework-endpoints-not-listed', 'MapIdentityApi adds the ASP.NET Core Identity endpoints (register, login, refresh and others); they are not listed.']],
  ['MapHealthChecks', ['aspnet-framework-endpoints-not-listed', 'A health-check endpoint is mapped here by the framework; it is not listed.']],
  ['MapGrpcReflectionService', ['aspnet-framework-endpoints-not-listed', 'The gRPC reflection service is mapped here by the framework; it is not listed.']],
  ['MapGrpcHealthChecksService', ['aspnet-framework-endpoints-not-listed', 'The gRPC health service is mapped here by the framework; it is not listed.']],
  ['MapFallback', ['aspnet-fallback-not-listed', 'A fallback endpoint (requests no other route matches) is mapped here; it is not listed.']],
  ['MapFallbackToController', ['aspnet-fallback-not-listed', 'A fallback to a controller action (requests no other route matches) is mapped here; it is not listed.']],
]);
/** Calls that hand back the builder they were made on, so a chain can continue through them. */
const BUILDER_PRESERVING =
  /^(?:NewVersionedApi|With[A-Z]\w*|Has[A-Z]\w*|Produces\w*|Accepts\w*|Reports?[A-Z]\w*|Disable[A-Z]\w*|Exclude[A-Z]\w*|CacheOutput|Add[A-Z]\w*|Map[A-Z]\w*|Use[A-Z]\w*|Validate\w*|Require[A-Z]\w*|Enable[A-Z]\w*|ShortCircuit)$/;
/** Framework mapping calls read directly, never as calls into an in-repo registrar. */
const FRAMEWORK_MAPPERS: ReadonlySet<string> = new Set(['Map', 'MapMethods', 'MapGroup', 'MapHub', 'MapGrpcService', 'MapControllers']);
/** Calls whose receiver is checked by the completeness audit. */
const AUDITED: ReadonlySet<string> = new Set([...VERBS.keys(), 'MapMethods', 'MapGroup', 'MapHub', 'MapGrpcService']);

const MAX_DEPTH = 12;
const MAX_EVALUATIONS = 20000;

interface Context {
  readonly file: string;
  readonly env: Map<string, Value>;
  readonly depth: number;
  readonly branches: readonly string[];
  readonly inLoop: boolean;
  readonly returns?: (Value | undefined)[];
}

export function analyseMinimalApis(model: Model, functions: readonly CsFunction[], auth: Authorization, services: ReadonlySet<string>): MinimalApiResult {
  const evaluation = new Evaluation(model, functions, auth, services);
  evaluation.run();
  return evaluation.result();
}

class Evaluation {
  private readonly routes: Route[] = [];
  private readonly gaps: Gap[] = [];
  private readonly conventional: ConventionalRoute[] = [];
  private readonly controllerConventions: { project: string; label: string }[] = [];
  private readonly authorizedProjects = new Set<string>();
  private readonly mappedTypes = new Set<CsType>();
  private readonly visitedCalls = new Set<string>();
  private readonly entered = new Set<CsFunction>();
  private readonly stack = new Set<CsFunction>();
  private readonly registrars: readonly CsFunction[];
  private readonly registrarNames: ReadonlySet<string>;
  private evaluations = 0;

  constructor(
    private readonly model: Model,
    private readonly functions: readonly CsFunction[],
    private readonly auth: Authorization,
    private readonly services: ReadonlySet<string>,
  ) {
    this.registrars = functions.filter((fn) => fn.hasBody && fn.params.some((param) => isRouterType(param.type)) && !isFrameworkDefinition(fn));
    this.registrarNames = new Set(this.registrars.map((fn) => fn.name));
  }

  run(): void {
    // 1. Functions that provably create the application or obtain one from an
    // in-repo factory (`var app = BuildApp(config)`), and Startup.Configure.
    const factories = [...new Set(this.functions.filter((fn) => fn.hasBody && fn.returnType === 'WebApplication').map((fn) => fn.name))];
    const usesFactory = (fn: CsFunction): boolean =>
      factories.some((name) => name !== fn.name && callsName(fn, name) && this.isApplicationFactory(name, fn.file));
    for (const fn of this.functions) {
      if (fn.body === undefined || isCarterModule(fn)) continue;
      if (createsApplication(fn) || usesFactory(fn)) {
        // A WebApplication adds the authorization middleware itself when authorization services are registered.
        this.authorizedProjects.add(this.model.projectOf(fn.file));
        this.entered.add(fn);
        this.evaluateFunction(fn, new Map(), 0, [], false);
        continue;
      }
      const app = fn.name === 'Configure' ? fn.params.find((param) => /^(?:IApplicationBuilder|WebApplication)$/.test(param.type)) : undefined;
      if (app === undefined) continue;
      this.entered.add(fn);
      this.evaluateFunction(fn, new Map([[app.name, newRoot(true)]]), 0, [], false);
    }

    // 2. Registrars nobody was seen calling: their routes exist, their mount point is unknown.
    const orphans = this.registrars.filter((fn) => !isCarterModule(fn));
    const called = (fn: CsFunction): boolean => orphans.some((other) => other !== fn && callsName(other, fn.name));
    for (const fn of [...orphans.filter((fn) => !called(fn)), ...orphans.filter(called)]) {
      if (this.entered.has(fn) || fn.body === undefined) continue;
      const before = this.routes.length;
      const env = new Map<string, Value>();
      for (const param of fn.params) if (isRouterType(param.type)) env.set(param.name, newRoot(false));
      this.entered.add(fn);
      this.evaluateFunction(fn, env, 0, [], false);
      if (this.routes.length === before) continue;
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'aspnet-route-group-unresolved',
        message:
          `'${fn.name}' registers endpoints on a route builder passed in by its caller, and no call to it ` +
          'could be followed. Its endpoints are listed without whatever prefix the caller mounts them under.',
        source: { file: fn.file, line: fn.line },
      });
    }

    for (const fn of this.registrars.filter(isCarterModule)) {
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'aspnet-carter-not-extracted',
        message: `'${fn.ownerType ?? fn.name}' is a Carter module. Endpoints registered through Carter are not documented.`,
        source: { file: fn.file, line: fn.line },
      });
    }
    this.markFrameworkMapped();
    this.audit();
  }

  /**
   * Services a framework definition maps itself (grpc-dotnet's
   * `MapGrpcReflectionService` maps `ReflectionServiceImpl`) are served, and
   * reported at the call site as framework endpoints; they are not unmapped.
   */
  private markFrameworkMapped(): void {
    for (const fn of this.functions.filter(isFrameworkDefinition)) {
      const visit = (expression: CsExpr): void => {
        if (expression.k !== 'call' || (expression.name !== 'MapGrpcService' && expression.name !== 'MapHub')) return;
        const generic = expression.generic[0];
        const resolved = generic === undefined ? undefined : this.model.resolveType(simpleName(generic), fn.file);
        if (resolved?.kind === 'found') for (const part of this.model.partsOf(resolved.type)) this.mappedTypes.add(part);
      };
      if (fn.body?.kind === 'expr') visitExpressions(fn.body.expr, visit);
      else for (const statement of fn.body?.statements ?? []) visitStatementExpressions(statement, visit);
    }
  }

  result(): MinimalApiResult {
    // One registrar reached from two programs reports the same thing twice.
    const seen = new Set<string>();
    const gaps = this.gaps.filter((gap) => {
      const key = [gap.kind, gap.source?.file, gap.source?.line, gap.message].join('|');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      entries: routesToEntries(this.routes),
      gaps,
      conventional: this.conventional,
      controllerConventions: this.controllerConventions,
      authorizedProjects: this.authorizedProjects,
      mappedTypes: this.mappedTypes,
    };
  }

  /** Every Map call on a receiver that was never followed to a route builder is reported. */
  private audit(): void {
    for (const fn of this.functions) {
      if (fn.body === undefined || isCarterModule(fn) || isFrameworkDefinition(fn)) continue;
      const visit = (expression: CsExpr): void => {
        if (expression.k !== 'call' || this.visitedCalls.has(`${fn.file}:${expression.offset}`)) return;
        const audited = AUDITED.has(expression.name) || (expression.name === 'Map' && isEndpointHandler(expression.args[1]?.value));
        if (!audited || expression.receiver === undefined) return;
        this.gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-route-receiver-unresolved',
          message:
            `${expression.name}(${truncate(expression.argsText)}) is called on ${describeReceiver(expression.receiver)}, which docgen could not ` +
            'follow to an application or route group, so whatever it maps is not documented.',
          source: { file: fn.file, line: expression.line },
        });
      };
      if (fn.body.kind === 'expr') visitExpressions(fn.body.expr, visit);
      else for (const statement of fn.body.statements) visitStatementExpressions(statement, visit);
    }
  }

  private evaluateFunction(fn: CsFunction, env: Map<string, Value>, depth: number, branches: readonly string[], inLoop: boolean): (Value | undefined)[] {
    const returns: (Value | undefined)[] = [];
    if (fn.body === undefined || depth > MAX_DEPTH || this.evaluations >= MAX_EVALUATIONS || this.stack.has(fn)) return returns;
    this.evaluations += 1;
    this.stack.add(fn);
    const context: Context = { file: fn.file, env, depth, branches, inLoop, returns };
    if (fn.body.kind === 'expr') returns.push(this.evaluate(fn.body.expr, context));
    else this.statements(fn.body.statements, context);
    this.stack.delete(fn);
    return returns;
  }

  private statements(statements: readonly CsStmt[], context: Context): void {
    for (const statement of statements) this.statement(statement, context);
  }

  private statement(statement: CsStmt, context: Context): void {
    switch (statement.k) {
      case 'expr':
        this.evaluate(statement.expr, context);
        return;
      case 'local': {
        const value = statement.value === undefined ? undefined : this.evaluate(statement.value, context);
        if (statement.type === 'WebApplication') context.env.set(statement.name, value?.kind === 'router' ? value : newRoot(true));
        else if (value !== undefined && value.kind !== 'lost') context.env.set(statement.name, value);
        else context.env.delete(statement.name);
        return;
      }
      case 'return':
        context.returns?.push(statement.value === undefined ? undefined : this.evaluate(statement.value, context));
        return;
      case 'if': {
        // At most one branch of an if / else-if chain runs each time the code around it does,
        // unless the chain is in a loop, where each iteration can take another branch.
        const exclusive = statement.branches.length >= 2 && !context.inLoop;
        statement.branches.forEach((branch, index) => {
          const branches = exclusive ? [...context.branches, `${context.file}@${statement.offset}#${index}`] : context.branches;
          this.statements(branch, { ...context, branches });
        });
        return;
      }
      case 'loop':
        this.statements(statement.body, { ...context, inLoop: true });
        return;
      case 'block':
        this.statements(statement.body, context);
        return;
    }
  }

  private evaluate(expression: CsExpr, context: Context): Value | undefined {
    switch (expression.k) {
      case 'name': {
        const root = context.env.get(expression.path[0] as string);
        if (expression.path.length === 1 || root === undefined) return root;
        // `app.Services`: a property of a builder leaves the routing world.
        return { kind: 'lost', after: expression.path[1] as string };
      }
      case 'call':
        return this.call(expression, context);
      case 'cast':
        return this.evaluate(expression.value, context);
      case 'assign': {
        const value = this.evaluate(expression.value, context);
        if (expression.target.k === 'name' && expression.target.path.length === 1) {
          if (value !== undefined && value.kind !== 'lost') context.env.set(expression.target.path[0] as string, value);
          else context.env.delete(expression.target.path[0] as string);
        }
        return value;
      }
      case 'other':
      case 'binary':
      case 'array':
      case 'new':
      case 'member':
        this.sideEffects(expression, context);
        return undefined;
      default:
        return undefined;
    }
  }

  /** Evaluate the sub-expressions of something this reader does not model, for the routes they map. */
  private sideEffects(expression: CsExpr, context: Context): void {
    const inner: CsExpr[] =
      expression.k === 'other' ? [...expression.inner]
      : expression.k === 'binary' ? [expression.left, expression.right]
      : expression.k === 'array' ? [...expression.items]
      : expression.k === 'new' ? [...expression.args.map((arg) => arg.value), ...expression.items]
      : expression.k === 'member' ? [expression.receiver]
      : expression.k === 'call' ? expression.args.map((arg) => arg.value)
      : [];
    for (const item of inner) this.evaluate(item, context);
  }

  private call(call: CsCall, context: Context): Value | undefined {
    const receiver = call.receiver;
    if (receiver === undefined) {
      if (this.registrarNames.has(call.name)) return this.callRegistrar(call, undefined, context, undefined);
      this.sideEffects(call, context);
      return this.isApplicationFactory(call.name, context.file) ? newRoot(true) : undefined;
    }
    if (receiver.k === 'name' && !context.env.has(receiver.path[0] as string)) {
      const owner = receiver.path.join('.');
      if (owner === 'WebApplication' && call.name === 'Create') return newRoot(true);
      if (owner === 'WebApplication' && /^Create(?:Slim|Empty)?Builder$/.test(call.name)) return { kind: 'app-builder' };
      if (this.registrarNames.has(call.name)) return this.callRegistrar(call, undefined, context, receiver.path[receiver.path.length - 1]);
      this.sideEffects(call, context);
      return undefined;
    }
    const value = this.evaluate(receiver, context);
    if (value === undefined) {
      this.sideEffects(call, context);
      return undefined;
    }
    if (value.kind === 'lost') {
      if (!CONVENTIONS.has(call.name)) return value;
      // The chain went through something not known to be a builder. A convention after
      // that point protects something, but attributing it to the nearest builder would be a guess.
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'aspnet-convention-target-unresolved',
        message:
          `${call.name}(...) is applied to the result of ${value.after}(...), which docgen could not follow to a ` +
          'route group, so the endpoints it covers are not marked.',
        source: { file: context.file, line: call.line },
      });
      return undefined;
    }
    return this.apply(call, value, context);
  }

  private apply(call: CsCall, value: Value, context: Context): Value | undefined {
    if (CONVENTIONS.has(call.name)) {
      const label = this.conventionLabel(call, context.file);
      if (value.kind === 'router') value.router.middleware.push(label);
      else if (value.kind === 'routes') for (const route of value.routes) route.middleware.push(label);
      else if (value.kind === 'controllers') this.controllerConventions.push({ project: value.project, label });
      return value;
    }
    if (call.name === 'ExcludeFromDescription') {
      if (value.kind === 'router') value.router.specExcluded = true;
      else if (value.kind === 'routes') for (const route of value.routes) route.specExcluded = true;
      return value;
    }
    // Asp.Versioning: `v1.MapGet("/items")` and `v2.MapGet("/items")` are told
    // apart by the requested API version, so they do not compete.
    if (call.name === 'HasApiVersion' || call.name === 'MapToApiVersion') {
      if (value.kind === 'router') value.router.versioned = true;
      else if (value.kind === 'routes') for (const route of value.routes) route.versioned = true;
      return value;
    }
    if (value.kind === 'routes') {
      this.declaredShapes(call, value.routes);
      return value;
    }
    if (value.kind === 'controllers') return value;
    if (value.kind === 'app-builder') return call.name === 'Build' ? newRoot(true) : undefined;
    if (value.kind !== 'router') return undefined;
    return this.applyToRouter(call, value.router, context);
  }

  private applyToRouter(call: CsCall, router: Router, context: Context): Value | undefined {
    const where = { file: context.file, line: call.line };
    const mark = (): void => {
      this.visitedCalls.add(`${context.file}:${call.offset}`);
    };
    const first = positional(call.args, 0);

    if (call.name === 'MapGroup') {
      mark();
      const prefix = evaluateString(first, this.model.constants);
      if (prefix === undefined) {
        this.unresolved(`The prefix of MapGroup(${truncate(call.argsText)})`, where);
        return { kind: 'router', router: { parent: router, prefix: '', resolved: false, middleware: [], specExcluded: false } };
      }
      return { kind: 'router', router: { parent: router, prefix, resolved: true, middleware: [], specExcluded: false } };
    }

    const mapsAnyMethod = call.name === 'Map' && isEndpointHandler(call.args[1]?.value);
    if (call.name === 'Map' && !mapsAnyMethod) return { kind: 'router', router };
    const verb = mapsAnyMethod ? 'ALL' : VERBS.get(call.name);
    if (verb !== undefined || call.name === 'MapMethods') return this.mapRoute(call, verb, router, context);

    if (call.name === 'MapHub' || call.name === 'MapGrpcService') {
      mark();
      return this.mapClass(call, router, context);
    }
    if (call.name === 'MapControllers') return { kind: 'controllers', project: this.model.projectOf(context.file) };
    const conventional = conventionalRoute(call, this.model, context.file, router);
    if (conventional !== undefined) {
      if (conventional.kind === 'route') this.conventional.push(conventional.route);
      else this.unresolved(conventional.what, where);
      return NOTHING_MAPPED;
    }
    const unsupported = UNSUPPORTED.get(call.name);
    if (unsupported !== undefined) {
      this.gaps.push({ extractor: 'endpoints', kind: unsupported[0], message: unsupported[1], source: where });
      return NOTHING_MAPPED;
    }
    if (call.name === 'UseAuthorization') this.authorizedProjects.add(this.model.projectOf(context.file));
    // `MapControllers()`, `MapRazorPages()` and the like return a builder for what
    // they mapped, not for the application: a convention chained on them must
    // not be read as covering every route.
    if (/^Map[A-Z]/.test(call.name) && !this.registrarNames.has(call.name)) return NOTHING_MAPPED;

    if ((call.name === 'UseEndpoints' || call.name === 'UseMvc' || call.name === 'UseRouter') && first?.k === 'lambda') {
      const parameter = first.params[0]?.name;
      if (parameter !== undefined) {
        const env = new Map(context.env);
        env.set(parameter, { kind: 'router', router });
        const inner: Context = { file: context.file, env, depth: context.depth, branches: context.branches, inLoop: context.inLoop };
        if (first.body.kind === 'expr') this.evaluate(first.body.expr, inner);
        else this.statements(first.body.statements, inner);
      }
      return { kind: 'router', router };
    }
    // A registrar whose result cannot be followed ends the chain: a convention after it is reported.
    if (this.registrarNames.has(call.name)) return this.callRegistrar(call, router, context, undefined) ?? { kind: 'lost', after: call.name };
    // Anything else either returns the same builder (`WithTags`, `HasApiVersion`,
    // `NewVersionedApi`) or leaves the routing world (`app.Services`).
    return BUILDER_PRESERVING.test(call.name) ? { kind: 'router', router } : { kind: 'lost', after: call.name };
  }

  private mapRoute(call: CsCall, verb: HttpMethod | undefined, router: Router, context: Context): Value {
    this.visitedCalls.add(`${context.file}:${call.offset}`);
    const where = { file: context.file, line: call.line };
    const routePath = evaluateString(positional(call.args, 0) ?? call.args[0]?.value, this.model.constants);
    if (routePath === undefined) {
      this.unresolved(`The path of ${call.name}(${truncate(call.argsText)})`, where);
      return { kind: 'routes', routes: [] };
    }
    const methods = verb !== undefined ? [verb] : literalMethods(call.args[1]?.value);
    if (methods === undefined) {
      this.unresolved(`The HTTP methods of MapMethods("${routePath}", ...)`, where);
      return { kind: 'routes', routes: [] };
    }
    const added = methods.map((method): Route => {
      const handler = readHandler(call, method, aspNetParams(routePath), context.file, { model: this.model, auth: this.auth, services: this.services });
      return {
        router,
        method,
        path: routePath,
        file: context.file,
        line: call.line,
        middleware: [...handler.guards],
        branches: context.branches,
        specExcluded: handler.specExcluded,
        ...(handler.handler === undefined ? {} : { handler: handler.handler }),
        ...(handler.requestShape === undefined ? {} : { requestShape: handler.requestShape }),
        ...(handler.responseShape === undefined ? {} : { responseShape: handler.responseShape }),
      };
    });
    this.routes.push(...added);
    return { kind: 'routes', routes: added };
  }

  private mapClass(call: CsCall, router: Router, context: Context): Value {
    const where = { file: context.file, line: call.line };
    const typeName = call.generic[0];
    let mapped: MappedResult;
    if (call.name === 'MapHub') {
      const hubPath = evaluateString(positional(call.args, 0), this.model.constants);
      if (typeName === undefined || hubPath === undefined) {
        this.unresolved(`The hub type or path of MapHub(${truncate(call.argsText)})`, where);
        return NOTHING_MAPPED;
      }
      mapped = hubEndpoints(this.model, simpleName(typeName), hubPath, where, this.auth);
    } else {
      if (typeName === undefined) {
        this.gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-grpc-service-unresolved',
          message: 'A gRPC service is mapped here without a service type argument (code-first or dynamic registration); its methods are not documented.',
          source: where,
        });
        return NOTHING_MAPPED;
      }
      mapped = grpcEndpoints(this.model, simpleName(typeName), where, this.auth);
    }
    this.gaps.push(...mapped.gaps);
    if (mapped.type !== undefined) for (const part of this.model.partsOf(mapped.type)) this.mappedTypes.add(part);
    const added = mapped.endpoints.map((endpoint: MappedEndpoint): Route => ({
      router,
      method: endpoint.method,
      path: endpoint.path,
      ...(endpoint.event === undefined ? {} : { event: endpoint.event }),
      ...(endpoint.absolute === true ? { absolute: true } : {}),
      protocol: endpoint.protocol,
      ...(endpoint.streaming === undefined ? {} : { streaming: endpoint.streaming }),
      file: endpoint.file,
      line: endpoint.line,
      middleware: [...endpoint.middleware],
      branches: context.branches,
      specExcluded: false,
      ...(endpoint.handler === undefined ? {} : { handler: endpoint.handler }),
      ...(endpoint.requestShape === undefined ? {} : { requestShape: endpoint.requestShape }),
      ...(endpoint.responseShape === undefined ? {} : { responseShape: endpoint.responseShape }),
    }));
    this.routes.push(...added);
    return { kind: 'routes', routes: added };
  }

  /** `.Produces<T>()` and `.Accepts<T>()` name a shape the handler did not. */
  private declaredShapes(call: CsCall, routes: readonly Route[]): void {
    if (call.name !== 'Produces' && call.name !== 'Accepts') return;
    const type = call.generic.length === 1 ? call.generic[0] : call.args.find((arg: CsArg) => arg.value.k === 'typeof')?.value;
    const name = typeof type === 'string' ? type : type?.k === 'typeof' ? type.type : undefined;
    if (name === undefined) return;
    if (call.name === 'Produces') {
      const status = shapeOfProducesAttributes([{ name: 'ProducesResponseType', generic: [name], args: call.args.filter((arg) => arg.value.k !== 'typeof'), argsText: '', line: call.line }]);
      if (status === undefined) return;
      for (const route of routes) route.responseShape ??= { name, kind: 'csharp' };
    } else {
      for (const route of routes) route.requestShape ??= { name, kind: 'csharp' };
    }
  }

  /**
   * Follow a call into an in-repo registrar, binding its route-builder
   * parameters to the builders the caller passes. What it returns decides what
   * a chained convention covers: `orders.MapOrdersApi().RequireAuthorization()`
   * protects the group the registrar returns, not the builder it was called on.
   */
  private callRegistrar(call: CsCall, receiver: Router | undefined, context: Context, qualifier: string | undefined): Value | undefined {
    const passed = call.args.map((arg) => this.evaluate(arg.value, context));
    const actual: (Value | undefined)[] = receiver === undefined ? passed : [{ kind: 'router', router: receiver }, ...passed];
    // Nothing that was passed is a route builder: this is some other method of the same name.
    if (!actual.some((value) => value?.kind === 'router')) return undefined;

    // Overloads share a name; the argument count tells them apart. bitwarden's
    // `WithPamDefaults(this group)` forwards to `WithPamDefaults(this group, policy, flag)`.
    const accepts = (fn: CsFunction): boolean => {
      const required = fn.params.filter((param) => !param.optional && !param.variadic).length;
      const variadic = fn.params.some((param) => param.variadic);
      return actual.length >= required && (variadic || actual.length <= fn.params.length);
    };
    const candidates = nearest(
      this.registrars.filter(
        (fn) =>
          fn.name === call.name &&
          !isCarterModule(fn) &&
          (receiver === undefined || fn.params[0]?.isThis === true) &&
          (qualifier === undefined || fn.ownerType === qualifier) &&
          accepts(fn),
      ),
      context.file,
      this.model.projectOf,
    );
    if (candidates.length !== 1) {
      if (candidates.length > 1) {
        this.gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-route-group-unresolved',
          message:
            `${call.name}(...) is declared ${candidates.length} times in this repository, so which one this call ` +
            'reaches is not established. The endpoints of each are listed without this mount prefix.',
          source: { file: context.file, line: call.line },
        });
      }
      return undefined;
    }
    const target = candidates[0] as CsFunction;
    const bound = new Map<string, Value>();
    target.params.forEach((param, index) => {
      const value = actual[index];
      if (isRouterType(param.type) && value?.kind === 'router') bound.set(param.name, value);
    });
    if (bound.size === 0) return undefined;
    this.entered.add(target);
    const returns = this.evaluateFunction(target, bound, context.depth + 1, context.branches, context.inLoop);
    const [first] = returns;
    return first !== undefined && first.kind !== 'lost' && returns.every((value) => value === first) ? first : undefined;
  }

  /**
   * `var app = BuildApp(config);` where the one in-repo `BuildApp` nearest the
   * caller returns a `WebApplication`: the result is an application whose
   * routes start at the root.
   */
  private isApplicationFactory(name: string, file: string): boolean {
    const factories = this.model.functionsNamed(name).filter((fn) => fn.hasBody && fn.returnType === 'WebApplication');
    return nearest(factories, file, this.model.projectOf).length === 1;
  }

  private conventionLabel(call: CsCall, file: string): string {
    const generic = call.generic.length === 0 ? '' : `<${call.generic.join(', ')}>`;
    const label = `${call.name}${generic}${call.argsText === '' ? '' : `(${call.argsText})`}`;
    return call.name === 'RequireAuthorization' ? this.auth.describe(label, policyOfConvention(call, this.model), file) : label;
  }

  private unresolved(what: string, where: { file: string; line: number }): void {
    this.gaps.push({
      extractor: 'endpoints',
      kind: 'aspnet-route-unresolved',
      message: `${what} is not a string literal or constant, so the endpoint is not documented.`,
      source: where,
    });
  }
}

/** The result of mapping something that is not a route this reader lists. */
const NOTHING_MAPPED: Value = Object.freeze({ kind: 'routes', routes: [] as Route[] });

function newRoot(resolved: boolean): Value {
  return { kind: 'router', router: { prefix: '', resolved, middleware: [], specExcluded: false } };
}

function isCarterModule(fn: CsFunction): boolean {
  return fn.ownerBases.some((base) => base === 'ICarterModule' || base === 'CarterModule');
}

function simpleName(type: string): string {
  return type.replace(/<[\s\S]*$/, '').split('.').pop() ?? type;
}

function truncate(text: string): string {
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

function describeReceiver(receiver: CsExpr): string {
  if (receiver.k === 'name') return `'${receiver.path.join('.')}'`;
  if (receiver.k === 'call') return `the result of ${receiver.name}(...)`;
  return 'an expression';
}

/** The application is created here: `WebApplication.Create…(…)` or a local typed `WebApplication`. */
/**
 * A repository that implements the framework itself (grpc-dotnet declares
 * `MapGrpcService<T>` and `MapGrpcReflectionService`) is not registering routes
 * with those definitions: calls to framework names are read as the
 * framework's, so those extension-method definitions are neither followed
 * nor audited. A plain static `CatalogApi.Map(group)` is still a registrar.
 */
function isFrameworkDefinition(fn: CsFunction): boolean {
  return (FRAMEWORK_MAPPERS.has(fn.name) || VERBS.has(fn.name) || UNSUPPORTED.has(fn.name)) && fn.params[0]?.isThis === true && isRouterType(fn.params[0].type);
}

function createsApplication(fn: CsFunction): boolean {
  let found = false;
  const visit = (expression: CsExpr): void => {
    if (expression.k === 'call' && expression.receiver?.k === 'name' && expression.receiver.path.join('.') === 'WebApplication' && /^Create/.test(expression.name)) found = true;
  };
  const statements = (list: readonly CsStmt[]): void => {
    for (const statement of list) {
      if (statement.k === 'local' && statement.type === 'WebApplication') found = true;
      if (statement.k === 'block' || statement.k === 'loop') statements(statement.body);
      else if (statement.k === 'if') for (const branch of statement.branches) statements(branch);
      else visitStatementExpressions(statement, visit);
    }
  };
  if (fn.body?.kind === 'block') statements(fn.body.statements);
  else if (fn.body?.kind === 'expr') visitExpressions(fn.body.expr, visit);
  return found;
}

const callCache = new WeakMap<CsFunction, ReadonlySet<string>>();

/** Whether `fn`'s body calls a function named `name`. */
function callsName(fn: CsFunction, name: string): boolean {
  let names = callCache.get(fn);
  if (names === undefined) {
    const found = new Set<string>();
    const visit = (expression: CsExpr): void => {
      if (expression.k === 'call') found.add(expression.name);
    };
    if (fn.body?.kind === 'expr') visitExpressions(fn.body.expr, visit);
    else for (const statement of fn.body?.statements ?? []) visitStatementExpressions(statement, visit);
    names = found;
    callCache.set(fn, names);
  }
  return names.has(name);
}

/** `new[] { "GET", "HEAD" }` / `[HttpMethods.Options]` → the methods; anything not made of literals → undefined. */
function literalMethods(expression: CsExpr | undefined): readonly HttpMethod[] | undefined {
  if (expression?.k !== 'array' || expression.items.length === 0) return undefined;
  const methods: HttpMethod[] = [];
  for (const item of expression.items) {
    const literal =
      item.k === 'str' ? item.value.toUpperCase()
      : item.k === 'name' && item.path.length === 2 && item.path[0] === 'HttpMethods' ? (item.path[1] as string).toUpperCase()
      : undefined;
    if (literal === undefined || !HTTP_METHODS.has(literal)) return undefined;
    methods.push(literal as HttpMethod);
  }
  return [...new Set(methods)].sort(compareStrings) as HttpMethod[];
}
