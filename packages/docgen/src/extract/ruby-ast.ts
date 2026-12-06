import type { Gap, GapSource } from '../types/core.js';
import { field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../parse/tree-sitter.js';
import type { SyntaxNode } from '../parse/tree-sitter.js';

/**
 * Ruby as plain data.
 *
 * The Ruby readers (Rails routes and controllers, Sinatra, Grape, ActionCable)
 * all interpret a small DSL: calls with literal arguments and nested blocks.
 * tree-sitter's nodes live in WebAssembly memory and die with their tree, so a
 * file is parsed once and converted into this small, immutable model, which
 * the interpreters can then walk, substitute into (loop unrolling) and cache
 * freely. Only what the readers need is modelled in detail; every other
 * construct is an `other` node that keeps its line, a short excerpt, and the
 * converted children, so a call nested inside it is still visible.
 */

export type RubyNode =
  | RubyString
  | RubyInterpolated
  | RubySymbol
  | RubyLiteral
  | RubyArray
  | RubyHash
  | RubyConst
  | RubyIdent
  | RubyCall
  | RubyLambda
  | RubyBranching
  | RubyFor
  | RubyDef
  | RubyClass
  | RubyModule
  | RubyAssign
  | RubyOther;

interface At {
  readonly line: number;
}

export interface RubyString extends At {
  readonly kind: 'str';
  readonly value: string;
}

/** A string with `#{...}`: parts are literal text or the interpolated expression. */
export interface RubyInterpolated extends At {
  readonly kind: 'dstr';
  readonly parts: readonly (string | RubyNode)[];
  readonly text: string;
}

export interface RubySymbol extends At {
  readonly kind: 'sym';
  readonly value: string;
}

/** Numbers, `true`, `false`, `nil`, `self`, regular expressions and instance variables. */
export interface RubyLiteral extends At {
  readonly kind: 'lit';
  readonly type: 'number' | 'true' | 'false' | 'nil' | 'self' | 'regex' | 'ivar' | 'heredoc';
  readonly text: string;
}

export interface RubyArray extends At {
  readonly kind: 'array';
  readonly elements: readonly RubyNode[];
  /** A `*splat` element makes the contents unknown. */
  readonly splat: boolean;
}

export interface RubyPair {
  readonly key: RubyNode;
  readonly value: RubyNode;
  /** `name:` and `:name =>` keys, as the bare name. */
  readonly symbolKey?: string;
}

export interface RubyHash extends At {
  readonly kind: 'hash';
  readonly pairs: readonly RubyPair[];
  /** A `**splat` makes the contents unknown. */
  readonly splat: boolean;
}

export interface RubyConst extends At {
  readonly kind: 'const';
  /** As written, without a leading `::`: `Sidekiq::Web`. */
  readonly name: string;
}

/** A bare name: a local variable, or a method called without arguments. */
export interface RubyIdent extends At {
  readonly kind: 'ident';
  readonly name: string;
}

export interface RubyBlock extends At {
  /** Plain parameter names; a destructured `(a, b)` contributes each name. */
  readonly params: readonly (string | readonly string[])[];
  readonly body: readonly RubyNode[];
}

export interface RubyCall extends At {
  readonly kind: 'call';
  readonly receiver?: RubyNode;
  readonly name: string;
  readonly args: readonly RubyNode[];
  readonly pairs: readonly RubyPair[];
  /** True when the arguments include `*x`, `**x` or `&x`: they cannot all be known. */
  readonly splat: boolean;
  readonly block?: RubyBlock;
  /** `&value` passed in place of a block. */
  readonly blockArgument?: RubyNode;
  /** The call's first source line, trimmed, for messages. */
  readonly text: string;
}

export interface RubyLambda extends At {
  readonly kind: 'lambda';
  readonly body: readonly RubyNode[];
}

/** `if` / `unless` / `case` / `while` / `until` and their modifier forms. */
export interface RubyBranching extends At {
  readonly kind: 'branch';
  readonly keyword: string;
  /** The condition as written. */
  readonly condition: string;
  readonly branches: readonly (readonly RubyNode[])[];
  readonly text: string;
}

export interface RubyFor extends At {
  readonly kind: 'for';
  readonly variable: string;
  readonly iterable: RubyNode;
  readonly body: readonly RubyNode[];
  readonly text: string;
}

export interface RubyDef extends At {
  readonly kind: 'def';
  readonly name: string;
  /** `def self.x`. */
  readonly singleton: boolean;
  readonly params: readonly string[];
  readonly body: readonly RubyNode[];
}

export interface RubyClass extends At {
  readonly kind: 'class';
  /** As written: `Admin::ReportsController`. */
  readonly name: string;
  readonly superclass?: RubyNode;
  readonly body: readonly RubyNode[];
}

export interface RubyModule extends At {
  readonly kind: 'module';
  readonly name: string;
  readonly body: readonly RubyNode[];
}

export interface RubyAssign extends At {
  readonly kind: 'assign';
  /** The target as written: `PREFIX`, `x`, `@y`. */
  readonly target: string;
  readonly value: RubyNode;
}

export interface RubyOther extends At {
  readonly kind: 'other';
  readonly type: string;
  readonly text: string;
  readonly children: readonly RubyNode[];
}

export interface ParsedRuby {
  readonly file: string;
  readonly statements: readonly RubyNode[];
  /** Set when part of the file did not parse. */
  readonly syntaxError?: Gap;
}

/** Load the Ruby grammar once; required before {@link parseRubySync}. */
export function loadRubyGrammar(): Promise<void> {
  return loadGrammar('ruby');
}

/** Parse and convert a Ruby file. The grammar must be loaded ({@link loadRubyGrammar}). */
export function parseRubySync(file: string, text: string, extractor: GapSource = 'endpoints', what = 'Endpoints'): ParsedRuby {
  return withTreeSync('ruby', text, (root) => {
    const statements = statementsOf(root);
    const error = syntaxErrorGap(extractor, file, root, what);
    return { file, statements, ...(error === undefined ? {} : { syntaxError: error }) };
  });
}

/** Parse after loading the grammar. */
export async function parseRuby(file: string, text: string, extractor: GapSource = 'endpoints', what = 'Endpoints'): Promise<ParsedRuby> {
  await loadRubyGrammar();
  return parseRubySync(file, text, extractor, what);
}

// ── conversion ───────────────────────────────────────────────────────────────

const STATEMENT_LISTS: ReadonlySet<string> = new Set([
  'program',
  'body_statement',
  'block_body',
  'then',
  'else',
  'do',
  'begin_block',
  'end_block',
  'parenthesized_statements',
  'ensure',
]);

const EXCERPT = 120;

function excerpt(node: SyntaxNode): string {
  const first = node.text.split('\n', 1)[0] ?? '';
  return first.trim().slice(0, EXCERPT);
}

/** Statements of a list-like node; a single expression becomes a one-element list. */
function statementsOf(node: SyntaxNode | undefined): RubyNode[] {
  if (node === undefined) return [];
  if (STATEMENT_LISTS.has(node.type)) {
    return namedChildren(node)
      .filter((child) => child.type !== 'comment')
      .flatMap((child) => (child.type === 'empty_statement' ? [] : [convert(child)]));
  }
  return [convert(node)];
}

function blockOf(node: SyntaxNode | undefined): RubyBlock | undefined {
  if (node === undefined) return undefined;
  const params: (string | readonly string[])[] = [];
  const parameters = field(node, 'parameters');
  for (const parameter of parameters === undefined ? [] : namedChildren(parameters)) {
    if (parameter.type === 'identifier') params.push(parameter.text);
    else if (parameter.type === 'destructured_parameter') {
      params.push(namedChildren(parameter).map((inner) => inner.text));
    } else params.push(`?${parameter.text}`);
  }
  return { line: lineOf(node), params, body: statementsOf(field(node, 'body')) };
}

/**
 * The options of `**{...}` when they are known: a literal hash, or a literal
 * hash merged with hashes that only name the route (`.merge(i == 1 ? { as: :x } : {})`,
 * as Discourse writes). Anything else is left as a splat.
 */
function foldedOptions(node: RubyNode): readonly RubyPair[] | undefined {
  if (node.kind === 'hash') return node.splat ? undefined : node.pairs;
  const namesOnly = (value: RubyNode | undefined): boolean => {
    if (value?.kind === 'hash') return !value.splat && value.pairs.every((pair) => pair.symbolKey === 'as');
    if (value?.kind === 'other' && value.type === 'conditional') return value.children.length === 3 && value.children.slice(1).every(namesOnly);
    if (value?.kind === 'other' && value.type === 'parenthesized_statements') return value.children.length === 1 && namesOnly(value.children[0]);
    return false;
  };
  if (node.kind === 'call' && node.name === 'merge' && node.receiver?.kind === 'hash' && node.args.length === 1 && namesOnly(node.args[0])) {
    return node.receiver.splat ? undefined : node.receiver.pairs;
  }
  return undefined;
}

function convertCall(node: SyntaxNode): RubyCall {
  const receiverNode = field(node, 'receiver');
  const method = field(node, 'method');
  const argumentsNode = field(node, 'arguments');
  const args: RubyNode[] = [];
  const pairs: RubyPair[] = [];
  let splat = false;
  let blockArgument: RubyNode | undefined;
  for (const argument of argumentsNode === undefined ? [] : namedChildren(argumentsNode)) {
    switch (argument.type) {
      case 'comment':
        break;
      case 'pair':
        pairs.push(convertPair(argument));
        break;
      case 'hash_splat_argument': {
        const inner = namedChildren(argument)[0];
        const folded = inner === undefined ? undefined : foldedOptions(convert(inner));
        if (folded === undefined) splat = true;
        else pairs.push(...folded);
        break;
      }
      case 'block_argument': {
        // `routes.prepend(&DRAW)`: the block is passed as a value.
        const inner = namedChildren(argument)[0];
        if (inner !== undefined) blockArgument = convert(inner);
        splat = true;
        break;
      }
      case 'splat_argument':
      case 'forward_argument':
        splat = true;
        break;
      default:
        args.push(convert(argument));
    }
  }
  // `get 'x', { to: 'y' }`: a trailing braced hash is the options hash.
  const last = args[args.length - 1];
  if (pairs.length === 0 && last?.kind === 'hash') {
    args.pop();
    pairs.push(...last.pairs);
    splat ||= last.splat;
  }
  const block = blockOf(field(node, 'block'));
  return {
    kind: 'call',
    line: lineOf(node),
    ...(receiverNode === undefined ? {} : { receiver: convert(receiverNode) }),
    name: method?.text ?? '',
    args,
    pairs,
    splat,
    ...(block === undefined ? {} : { block }),
    ...(blockArgument === undefined ? {} : { blockArgument }),
    text: excerpt(node),
  };
}

function convertPair(node: SyntaxNode): RubyPair {
  const keyNode = field(node, 'key');
  const valueNode = field(node, 'value');
  const key: RubyNode =
    keyNode === undefined ? other(node) : keyNode.type === 'hash_key_symbol' ? symbol(keyNode, keyNode.text) : convert(keyNode);
  // `"name": value` is a symbol key too.
  const colon = node.children.some((child) => child?.type === ':');
  const symbolKey =
    keyNode?.type === 'hash_key_symbol'
      ? keyNode.text
      : key.kind === 'sym'
        ? key.value
        : colon && key.kind === 'str'
          ? key.value
          : undefined;
  return {
    key,
    value: valueNode === undefined ? other(node) : convert(valueNode),
    ...(symbolKey === undefined ? {} : { symbolKey }),
  };
}

function symbol(node: SyntaxNode, value: string): RubySymbol {
  return { kind: 'sym', line: lineOf(node), value };
}

function other(node: SyntaxNode): RubyOther {
  return {
    kind: 'other',
    type: node.type,
    line: lineOf(node),
    text: excerpt(node),
    children: namedChildren(node)
      .filter((child) => child.type !== 'comment')
      .map(convert),
  };
}

const ESCAPES: Readonly<Record<string, string>> = Object.freeze({ n: '\n', t: '\t', s: ' ', '0': '\0' });

/** Literal text of a string-like node, or interpolated parts. */
function stringParts(node: SyntaxNode): (string | RubyNode)[] {
  const parts: (string | RubyNode)[] = [];
  const push = (text: string): void => {
    const previous = parts[parts.length - 1];
    if (typeof previous === 'string') parts[parts.length - 1] = previous + text;
    else parts.push(text);
  };
  for (const child of namedChildren(node)) {
    if (child.type === 'string_content') push(child.text);
    else if (child.type === 'escape_sequence') {
      const escaped = child.text.slice(1);
      push(ESCAPES[escaped] ?? escaped);
    } else if (child.type === 'interpolation') {
      const inner = namedChildren(child).filter((part) => part.type !== 'comment');
      parts.push(inner.length === 1 ? convert(inner[0] as SyntaxNode) : other(child));
    } else if (child.type === 'string' || child.type === 'bare_string' || child.type === 'bare_symbol') {
      for (const part of stringParts(child)) {
        if (typeof part === 'string') push(part);
        else parts.push(part);
      }
    }
  }
  return parts;
}

function stringNode(node: SyntaxNode): RubyString | RubyInterpolated {
  const parts = stringParts(node);
  if (parts.every((part) => typeof part === 'string')) {
    return { kind: 'str', line: lineOf(node), value: parts.join('') };
  }
  return { kind: 'dstr', line: lineOf(node), parts, text: excerpt(node) };
}

function branchNode(node: SyntaxNode, keyword: string): RubyBranching {
  const branches: RubyNode[][] = [];
  let condition = field(node, 'condition')?.text ?? '';
  if (node.type === 'if' || node.type === 'unless' || node.type === 'elsif') {
    branches.push(statementsOf(field(node, 'consequence')));
    let alternative = field(node, 'alternative');
    while (alternative !== undefined) {
      if (alternative.type === 'elsif') {
        branches.push(statementsOf(field(alternative, 'consequence')));
        alternative = field(alternative, 'alternative');
      } else {
        branches.push(statementsOf(alternative));
        alternative = undefined;
      }
    }
  } else if (node.type === 'case' || node.type === 'case_match') {
    condition = field(node, 'value')?.text ?? '';
    for (const child of namedChildren(node)) {
      if (child.type === 'when' || child.type === 'in_clause') branches.push(statementsOf(field(child, 'body')));
      else if (child.type === 'else') branches.push(statementsOf(child));
    }
  } else if (node.type.endsWith('_modifier')) {
    branches.push(statementsOf(field(node, 'body')));
  } else {
    branches.push(statementsOf(field(node, 'body')));
  }
  return { kind: 'branch', keyword, line: lineOf(node), condition: condition.slice(0, EXCERPT), branches, text: excerpt(node) };
}

function constName(node: SyntaxNode): string {
  return node.text.replace(/^::/, '').replace(/\s+/g, '');
}

function convert(node: SyntaxNode): RubyNode {
  const line = lineOf(node);
  switch (node.type) {
    case 'call':
      return convertCall(node);
    case 'identifier':
      return { kind: 'ident', line, name: node.text };
    case 'constant':
    case 'scope_resolution':
      return { kind: 'const', line, name: constName(node) };
    case 'string':
    case 'chained_string':
    case 'bare_string':
      return stringNode(node);
    case 'simple_symbol':
      return symbol(node, node.text.slice(1));
    case 'hash_key_symbol':
      return symbol(node, node.text);
    case 'delimited_symbol':
    case 'bare_symbol': {
      const value = stringNode(node);
      return value.kind === 'str' ? symbol(node, value.value) : value;
    }
    case 'string_array':
    case 'symbol_array':
    case 'array': {
      const elements = namedChildren(node).filter((child) => child.type !== 'comment');
      return {
        kind: 'array',
        line,
        elements: elements.filter((child) => child.type !== 'splat_argument').map(convert),
        splat: elements.some((child) => child.type === 'splat_argument'),
      };
    }
    case 'hash': {
      const entries = namedChildren(node).filter((child) => child.type !== 'comment');
      return {
        kind: 'hash',
        line,
        pairs: entries.filter((child) => child.type === 'pair').map(convertPair),
        splat: entries.some((child) => child.type !== 'pair'),
      };
    }
    case 'integer':
    case 'float':
    case 'rational':
    case 'complex':
      return { kind: 'lit', line, type: 'number', text: node.text };
    case 'true':
    case 'false':
    case 'nil':
    case 'self':
      return { kind: 'lit', line, type: node.type, text: node.text };
    case 'regex':
      return { kind: 'lit', line, type: 'regex', text: excerpt(node) };
    case 'instance_variable':
    case 'class_variable':
    case 'global_variable':
      return { kind: 'lit', line, type: 'ivar', text: node.text };
    case 'heredoc_beginning':
      return { kind: 'lit', line, type: 'heredoc', text: node.text };
    case 'lambda': {
      const body = field(node, 'body');
      return { kind: 'lambda', line, body: statementsOf(body === undefined ? undefined : field(body, 'body') ?? body) };
    }
    case 'if':
    case 'unless':
    case 'case':
    case 'case_match':
    case 'while':
    case 'until':
      return branchNode(node, node.type);
    case 'if_modifier':
    case 'unless_modifier':
    case 'while_modifier':
    case 'until_modifier':
      return branchNode(node, node.type.replace('_modifier', ''));
    case 'for': {
      const pattern = field(node, 'pattern');
      const value = field(node, 'value');
      const iterable = value === undefined ? undefined : (namedChildren(value)[0] ?? value);
      return {
        kind: 'for',
        line,
        variable: pattern?.type === 'identifier' ? pattern.text : `?${pattern?.text ?? ''}`,
        iterable: iterable === undefined ? other(node) : convert(iterable),
        body: statementsOf(field(node, 'body')),
        text: excerpt(node),
      };
    }
    case 'method':
    case 'singleton_method': {
      const parameters = field(node, 'parameters');
      return {
        kind: 'def',
        line,
        name: field(node, 'name')?.text ?? '',
        singleton: node.type === 'singleton_method',
        params: parameters === undefined ? [] : namedChildren(parameters).map((parameter) => parameter.text),
        body: statementsOf(field(node, 'body')),
      };
    }
    case 'class': {
      const superclass = field(node, 'superclass');
      const superNode = superclass === undefined ? undefined : namedChildren(superclass)[0];
      return {
        kind: 'class',
        line,
        name: constName(field(node, 'name') ?? node),
        ...(superNode === undefined ? {} : { superclass: convert(superNode) }),
        body: statementsOf(field(node, 'body')),
      };
    }
    case 'module':
      return { kind: 'module', line, name: constName(field(node, 'name') ?? node), body: statementsOf(field(node, 'body')) };
    case 'assignment':
    case 'operator_assignment': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      return {
        kind: 'assign',
        line,
        target: left?.text ?? '',
        value: right === undefined ? other(node) : convert(right),
      };
    }
    case 'parenthesized_statements': {
      const inner = statementsOf(node);
      return inner.length === 1 ? (inner[0] as RubyNode) : other(node);
    }
    case 'pair':
      return { kind: 'hash', line, pairs: [convertPair(node)], splat: false };
    default:
      return other(node);
  }
}

