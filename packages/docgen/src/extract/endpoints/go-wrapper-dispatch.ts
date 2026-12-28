import { visitStatements } from './go-eval.js';
import { baseTypeName } from './go-syntax.js';
import type { GoExpr, GoFunctionModel, GoStructModel } from './go-syntax.js';
import { directCalls, paramIndex, receiverField, visitSources } from './go-wrapper-forms.js';
import { calleeOf, codeOf, constantOf, exhausted, mapOrigin, originsOf, patternOrigin, returnedValues, rootName, throughCall, unique } from './go-wrapper-origins.js';
import type { Code, Notes, Origin, PatternOrigin, Trace } from './go-wrapper-origins.js';
import { isAppendOf, proveGroup } from './go-wrapper-structure.js';
import type { Candidate, DispatchCompiler, DispatchMatcher, DispatchSpec, StructureProof, WrapperDispatch, WrapperGroup, WrapperRoute } from './go-wrapper-types.js';
import type { Located, RouteGraph } from './go-routes.js';

/**
 * Proof of dispatch groups: a wrapper method that registers one catch-all and
 * serves it by trying matchers of its own.
 *
 * Gitea's `m.PathGroup("/commits/*", func(g *web.RouterPathGroup) {...})`
 * registers `/commits/*` on chi for every method, and the group it hands to
 * the callback answers from a list the callback fills with
 * `g.MatchPath("GET", "/<ref:*>/status", h)`. The routes a client can reach
 * are the matchers; the catch-all is only how requests get to them.
 *
 * Nothing here goes by those names. The proof follows the values:
 *
 * 1. the wrapper method builds a struct of its package (the group), calls its
 *    callback with it, and registers the group (or a method of it) as the
 *    handler of its path;
 * 2. that serving method walks one list field of the group, and for each
 *    element compares a field with the request's method and runs a regexp
 *    field on what the router's catch-all parameter captured;
 * 3. a matcher method of the group appends an element whose method field comes
 *    from one of its parameters and whose regexp is compiled from another,
 *    through whatever constructors and forwards lie between;
 * 4. the function that compiles the pattern shows the pattern's own syntax
 *    (go-dispatch-pattern.ts);
 * 5. the handlers and middleware the element runs are traced back to the
 *    matcher's, the pattern's and the group registration's own arguments.
 *
 * When any step fails the wrapper method stays the one catch-all route it
 * registers, with a gap at its calls saying what could not be followed.
 */

type CallExpr = Extract<GoExpr, { kind: 'call' }>;

/**
 * Prove a route method of the wrapper is a dispatch group. Undefined when it
 * does not have that shape at all (its callback is an ordinary handler), a
 * reason when it does but could not be followed.
 */
export function proveDispatch(graph: RouteGraph, candidate: Candidate, item: Located, route: WrapperRoute): WrapperDispatch | string | undefined {
  const dir = candidate.analysis.dir;
  const fn = item.fn;
  const callback = fn.params.findIndex((param) => !param.variadic && callbackType(param.type) !== undefined);
  const groupName = callbackType(fn.params[callback]?.type ?? '');
  const struct = groupName === undefined ? undefined : graph.struct(dir, groupName)?.struct;
  if (struct === undefined) return undefined;
  const calls = directCalls(fn.body);
  const run = calls.filter((call) => call.callee.kind === 'ident' && call.callee.name === fn.params[callback]?.name);
  const given = run[0]?.args[0];
  if (run.length !== 1 || run[0]?.args.length !== 1 || given?.kind !== 'ident') return undefined;

  const serving = calls.flatMap((call) => (call === run[0] ? [] : call.args)).filter((arg) => (arg.kind === 'selector' ? arg.operand : arg).kind === 'ident' && rootName(arg) === given.name);
  const served = serving[0];
  if (serving.length !== 1 || served === undefined) return `it does not register the ${struct.name} it hands to its callback as the one handler of its path`;
  if (route.method.kind !== 'fixed' || route.method.method !== 'ALL') return `it does not register its ${struct.name} for every HTTP method`;

  const trace: Trace = { graph, dir, steps: 0 };
  const code = codeOf(trace, item);
  const serve = graph.methodsOfType(dir, struct.name).filter((method) => method.fn.name === (served.kind === 'selector' ? served.field : 'ServeHTTP'));
  if (serve.length !== 1) return `docgen could not find the method of ${struct.name} that serves it`;
  const read = readServe(trace, struct, serve[0] as Located);
  if (typeof read === 'string') return read;
  const capture = captureName(trace, code, given, read.capture);
  if (capture === undefined) return `the router parameter ${struct.name} matches against is not a constant`;

  const spec = proveMatchers(trace, struct, read);
  if (spec.matchers.size === 0) return `docgen could not prove how a method of ${struct.name} adds a matcher${reasonsOf(spec)}`;

  // The group's own middleware: a variadic parameter kept in the field the matchers read.
  const rest = fn.params.findIndex((param) => param.variadic);
  const kept = new Set([...spec.matchers.values()].flatMap((matcher) => (matcher.groupField === undefined ? [] : [matcher.groupField])));
  const inGroup = rest >= 0 && kept.size === 1 && originsOf(trace, code, given, [...kept]).some((origin) => origin.param === rest);
  // Middleware of the catch-all itself runs before any matcher is tried.
  const reaches = inGroup || (rest >= 0 && route.handlers.rest === rest);
  // Origins cut short would look like a value built from less than it is.
  if (exhausted(trace)) return `the code behind ${struct.name} is too deep or too large to follow`;
  return {
    kind: 'dispatch',
    route,
    fn: callback,
    capture,
    spec,
    ...(reaches ? { middleware: rest } : {}),
    ...(rest >= 0 && !reaches ? { middlewareUnproven: rest } : {}),
  };
}

