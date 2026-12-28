import type { GoFramework } from './go-frameworks.js';
import type { GoFunctionModel } from './go-syntax.js';
import { methodContext } from './go-wrapper-forms.js';
import type { MethodContext, PathForm } from './go-wrapper-forms.js';
import { proveJoiners, proveRegistration } from './go-wrapper-routes.js';
import { proveChild, proveGroup, proveUse } from './go-wrapper-structure.js';
import { proveCombo, proveConstructors } from './go-wrapper-combo.js';
import { proveDispatch } from './go-wrapper-dispatch.js';
import { typeKey } from './go-wrapper-types.js';
import type { Candidate, DispatchSpec, RegistrationProof, StructureProof, WrapperMethod, WrapperProof, WrapperRoute, WrapperSpec } from './go-wrapper-types.js';
import type { Located, RouteGraph } from './go-routes.js';

/**
 * Router wrapper types of the repository, proven from their own source.
 *
 * Many Go services wrap a router in a type of their own. Gitea's `web.Router`
 * holds a `*chi.Mux`; its `Get`, `Group` and `Mount` keep a prefix stack and
 * middleware lists. A call such as `m.Get("/x", h)` on such a type is a route
 * only if the type's method really forwards to the router with the path
 * passed through. This module reads every method of a struct that holds one
 * router in a named field and decides, from the method's syntax tree alone,
 * what it is:
 *
 * - **route**: it registers on the router field (`r.mux.Get(p, h)`, chi
 *   `With(...).Method(m, p, h)`, `HandleFunc`, `Any`, ...) or forwards to
 *   another proven method of the type (`r.Methods("GET", p, h...)`), with its
 *   path parameter passed through unchanged or behind the type's group prefix
 *   (`r.prefix + p`, `path.Join(r.prefix, p)`, or a method proven to return
 *   exactly that) — go-wrapper-routes.ts;
 * - **mount**: it mounts another value of the type the same way;
 * - **group** (prefix stack): it adds its path parameter to a string field,
 *   calls its `func()` parameter, and restores the field afterwards,
 *   optionally doing the same with a middleware list field;
 * - **child**: it returns a new value of the type whose router is the inner
 *   router's `Group(p)` or whose prefix field is the receiver's plus `p`;
 * - **use**: it appends its variadic parameter to a middleware field, or hands
 *   each element to the inner router's `Use` — go-wrapper-structure.ts;
 * - **combo**: it returns a value of a second type that keeps the receiver and
 *   the path, whose methods forward to proven route methods — go-wrapper-combo.ts;
 * - **dispatch**: it registers one catch-all served by matchers a callback adds
 *   to a group object — go-wrapper-dispatch.ts.
 *
 * Then the type as a whole is checked: route paths are joined only to the
 * field the group methods maintain, nothing else assigns that field, and a
 * route shows the wrapper's middleware only if it reads every list the group
 * and `Use` methods fill. Anything not proven keeps today's gap at its calls.
 */

export const EMPTY_PROOF: WrapperProof = { wrappers: new Map(), combos: new Set(), constructors: new Map(), dispatches: new Map() };

/** Prove every wrapper type of the repository. */
export function proveGoWrappers(graph: RouteGraph): WrapperProof {
  const wrappers = new Map<string, WrapperSpec>();
  const combos = new Set<string>();
  const constructors = new Map<string, string>();
  const dispatches = new Map<string, DispatchSpec>();
  for (const candidate of candidatesOf(graph)) {
    const spec = proveWrapper(graph, candidate);
    if (spec === undefined) continue;
    const key = typeKey(candidate.analysis.dir, candidate.struct.name);
    wrappers.set(key, spec);
    for (const method of spec.methods.values()) {
      if (method.kind === 'combo') combos.add(typeKey(method.combo.dir, method.combo.name));
      if (method.kind === 'dispatch') dispatches.set(typeKey(method.spec.dir, method.spec.name), method.spec);
    }
    for (const name of proveConstructors(graph, candidate.analysis.dir, candidate.struct.name, candidate.routerField)) constructors.set(typeKey(candidate.analysis.dir, name), key);
  }
  return { wrappers, combos, constructors, dispatches };
}

/** Structs with exactly one named (not embedded) field typed as a known router, and methods. */
function candidatesOf(graph: RouteGraph): Candidate[] {
  const found: Candidate[] = [];
  for (const analysis of graph.analyses) {
    for (const struct of analysis.model.structs) {
      const routers = struct.fields.filter((item) => !item.embedded && graph.frameworkRouterType(analysis, item.type) !== undefined);
      const only = routers.length === 1 ? routers[0] : undefined;
      if (only === undefined) continue;
      const methods = graph.methodsOfType(analysis.dir, struct.name);
      if (methods.length === 0) continue;
      found.push({
        analysis,
        struct,
        routerField: only.name,
        framework: graph.frameworkRouterType(analysis, only.type) as GoFramework,
        stringFields: new Set(struct.fields.filter((item) => !item.embedded && item.type === 'string').map((item) => item.name)),
        methods,
      });
    }
  }
  return found;
}

