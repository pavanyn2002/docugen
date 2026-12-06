import type { SyntaxNode } from '../parse/tree-sitter.js';
import { ancestor, children, descendants, field, lineOf, namedChildren } from '../parse/tree-sitter.js';

/**
 * Shared helpers for the C# readers that work on syntax trees (tree-sitter's
 * C# grammar): the EF Core schema reader and the .NET jobs reader.
 *
 * Everything here turns nodes into plain data. A tree is freed when its
 * `withTree` callback returns, so nothing returned from these helpers holds a
 * node. String expressions in particular are kept as a small plain expression
 * ({@link StringExpr}) and evaluated later, once the constants of the whole
 * repository are known.
 */

/** Generated, build-output and test C#: never the application being documented. */
export const CSHARP_TREE_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/bin/**',
  '**/obj/**',
  '**/*.Designer.cs',
  '**/*.g.cs',
  '**/*Tests/**',
  '**/*.Tests/**',
  '**/*Test/**',
  '**/*Test.cs',
  '**/*Tests.cs',
  '**/test/**',
  '**/tests/**',
]);

/** `Models.Order<T>?` → `Order`. */
export function simpleTypeName(text: string): string {
  const withoutGenerics = text.replace(/<[\s\S]*$/, '').replace(/\([\s\S]*$/, '');
  return (withoutGenerics.split('.').pop() ?? withoutGenerics).replace(/^global::/, '').replace(/[?\s]/g, '');
}

/** `OrderLine` → `order_line`, `HTTPLog` → `http_log`. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/** Collapse whitespace so a multi-line expression prints on one line. */
export function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A node's text with all whitespace removed: how a type is compared. */
export function typeText(node: SyntaxNode | undefined): string {
  return node === undefined ? '' : node.text.replace(/\s+/g, '');
}

// ── string expressions ──────────────────────────────────────────────────────

/**
 * A compile-time string expression, as plain data. `ref` is a constant
 * reference (`Tables.Orders`, `Name`), resolved later against
 * {@link CSharpConstants}; `unknown` is anything else (a call, a field,
 * configuration), which never evaluates.
 */
export type StringExpr =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'nameof'; readonly name: string }
  | { readonly kind: 'ref'; readonly path: readonly string[] }
  | { readonly kind: 'concat'; readonly parts: readonly StringExpr[] }
  | { readonly kind: 'unknown' };

const UNKNOWN_EXPR: StringExpr = Object.freeze({ kind: 'unknown' });

