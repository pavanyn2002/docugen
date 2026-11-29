import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { evaluateCSharpString } from '../csharp-constants.js';
import type { CSharpConstants } from '../csharp-constants.js';
import { compact, enclosingType, topLevelRanges } from '../csharp-source.js';
import type { CSharpSource } from '../csharp-source.js';
import { chainRootBefore, enclosingFunction, readChainAt, readExclusiveBranches, readFunctions } from './aspnet-chains.js';
import type { Chain, ChainCall, CSharpFunction, ExclusiveBranch } from './aspnet-chains.js';
import { aspNetParams } from './aspnet-routes.js';
import { joinPath } from './paths.js';

/**
 * ASP.NET Core minimal APIs: `app.MapGet("/x", handler)` and route groups.
 *
 * The declaration is one call, but its URL is not: a group contributes a
 * prefix, groups nest, and real projects hand a group to an extension method in
 * another file (`todos.MapTodos()`). So this is a small evaluator rather than a
 * pattern match. It starts where an application object is provably created,
 * follows route builders through variables and registrar calls, and emits a
 * route only when the receiver is a builder it has actually followed there.
 * `mapper.MapGet(...)` on some unrelated object is never a route.
 */

export interface MinimalApiResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

interface Router {
  readonly parent?: Router;
  readonly prefix: string;
  readonly resolved: boolean;
  /** Conventions applied to the group; they cover every route in it, whenever added. */
  readonly middleware: string[];
}

interface Route {
  readonly router: Router;
  readonly method: HttpMethod;
  readonly path: string;
  readonly file: string;
  readonly line: number;
  readonly middleware: string[];
  /** The if/else branches the registration runs under, including those around the registrar calls that reached it. */
  readonly branches: readonly string[];
}

type Value = { readonly kind: 'router'; readonly router: Router } | { readonly kind: 'routes'; readonly routes: Route[] };

interface FileModel {
  readonly source: CSharpSource;
  readonly functions: readonly CSharpFunction[];
  readonly chains: readonly Chain[];
  /** Application objects provably created here: name and the offset of the declaration. */
  readonly roots: readonly { readonly name: string; readonly offset: number }[];
}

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
  'RequireAuthorization',
  'AllowAnonymous',
  'AddEndpointFilter',
  'RequireRateLimiting',
  'RequireCors',
]);
/** Endpoint kinds this reader recognises but cannot describe as method-and-path rows. */
const UNSUPPORTED: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['MapHub', ['aspnet-hub-not-extracted', 'A SignalR hub is mapped here; its methods are not HTTP endpoints and are not documented.']],
  ['MapGrpcService', ['aspnet-grpc-not-extracted', 'A gRPC service is mapped here; its RPC methods are not documented.']],
  ['MapControllerRoute', ['aspnet-conventional-routes-not-extracted', 'Controllers are routed by a conventional pattern here. Actions without route attributes are reachable through it but are not documented.']],
  ['MapDefaultControllerRoute', ['aspnet-conventional-routes-not-extracted', 'Controllers are routed by the default conventional pattern here. Actions without route attributes are reachable through it but are not documented.']],
  ['MapAreaControllerRoute', ['aspnet-conventional-routes-not-extracted', 'Controllers are routed by a conventional area pattern here. Actions without route attributes are reachable through it but are not documented.']],
  ['MapIdentityApi', ['aspnet-framework-endpoints-not-listed', 'MapIdentityApi adds the ASP.NET Core Identity endpoints (register, login, refresh and others); they are not listed.']],
  ['MapHealthChecks', ['aspnet-framework-endpoints-not-listed', 'A health-check endpoint is mapped here by the framework; it is not listed.']],
]);

/** Calls that hand back the builder they were made on, so a chain can continue through them. */
const BUILDER_PRESERVING =
  /^(?:NewVersionedApi|With[A-Z]\w*|Has[A-Z]\w*|Produces\w*|Accepts\w*|Reports?[A-Z]\w*|Disable[A-Z]\w*|Exclude[A-Z]\w*|CacheOutput|Add[A-Z]\w*|Map[A-Z]\w*|Use[A-Z]\w*|Validate\w*)$/;