function reasonsOf(spec: DispatchSpec): string {
  const reasons = [...spec.unproven].map(([name, reason]) => `${name}: ${reason}`).sort();
  return reasons.length === 0 ? '' : ` (${reasons.join('; ')})`;
}

/** `func(g *Group)` with one pointer parameter of a type in the same package: that type's name. */
function callbackType(type: string): string | undefined {
  return /^func\((?:[A-Za-z_]\w*\s*)?\*([A-Za-z_]\w*)\)$/.exec(type)?.[1];
}

// ── serving ──────────────────────────────────────────────────────────────────

/** Which fields of a list element the serving method compares and runs. */
interface Serving {
  /** The list field of the group. */
  readonly list: string;
  readonly element: GoStructModel;
  /** Selector chains from an element: `methods`, `re` or `pattern.re`. */
  readonly method: readonly string[];
  readonly pattern: readonly string[];
  /** Element fields the serving method reads to answer: the handler and its middleware. */
  readonly runs: readonly string[];
  /** Where the matched text comes from: the router parameter's name, or the group field holding it. */
  readonly capture: Capture;
}

type Capture = { readonly value: string } | { readonly field: string };

/** The code that decides a match: the serving method, or a method it calls on each element. */
interface MatchCode {
  readonly code: Code;
  readonly roots: ReadonlySet<string>;
  readonly call?: CallExpr;
}

