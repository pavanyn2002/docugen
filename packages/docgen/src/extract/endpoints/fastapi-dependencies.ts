import type { SourceRef } from '../../types/core.js';
import type { EndpointDependency } from '../../types/entries.js';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { classFields, EvidenceReader } from './fastapi-evidence.js';
import type { NestedDependency, Verdict } from './fastapi-evidence.js';
import { clip, decoratorsOf, PythonWorld } from './python-scope.js';
import type { PyClassTarget, PyFunctionTarget, PyScope } from './python-scope.js';
import { callArguments, find, parametersOf, readPythonExpression, stringLiteral, within } from './python-tree.js';
import type { PyNode } from './python-tree.js';

/**
 * The dependencies a FastAPI route declares, and what each one is for.
 *
 * They are written as `Depends(x)` or `Security(x, scopes=[...])` in a
 * parameter default, inside `Annotated[...]`, behind a module-level alias of
 * either, or in a `dependencies=[...]` list on the app, a router, an
 * `include_router` call or the route decorator. This finds the callable behind
 * each; `fastapi-evidence.ts` decides from its code whether it is a guard.
 */

/** Alias chains (`Annotated` inside `Annotated`, a name for a name) followed this far. */
const MAX_ALIASES = 12;
const MAX_LABEL = 100;

/** `Depends(...)` or `Security(...)` as written, or as an alias leads to it. */
interface Marker {
  readonly call: PyNode;
  readonly scope: PyScope;
  readonly security: boolean;
  /** Set when a function returned the marker: `require(Perm.X)` is then the name a reader recognises. */
  readonly through?: PyNode;
}

export type DependencyVia = EndpointDependency['via'];

/** One dependency at one site, before it is attached to an endpoint. */
export interface DeclaredDependency extends EndpointDependency {
  /** Declared with `Security(...)`, which FastAPI provides for access control only. */
  readonly security: boolean;
}

export interface HandlerDependencies {
  /** False when the handler's definition was not found, so its parameters are unknown. */
  readonly found: boolean;
  readonly parameters: readonly DeclaredDependency[];
  /** Dependencies declared as attributes of the class the handler is a method of. */
  readonly attributes: readonly DeclaredDependency[];
}

export class FastApiDependencies {
  private readonly world: PythonWorld;
  private readonly evidence: EvidenceReader;
  private readonly known = new Map<string, NestedDependency & { readonly definition?: SourceRef }>();

  constructor(root: string, files: ReadonlySet<string>) {
    this.world = new PythonWorld(root, files);
    this.evidence = new EvidenceReader(this.world, async (parameter, scope) => {
      const marker = await this.markerOf(parameter, scope);
      return marker === undefined ? undefined : this.classified(marker, parameter.annotation, scope);
    });
  }

  /**
   * Every element of a `dependencies=` argument. `inherited` marks a list read
   * from a router class, where `dependencies` names what its caller passes on:
   * that is read where the router is created.
   */
  async list(expression: string, site: { readonly file: string; readonly line: number }, inherited = false): Promise<readonly DeclaredDependency[]> {
    const scope = await this.world.module(site.file);
    const node = await this.expression(expression);
    if (scope === undefined || node === undefined) return [unread(expression, site, 'the list could not be parsed')];
    const out: DeclaredDependency[] = [];
    const elements = async (item: PyNode, from: PyScope, hops: number): Promise<void> => {
      if (inherited && item.type !== 'list' && item.type !== 'tuple' && /\bdependencies\b/.test(item.text) && item.type !== 'binary_operator') return;
      if (item.type === 'list' || item.type === 'tuple' || item.type === 'list_splat' || item.type === 'parenthesized_expression' || (item.type === 'binary_operator' && item.kids.length === 2)) {
        for (const kid of item.kids) await elements(kid, from, hops);
        return;
      }
      if (item.type === 'none') return;
      const marker = await this.marker(item, from);
      if (marker !== undefined) {
        if (callable(marker) !== undefined) out.push(await this.declared(marker, undefined, from, 'dependencies', site));
        return;
      }
      // A named list: `dependencies=PROTECTED`, `dependencies=[*common, Depends(x)]`.
      const target = hops > MAX_ALIASES || item.type === 'call' ? undefined : await this.world.resolve(item, from);
      if (target?.kind === 'value' && (target.node.type === 'list' || target.node.type === 'tuple' || target.node.type === 'binary_operator')) {
        await elements(target.node, target.scope, hops + 1);
        return;
      }
      const reason = target?.kind === 'unknown' ? target.reason : (await this.world.resolve(item, from));
      out.push(unread(item.text, site, typeof reason === 'string' ? reason : reason.kind === 'unknown' ? reason.reason : 'it could not be followed to a `Depends(...)` in this repository'));
    };
    await elements(node, scope, 0);
    return out;
  }