/** A lambda with no parameters or typed parameters: a request handler, not a pipeline branch. */
const ENDPOINT_HANDLER = /^(?:async\s+)?(?:static\s+)?(?:[\w<>,.?[\]\s]+\s)?\(\s*(?:\)|[^)]*[\w>\]?]\s+[A-Za-z_@]\w*\s*[,)])/;

const MAX_DEPTH = 12;
const MAX_EVALUATIONS = 5000;

const ROOT_BUILDER = /\b([A-Za-z_]\w*)\s*=\s*WebApplication\s*\.\s*Create(?:Slim|Empty)?Builder\s*\(/g;
const DIRECT_ROOT = /\b([A-Za-z_]\w*)\s*=\s*(?:await\s+)?WebApplication\s*\.\s*Create\s*\(/g;
const TYPED_ROOT = /\bWebApplication\s+([A-Za-z_]\w*)\s*=/g;

function readRoots(source: CSharpSource): FileModel['roots'] {
  const { flat } = source;
  const roots: { name: string; offset: number }[] = [];
  const collect = (pattern: RegExp): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(flat)) !== null) roots.push({ name: match[1] as string, offset: match.index });
  };
  collect(DIRECT_ROOT);
  collect(TYPED_ROOT);

  // `var app = builder.Build()` proves an application only when `builder` is
  // itself a WebApplicationBuilder; many unrelated builders have a Build().
  ROOT_BUILDER.lastIndex = 0;
  let builder: RegExpExecArray | null;
  while ((builder = ROOT_BUILDER.exec(flat)) !== null) {
    const built = new RegExp(`\\b([A-Za-z_]\\w*)\\s*=\\s*${builder[1] as string}\\s*\\.\\s*Build\\s*\\(`, 'g');
    collect(built);
  }
  return roots.sort((a, b) => a.offset - b.offset);
}

export function analyseMinimalApis(
  sources: readonly CSharpSource[],
  constants: CSharpConstants,
): MinimalApiResult {
  const withFunctions = sources.map((source) => ({ source, functions: readFunctions(source) }));
  const allFunctions = withFunctions.flatMap((item) => item.functions);
  const registrars = allFunctions.filter((fn) => fn.parameters.some((parameter) => parameter.isRouter));
  const registrarNames = [...new Set(registrars.map((fn) => fn.name))].sort(compareStrings);

  const linkPattern = new RegExp(
    // Conventions are links too: `group.RequireAuthorization();` as a statement
    // of its own protects every route of the group.
    `\\.\\s*(?:Map[A-Z]\\w*|Map|UseEndpoints|NewVersionedApi|${[...CONVENTIONS, ...registrarNames].join('|')})\\s*(?:<[^<>()]*>)?\\s*\\(`,
    'g',
  );
  const barePattern =
    registrarNames.length === 0
      ? undefined
      : new RegExp(`(?<![.\\w])(?:[A-Za-z_]\\w*\\s*\\.\\s*)?(?:${registrarNames.join('|')})\\s*\\(`, 'g');

  const models: FileModel[] = withFunctions.map(({ source, functions }) => {
    const starts = new Set<number>();
    linkPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = linkPattern.exec(source.masked)) !== null) {
      const root = chainRootBefore(source.masked, match.index);
      if (root !== undefined) starts.add(root);
    }
    if (barePattern !== undefined) {
      barePattern.lastIndex = 0;
      while ((match = barePattern.exec(source.masked)) !== null) {
        // The registrar's own declaration is not a call to it.
        if (functions.some((fn) => fn.nameStart >= match!.index && fn.nameStart < match!.index + match![0].length)) continue;
        starts.add(match.index);
      }
    }
    const chains = [...starts]
      .sort((a, b) => a - b)
      .map((start) => readChainAt(source, start))
      .filter((chain): chain is Chain => chain !== undefined);
    return { source, functions, chains: withoutNested(chains), roots: readRoots(source) };
  });

  const state = new Evaluation(models, registrars, constants);
  state.run();
  return state.result();
}

