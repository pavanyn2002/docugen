import type { SyntaxNode } from '../parse/tree-sitter.js';
import { field, namedChildren } from '../parse/tree-sitter.js';

/**
 * Small helpers for reading Ruby syntax trees (tree-sitter's Ruby grammar):
 * literal values, call arguments, and the statements of a body. Used by the
 * Rails schema-dump and background-job readers.
 *
 * Only literals are evaluated. A string with interpolation, a constant or a
 * method call has no value here, so a reader reports it instead of guessing.
 */

/** Spec, test and vendored Ruby: never the application being documented. */
export const RUBY_TREE_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/spec/**',
  '**/test/**',
  '**/tests/**',
  '**/features/**',
  '**/*_spec.rb',
  '**/*_test.rb',
  '**/vendor/**',
  '**/node_modules/**',
  '**/tmp/**',
]);

/** Simple escapes Ruby decodes in a double-quoted string; anything else keeps its backslash text. */
const ESCAPES: Readonly<Record<string, string>> = { '"': '"', "'": "'", '\\': '\\', n: '\n', t: '\t' };

/**
 * The value of a string or symbol literal: `'a'`, `"a"` without
 * interpolation, `:a`, `:"a"`, a `key:` hash key. Undefined for anything else.
 */
export function rubyLiteral(node: SyntaxNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  switch (node.type) {
    case 'simple_symbol':
      return node.text.replace(/^:/, '');
    case 'hash_key_symbol':
      return node.text;
    case 'string':
    case 'delimited_symbol':
    case 'bare_string':
    case 'bare_symbol': {
      let value = '';
      for (const part of namedChildren(node)) {
        if (part.type === 'string_content') value += part.text;
        else if (part.type === 'escape_sequence') value += ESCAPES[part.text.slice(1)] ?? part.text;
        else return undefined;
      }
      return value;
    }
    case 'parenthesized_statements': {
      const inner = namedChildren(node);
      return inner.length === 1 ? rubyLiteral(inner[0]) : undefined;
    }
    default:
      return undefined;
  }
}

/** Literal elements of `[:a, 'b']`, `%i[a b]`, `%w(a b)`, or a single literal. Undefined when any is computed. */
export function rubyLiteralList(node: SyntaxNode | undefined): readonly string[] | undefined {
  if (node === undefined) return undefined;
  if (node.type === 'array' || node.type === 'string_array' || node.type === 'symbol_array') {
    const values = namedChildren(node).filter((item) => item.type !== 'comment').map(rubyLiteral);
    return values.some((value) => value === undefined) ? undefined : (values as string[]);
  }
  const single = rubyLiteral(node);
  return single === undefined ? undefined : [single];
}

export interface RubyArgs {
  /** Arguments given by position. */
  readonly positional: readonly SyntaxNode[];
  /** `key: value` and `key => value` options whose key is a literal. */
  readonly options: ReadonlyMap<string, SyntaxNode>;
}

/** The arguments of a `call` node (with or without parentheses). */
export function rubyArgs(call: SyntaxNode): RubyArgs {
  const positional: SyntaxNode[] = [];
  const options = new Map<string, SyntaxNode>();
  const list = field(call, 'arguments');
  const addPair = (pair: SyntaxNode): void => {
    const key = rubyLiteral(field(pair, 'key'));
    const value = field(pair, 'value');
    if (key !== undefined && value !== undefined) options.set(key, value);
  };
  for (const arg of list === undefined ? [] : namedChildren(list)) {
    if (arg.type === 'comment') continue;
    if (arg.type === 'pair') addPair(arg);
    else if (arg.type === 'hash' && arg.nextNamedSibling === null) namedChildren(arg).filter((item) => item.type === 'pair').forEach(addPair);
    else positional.push(arg);
  }
  return { positional, options };
}

/** The method name of a `call`, or of a bare identifier statement (`perform`). */
export function rubyMethodName(node: SyntaxNode): string | undefined {
  if (node.type === 'call') return field(node, 'method')?.text;
  if (node.type === 'identifier') return node.text;
  return undefined;
}

/** Statements of a class, module, method or block body, in order. */
export function rubyBodyStatements(node: SyntaxNode | undefined): SyntaxNode[] {
  if (node === undefined) return [];
  const body =
    node.type === 'body_statement' || node.type === 'block_body' || node.type === 'program'
      ? node
      : (field(node, 'body') ?? namedChildren(node).find((item) => item.type === 'body_statement' || item.type === 'block_body'));
  return body === undefined ? [] : namedChildren(body).filter((item) => item.type !== 'comment');
}

/** The `do ... end` or `{ ... }` block attached to a call. */
export function rubyBlock(call: SyntaxNode): SyntaxNode | undefined {
  return field(call, 'block');
}

/** The first parameter name of a block (`|t|`). */
export function rubyBlockParameter(block: SyntaxNode): string | undefined {
  const parameters = field(block, 'parameters');
  const first = parameters === undefined ? undefined : namedChildren(parameters)[0];
  return first?.type === 'identifier' ? first.text : undefined;
}

/** The argument list text without its parentheses: `1.day, at: '4:30 am'`. */
export function rubyArgumentsText(call: SyntaxNode): string {
  const text = (field(call, 'arguments')?.text ?? '').trim();
  return text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1).trim() : text;
}
