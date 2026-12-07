import type { RubyNode } from './ruby-ast.js';

/**
 * Literal values of Ruby expressions, and nothing more.
 *
 * A string, a symbol, a `%w[]` list or a hash of those is a value the code
 * proves. Anything computed — a method call, an interpolation of something
 * unknown, a constant that cannot be found — is `undefined`, and the caller
 * reports a gap instead of guessing.
 */

export interface ValueScope {
  /** Local names bound to literal values: loop variables, `x = 'y'` in a routes file. */
  readonly env?: ReadonlyMap<string, RubyNode>;
  /** Resolves a constant to its literal value; undefined when it cannot. */
  readonly constant?: (name: string) => RubyNode | undefined;
}

const NO_SCOPE: ValueScope = {};

/** Methods that return their receiver's value unchanged for a string. */
const IDENTITY_METHODS: ReadonlySet<string> = new Set(['freeze', 'to_s', 'to_sym', 'dup', '-@', '+@']);

/** Follow a bound variable, constant, or `.freeze` to the literal it stands for. */
export function resolveNode(node: RubyNode | undefined, scope: ValueScope = NO_SCOPE, depth = 0): RubyNode | undefined {
  if (node === undefined || depth > 8) return undefined;
  if (node.kind === 'ident') {
    const bound = scope.env?.get(node.name);
    return bound === undefined ? node : resolveNode(bound, scope, depth + 1);
  }
  if (node.kind === 'const') {
    const value = scope.constant?.(node.name);
    return value === undefined ? node : resolveNode(value, scope, depth + 1);
  }
  if (node.kind === 'call' && node.receiver !== undefined && IDENTITY_METHODS.has(node.name) && node.args.length === 0) {
    return resolveNode(node.receiver, scope, depth + 1);
  }
  return node;
}

/** A string or symbol value, with interpolation of values that are themselves known. */
export function stringValue(node: RubyNode | undefined, scope: ValueScope = NO_SCOPE): string | undefined {
  const resolved = resolveNode(node, scope);
  if (resolved === undefined) return undefined;
  if (resolved.kind === 'str' || resolved.kind === 'sym') return resolved.value;
  if (resolved.kind === 'lit' && resolved.type === 'number') return resolved.text;
  if (resolved.kind === 'dstr') {
    let text = '';
    for (const part of resolved.parts) {
      if (typeof part === 'string') {
        text += part;
        continue;
      }
      const inner = stringValue(part, scope);
      if (inner === undefined) return undefined;
      text += inner;
    }
    return text;
  }
  return undefined;
}

/** True for a literal `true` (or a bound name that is one). */
export function isTrue(node: RubyNode | undefined, scope: ValueScope = NO_SCOPE): boolean {
  const resolved = resolveNode(node, scope);
  return resolved?.kind === 'lit' && resolved.type === 'true';
}

export function isFalsy(node: RubyNode | undefined, scope: ValueScope = NO_SCOPE): boolean {
  const resolved = resolveNode(node, scope);
  return resolved?.kind === 'lit' && (resolved.type === 'false' || resolved.type === 'nil');
}

/**
 * A list of names: `[:a, 'b']`, `%i[a b]`, or a single `:a`. Undefined when any
 * element is not a literal.
 */
export function listValue(node: RubyNode | undefined, scope: ValueScope = NO_SCOPE): readonly string[] | undefined {
  const resolved = resolveNode(node, scope);
  if (resolved === undefined) return undefined;
  if (resolved.kind === 'array') {
    if (resolved.splat) return undefined;
    const values: string[] = [];
    for (const element of resolved.elements) {
      const value = stringValue(element, scope);
      if (value === undefined) return undefined;
      values.push(value);
    }
    return values;
  }
  const single = stringValue(resolved, scope);
  return single === undefined ? undefined : [single];
}

/**
 * The elements a literal collection yields to `each`: array elements, or
 * `[key, value]` pairs of a hash. Undefined for anything computed.
 */
export function iterationValues(node: RubyNode | undefined, scope: ValueScope = NO_SCOPE): readonly (readonly RubyNode[])[] | undefined {
  const resolved = resolveNode(node, scope);
  if (resolved === undefined) return undefined;
  if (resolved.kind === 'array') {
    if (resolved.splat) return undefined;
    return resolved.elements.map((element) => {
      const inner = resolveNode(element, scope);
      return inner?.kind === 'array' && !inner.splat ? [element, ...inner.elements] : [element];
    });
  }
  if (resolved.kind === 'hash') {
    if (resolved.splat) return undefined;
    return resolved.pairs.map((pair) => [
      { kind: 'array', line: pair.key.line, elements: [pair.key, pair.value], splat: false },
      pair.key,
      pair.value,
    ]);
  }
  return undefined;
}

/** A constant's name, or the dotted name of a constant-like receiver chain (`ActionCable.server`). */
export function constantText(node: RubyNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.kind === 'const') return node.name;
  if (node.kind === 'call' && node.args.length === 0 && node.pairs.length === 0 && node.block === undefined) {
    const receiver = constantText(node.receiver);
    return receiver === undefined ? undefined : `${receiver}.${node.name}`;
  }
  if (node.kind === 'call' && node.name === 'new' && node.receiver !== undefined) {
    const receiver = constantText(node.receiver);
    return receiver === undefined ? undefined : `${receiver}.new`;
  }
  return undefined;
}