  /**
   * The dependencies of the handler declared by the decorator at `line`, or
   * named by `handler` when it is registered by a call (`add_api_route`).
   */
  async handler(file: string, line: number, handler?: string): Promise<HandlerDependencies> {
    const none: HandlerDependencies = { found: false, parameters: [], attributes: [] };
    const scope = await this.world.module(file);
    const tree = await this.world.tree(file);
    if (scope === undefined || tree === undefined) return none;
    let fn: PyFunctionTarget | undefined;
    let cls: PyClassTarget | undefined;
    if (handler === undefined) {
      const node = this.decorated(file, tree).get(line);
      if (node === undefined) return none;
      fn = { kind: 'function', name: node.field('name')?.text ?? '', node, scope };
      cls = enclosingClass(node, scope);
    } else {
      const expression = await this.expression(handler);
      const target = expression === undefined ? undefined : await this.world.resolve(expression, scope);
      if (target?.kind === 'function') fn = target;
      if (target?.kind === 'instance') {
        const call = await this.world.method(target.cls, '__call__');
        if (call?.kind === 'function') fn = call;
      }
    }
    if (fn === undefined) return none;

    const parameters: DeclaredDependency[] = [];
    for (const parameter of parametersOf(fn.node)) {
      const marker = await this.markerOf(parameter, fn.scope);
      if (marker !== undefined) parameters.push(await this.declared(marker, parameter.annotation, fn.scope, 'parameter', { file: fn.scope.file, line: marker.call.line }));
    }
    const attributes: DeclaredDependency[] = [];
    if (cls !== undefined) {
      const seen = new Set<string>();
      for (const ancestor of (await this.world.lineage(cls)).classes) {
        for (const field of classFields(ancestor)) {
          // A subclass's attribute replaces the one it inherits.
          if (seen.has(field.name)) continue;
          seen.add(field.name);
          const marker = await this.markerOf(field, ancestor.scope);
          if (marker !== undefined) attributes.push(await this.declared(marker, field.annotation, ancestor.scope, 'class', { file: ancestor.scope.file, line: field.line }));
        }
      }
    }
    return { found: true, parameters, attributes };
  }

  /** Functions of a file by the line of each decorator on them. */
  private readonly decorators = new Map<string, ReadonlyMap<number, PyNode>>();
  private decorated(file: string, tree: PyNode): ReadonlyMap<number, PyNode> {
    let found = this.decorators.get(file) as Map<number, PyNode> | undefined;
    if (found === undefined) {
      found = new Map();
      const visit = (node: PyNode): void => {
        if (node.type === 'function_definition') for (const decorator of decoratorsOf(node)) found?.set(decorator.line, node);
        for (const kid of node.kids) visit(kid);
      };
      visit(tree);
      this.decorators.set(file, found);
    }
    return found;
  }

  private readonly expressions = new Map<string, PyNode | undefined>();
  private async expression(text: string): Promise<PyNode | undefined> {
    if (!this.expressions.has(text)) {
      await loadGrammar('python');
      this.expressions.set(text, readPythonExpression(text));
    }
    return this.expressions.get(text);
  }

  private async declared(marker: Marker, annotation: PyNode | undefined, annotationScope: PyScope, via: DependencyVia, source: SourceRef): Promise<DeclaredDependency> {
    const { label, verdict, definition } = await this.classified(marker, annotation, annotationScope);
    const scopes = await this.scopes(marker);
    return {
      name: label,
      kind: verdict.kind,
      via,
      ...(verdict.kind === 'authentication' && !verdict.enforced ? { optional: true as const } : {}),
      ...(verdict.checks.length === 0 ? {} : { checks: verdict.checks }),
      ...(scopes.length === 0 ? {} : { scopes }),
      ...(verdict.evidence.length === 0 ? {} : { evidence: verdict.evidence.slice(0, 4) }),
      ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
      ...(definition === undefined ? {} : { definition }),
      source,
      security: marker.security,
    };
  }