/** The plain expression for a node; `unknown` for anything that is not a compile-time string. */
export function stringExpr(node: SyntaxNode | undefined): StringExpr {
  if (node === undefined) return UNKNOWN_EXPR;
  switch (node.type) {
    case 'parenthesized_expression':
      return stringExpr(namedChildren(node)[0]);
    case 'string_literal':
      return { kind: 'literal', value: regularStringValue(node) };
    case 'verbatim_string_literal':
      return { kind: 'literal', value: node.text.replace(/^@"/, '').replace(/"$/, '').replace(/""/g, '"') };
    case 'raw_string_literal': {
      const raw = /^("{3,})([\s\S]*)\1$/.exec(node.text);
      return raw === null ? UNKNOWN_EXPR : { kind: 'literal', value: (raw[2] as string).trim() };
    }
    case 'interpolated_string_expression':
      return interpolated(node);
    case 'binary_expression': {
      const operator = children(node).find((child) => !child.isNamed)?.text;
      if (operator !== '+') return UNKNOWN_EXPR;
      return { kind: 'concat', parts: [stringExpr(field(node, 'left')), stringExpr(field(node, 'right'))] };
    }
    case 'identifier':
      return { kind: 'ref', path: [node.text] };
    case 'member_access_expression': {
      const path = memberPath(node);
      return path === undefined ? UNKNOWN_EXPR : { kind: 'ref', path };
    }
    case 'invocation_expression': {
      const name = nameofTarget(node);
      return name === undefined ? UNKNOWN_EXPR : { kind: 'nameof', name };
    }
    default:
      return UNKNOWN_EXPR;
  }
}

/** `nameof(Models.Order)` → `Order`; undefined for any other call. */
export function nameofTarget(node: SyntaxNode): string | undefined {
  if (node.type !== 'invocation_expression') return undefined;
  if (field(node, 'function')?.text !== 'nameof') return undefined;
  const args = namedChildren(field(node, 'arguments') ?? node).filter((child) => child.type === 'argument');
  if (args.length !== 1) return undefined;
  const path = memberPath(namedChildren(args[0] as SyntaxNode).at(-1));
  return path?.at(-1);
}

/** `A.B.C` → `['A', 'B', 'C']`; undefined when any part is not a plain name. */
export function memberPath(node: SyntaxNode | undefined): readonly string[] | undefined {
  if (node === undefined) return undefined;
  if (node.type === 'identifier') return [node.text];
  if (node.type === 'qualified_name') {
    const left = memberPath(field(node, 'qualifier'));
    const right = field(node, 'name');
    return left === undefined || right?.type !== 'identifier' ? undefined : [...left, right.text];
  }
  if (node.type !== 'member_access_expression') return undefined;
  const left = memberPath(field(node, 'expression'));
  const right = field(node, 'name');
  return left === undefined || right?.type !== 'identifier' ? undefined : [...left, right.text];
}

function regularStringValue(node: SyntaxNode): string {
  let value = '';
  for (const child of namedChildren(node)) {
    if (child.type === 'escape_sequence') value += unescape(child.text);
    else value += child.text;
  }
  return value;
}

function interpolated(node: SyntaxNode): StringExpr {
  const parts: StringExpr[] = [];
  for (const child of namedChildren(node)) {
    if (child.type === 'interpolation_start' || child.type === 'interpolation_quote') continue;
    if (child.type === 'string_content') parts.push({ kind: 'literal', value: child.text });
    else if (child.type === 'escape_sequence') parts.push({ kind: 'literal', value: unescape(child.text) });
    else if (child.type === 'interpolation') {
      const inner = namedChildren(child).filter((part) => part.type !== 'interpolation_brace');
      // A format or alignment clause changes the text; it is not evaluated.
      if (inner.length !== 1) return UNKNOWN_EXPR;
      parts.push(stringExpr(inner[0]));
    } else return UNKNOWN_EXPR;
  }
  return { kind: 'concat', parts };
}

function unescape(text: string): string {
  const simple: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"', "'": "'" };
  return text.replace(/\\(.)/g, (whole, char: string) => simple[char] ?? whole);
}

// ── constants ───────────────────────────────────────────────────────────────

export const AMBIGUOUS = Symbol('ambiguous constant');

/** Constant values by `NAME` and by `Class.NAME`. A key seen with two values is ambiguous. */
export type CSharpConstants = ReadonlyMap<string, string | typeof AMBIGUOUS>;

/** A `const string` or `static readonly string`, unevaluated. */
export interface PendingConstant {
  readonly name: string;
  readonly owner?: string;
  readonly expr: StringExpr;
}

/**
 * The string constants a file declares. Following a `const string` is safe:
 * the compiler requires a compile-time value. A `static readonly string` is
 * followed too when its initialiser is one, as the text reader did.
 */
export function readPendingConstants(root: SyntaxNode): readonly PendingConstant[] {
  const found: PendingConstant[] = [];
  for (const declaration of descendants(root, 'field_declaration')) {
    const modifiers = new Set(modifiersOf(declaration));
    if (!modifiers.has('const') && !(modifiers.has('static') && modifiers.has('readonly'))) continue;
    const variables = namedChildren(declaration).find((child) => child.type === 'variable_declaration');
    if (variables === undefined || typeText(field(variables, 'type')) !== 'string') continue;
    const owner = ancestor(declaration, TYPE_DECLARATIONS);
    const ownerName = owner === undefined ? undefined : field(owner, 'name')?.text;
    for (const declarator of namedChildren(variables).filter((child) => child.type === 'variable_declarator')) {
      const name = field(declarator, 'name')?.text;
      const value = namedChildren(declarator).filter((child) => child !== field(declarator, 'name')).at(-1);
      if (name === undefined || value === undefined) continue;
      found.push({ name, ...(ownerName === undefined ? {} : { owner: ownerName }), expr: stringExpr(value) });
    }
  }
  return found;
}

/** Resolve one file's constants; they are often built from one another, in any order. */
export function resolveConstants(pending: readonly PendingConstant[]): Map<string, string | typeof AMBIGUOUS> {
  const found = new Map<string, string | typeof AMBIGUOUS>();
  for (let pass = 0; pass < 4; pass += 1) {
    let progressed = false;
    for (const item of pending) {
      const key = item.owner === undefined ? item.name : `${item.owner}.${item.name}`;
      if (found.has(key)) continue;
      const value = evaluateString(item.expr, found, item.owner);
      if (value === undefined) continue;
      record(found, key, value);
      record(found, item.name, value);
      progressed = true;
    }
    if (!progressed) break;
  }
  return found;
}

function record(into: Map<string, string | typeof AMBIGUOUS>, key: string, value: string | typeof AMBIGUOUS): void {
  const existing = into.get(key);
  into.set(key, existing === undefined || existing === value ? value : AMBIGUOUS);
}

/** Constants from many files; a name declared with different values in two places is ambiguous. */
export function mergeConstants(sources: readonly CSharpConstants[]): Map<string, string | typeof AMBIGUOUS> {
  const merged = new Map<string, string | typeof AMBIGUOUS>();
  for (const constants of sources) {
    for (const [key, value] of constants) record(merged, key, value);
  }
  return merged;
}

/**
 * The value of a string expression, or undefined when any part of it cannot be
 * established. `Routes.V1.Orders` is looked up as `V1.Orders`; a bare name
 * prefers a constant of its own class.
 */
export function evaluateString(expr: StringExpr, constants: CSharpConstants, ownerType?: string): string | undefined {
  switch (expr.kind) {
    case 'literal':
      return expr.value;
    case 'nameof':
      return expr.name;
    case 'concat': {
      let result = '';
      for (const part of expr.parts) {
        const value = evaluateString(part, constants, ownerType);
        if (value === undefined) return undefined;
        result += value;
      }
      return result;
    }
    case 'ref': {
      const name = expr.path[expr.path.length - 1] as string;
      const candidates =
        expr.path.length >= 2
          ? [`${expr.path[expr.path.length - 2] as string}.${name}`]
          : ownerType === undefined
            ? [name]
            : [`${ownerType}.${name}`, name];
      for (const key of candidates) {
        const value = constants.get(key);
        if (typeof value === 'string') return value;
        if (value === AMBIGUOUS) return undefined;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** The literal value when the expression needs no constant, else undefined. */
export function literalOf(expr: StringExpr): string | undefined {
  return evaluateString(expr, new Map());
}

// ── declarations ────────────────────────────────────────────────────────────

export const TYPE_DECLARATIONS: readonly string[] = Object.freeze([
  'class_declaration',
  'record_declaration',
  'struct_declaration',
  'interface_declaration',
  'enum_declaration',
]);

/** `public`, `static`, `partial`, ... in source order. */
export function modifiersOf(node: SyntaxNode): readonly string[] {
  return namedChildren(node)
    .filter((child) => child.type === 'modifier')
    .map((child) => child.text);
}

/** One argument of an attribute or a call, as plain data. */
export interface CsArgument {
  /** `IsUnique = true` / `name: "x"`: the name; absent for a positional argument. */
  readonly name?: string;
  /** Source text, whitespace collapsed. */
  readonly text: string;
  readonly expr: StringExpr;
}

export interface CsAttribute {
  /** Simple name without the optional `Attribute` suffix: `Table`. */
  readonly name: string;
  readonly args: readonly CsArgument[];
  readonly line: number;
}

/** The attributes written on a declaration (its own `[...]` lists only). */
export function attributesOf(declaration: SyntaxNode): readonly CsAttribute[] {
  const found: CsAttribute[] = [];
  for (const list of namedChildren(declaration).filter((child) => child.type === 'attribute_list')) {
    for (const attribute of namedChildren(list).filter((child) => child.type === 'attribute')) {
      const name = simpleTypeName(field(attribute, 'name')?.text ?? '').replace(/Attribute$/, '');
      const argumentList = namedChildren(attribute).find((child) => child.type === 'attribute_argument_list');
      const args = argumentList === undefined ? [] : namedChildren(argumentList).filter((child) => child.type === 'attribute_argument');
      found.push({ name, args: args.map(argumentOf), line: lineOf(attribute) });
    }
  }
  return found;
}

/** The arguments of an `argument_list` (a call) as plain data. */
export function callArguments(node: SyntaxNode | undefined): readonly CsArgument[] {
  if (node === undefined) return [];
  return namedChildren(node).filter((child) => child.type === 'argument').map(argumentOf);
}

function argumentOf(node: SyntaxNode): CsArgument {
  const name = field(node, 'name')?.text;
  const value = namedChildren(node).filter((child) => child !== field(node, 'name')).at(-1);
  return {
    ...(name === undefined ? {} : { name }),
    text: compact(value?.text ?? node.text),
    expr: stringExpr(value),
  };
}

/** The value node of an `argument` / `attribute_argument` (its expression, past any name). */
export function argumentValue(node: SyntaxNode): SyntaxNode | undefined {
  return namedChildren(node).filter((child) => child !== field(node, 'name')).at(-1);
}

/** The namespace a declaration sits in, block or file-scoped; undefined at the top level. */
export function namespaceOf(node: SyntaxNode, root: SyntaxNode): string | undefined {
  const parts: string[] = [];
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type === 'namespace_declaration') parts.unshift(field(current, 'name')?.text.replace(/\s+/g, '') ?? '');
  }
  const fileScoped = namedChildren(root).find((child) => child.type === 'file_scoped_namespace_declaration');
  if (fileScoped !== undefined) parts.unshift(field(fileScoped, 'name')?.text.replace(/\s+/g, '') ?? '');
  const joined = parts.filter((part) => part !== '').join('.');
  return joined === '' ? undefined : joined;
}

/** The first namespace a file declares. */
export function fileNamespace(root: SyntaxNode): string | undefined {
  const first = descendants(root, ['file_scoped_namespace_declaration', 'namespace_declaration'])[0];
  return first === undefined ? undefined : field(first, 'name')?.text.replace(/\s+/g, '');
}

export interface CsUsing {
  readonly namespace: string;
  readonly isGlobal: boolean;
}

/** `using X.Y;` and `global using X.Y;` (not `using static` and not aliases). */
export function usingsOf(root: SyntaxNode): readonly CsUsing[] {
  const found: CsUsing[] = [];
  for (const directive of descendants(root, 'using_directive')) {
    const tokens = children(directive).filter((child) => !child.isNamed).map((child) => child.text);
    if (tokens.includes('static') || tokens.includes('=')) continue;
    const name = namedChildren(directive).find((child) => child.type === 'qualified_name' || child.type === 'identifier');
    if (name === undefined) continue;
    found.push({ namespace: name.text.replace(/\s+/g, ''), isGlobal: tokens.includes('global') });
  }
  return found;
}

/** A `#nullable` directive that sets the annotation context, by line. */
export interface NullableDirective {
  readonly line: number;
  /** `restore` returns to the project's setting. */
  readonly state: 'enable' | 'disable' | 'restore';
}

/**
 * The `#nullable` directives of a file that change the annotation context
 * (what `string` versus `string?` means). `#nullable enable warnings` changes
 * only warnings and is not listed.
 */
export function nullableDirectives(root: SyntaxNode): readonly NullableDirective[] {
  return descendants(root, 'preproc_nullable').flatMap((node): NullableDirective[] => {
    const match = /^#\s*nullable\s+(enable|disable|restore)\b\s*(annotations|warnings)?/.exec(node.text.trim());
    if (match === null || match[2] === 'warnings') return [];
    return [{ line: lineOf(node), state: match[1] as NullableDirective['state'] }];
  });
}

/** The base types of a type declaration, as written (whitespace removed). */
export function baseTextsOf(declaration: SyntaxNode): readonly string[] {
  const list = namedChildren(declaration).find((child) => child.type === 'base_list');
  if (list === undefined) return [];
  return namedChildren(list).map((base) => {
    // A record's `: Base(X)` passes primary-constructor arguments; the type is what matters.
    const type = base.type === 'primary_constructor_base_type' ? namedChildren(base)[0] : base;
    return typeText(type);
  });
}