// ── traversal ────────────────────────────────────────────────────────────────

/** Child statement lists a node contains, for a generic walk. */
export function nestedBodies(node: RubyNode): readonly (readonly RubyNode[])[] {
  switch (node.kind) {
    case 'call': {
      const lists: (readonly RubyNode[])[] = [];
      if (node.receiver !== undefined) lists.push([node.receiver]);
      if (node.args.length > 0) lists.push(node.args);
      if (node.pairs.length > 0) lists.push(node.pairs.map((pair) => pair.value));
      if (node.block !== undefined) lists.push(node.block.body);
      return lists;
    }
    case 'lambda':
    case 'def':
    case 'class':
    case 'module':
      return [node.body];
    case 'branch':
      return node.branches;
    case 'for':
      return [node.body];
    case 'assign':
      return [[node.value]];
    case 'other':
      return [node.children];
    case 'array':
      return [node.elements];
    case 'hash':
      return [node.pairs.map((pair) => pair.value)];
    case 'dstr':
      return [node.parts.filter((part): part is RubyNode => typeof part !== 'string')];
    default:
      return [];
  }
}

/** Depth-first visit of every node; return false to skip a node's children. */
export function visitRuby(nodes: readonly RubyNode[], visit: (node: RubyNode) => boolean | void): void {
  for (const node of nodes) {
    if (visit(node) === false) continue;
    for (const list of nestedBodies(node)) visitRuby(list, visit);
  }
}