  /** Label and classification of what a marker names. Module-level markers are classified once. */
  private async classified(marker: Marker, annotation: PyNode | undefined, annotationScope: PyScope): Promise<NestedDependency & { readonly definition?: SourceRef }> {
    // `Depends()` calls the parameter's own type.
    const named = callable(marker);
    const node = named ?? (annotation === undefined ? undefined : plainType(annotation));
    const scope = named === undefined ? annotationScope : marker.scope;
    if (node === undefined) {
      const verdict: Verdict = { kind: 'unresolved', enforced: false, checks: [], evidence: [], reason: '`Depends()` has neither a callable nor a type annotation' };
      return { label: 'Depends()', verdict, scheme: false };
    }
    const label = marker.through === undefined ? await this.label(node, scope) : labelText(marker.through);
    const key = scope.parent === undefined ? `${scope.file}\u0000${label}\u0000${node.text}` : undefined;
    const known = key === undefined ? undefined : this.known.get(key);
    if (known !== undefined) return known;
    const result = { label, ...(await this.evidence.verdict(await this.world.resolve(node, scope), label)) };
    if (key !== undefined) this.known.set(key, result);
    return result;
  }

  /** The callable as written, except that `import x as y` is undone: `y` says nothing to a reader. */
  private async label(node: PyNode, scope: PyScope): Promise<string> {
    if (node.type === 'identifier') {
      const binding = scope.bindings.get(node.text);
      if (binding?.kind === 'import' && binding.name !== undefined && binding.name !== node.text) return binding.name;
    }
    return labelText(node);
  }

  private async scopes(marker: Marker): Promise<readonly string[]> {
    if (!marker.security) return [];
    const { positional, keywords } = callArguments(marker.call);
    const given = keywords.get('scopes') ?? positional[1];
    if (given === undefined) return [];
    const target = given.type === 'list' || given.type === 'tuple' ? { kind: 'value' as const, node: given, scope: marker.scope } : await this.world.resolve(given, marker.scope);
    if (target.kind !== 'value' || (target.node.type !== 'list' && target.node.type !== 'tuple')) return [clip(given.text, MAX_LABEL)];
    const out = new Set<string>();
    for (const element of target.node.kids) {
      const literal = stringLiteral(element);
      const value = literal === undefined ? await this.world.resolve(element, target.scope) : undefined;
      out.add(literal ?? (value?.kind === 'value' ? stringLiteral(value.node) : undefined) ?? clip(element.text, MAX_LABEL));
    }
    return [...out].sort();
  }

  /** The `Depends` or `Security` of a parameter: its default, else the metadata of its `Annotated` type. */
  private async markerOf(parameter: { readonly annotation?: PyNode; readonly default?: PyNode }, scope: PyScope): Promise<Marker | undefined> {
    if (parameter.default !== undefined) {
      const marker = await this.marker(parameter.default, scope);
      if (marker !== undefined) return marker;
    }
    return parameter.annotation === undefined ? undefined : this.annotated(parameter.annotation, scope, 0);
  }

  private async marker(node: PyNode, scope: PyScope): Promise<Marker | undefined> {
    if (node.type !== 'call' && node.type !== 'identifier' && node.type !== 'attribute') return undefined;
    const callee = node.type === 'call' ? node.field('function') : undefined;
    // Read by name where the import is not followed: `Depends` is not something else in a FastAPI file.
    const written = callee === undefined ? undefined : /(?:^|\.)(Depends|Security)$/.exec(callee.text)?.[1];
    if (written !== undefined) return { call: node, scope, security: written === 'Security' };
    const target = await this.world.resolve(node, scope);
    if (target.kind !== 'external' || target.call === undefined || target.scope === undefined) return undefined;
    const kind = /(?:^|\.)(Depends|Security)\(\)$/.exec(target.name)?.[1];
    if (kind === undefined) return undefined;
    const direct = callee === undefined || target.call === node;
    return { call: target.call, scope: target.scope, security: kind === 'Security', ...(direct ? {} : { through: node }) };
  }