function proveWrapper(graph: RouteGraph, candidate: Candidate): WrapperSpec | undefined {
  const contextOf = (item: Located, joiners: ReadonlyMap<string, PathForm>): MethodContext =>
    methodContext(graph, item.analysis, item.fn.receiverName ?? '', item.fn.params, item.fn.body, candidate.stringFields, joiners);
  const joiners = proveJoiners(candidate, contextOf);
  const registrations = new Map<string, RegistrationProof>();
  const unproven = new Map<string, string>();

  // Route and mount methods may forward to one another (`Get` → `Methods`):
  // repeat until nothing new is proven.
  const pending = new Map(candidate.methods.filter((item) => !joiners.has(item.fn.name)).map((item) => [item.fn.name, item]));
  for (let round = 0; round < 8 && pending.size > 0; round += 1) {
    let progress = false;
    for (const [name, item] of pending) {
      const result = proveRegistration(candidate, item, contextOf(item, joiners), registrations);
      if (result === 'none') {
        pending.delete(name);
      } else if (typeof result === 'string') {
        unproven.set(name, result);
      } else {
        registrations.set(name, result);
        unproven.delete(name);
        pending.delete(name);
        progress = true;
      }
    }
    if (!progress) break;
  }

  const structures = new Map<string, StructureProof>();
  for (const item of candidate.methods) {
    if (registrations.has(item.fn.name) || joiners.has(item.fn.name)) continue;
    const context = contextOf(item, joiners);
    const proof = proveGroup(context, item.fn) ?? proveUse(context, candidate, item.fn) ?? proveChild(context, candidate, item.fn);
    if (proof === undefined) continue;
    structures.set(item.fn.name, proof);
    unproven.delete(item.fn.name);
  }

  const methods = checkFields(candidate, registrations, structures, unproven);
  const routes = new Map([...methods].filter((entry): entry is [string, WrapperRoute] => entry[1].kind === 'route'));
  for (const item of candidate.methods) {
    if (methods.has(item.fn.name) || registrations.has(item.fn.name) || structures.has(item.fn.name)) continue;
    const combo = proveCombo(graph, contextOf(item, joiners), candidate, item.fn, routes);
    if (combo === undefined) continue;
    methods.set(item.fn.name, combo.method);
    unproven.delete(item.fn.name);
  }

  for (const item of candidate.methods) {
    const route = methods.get(item.fn.name);
    const dispatch = route?.kind === 'route' ? proveDispatch(graph, candidate, item, route) : undefined;
    if (route?.kind !== 'route' || dispatch === undefined) continue;
    methods.set(item.fn.name, typeof dispatch === 'string' ? { ...route, undispatched: dispatch } : dispatch);
  }

  if (![...methods.values()].some((item) => item.kind === 'route' || item.kind === 'combo' || item.kind === 'dispatch')) return undefined;
  return { name: candidate.struct.name, dir: candidate.analysis.dir, framework: candidate.framework, routerField: candidate.routerField, methods, unproven };
}

/**
 * What the proven methods assume about the type's fields:
 * - one prefix field at most, maintained by the group or child methods, and
 *   assigned by no other method; a route joined to any other field is not
 *   proven (its value is not known);
 * - a route or mount shows the wrapper's middleware only when it reads every
 *   list field the group and `Use` methods fill (directly, or through the
 *   methods it forwards to).
 */
function checkFields(
  candidate: Candidate,
  registrations: ReadonlyMap<string, RegistrationProof>,
  structures: ReadonlyMap<string, StructureProof>,
  unproven: Map<string, string>,
): Map<string, WrapperMethod> {
  const methods = new Map<string, WrapperMethod>();
  const prefixFields = new Set([...structures.values()].map((item) => item.prefixField).filter((field): field is string => field !== undefined));
  let prefixField = prefixFields.size === 1 ? [...prefixFields][0] : undefined;
  if (prefixField !== undefined) {
    const field = prefixField;
    const owners = new Set([...structures].filter(([, proof]) => proof.prefixField === field).map(([name]) => name));
    const writers = candidate.methods.filter((item) => !owners.has(item.fn.name) && assignsField(item.fn, field)).map((item) => item.fn.name);
    if (writers.length > 0) {
      for (const owner of owners) unproven.set(owner, `${[...new Set(writers)].sort().join(', ')} also assign its prefix field '${field}'`);
      prefixField = undefined;
    }
  }
  const middlewareFields = new Set([...structures.values()].map((item) => item.middlewareField).filter((field): field is string => field !== undefined));
  for (const [name, proof] of structures) {
    if (proof.prefixField !== undefined && proof.prefixField !== prefixField) {
      if (!unproven.has(name)) unproven.set(name, `its prefix field '${proof.prefixField}' is not the only one the type keeps`);
      continue;
    }
    methods.set(name, proof.method);
  }

  const readsOf = (name: string, seen: ReadonlySet<string>): ReadonlySet<string> => {
    const proof = registrations.get(name);
    if (proof === undefined || seen.has(name)) return new Set();
    const inner = new Set([...seen, name]);
    return new Set([...proof.reads, ...proof.forwardsTo.flatMap((target) => [...readsOf(target, inner)])]);
  };
  const joinOf = (name: string, seen: ReadonlySet<string>): string | undefined => {
    const proof = registrations.get(name);
    if (proof === undefined || seen.has(name)) return undefined;
    return proof.joinField ?? proof.forwardsTo.map((target) => joinOf(target, new Set([...seen, name]))).find((field) => field !== undefined);
  };
  for (const [name, proof] of registrations) {
    const joined = joinOf(name, new Set());
    if (proof.method.path.join !== undefined && (joined === undefined || joined !== prefixField)) {
      unproven.set(name, `it joins its path to the field '${joined ?? '?'}', which no proven group method maintains`);
      continue;
    }
    const reads = readsOf(name, new Set());
    const middleware = [...middlewareFields].every((field) => reads.has(field));
    methods.set(name, { ...proof.method, middleware });
  }
  return methods;
}

function assignsField(fn: GoFunctionModel, field: string): boolean {
  const receiver = fn.receiverName;
  if (receiver === undefined) return false;
  return fn.body.some(
    (stmt) =>
      stmt.kind === 'assign' &&
      stmt.targets.some((target) => target.kind === 'selector' && target.field === field && target.operand.kind === 'ident' && target.operand.name === receiver),
  );
}