function readServe(trace: Trace, struct: GoStructModel, item: Located): Serving | string {
  const code = codeOf(trace, item);
  const lists = new Map<string, Set<string>>();
  for (const [name, assignments] of code.context.assignments) {
    for (const assignment of assignments) {
      const ranged = receiverField(code.context, assignment.range);
      const indexed = assignment.value?.kind === 'other' ? receiverField(code.context, assignment.value.parts[0]) : undefined;
      const field = ranged ?? indexed;
      if (field !== undefined) lists.set(field, new Set([...(lists.get(field) ?? []), name]));
    }
  }
  const where = `${struct.name}.${item.fn.name}`;
  const candidates = [...lists].flatMap(([field, locals]) => {
    const type = /^\[\]\*?([A-Za-z_]\w*)$/.exec(struct.fields.find((entry) => entry.name === field)?.type ?? '')?.[1];
    const element = type === undefined ? undefined : trace.graph.struct(trace.dir, type)?.struct;
    return element === undefined ? [] : [{ field, locals, element }];
  });
  const only = candidates.length === 1 ? candidates[0] : undefined;
  if (only === undefined) return `${where} does not walk one list of matchers`;
  const matches: MatchCode[] = [{ code, roots: only.locals }];
  const methods = trace.graph.methodsOfType(trace.dir, only.element.name);
  for (const call of directCalls(item.fn.body)) {
    if (call.callee.kind !== 'selector' || call.callee.operand.kind !== 'ident' || !only.locals.has(call.callee.operand.name)) continue;
    const name = call.callee.field;
    const target = methods.filter((method) => method.fn.name === name);
    const receiver = target[0]?.fn.receiverName;
    if (target.length === 1 && receiver !== undefined) matches.push({ code: codeOf(trace, target[0] as Located), roots: new Set([receiver]), call });
  }

  const methodFields = new Map<string, readonly string[]>();
  const patternFields = new Map<string, readonly string[]>();
  let capture: Capture | undefined;
  for (const match of matches) {
    visitStatements(match.code.item.fn.body, () => undefined, (expr) => {
      const compared = comparedField(code, match, expr);
      if (compared !== undefined) methodFields.set(compared.join('.'), compared);
      const matched = matchedField(trace, code, match, expr, only.element);
      if (matched === undefined) return;
      patternFields.set(matched.field.join('.'), matched.field);
      capture ??= matched.capture;
    });
  }
  const method = [...methodFields.values()][0];
  const pattern = [...patternFields.values()][0];
  if (methodFields.size !== 1 || method === undefined) return `${where} does not compare one field of a matcher with the request's method`;
  if (patternFields.size !== 1 || pattern === undefined || capture === undefined) return `${where} does not run one regular expression of a matcher on what the router's catch-all captured`;

  const runs = new Set<string>();
  visitStatements(item.fn.body, () => undefined, (expr) => {
    const chain = fieldChain(expr, only.locals);
    const field = chain?.[0];
    if (field === undefined || field === method[0] || field === pattern[0]) return;
    const declared = only.element.fields.find((entry) => entry.name === field);
    if (declared !== undefined && declared.type !== 'string') runs.add(field);
  });
  if (runs.size === 0) return `${where} does not run a handler kept in the matcher`;
  return { list: only.field, element: only.element, method, pattern, runs: [...runs].sort(), capture };
}

/** `m.pattern.re` from one of `roots`: `['pattern', 're']`. */
function fieldChain(expr: GoExpr | undefined, roots: ReadonlySet<string>): string[] | undefined {
  if (expr?.kind !== 'selector') return undefined;
  if (expr.operand.kind === 'ident') return roots.has(expr.operand.name) ? [expr.field] : undefined;
  const inner = fieldChain(expr.operand, roots);
  return inner === undefined ? undefined : [...inner, expr.field];
}

/** The field of an element an expression sets against the request's method: `m.method == req.Method`, `m.methods[req.Method]`, `m.methods.Contains(req.Method)`. */
function comparedField(serve: Code, match: MatchCode, expr: GoExpr): string[] | undefined {
  let sides: readonly GoExpr[];
  if (expr.kind === 'binary' && (expr.operator === '==' || expr.operator === '!=')) sides = [expr.left, expr.right];
  else if (expr.kind === 'call') sides = [...(expr.callee.kind === 'selector' ? [expr.callee.operand] : []), ...expr.args];
  else if (expr.kind === 'other') sides = expr.parts;
  else return undefined;
  const fields = sides.map((side) => fieldChain(side, match.roots)).filter((chain): chain is string[] => chain !== undefined);
  if (fields.length !== 1 || !sides.some((side) => fieldChain(side, match.roots) === undefined && readsRequestMethod(serve, match, side))) return undefined;
  return fields[0];
}

/** Fields that hold the request's method: `(*http.Request).Method`, chi's `(*Context).RouteMethod`. */
const REQUEST_METHOD: ReadonlySet<string> = new Set(['Method', 'RouteMethod']);

function readsRequestMethod(serve: Code, match: MatchCode, expr: GoExpr): boolean {
  let found = false;
  visitSources(match.code.context, [expr], (item) => {
    if (item.kind === 'selector' && REQUEST_METHOD.has(item.field) && fieldChain(item, match.roots) === undefined) found = true;
    const arg = item.kind === 'ident' ? argumentOf(match, item.name) : undefined;
    if (arg !== undefined && readsRequestMethod(serve, { code: serve, roots: match.roots }, arg)) found = true;
    return !found;
  });
  return found;
}