  /** `Annotated[T, Depends(x)]`, also inside `| None` or `Optional[...]`, in quotes, or behind a name. */
  private async annotated(node: PyNode, scope: PyScope, hops: number): Promise<Marker | undefined> {
    if (hops > MAX_ALIASES) return undefined;
    const parts = annotatedParts(node);
    if (parts !== undefined) {
      for (const metadata of [...parts.slice(1)].reverse()) {
        const marker = await this.marker(metadata, scope);
        if (marker === undefined) continue;
        if (callable(marker) !== undefined || parts[0] === undefined) return marker;
        // `Annotated[Pagination, Depends()]`: written out as `Depends(Pagination)`.
        const type = plainType(parts[0]);
        const written = type === undefined ? undefined : await this.expression(`Depends(${type.text})`);
        return written === undefined ? marker : { call: written, scope, security: marker.security };
      }
      return parts[0] === undefined ? undefined : this.annotated(parts[0], scope, hops + 1);
    }
    if (node.type === 'string') {
      const inner = stringLiteral(node);
      const parsed = inner === undefined || inner.length > 500 ? undefined : await this.expression(inner);
      return parsed === undefined ? undefined : this.annotated(parsed, scope, hops + 1);
    }
    if (node.type === 'identifier' || node.type === 'attribute') {
      const target = await this.world.resolve(node, scope);
      return target.kind === 'value' && target.node !== node ? this.annotated(target.node, target.scope, hops + 1) : undefined;
    }
    if (node.type === 'call') return undefined;
    for (const kid of node.kids) {
      const marker = await this.annotated(kid, scope, hops + 1);
      if (marker !== undefined) return marker;
    }
    return undefined;
  }
}

/** The callable a marker is given. */
function callable(marker: Marker): PyNode | undefined {
  const { positional, keywords } = callArguments(marker.call);
  return keywords.get('dependency') ?? positional[0];
}

/** `[T, metadata...]` of an `Annotated[...]`, which the grammar reads differently in a type and in an expression. */
function annotatedParts(node: PyNode): readonly PyNode[] | undefined {
  if (node.type === 'generic_type' && /(?:^|\.)Annotated$/.test(node.kids[0]?.text ?? '')) {
    return (node.kids[1]?.kids ?? []).map((kid) => (kid.type === 'type' && kid.kids.length === 1 ? (kid.kids[0] as PyNode) : kid));
  }
  if (node.type === 'subscript' && /(?:^|\.)Annotated$/.test(node.field('value')?.text ?? '')) return node.fieldAll('subscript');
  return undefined;
}

/** The class an annotation names, `None` alternatives left out. */
function plainType(annotation: PyNode): PyNode | undefined {
  const parts = find(annotation, (node) => annotatedParts(node) !== undefined);
  const type = parts === undefined ? annotation : (annotatedParts(parts) ?? [])[0];
  return type === undefined ? undefined : find(type, (node) => node.type === 'identifier' || node.type === 'attribute');
}

function enclosingClass(fn: PyNode, scope: PyScope): PyClassTarget | undefined {
  for (let node = fn.parent; node !== undefined; node = node.parent) {
    if (node.type === 'function_definition') return undefined;
    if (node.type === 'class_definition') return { kind: 'class', name: node.field('name')?.text ?? '', node, scope };
  }
  return undefined;
}

/** A callable as a label. A string that reads as a key or token is left out: labels are committed to the docs. */
function labelText(node: PyNode): string {
  let text = node.text;
  for (const literal of within(node)) {
    const value = stringLiteral(literal);
    if (value !== undefined && value.length >= 16 && /\d/.test(value) && /[A-Za-z]/.test(value) && !/[\s:/]/.test(value)) text = text.split(literal.text).join('"…"');
  }
  return clip(text, MAX_LABEL);
}

function unread(expression: string, source: SourceRef, reason: string): DeclaredDependency {
  return { name: clip(expression.replace(/\s+/g, ' ').trim(), MAX_LABEL), kind: 'unresolved', via: 'dependencies', reason, source, security: false };
}