/** The receiver chain of a call as dotted text: `Rails.application.routes`. */
export function dottedName(node: RubyNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.kind === 'const' || node.kind === 'ident') return node.name;
  if (node.kind === 'lit' && node.type === 'self') return 'self';
  if (node.kind === 'call' && node.args.length === 0 && node.pairs.length === 0 && node.block === undefined) {
    const receiver = node.receiver === undefined ? '' : dottedName(node.receiver);
    if (receiver === undefined) return undefined;
    return receiver === '' ? node.name : `${receiver}.${node.name}`;
  }
  return undefined;
}

/** The value of a `key:` / `:key =>` option. */
export function option(call: { readonly pairs: readonly RubyPair[] }, key: string): RubyNode | undefined {
  return call.pairs.find((pair) => pair.symbolKey === key)?.value;
}

export function hasOption(call: { readonly pairs: readonly RubyPair[] }, key: string): boolean {
  return call.pairs.some((pair) => pair.symbolKey === key);
}

/**
 * The body of `with_options key: value do |o| ... end` with the options added
 * to each call made through the block variable (nested blocks included), or,
 * with no variable, to each call made directly inside the block. An option a
 * call states itself wins.
 */
export function withOptionsBody(call: RubyCall): readonly RubyNode[] {
  if (call.block === undefined) return [];
  const variable = call.block.params[0];
  const merge = (inner: RubyCall): RubyCall => {
    const missing = call.pairs.filter((pair) => pair.symbolKey === undefined || option(inner, pair.symbolKey) === undefined);
    return missing.length === 0 ? inner : { ...inner, pairs: [...inner.pairs, ...missing] };
  };
  const withoutReceiver = (inner: RubyCall): RubyCall => {
    const { receiver: _receiver, ...rest } = inner;
    return rest;
  };
  const rewrite = (node: RubyNode): RubyNode => {
    if (node.kind !== 'call') return node;
    const through = typeof variable === 'string' && node.receiver?.kind === 'ident' && node.receiver.name === variable;
    const rewritten: RubyCall = through ? merge(withoutReceiver(node)) : node;
    if (rewritten.block === undefined) return rewritten;
    return { ...rewritten, block: { ...rewritten.block, body: rewritten.block.body.map(rewrite) } };
  };
  return typeof variable === 'string'
    ? call.block.body.map(rewrite)
    : call.block.body.map((node) => (node.kind === 'call' && node.receiver === undefined ? merge(node) : node));
}