/** What the serving method passed for a parameter of the element's matching method. */
function argumentOf(match: MatchCode, name: string): GoExpr | undefined {
  const index = match.call === undefined ? -1 : paramIndex(match.code.context, name);
  return index < 0 ? undefined : match.call?.args[index];
}

const REGEXP_MATCH = /^(?:MatchString|Match|Find(?:All)?(?:String)?(?:Submatch)?(?:Index)?)$/;

/** `m.re.FindStringSubmatch(path)` with `path` the catch-all's captured text: the regexp field, and the parameter it was captured under. */
function matchedField(trace: Trace, serve: Code, match: MatchCode, expr: GoExpr, element: GoStructModel): { field: string[]; capture: Capture } | undefined {
  if (expr.kind !== 'call' || expr.callee.kind !== 'selector' || !REGEXP_MATCH.test(expr.callee.field)) return undefined;
  const field = fieldChain(expr.callee.operand, match.roots);
  if (field === undefined || !isRegexpField(trace, element, field)) return undefined;
  const arg = expr.args[0];
  const capture = arg === undefined ? undefined : capturedText(trace, serve, match, arg);
  return capture === undefined ? undefined : { field, capture };
}

function isRegexpField(trace: Trace, element: GoStructModel, chain: readonly string[]): boolean {
  let struct: GoStructModel | undefined = element;
  for (const [index, name] of chain.entries()) {
    const type: string | undefined = struct?.fields.find((field) => field.name === name)?.type;
    if (type === undefined) return false;
    if (index === chain.length - 1) return type === '*regexp.Regexp';
    struct = trace.graph.struct(trace.dir, baseTypeName(type))?.struct;
  }
  return false;
}

/** How each router hands over what its catch-all captured: chi `URLParam`, Gin and Echo `Param`, Fiber `Params`, httprouter `ByName`, net/http `PathValue`. */
const CAPTURE_READERS: ReadonlySet<string> = new Set(['URLParam', 'Param', 'Params', 'ByName', 'PathValue']);

/**
 * The router parameter a matched text is, possibly unescaped or given a
 * leading slash. Text changed by any other string is not what the router
 * captured, so the matcher's pattern would not say what the URL is.
 */