/** A chain that starts inside the first link of another is the same chain, found twice. */
function withoutNested(chains: readonly Chain[]): readonly Chain[] {
  return chains.filter(
    (chain) =>
      !chains.some(
        (other) =>
          other !== chain &&
          other.rootStart < chain.rootStart &&
          chain.rootStart < other.end &&
          !other.calls.some(
            (call) => call.argsStart !== undefined && chain.rootStart >= call.argsStart && chain.rootStart < (call.argsEnd as number),
          ),
      ),
  );
}

class Evaluation {
  private readonly routes: Route[] = [];
  private readonly gaps: Gap[] = [];
  private readonly entered = new Set<CSharpFunction>();
  private readonly stack = new Set<CSharpFunction>();
  private evaluations = 0;
  /** Branches around the registrar calls being followed. */
  private branchContext: readonly string[] = [];
  private readonly branchCache = new Map<FileModel, readonly ExclusiveBranch[]>();

  constructor(
    private readonly models: readonly FileModel[],
    private readonly registrars: readonly CSharpFunction[],
    private readonly constants: CSharpConstants,
  ) {}

  run(): void {
    // 1. Scopes that provably create the application, and Startup.Configure.
    for (const model of this.models) {
      const scopes = new Set<CSharpFunction | undefined>();
      for (const root of model.roots) scopes.add(enclosingFunction(model.functions, root.offset));
      for (const scope of [...scopes].sort((a, b) => (a?.bodyStart ?? -1) - (b?.bodyStart ?? -1))) {
        const env = new Map<string, Value>();
        for (const root of model.roots) {
          if (enclosingFunction(model.functions, root.offset) === scope) env.set(root.name, newRoot(true));
        }
        if (scope !== undefined) this.entered.add(scope);
        this.evaluateScope(model, scope, env, 0);
      }
      for (const fn of model.functions) {
        if (fn.name !== 'Configure' || this.entered.has(fn) || isCarterModule(fn)) continue;
        const app = fn.parameters.find((parameter) => parameter.type === 'IApplicationBuilder' || parameter.type === 'WebApplication');
        if (app === undefined) continue;
        this.entered.add(fn);
        this.evaluateScope(model, fn, new Map([[app.name, newRoot(true)]]), 0);
      }
    }

    // 2. Registrars nobody was seen calling: their routes exist, their mount point is unknown.
    const orphans = this.registrars
      .filter((fn) => !isCarterModule(fn))
      .sort((a, b) => compareStrings(a.file, b.file) || a.bodyStart - b.bodyStart);
    const calledByAnother = (fn: CSharpFunction): boolean =>
      orphans.some((other) => other !== fn && this.bodyOf(other).search(new RegExp(`\\b${fn.name}\\s*\\(`)) !== -1);
    for (const fn of [...orphans.filter((fn) => !calledByAnother(fn)), ...orphans.filter(calledByAnother)]) {
      if (this.entered.has(fn)) continue;
      const before = this.routes.length;
      const env = new Map<string, Value>();
      for (const parameter of fn.parameters) if (parameter.isRouter) env.set(parameter.name, newRoot(false));
      this.entered.add(fn);
      this.evaluateScope(this.modelOf(fn), fn, env, 0);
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
  }

  result(): MinimalApiResult {
    const entries = this.routes.map((route): EndpointEntry => {
      const chain = ancestry(route.router);
      const fullPath = joinPath(chain.map((router) => router.prefix).join('/'), route.path);
      const inherited = chain.flatMap((router) => router.middleware);
      const all = [...inherited, ...route.middleware];
      // An endpoint marked anonymous is reachable without credentials whatever its group requires.
      const middleware = route.middleware.includes('AllowAnonymous') ? ['AllowAnonymous'] : [...new Set(all)];
      return {
        id: `endpoint:${route.method}:${fullPath}`,
        source: { file: route.file, line: route.line },
        extractionMethod: 'regex',
        certainty: 'low',
        method: route.method,
        path: fullPath,
        params: aspNetParams(fullPath),
        middleware,
        ...(chain.every((router) => router.resolved) ? {} : { finalPathResolved: false }),
        ...(route.branches.length === 0 ? {} : { exclusiveBranches: route.branches }),
      };
    });
    // One registrar reached from two programs reports the same thing twice.
    const seen = new Set<string>();
    const gaps = this.gaps.filter((gap) => {
      const key = [gap.kind, gap.source?.file, gap.source?.line, gap.message].join('|');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return { entries: distinctRoutes(entries), gaps };
  }

  private modelOf(fn: CSharpFunction): FileModel {
    return this.models.find((model) => model.functions.includes(fn)) as FileModel;
  }

  private bodyOf(fn: CSharpFunction): string {
    return this.modelOf(fn).source.masked.slice(fn.bodyStart, fn.bodyEnd);
  }

  /** Evaluate the chains written directly in `scope` (undefined = top-level statements). */
  private evaluateScope(model: FileModel, scope: CSharpFunction | undefined, env: Map<string, Value>, depth: number): void {
    if (depth > MAX_DEPTH || this.evaluations >= MAX_EVALUATIONS) return;
    this.evaluations += 1;
    if (scope !== undefined) {
      if (this.stack.has(scope)) return;
      this.stack.add(scope);
    }
    for (const chain of model.chains) {
      if (enclosingFunction(model.functions, chain.rootStart) !== scope) continue;
      const value = this.evaluateChain(model, chain, env, depth);
      if (chain.assignedTo !== undefined && value?.kind === 'router') env.set(chain.assignedTo, value);
    }
    if (scope !== undefined) this.stack.delete(scope);
  }

  private evaluateChain(model: FileModel, chain: Chain, env: Map<string, Value>, depth: number): Value | undefined {
    let current: Value | undefined = env.get(chain.rootName);
    let calls = chain.calls;

    // `MapTodos(app)` / `TodoEndpoints.MapTodos(app.MapGroup("/x"))`: the builder is an argument.
    const first = calls[0];
    if (current === undefined) {
      const staticCall = first?.start === chain.rootStart ? first : calls.length > 0 && this.isRegistrar(first as ChainCall) ? first : undefined;
      if (staticCall === undefined || staticCall.argsStart === undefined) return undefined;
      return this.callRegistrar(model, staticCall, undefined, env, depth);
    }
    if (first?.start === chain.rootStart) calls = calls.slice(1);

    for (const [index, call] of calls.entries()) {
      if (current === undefined) {
        // The chain went through something whose result is not known to be a
        // builder. A convention after that point protects something, but
        // attributing it to the nearest builder would be a guess.
        const lost = calls.slice(index).find((later) => CONVENTIONS.has(later.name));
        if (lost !== undefined) {
          this.gaps.push({
            extractor: 'endpoints',
            kind: 'aspnet-convention-target-unresolved',
            message:
              `${lost.name}(...) is applied to the result of ${(calls[index - 1] as ChainCall).name}(...), which docgen ` +
              'could not follow to a route group, so the endpoints it covers are not marked.',
            source: { file: model.source.file, line: lost.line },
          });
        }
        return undefined;
      }
      current = this.applyCall(model, call, current, env, depth);
    }
    return current;
  }

  /** Authorization attributes on a route handler: a lambda's own, or those of the method it names. */
  private handlerGuards(model: FileModel, handler: string | undefined): readonly string[] {
    if (handler === undefined) return [];
    const inline = leadingAttributes(handler);
    if (inline.length > 0) return inline.filter(isGuard).map(describeGuardText);

    // A method group: `Handlers.Get` or `Get`. Followed only when exactly one
    // method in the repository can be meant; otherwise nothing is claimed.
    const group = /^(?:([A-Za-z_]\w*)\s*\.\s*)?([A-Za-z_]\w*)$/.exec(handler.trim());
    if (group === null) return [];
    const owner = group[1];
    const name = group[2] as string;
    const declared = new RegExp(`\\b${name}\\s*(?:<[^<>()]*>)?\\s*\\(`, 'g');
    const candidates: { source: CSharpSource; boundary: number; nameStart: number }[] = [];
    for (const candidate of this.models) {
      if (owner === undefined && candidate !== model) continue;
      const { source } = candidate;
      declared.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = declared.exec(source.flat)) !== null) {
        // A declaration is `<modifiers> <return type> Name(`; a call is not
        // preceded by a type. Attribute lists are blank in `flat`, so the scan
        // back to the previous statement or member passes over them.
        const before = source.flat.slice(0, match.index);
        const boundary = Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}'));
        const lead = before.slice(boundary + 1);
        if (!/^[\s\w<>[\],.?]*[\w>\]?]\s+$/.test(lead) || /\b(?:new|return|await|throw|yield)\b/.test(lead)) continue;
        if (owner !== undefined && enclosingType(source, match.index)?.name !== owner) continue;
        candidates.push({ source, boundary, nameStart: match.index });
      }
    }
    if (candidates.length !== 1) return [];
    const { source, boundary, nameStart } = candidates[0] as (typeof candidates)[number];
    return source.attributes
      .filter((attribute) => attribute.start > boundary && attribute.end < nameStart)
      .map((attribute) => ({ name: attribute.name, args: attribute.args ?? '' }))
      .filter(isGuard)
      .map(describeGuardText);
  }

  private isRegistrar(call: ChainCall): boolean {
    return this.registrars.some((fn) => fn.name === call.name);
  }

  private applyCall(model: FileModel, call: ChainCall, current: Value, env: Map<string, Value>, depth: number): Value | undefined {
    const { source } = model;
    const where = { file: source.file, line: call.line };
    const args = call.argsStart === undefined ? [] : argumentTexts(source, call.argsStart, call.argsEnd as number);

    if (CONVENTIONS.has(call.name) && call.argsStart !== undefined) {
      const label = describeConvention(call, source);
      if (current.kind === 'router') current.router.middleware.push(label);
      else for (const route of current.routes) route.middleware.push(label);
      return current;
    }
    if (current.kind !== 'router') return current;
    const router = current.router;

    if (call.name === 'MapGroup') {
      const prefix = args[0] === undefined ? undefined : evaluateCSharpString(args[0], this.constants);
      if (prefix === undefined) {
        this.unresolved(`The prefix of MapGroup(${compact(args[0] ?? '')})`, where);
        return { kind: 'router', router: { parent: router, prefix: '', resolved: false, middleware: [] } };
      }
      return { kind: 'router', router: { parent: router, prefix, resolved: true, middleware: [] } };
    }

    // `Map(pattern, handler)` answers every method. The same name on an
    // IApplicationBuilder branches the middleware pipeline instead and takes a
    // one-parameter lambda, so only a handler-shaped second argument counts.
    const mapsAnyMethod = call.name === 'Map' && args[1] !== undefined && ENDPOINT_HANDLER.test(args[1]);
    if (call.name === 'Map' && !mapsAnyMethod) return current;
    const verb = mapsAnyMethod ? 'ALL' : VERBS.get(call.name);
    if (verb !== undefined || call.name === 'MapMethods') {
      const routePath = args[0] === undefined ? undefined : evaluateCSharpString(args[0], this.constants);
      if (routePath === undefined) {
        this.unresolved(`The path of ${call.name}(${compact(args[0] ?? '')}, ...)`, where);
        return { kind: 'routes', routes: [] };
      }
      const methods = verb !== undefined ? [verb] : literalMethods(args[1]);
      if (methods === undefined) {
        this.unresolved(`The HTTP methods of MapMethods("${routePath}", ${compact(args[1] ?? '')}, ...)`, where);
        return { kind: 'routes', routes: [] };
      }
      // `[Authorize] () => ...` and attributes on a method-group handler guard
      // the endpoint exactly as a chained RequireAuthorization() does.
      const guards = this.handlerGuards(model, args[args.length - 1]);
      const added = methods.map(
        (method): Route => ({
          router,
          method,
          path: routePath,
          file: source.file,
          line: call.line,
          middleware: [...guards],
          branches: [...this.branchContext, ...this.branchesAt(model, call.start)],
        }),
      );
      this.routes.push(...added);
      return { kind: 'routes', routes: added };
    }

    const unsupported = UNSUPPORTED.get(call.name);
    if (unsupported !== undefined) {
      this.gaps.push({ extractor: 'endpoints', kind: unsupported[0], message: unsupported[1], source: where });
      return NOTHING_MAPPED;
    }
    // `MapControllers()`, `MapRazorPages()` and the like return a builder for what
    // they mapped, not for the application: a convention chained on them must
    // not be read as covering every route.
    if (/^Map[A-Z]/.test(call.name) && !this.isRegistrar(call)) return NOTHING_MAPPED;

    if (call.name === 'UseEndpoints' && call.argsStart !== undefined) {
      const parameter = /^\s*\(?\s*([A-Za-z_]\w*)\s*\)?\s*=>/.exec(source.masked.slice(call.argsStart, call.argsEnd))?.[1];
      if (parameter !== undefined) env.set(parameter, current);
      return current;
    }

    if (this.isRegistrar(call) && call.argsStart !== undefined) {
      return this.callRegistrar(model, call, router, env, depth);
    }
    // Anything else either returns the same builder (`WithTags`, `HasApiVersion`,
    // `NewVersionedApi`) or leaves the routing world (`app.Services`).
    return BUILDER_PRESERVING.test(call.name) ? current : undefined;
  }

  /**
   * Follow a call into an in-repo registrar, binding its route-builder
   * parameters to the builders the caller passes.
   */
  private callRegistrar(
    model: FileModel,
    call: ChainCall,
    receiver: Router | undefined,
    env: Map<string, Value>,
    depth: number,
  ): Value | undefined {
    const { source } = model;
    const argRanges = topLevelRanges(source.masked, call.argsStart as number, call.argsEnd as number);
    const passed: (Value | undefined)[] = argRanges.map(([start, end]) => {
      const offset = start + (source.masked.slice(start, end).length - source.masked.slice(start, end).trimStart().length);
      const chain = readChainAt(source, offset);
      if (chain === undefined || source.masked.slice(chain.end, end).trim() !== '') return undefined;
      return this.evaluateChain(model, chain, env, depth);
    });
    const actual = receiver === undefined ? passed : [{ kind: 'router', router: receiver } as Value, ...passed];
    // Nothing that was passed is a route builder: this is some other method of the same name.
    if (!actual.some((value) => value?.kind === 'router')) return undefined;

    // Overloads share a name; the argument count tells them apart. bitwarden's
    // `WithPamDefaults(this group)` forwards to `WithPamDefaults(this group, policy, flag)`.
    const accepts = (fn: CSharpFunction): boolean => {
      const required = fn.parameters.filter((parameter) => parameter.optional !== true && parameter.variadic !== true).length;
      const variadic = fn.parameters.some((parameter) => parameter.variadic === true);
      return actual.length >= required && (variadic || actual.length <= fn.parameters.length);
    };
    const candidates = nearest(
      this.registrars.filter(
        (fn) =>
          fn.name === call.name &&
          !isCarterModule(fn) &&
          (receiver === undefined || fn.parameters[0]?.isThis === true) &&
          accepts(fn),
      ),
      source.file,
    );
    if (candidates.length !== 1) {
      if (candidates.length > 1) {
        this.gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-route-group-unresolved',
          message:
            `${call.name}(...) is declared ${candidates.length} times in this repository, so which one this call ` +
            'reaches is not established. The endpoints of each are listed without this mount prefix.',
          source: { file: source.file, line: call.line },
        });
      }
      return undefined;
    }
    const target = candidates[0] as CSharpFunction;
    const bound = new Map<string, Value>();
    target.parameters.forEach((parameter, index) => {
      const value = actual[index];
      if (parameter.isRouter && value?.kind === 'router') bound.set(parameter.name, value);
    });
    if (bound.size === 0) return undefined;
    this.entered.add(target);
    const targetModel = this.modelOf(target);
    // A registrar called in one branch of an if/else registers its routes only when that branch runs.
    const outerContext = this.branchContext;
    this.branchContext = [...outerContext, ...this.branchesAt(model, call.start)];
    this.evaluateScope(targetModel, target, bound, depth + 1);
    this.branchContext = outerContext;

    // What the registrar hands back decides what a chained convention covers:
    // `orders.MapOrdersApi().RequireAuthorization()` protects the returned
    // group, not the builder it was called on.
    const body = targetModel.source.flat.slice(target.bodyStart, target.bodyEnd);
    // `return group;`, and also `return group.RequireX();` or an expression body
    // `=> group.WithDefaults(...)`: a chain of conventions on the bound builder
    // hands that same builder back. A chain that maps (`MapGroup`, `MapGet`)
    // returns something else, so it is not followed.
    const returnedExpressions = [
      ...[...body.matchAll(/\breturn\s+([^;]+);/g)].map((match) => match[1] as string),
      ...(body.startsWith('=>') ? [body.slice(2)] : []),
    ];
    const returned = new Set(
      returnedExpressions.flatMap((expression) => {
        const root = /^\s*([A-Za-z_]\w*)\s*(?:\.|$)/.exec(expression)?.[1];
        return root === undefined || /\.\s*Map\w*\s*[<(]/.test(expression) ? [] : [root];
      }),
    );
    return returned.size === 1 ? bound.get([...returned][0] as string) : undefined;
  }

  /** `<file>@<chain>#<branch>` for each if/else branch around `offset`. */
  private branchesAt(model: FileModel, offset: number): readonly string[] {
    let branches = this.branchCache.get(model);
    if (branches === undefined) {
      branches = readExclusiveBranches(model.source.masked);
      this.branchCache.set(model, branches);
    }
    return branches
      .filter((branch) => offset >= branch.start && offset < branch.end)
      .map((branch) => `${model.source.file}@${branch.chain}#${branch.branch}`);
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

/**
 * Same-named registrars in a solution usually live in different projects
 * (`Todo.Api` and `Todo.Web` each with a `MapTodos`), and a call reaches the
 * one in its own project. When exactly one candidate shares more leading
 * directories with the caller than every other, that is the one; otherwise all
 * are returned and the call is reported as ambiguous.
 */
function nearest(candidates: readonly CSharpFunction[], callerFile: string): readonly CSharpFunction[] {
  if (candidates.length < 2) return candidates;
  const caller = callerFile.split('/').slice(0, -1);
  const shared = (file: string): number => {
    const parts = file.split('/').slice(0, -1);
    let count = 0;
    while (count < caller.length && count < parts.length && caller[count] === parts[count]) count += 1;
    return count;
  };
  const best = Math.max(...candidates.map((fn) => shared(fn.file)));
  const closest = candidates.filter((fn) => shared(fn.file) === best);
  return best > 0 && closest.length === 1 ? closest : candidates;
}

/** A registrar followed from two call sites with the same builder yields each route once. */
function distinctRoutes(entries: readonly EndpointEntry[]): readonly EndpointEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = [entry.method, entry.path, entry.source.file, entry.source.line, entry.finalPathResolved].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The result of mapping something that is not a route this reader lists. */
const NOTHING_MAPPED: Value = Object.freeze({ kind: 'routes', routes: [] as Route[] });

function newRoot(resolved: boolean): Value {
  return { kind: 'router', router: { prefix: '', resolved, middleware: [] } };
}

function ancestry(router: Router): readonly Router[] {
  const chain: Router[] = [];
  for (let current: Router | undefined = router; current !== undefined; current = current.parent) chain.unshift(current);
  return chain;
}

interface AttributeText {
  readonly name: string;
  readonly args: string;
}

const GUARD_ATTRIBUTES: ReadonlySet<string> = new Set(['Authorize', 'AllowAnonymous']);

function isGuard(attribute: AttributeText): boolean {
  return GUARD_ATTRIBUTES.has(attribute.name);
}

/** Printed the way the controller reader prints the same attribute. */
function describeGuardText(attribute: AttributeText): string {
  const args = compact(attribute.args);
  return args === '' ? attribute.name : `${attribute.name}(${args})`;
}

/** The attribute lists written in front of a lambda: `[Authorize(Roles = "Admin")] async (ctx) => ...`. */
function leadingAttributes(handler: string): readonly AttributeText[] {
  const found: AttributeText[] = [];
  let rest = handler.trimStart();
  while (rest.startsWith('[')) {
    let depth = 0;
    let close = -1;
    let quote: string | undefined;
    for (let index = 0; index < rest.length; index += 1) {
      const char = rest[index] as string;
      if (quote !== undefined) {
        if (char === '\\') index += 1;
        else if (char === quote) quote = undefined;
        continue;
      }
      if (char === '"' || char === "'") quote = char;
      else if (char === '[' || char === '(') depth += 1;
      else if (char === ']' || char === ')') {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      }
    }
    if (close === -1) break;
    for (const item of splitTopLevel(rest.slice(1, close))) {
      const shape = /^(?:[A-Za-z_]\w*\s*\.\s*)*([A-Za-z_]\w*?)(?:Attribute)?\s*(?:\(([\s\S]*)\))?$/.exec(item.trim());
      if (shape !== null) found.push({ name: shape[1] as string, args: shape[2] ?? '' });
    }
    rest = rest.slice(close + 1).trimStart();
  }
  // `[1, 2]` in front of nothing is a collection expression, not an attribute list.
  return /^(?:async\s+)?(?:static\s+)?(?:[\w<>,.?[\]\s]+\s)?\(|^[A-Za-z_]\w*\s*=>/.test(rest) ? found : [];
}

function splitTopLevel(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote !== undefined) {
      current += char;
      if (char === '\\') current += text[(index += 1)] ?? '';
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim() !== '') parts.push(current);
  return parts;
}

function isCarterModule(fn: CSharpFunction): boolean {
  return fn.ownerBases.some((base) => base === 'ICarterModule' || base === 'CarterModule');
}

function argumentTexts(source: CSharpSource, from: number, to: number): readonly string[] {
  return topLevelRanges(source.masked, from, to).map(([start, end]) => source.code.slice(start, end).trim());
}

function describeConvention(call: ChainCall, source: CSharpSource): string {
  const generic = call.generic === undefined ? '' : `<${call.generic}>`;
  const args = compact(source.code.slice(call.argsStart as number, call.argsEnd as number));
  return `${call.name}${generic}${args === '' ? '' : `(${args})`}`;
}

/** `new[] { "GET", "HEAD" }` → the methods; anything not made of literals → undefined. */
function literalMethods(expression: string | undefined): readonly HttpMethod[] | undefined {
  if (expression === undefined) return undefined;
  const body = /^(?:new\s*(?:string)?\s*\[\s*\]\s*\{([\s\S]*)\}|\[([\s\S]*)\])$/.exec(expression.trim());
  if (body === null) return undefined;
  const items = (body[1] ?? body[2] ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');
  const methods: HttpMethod[] = [];
  for (const item of items) {
    const literal = (/^"([A-Za-z]+)"$/.exec(item) ?? /^HttpMethods\s*\.\s*([A-Za-z]+)$/.exec(item))?.[1]?.toUpperCase();
    if (literal === undefined || !HTTP_METHODS.has(literal)) return undefined;
    methods.push(literal as HttpMethod);
  }
  return methods.length === 0 ? undefined : methods;
}