function capturedText(trace: Trace, serve: Code, match: MatchCode, expr: GoExpr): Capture | undefined {
  const found = new Map<string, Capture>();
  let changed = false;
  const visit = (current: MatchCode, value: GoExpr): void => {
    visitSources(current.code.context, [value], (item) => {
      if (item.kind === 'string' && !/^\/*$/.test(item.value)) changed = true;
      if (item.kind === 'ident') {
        const arg = argumentOf(current, item.name);
        if (arg !== undefined) visit({ code: serve, roots: match.roots }, arg);
      }
      if (item.kind !== 'call' || item.callee.kind !== 'selector' || !CAPTURE_READERS.has(item.callee.field)) return true;
      const name = item.args[item.args.length - 1];
      const field = current.code === serve ? receiverField(serve.context, name) : undefined;
      const constant = name === undefined || field !== undefined ? undefined : trace.graph.constants.evaluate(name, trace.graph.scope(current.code.item.analysis), { helpers: false });
      if (field !== undefined) found.set(`.${field}`, { field });
      else if (constant !== undefined) found.set(constant.value, { value: constant.value });
      else changed = true;
      return false;
    });
  };
  visit(match, expr);
  return changed || found.size !== 1 ? undefined : [...found.values()][0];
}

/** The catch-all's name, read from the group value the wrapper method builds when the group keeps it in a field. */
function captureName(trace: Trace, code: Code, group: GoExpr, capture: Capture): string | undefined {
  if ('value' in capture) return capture.value;
  const origins = originsOf(trace, code, group, [capture.field]);
  return origins.length === 1 ? origins[0]?.constant : undefined;
}

// ── matcher methods ──────────────────────────────────────────────────────────

/** What a proven matcher method does, before its pattern parameter's type is known to be read. */
interface MatcherProof {
  readonly pattern: PatternOrigin;
  readonly method: { readonly param: number; readonly separator?: string } | { readonly fixed: readonly string[] };
  /** Origins of the handler and middleware the element runs. */
  readonly runs: readonly Origin[];
}

function proveMatchers(trace: Trace, struct: GoStructModel, serving: Serving): DispatchSpec {
  const methods = trace.graph.methodsOfType(trace.dir, struct.name);
  const codes = new Map(methods.map((item) => [item.fn.name, codeOf(trace, item)]));
  const proofs = new Map<string, MatcherProof>();
  const unproven = new Map<string, string>();
  for (let round = 0; round < 4; round += 1) {
    let progress = false;
    for (const [name, code] of codes) {
      if (proofs.has(name)) continue;
      const proof = proveMatcher(trace, code, serving, proofs, codes);
      if (proof === undefined) continue;
      if (typeof proof === 'string') {
        unproven.set(name, proof);
        continue;
      }
      proofs.set(name, proof);
      unproven.delete(name);
      progress = true;
    }
    if (!progress) break;
  }

  const stacks = new Map<string, StructureProof>();
  for (const [name, code] of codes) {
    const proof = proofs.has(name) ? undefined : proveGroup(code.context, code.item.fn);
    if (proof !== undefined) stacks.set(name, proof);
  }
  const prefixes = new Set([...stacks.values()].map((proof) => proof.prefixField));
  const prefixField = prefixes.size === 1 ? [...prefixes][0] : undefined;

  const matchers = new Map<string, DispatchMatcher>();
  const compiled = new Map<string, readonly string[]>();
  for (const [name, proof] of proofs) {
    const matcher = matcherOf(proof, (codes.get(name) as Code).item.fn, prefixField);
    if (typeof matcher === 'string') {
      unproven.set(name, matcher);
      continue;
    }
    matchers.set(name, matcher);
    if (matcher.compiled !== undefined) compiled.set(matcher.compiled, proof.pattern.chain);
  }
  const { groups, uses } = structuring(codes, proofs, stacks, matchers, prefixField, unproven);
  const compilers = new Map<string, DispatchCompiler>();
  const functions = new Map<string, DispatchCompiler>();
  const patternRuns = new Map([...matchers.values()].flatMap((item) => (item.compiled === undefined || item.patternField === undefined ? [] : [[item.compiled, item.patternField] as const])));
  for (const item of trace.graph.all) {
    if (item.analysis.dir !== trace.dir) continue;
    const type = baseTypeName(item.fn.results[0] ?? '');
    const chain = compiled.get(type);
    const own = item.fn.receiverType === struct.name;
    if (chain === undefined || (item.fn.receiverType !== undefined && !own)) continue;
    const compiler = compilerOf(trace, codeOf(trace, item), type, chain, patternRuns.get(type));
    if (compiler !== undefined) (own ? compilers : functions).set(item.fn.name, compiler);
  }
  return { name: struct.name, dir: trace.dir, matchers, groups, uses, compilers, functions, unproven };
}

/**
 * The group's own `Group` and `Use` methods. Any other method that writes a
 * field the matchers read (their prefix, their middleware) is not proven, so
 * a call of it leaves the group unresolved.
 */
function structuring(
  codes: ReadonlyMap<string, Code>,
  proofs: ReadonlyMap<string, MatcherProof>,
  stacks: ReadonlyMap<string, StructureProof>,
  matchers: ReadonlyMap<string, DispatchMatcher>,
  prefixField: string | undefined,
  unproven: Map<string, string>,
): { groups: ReadonlyMap<string, WrapperGroup>; uses: ReadonlyMap<string, number> } {
  const groups = new Map<string, WrapperGroup>();
  const uses = new Map<string, number>();
  const read = new Set([...matchers.values()].flatMap((matcher) => [...(matcher.groupField === undefined ? [] : [matcher.groupField]), ...(matcher.join === undefined || prefixField === undefined ? [] : [prefixField])]));
  for (const [name, code] of codes) {
    if (proofs.has(name)) continue;
    const stack = stacks.get(name);
    if (stack?.method.kind === 'group' && stack.prefixField === prefixField) {
      const { middleware, ...group } = stack.method;
      const kept = middleware !== undefined && stack.middlewareField !== undefined && read.has(stack.middlewareField);
      groups.set(name, middleware === undefined ? stack.method : kept ? stack.method : { ...group, middlewareUnproven: true });
      continue;
    }
    const written = code.item.fn.body.flatMap((stmt) =>
      stmt.kind !== 'assign' ? [] : stmt.targets.flatMap((target, index) => {
        const field = receiverField(code.context, target);
        return field === undefined || !read.has(field) ? [] : [{ field, value: stmt.values[index] }];
      }),
    );
    if (written.length === 0) continue;
    const only = written.length === 1 ? written[0] : undefined;
    const rest = code.item.fn.params.findIndex((param) => param.variadic);
    const restName = code.item.fn.params[rest]?.name;
    if (only?.value !== undefined && restName !== undefined && only.field !== prefixField && isAppendOf(code.context, only.value, only.field, restName)) uses.set(name, rest);
    else unproven.set(name, `it changes the field '${written[0]?.field ?? ''}', which the matchers read`);
  }
  return { groups, uses };
}

/** Undefined when the method does not add to the list, a reason when it does in a way docgen cannot follow. */
function proveMatcher(trace: Trace, code: Code, serving: Serving, proofs: ReadonlyMap<string, MatcherProof>, codes: ReadonlyMap<string, Code>): MatcherProof | string | undefined {
  const writes = listWrites(code, serving.list);
  const forwards = directCalls(code.item.fn.body).filter((call) => ownMethod(code, call) !== undefined && touchesList(codes, ownMethod(code, call) as string, serving.list, new Set()));
  if (writes.length + forwards.length === 0) return undefined;
  if (writes.length + forwards.length > 1) return 'it adds to the list of matchers in more than one place';
  const forward = forwards[0];
  if (forward !== undefined) {
    const target = proofs.get(ownMethod(code, forward) as string);
    return target === undefined ? `it calls ${ownMethod(code, forward) ?? ''}, which docgen could not follow` : forwardMatcher(trace, code, forward, target);
  }
  const added = writes[0];
  if (added === undefined || added === 'other') return 'it changes the list of matchers other than by adding one to it';
  const notes: Notes = { separators: new Set(), concatenated: false };
  const method = methodRole(originsOf(trace, code, added, serving.method, notes), notes, code.item.fn);
  if (method === undefined) return 'the HTTP methods of the matcher it adds are not a constant or one of its parameters';
  const pattern = patternOrigin(trace, code, added, serving.pattern);
  if (pattern === undefined) return 'the pattern of the matcher it adds is not one of its parameters compiled in a form docgen reads';
  return { method, pattern, runs: unique(serving.runs.flatMap((field) => originsOf(trace, code, added, [field]))) };
}

/** What `append(g.list, x)` adds, or 'other' for any other write to the list. */
function listWrites(code: Code, list: string): (GoExpr | 'other')[] {
  return code.item.fn.body.flatMap((stmt) => {
    if (stmt.kind !== 'assign') return [];
    const index = stmt.targets.findIndex((target) => receiverField(code.context, target) === list || (target.kind === 'other' && receiverField(code.context, target.parts[0]) === list));
    if (index < 0) return [];
    const value = stmt.values[index];
    const appends =
      stmt.operator === '=' && value?.kind === 'call' && value.callee.kind === 'ident' && value.callee.name === 'append' && !value.spread && value.args.length === 2 && receiverField(code.context, value.args[0]) === list;
    return [appends ? (value.args[1] as GoExpr) : 'other'];
  });
}

/** `g.M(...)` on the method's own receiver: the name of `M`. */
function ownMethod(code: Code, call: CallExpr): string | undefined {
  return call.callee.kind === 'selector' && call.callee.operand.kind === 'ident' && code.context.receiver !== '' && call.callee.operand.name === code.context.receiver ? call.callee.field : undefined;
}

function touchesList(codes: ReadonlyMap<string, Code>, name: string, list: string, seen: Set<string>): boolean {
  const code = codes.get(name);
  if (code === undefined || seen.has(name)) return false;
  seen.add(name);
  return listWrites(code, list).length > 0 || directCalls(code.item.fn.body).some((call) => touchesList(codes, ownMethod(code, call) ?? '', list, seen));
}

function methodRole(origins: readonly Origin[], notes: Notes, fn: GoFunctionModel): MatcherProof['method'] | undefined {
  if (origins.length === 0 || notes.concatenated || notes.separators.size > 1) return undefined;
  const constants = origins.map((origin) => origin.constant).filter((value): value is string => value !== undefined);
  if (constants.length === origins.length) return { fixed: constants };
  const only = origins.length === 1 ? origins[0] : undefined;
  const param = only?.param;
  if (param === undefined || only?.chain.length !== 0 || fn.params[param]?.type !== 'string' || fn.params[param]?.variadic) return undefined;
  const separator = [...notes.separators][0];
  return { param, ...(separator === undefined ? {} : { separator }) };
}

/** `g.MatchPattern(methods, g.PatternRegexp(pattern), h...)`: another matcher method's roles, through this call's arguments. */
function forwardMatcher(trace: Trace, code: Code, call: CallExpr, target: MatcherProof): MatcherProof | string {
  let method = target.method;
  if ('param' in method) {
    const arg = call.args[method.param];
    const constant = arg === undefined ? undefined : constantOf(trace, code, arg);
    const index = arg?.kind === 'ident' && !code.context.assignments.has(arg.name) ? paramIndex(code.context, arg.name) : -1;
    if (constant !== undefined) method = { fixed: method.separator === undefined ? [constant] : constant.split(method.separator) };
    else if (index >= 0 && code.item.fn.params[index]?.type === 'string' && !code.item.fn.params[index]?.variadic) method = { ...method, param: index };
    else return 'the HTTP method it forwards is not a constant or a parameter';
  }
  const pattern = throughCall(trace, code, call, target.pattern, 0);
  if (pattern === undefined) return 'the pattern it forwards is not one of its parameters';
  const callee = calleeOf(trace, code, call);
  const runs = callee === undefined ? [] : target.runs.flatMap((origin) => mapOrigin(trace, code, callee, call, origin, undefined, 0));
  return { method, pattern, runs: unique(runs) };
}

function matcherOf(proof: MatcherProof, fn: GoFunctionModel, prefixField: string | undefined): DispatchMatcher | string {
  const { pattern, method } = proof;
  if (pattern.join !== undefined && pattern.join.field !== prefixField) return `it joins its pattern to the field '${pattern.join.field}', which no proven group method maintains`;
  const compiled = pattern.syntax === undefined ? baseTypeName(fn.params[pattern.param]?.type ?? '') : undefined;
  let rest: number | undefined;
  let handler: number | undefined;
  let groupField: string | undefined;
  let patternField: readonly string[] | undefined;
  for (const origin of proof.runs) {
    if (origin.receiver !== undefined) {
      if (groupField !== undefined && groupField !== origin.receiver) return 'its middleware comes from more than one field of the group';
      groupField = origin.receiver;
    }
    if (origin.param === undefined) continue;
    const param = fn.params[origin.param];
    if (origin.param === pattern.param) {
      if (origin.chain.length > 0) patternField = origin.chain;
    } else if (param?.variadic === true) rest = origin.param;
    else if (param?.type !== 'string') handler ??= origin.param;
  }
  if (rest === undefined && handler === undefined) return 'the handler it is given does not reach the matcher';
  return {
    pattern: pattern.param,
    ...(pattern.syntax === undefined ? {} : { syntax: pattern.syntax }),
    ...(compiled === undefined ? {} : { compiled }),
    ...(pattern.join === undefined ? {} : { join: pattern.join.separator }),
    method,
    handlers: { ...(rest === undefined ? {} : { rest }), ...(handler === undefined ? {} : { handler }) },
    ...(groupField === undefined ? {} : { groupField }),
    ...(patternField === undefined ? {} : { patternField }),
  };
}

/** A function returning a compiled pattern: `g.PatternRegexp("/<name>", mw...)`. */
function compilerOf(trace: Trace, code: Code, type: string, chain: readonly string[], runs: readonly string[] | undefined): DispatchCompiler | undefined {
  const returned = returnedValues(code.item.fn);
  const origin = returned.length === 1 ? patternOrigin(trace, code, returned[0] as GoExpr, chain) : undefined;
  if (origin?.syntax === undefined || origin.join !== undefined) return undefined;
  const rest = runs === undefined ? undefined : originsOf(trace, code, returned[0] as GoExpr, runs).find((item) => item.param !== undefined && code.item.fn.params[item.param]?.variadic === true)?.param;
  return { type, pattern: origin.param, syntax: origin.syntax, ...(rest === undefined ? {} : { middleware: rest }) };
}
