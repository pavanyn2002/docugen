import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, lineOf, columnOf, namedChildren, children } from '../../parse/tree-sitter.js';

/**
 * A Go file's syntax tree, turned into plain data the route evaluator can walk.
 *
 * Tree-sitter nodes live in WebAssembly memory and die with their tree, and the
 * route evaluator needs every router file of the repository at once (a group
 * built in `main` is filled in a function of another package). So each file is
 * parsed once, converted into the small model below, and the tree is freed.
 *
 * The model keeps what route registration is made of — calls, selectors,
 * strings, function literals, assignments, returns — and the declarations the
 * evaluator resolves names against: imports, functions and methods, struct
 * fields, package variables and constants. Everything else is kept only as
 * text (`other`), with the calls and function literals inside it still
 * visible, so nothing that registers a route can hide in an unmodelled
 * expression.
 */

/** Where a node starts: 1-based line and column. */
export interface GoPos {
  readonly line: number;
  readonly column: number;
}

/** A type as written, whitespace-normalised: `*gin.RouterGroup`, `[]string`, `chi.Router`. */
export type GoTypeText = string;

export type GoExpr =
  | (GoPos & { readonly kind: 'ident'; readonly name: string; readonly text: string })
  | (GoPos & { readonly kind: 'selector'; readonly operand: GoExpr; readonly field: string; readonly text: string })
  | (GoPos & { readonly kind: 'string'; readonly value: string; readonly text: string })
  | (GoPos & {
      readonly kind: 'call';
      readonly callee: GoExpr;
      readonly args: readonly GoExpr[];
      /** The last argument is spread: `h...`. */
      readonly spread: boolean;
      readonly text: string;
    })
  | (GoPos & {
      readonly kind: 'func';
      readonly params: readonly GoParam[];
      readonly results: readonly GoTypeText[];
      readonly body: readonly GoStmt[];
      readonly text: string;
    })
  | (GoPos & { readonly kind: 'binary'; readonly operator: string; readonly left: GoExpr; readonly right: GoExpr; readonly text: string })
  | (GoPos & { readonly kind: 'unary'; readonly operator: string; readonly operand: GoExpr; readonly text: string })
  | (GoPos & {
      readonly kind: 'composite';
      /** The literal's type as written, '' when elided inside another literal. */
      readonly type: GoTypeText;
      readonly elements: readonly GoElement[];
      readonly text: string;
    })
  /** Anything else. `parts` are the expressions inside it, so their calls are still seen. */
  | (GoPos & { readonly kind: 'other'; readonly text: string; readonly parts: readonly GoExpr[] });

/** One element of a composite literal: `key: value` or a bare value. */
export interface GoElement {
  /** A field name or literal key as written, when keyed. */
  readonly key?: string;
  readonly value: GoExpr;
}

export interface GoParam {
  /** '' for an unnamed parameter. */
  readonly name: string;
  readonly type: GoTypeText;
  readonly variadic: boolean;
}

/**
 * Statements, with control flow flattened into source order.
 *
 * The evaluator reads route registration as straight-line code — it is not an
 * interpreter — so an `if` contributes its initializer, condition, and both
 * branches in order, and a loop its header and body once.
 */
export type GoStmt =
  | { readonly kind: 'expr'; readonly expr: GoExpr }
  | {
      readonly kind: 'assign';
      readonly targets: readonly GoExpr[];
      readonly values: readonly GoExpr[];
      /** `:=`, `=`, `+=`, ... */
      readonly operator: string;
      readonly line: number;
      /** For the loop variables of `for k, v := range x`: the ranged expression `x` (`values` is empty). */
      readonly range?: GoExpr;
    }
  | {
      readonly kind: 'var';
      readonly names: readonly string[];
      readonly type?: GoTypeText;
      readonly values: readonly GoExpr[];
      readonly line: number;
    }
  | { readonly kind: 'return'; readonly values: readonly GoExpr[]; readonly line: number };

export interface GoFunctionModel {
  readonly name: string;
  /** Receiver base type for a method (`Server` for `func (s *Server)`), undefined for a function. */
  readonly receiverType?: string;
  readonly receiverName?: string;
  readonly params: readonly GoParam[];
  readonly results: readonly GoTypeText[];
  readonly body: readonly GoStmt[];
  readonly line: number;
  readonly column: number;
  /** Identifiers and selector field names read anywhere in the body, for cheap "does it touch X" tests. */
  readonly identifiers: ReadonlySet<string>;
  readonly fields: ReadonlySet<string>;
}

export interface GoStructField {
  readonly name: string;
  readonly type: GoTypeText;
  readonly embedded: boolean;
  readonly line: number;
}

export interface GoStructModel {
  readonly name: string;
  readonly fields: readonly GoStructField[];
  readonly line: number;
}

export interface GoPackageVar {
  readonly name: string;
  readonly type?: GoTypeText;
  readonly value?: GoExpr;
  readonly line: number;
  readonly column: number;
}

export interface GoImport {
  /** The explicit name (`m "github.com/gorilla/mux"`), '.' or '_', else undefined. */
  readonly name?: string;
  readonly path: string;
}

/** Everything the endpoint reader needs from one Go file. */
export interface GoFileModel {
  readonly file: string;
  readonly packageName: string | undefined;
  readonly imports: readonly GoImport[];
  readonly functions: readonly GoFunctionModel[];
  readonly structs: readonly GoStructModel[];
  readonly packageVars: readonly GoPackageVar[];
  /** Top-level `const` declarations, the value expression of each name. */
  readonly constants: ReadonlyMap<string, GoExpr>;
  /** Named types declared in the file that are not structs (`type Router interface{...}`, `type Handle func...`). */
  readonly otherTypes: ReadonlyMap<string, GoTypeText>;
}

const MAX_TEXT = 240;

/** Convert a parsed Go source file into the model. */
export function goFileModel(file: string, root: SyntaxNode): GoFileModel {
  const imports: GoImport[] = [];
  const functions: GoFunctionModel[] = [];
  const structs: GoStructModel[] = [];
  const packageVars: GoPackageVar[] = [];
  const constants = new Map<string, GoExpr>();
  const otherTypes = new Map<string, GoTypeText>();
  let packageName: string | undefined;

  for (const node of namedChildren(root)) {
    switch (node.type) {
      case 'package_clause':
        packageName = namedChildren(node)[0]?.text;
        break;
      case 'import_declaration':
        for (const spec of node.descendantsOfType('import_spec')) {
          if (spec === null) continue;
          const pathNode = field(spec, 'path');
          const nameNode = field(spec, 'name');
          if (pathNode === undefined) continue;
          imports.push({ path: stringValue(pathNode) ?? '', ...(nameNode === undefined ? {} : { name: nameNode.text }) });
        }
        break;
      case 'function_declaration':
      case 'method_declaration':
        functions.push(functionModel(node));
        break;
      case 'type_declaration':
        for (const spec of namedChildren(node)) {
          if (spec.type !== 'type_spec' && spec.type !== 'type_alias') continue;
          const name = field(spec, 'name')?.text;
          const type = field(spec, 'type');
          if (name === undefined || type === undefined) continue;
          if (type.type === 'struct_type') structs.push({ name, fields: structFields(type), line: lineOf(spec) });
          else otherTypes.set(name, typeText(type));
        }
        break;
      case 'var_declaration':
        for (const spec of specsOf(node, 'var_spec')) {
          const names = fieldsOf(spec, 'name').map((item) => item.text);
          const typeNode = field(spec, 'type');
          const values = valuesOf(spec);
          names.forEach((name, index) => {
            const value = values[index];
            packageVars.push({
              name,
              ...(typeNode === undefined ? {} : { type: typeText(typeNode) }),
              ...(value === undefined ? {} : { value }),
              line: lineOf(spec),
              column: columnOf(spec),
            });
          });
        }
        break;
      case 'const_declaration':
        for (const spec of specsOf(node, 'const_spec')) {
          const names = fieldsOf(spec, 'name').map((item) => item.text);
          const values = valuesOf(spec);
          // `const ( A = iota; B )`: a spec without a value repeats the previous
          // expression, which is never a string path; it is simply not recorded.
          names.forEach((name, index) => {
            const value = values[index];
            if (value !== undefined) constants.set(name, value);
          });
        }
        break;
      default:
        break;
    }
  }

  return { file, packageName, imports, functions, structs, packageVars, constants, otherTypes };
}

function specsOf(node: SyntaxNode, type: string): SyntaxNode[] {
  const found: SyntaxNode[] = [];
  for (const child of namedChildren(node)) {
    if (child.type === type) found.push(child);
    else if (child.type === `${type}_list`) found.push(...namedChildren(child).filter((item) => item.type === type));
  }
  return found;
}

function fieldsOf(node: SyntaxNode, name: string): SyntaxNode[] {
  return node.childrenForFieldName(name).filter((child): child is SyntaxNode => child !== null);
}

function valuesOf(spec: SyntaxNode): GoExpr[] {
  const value = field(spec, 'value');
  if (value === undefined) return [];
  return value.type === 'expression_list' ? namedChildren(value).map(expression) : [expression(value)];
}

function functionModel(node: SyntaxNode): GoFunctionModel {
  const name = field(node, 'name')?.text ?? '';
  const receiver = field(node, 'receiver');
  const receiverParam = receiver === undefined ? undefined : params(receiver)[0];
  const bodyNode = field(node, 'body');
  const identifiers = new Set<string>();
  const fields = new Set<string>();
  if (bodyNode !== undefined) {
    for (const item of bodyNode.descendantsOfType(['identifier', 'field_identifier'])) {
      if (item === null) continue;
      (item.type === 'identifier' ? identifiers : fields).add(item.text);
    }
  }
  const receiverType = receiverParam === undefined ? undefined : baseTypeName(receiverParam.type);
  return {
    name,
    ...(receiverType === undefined ? {} : { receiverType }),
    ...(receiverParam === undefined || receiverParam.name === '' ? {} : { receiverName: receiverParam.name }),
    params: params(field(node, 'parameters')),
    results: results(field(node, 'result')),
    body: bodyNode === undefined ? [] : block(bodyNode),
    line: lineOf(node),
    column: columnOf(node),
    identifiers,
    fields,
  };
}

/** `*Server` → `Server`, `*pkg.T[K]` → `pkg.T`. */
export function baseTypeName(type: GoTypeText): string {
  return type.replace(/^[*\s]+/, '').replace(/\[.*$/, '');
}

function params(list: SyntaxNode | undefined): GoParam[] {
  if (list === undefined) return [];
  const found: GoParam[] = [];
  for (const declaration of namedChildren(list)) {
    if (declaration.type !== 'parameter_declaration' && declaration.type !== 'variadic_parameter_declaration') continue;
    const typeNode = field(declaration, 'type');
    const type = typeNode === undefined ? '' : typeText(typeNode);
    const variadic = declaration.type === 'variadic_parameter_declaration';
    const names = fieldsOf(declaration, 'name');
    if (names.length === 0) found.push({ name: '', type, variadic });
    for (const nameNode of names) found.push({ name: nameNode.text, type, variadic });
  }
  return found;
}

function results(node: SyntaxNode | undefined): GoTypeText[] {
  if (node === undefined) return [];
  if (node.type !== 'parameter_list') return [typeText(node)];
  return params(node).map((param) => param.type);
}

function structFields(struct: SyntaxNode): GoStructField[] {
  const found: GoStructField[] = [];
  for (const declaration of struct.descendantsOfType('field_declaration')) {
    if (declaration === null || declaration.parent?.parent?.id !== struct.id) continue;
    const typeNode = field(declaration, 'type');
    if (typeNode === undefined) continue;
    const type = typeText(typeNode);
    const names = fieldsOf(declaration, 'name');
    if (names.length === 0) {
      found.push({ name: baseTypeName(type).split('.').pop() ?? type, type, embedded: true, line: lineOf(declaration) });
      continue;
    }
    for (const nameNode of names) found.push({ name: nameNode.text, type, embedded: false, line: lineOf(declaration) });
  }
  return found;
}

/** A type node as compact text. */
export function typeText(node: SyntaxNode): GoTypeText {
  return node.text.replace(/\s+/g, ' ').replace(/\s*([*.[\](),])\s*/g, '$1');
}

// ── statements ──────────────────────────────────────────────────────────────

function block(node: SyntaxNode): GoStmt[] {
  const out: GoStmt[] = [];
  for (const child of namedChildren(node)) statement(child, out);
  return out;
}

/** A loop over a longer literal list is read once, like any other loop. */
const MAX_UNROLLED = 16;

/**
 * `for _, g := range []*echo.Group{e.Group("/a"), e.Group("/b")} { register(g) }`:
 * the elements are written in the loop itself, so its body is read once for
 * each. Only where the body uses the element; otherwise once says it all.
 */
function unrolled(node: SyntaxNode, out: GoStmt[]): boolean {
  const clause = namedChildren(node).find((child) => child.type === 'range_clause');
  const body = namedChildren(node).find((child) => child.type === 'block');
  const left = clause === undefined ? undefined : field(clause, 'left');
  const right = clause === undefined ? undefined : field(clause, 'right');
  if (body === undefined || left === undefined || right?.type !== 'composite_literal') return false;
  const targets = listOf(left);
  const element = targets[1];
  if (targets.length !== 2 || element?.kind !== 'ident' || element.name === '_') return false;
  const list = expression(right);
  if (list.kind !== 'composite' || !list.type.startsWith('[]')) return false;
  if (list.elements.length === 0 || list.elements.length > MAX_UNROLLED || list.elements.some((item) => item.key !== undefined)) return false;
  if (!new RegExp(`\\b${element.name}\\b`).test(body.text)) return false;
  for (const { value } of list.elements) {
    out.push({ kind: 'assign', targets: [element], values: [value], operator: ':=', line: lineOf(node) });
    statement(body, out);
  }
  return true;
}

function statement(node: SyntaxNode, out: GoStmt[]): void {
  switch (node.type) {
    case 'statement_list':
    case 'block':
      for (const child of namedChildren(node)) statement(child, out);
      return;
    case 'expression_statement':
    case 'go_statement':
    case 'defer_statement': {
      const inner = namedChildren(node)[0];
      if (inner !== undefined) out.push({ kind: 'expr', expr: expression(inner) });
      return;
    }
    case 'short_var_declaration':
    case 'assignment_statement': {
      const operator =
        node.type === 'short_var_declaration'
          ? ':='
          : (children(node).find((child) => !child.isNamed && /=$/.test(child.type))?.type ?? '=');
      out.push({
        kind: 'assign',
        targets: listOf(field(node, 'left')),
        values: listOf(field(node, 'right')),
        operator,
        line: lineOf(node),
      });
      return;
    }
    // `const base = "/api/agent"` inside a function is a local like any other.
    case 'const_declaration':
    case 'var_declaration':
      for (const spec of specsOf(node, node.type === 'const_declaration' ? 'const_spec' : 'var_spec')) {
        const typeNode = field(spec, 'type');
        out.push({
          kind: 'var',
          names: fieldsOf(spec, 'name').map((item) => item.text),
          ...(typeNode === undefined ? {} : { type: typeText(typeNode) }),
          values: valuesOf(spec),
          line: lineOf(spec),
        });
      }
      return;
    case 'return_statement':
      out.push({ kind: 'return', values: listOf(namedChildren(node)[0]), line: lineOf(node) });
      return;
    case 'if_statement':
      optionalStatement(field(node, 'initializer'), out);
      optionalExpression(field(node, 'condition'), out);
      optionalStatement(field(node, 'consequence'), out);
      optionalStatement(field(node, 'alternative'), out);
      return;
    case 'for_statement':
      if (unrolled(node, out)) return;
      for (const child of namedChildren(node)) {
        if (child.type === 'for_clause') {
          optionalStatement(field(child, 'initializer'), out);
          optionalExpression(field(child, 'condition'), out);
          optionalStatement(field(child, 'update'), out);
        } else if (child.type === 'range_clause') {
          const right = field(child, 'right');
          optionalExpression(right, out);
          // `for _, g := range groups`: the loop variables are locals of unknown value;
          // what they range over is kept for readers that need it.
          const left = field(child, 'left');
          if (left !== undefined) {
            out.push({
              kind: 'assign',
              targets: listOf(left),
              values: [],
              operator: ':=',
              line: lineOf(child),
              ...(right === undefined || right.type === 'expression_list' ? {} : { range: expression(right) }),
            });
          }
        } else if (child.type === 'block') {
          statement(child, out);
        } else {
          optionalExpression(child, out);
        }
      }
      return;
    case 'expression_switch_statement':
    case 'type_switch_statement':
      optionalStatement(field(node, 'initializer'), out);
      optionalExpression(field(node, 'value'), out);
      for (const child of namedChildren(node)) {
        if (!/_case$/.test(child.type)) continue;
        if (child.type === 'expression_case') for (const value of listOf(field(child, 'value'))) out.push({ kind: 'expr', expr: value });
        for (const inner of namedChildren(child)) if (inner.type === 'statement_list') statement(inner, out);
      }
      return;
    case 'select_statement':
      for (const child of namedChildren(node)) {
        const communication = field(child, 'communication');
        if (communication !== undefined) statement(communication, out);
        for (const inner of namedChildren(child)) if (inner.type === 'statement_list') statement(inner, out);
      }
      return;
    case 'receive_statement':
    case 'send_statement':
      for (const child of namedChildren(node)) optionalExpression(child, out);
      return;
    case 'labeled_statement':
      for (const child of namedChildren(node)) if (child.type !== 'label_name') statement(child, out);
      return;
    case 'inc_statement':
    case 'dec_statement':
    case 'break_statement':
    case 'continue_statement':
    case 'goto_statement':
    case 'fallthrough_statement':
    case 'empty_statement':
    case 'const_declaration':
    case 'type_declaration':
    case 'comment':
      return;
    default:
      // An unknown statement or an ERROR region: keep the calls inside it visible.
      out.push({ kind: 'expr', expr: expression(node) });
  }
}

function optionalStatement(node: SyntaxNode | undefined, out: GoStmt[]): void {
  if (node !== undefined) statement(node, out);
}

function optionalExpression(node: SyntaxNode | undefined, out: GoStmt[]): void {
  if (node === undefined) return;
  if (node.type === 'expression_list') for (const item of listOf(node)) out.push({ kind: 'expr', expr: item });
  else out.push({ kind: 'expr', expr: expression(node) });
}

function listOf(node: SyntaxNode | undefined): GoExpr[] {
  if (node === undefined) return [];
  return node.type === 'expression_list' ? namedChildren(node).filter((child) => child.type !== 'comment').map(expression) : [expression(node)];
}

// ── expressions ─────────────────────────────────────────────────────────────

function shortText(node: SyntaxNode): string {
  const text = node.text;
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT)}…`;
}

/** Expressions nested deeper than this are kept as text: generated code joins thousands of strings with `+`. */
const MAX_NESTING = 200;
let nesting = 0;

/** Convert one expression node. */
export function expression(node: SyntaxNode): GoExpr {
  if (nesting >= MAX_NESTING) return { line: lineOf(node), column: columnOf(node), kind: 'other', text: shortText(node), parts: [] };
  nesting += 1;
  try {
    return convertExpression(node);
  } finally {
    nesting -= 1;
  }
}

function convertExpression(node: SyntaxNode): GoExpr {
  const pos = { line: lineOf(node), column: columnOf(node) };
  switch (node.type) {
    case 'identifier':
    case 'type_identifier':
    case 'field_identifier':
    case 'package_identifier':
      return { ...pos, kind: 'ident', name: node.text, text: node.text };
    case 'nil':
    case 'true':
    case 'false':
    case 'iota':
      return { ...pos, kind: 'ident', name: node.text, text: node.text };
    case 'interpreted_string_literal':
    case 'raw_string_literal': {
      const value = stringValue(node);
      return value === undefined ? { ...pos, kind: 'other', text: shortText(node), parts: [] } : { ...pos, kind: 'string', value, text: shortText(node) };
    }
    case 'parenthesized_expression': {
      const inner = namedChildren(node).find((child) => child.type !== 'comment');
      return inner === undefined ? { ...pos, kind: 'other', text: node.text, parts: [] } : expression(inner);
    }
    case 'selector_expression': {
      const operand = field(node, 'operand');
      const name = field(node, 'field');
      if (operand === undefined || name === undefined) break;
      return { ...pos, kind: 'selector', operand: expression(operand), field: name.text, text: shortText(node) };
    }
    case 'qualified_type': {
      const pkg = field(node, 'package');
      const name = field(node, 'name');
      if (pkg === undefined || name === undefined) break;
      return { ...pos, kind: 'selector', operand: expression(pkg), field: name.text, text: node.text };
    }
    case 'call_expression': {
      const fn = field(node, 'function');
      const argList = field(node, 'arguments');
      if (fn === undefined) break;
      const argNodes = argList === undefined ? [] : namedChildren(argList).filter((child) => child.type !== 'comment');
      const last = argNodes[argNodes.length - 1];
      const spread = last?.type === 'variadic_argument';
      const args = argNodes.map((child) => {
        if (child.type !== 'variadic_argument') return typeArgument(child) ?? expression(child);
        const inner = namedChildren(child)[0];
        return inner === undefined ? { line: lineOf(child), column: columnOf(child), kind: 'other' as const, text: child.text, parts: [] } : expression(inner);
      });
      return { ...pos, kind: 'call', callee: calleeOf(fn), args, spread, text: shortText(node) };
    }
    case 'func_literal': {
      const body = field(node, 'body');
      return {
        ...pos,
        kind: 'func',
        params: params(field(node, 'parameters')),
        results: results(field(node, 'result')),
        body: body === undefined ? [] : block(body),
        text: 'func(...) {...}',
      };
    }
    case 'binary_expression': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      const operator = field(node, 'operator')?.type ?? children(node).find((child) => !child.isNamed)?.type ?? '';
      if (left === undefined || right === undefined) break;
      return { ...pos, kind: 'binary', operator, left: expression(left), right: expression(right), text: shortText(node) };
    }
    case 'unary_expression': {
      const operand = field(node, 'operand');
      const operator = field(node, 'operator')?.type ?? children(node).find((child) => !child.isNamed)?.type ?? '';
      if (operand === undefined) break;
      return { ...pos, kind: 'unary', operator, operand: expression(operand), text: shortText(node) };
    }
    case 'composite_literal': {
      const type = field(node, 'type');
      const body = field(node, 'body');
      return { ...pos, kind: 'composite', type: type === undefined ? '' : typeText(type), elements: body === undefined ? [] : elementsOf(body), text: shortText(node) };
    }
    case 'literal_value':
      return { ...pos, kind: 'composite', type: '', elements: elementsOf(node), text: shortText(node) };
    default:
      break;
  }
  return { ...pos, kind: 'other', text: shortText(node), parts: innerExpressions(node) };
}

/** A call's function: `pkg.F`, `x.M`, `F`, or `web.Bind[T]` (an instantiated generic, read as `web.Bind`). */
function calleeOf(node: SyntaxNode): GoExpr {
  if (node.type === 'index_expression' || node.type === 'generic_type') {
    const operand = field(node, 'operand') ?? field(node, 'type');
    if (operand !== undefined) return expression(operand);
  }
  return expression(node);
}

/** `new(T)` and `make([]T, n)` take a type, which the grammar may parse as one. */
function typeArgument(node: SyntaxNode): GoExpr | undefined {
  if (!/_type$/.test(node.type) || node.type === 'qualified_type') return undefined;
  return { line: lineOf(node), column: columnOf(node), kind: 'other', text: typeText(node), parts: [] };
}

function elementsOf(body: SyntaxNode): GoElement[] {
  const elements: GoElement[] = [];
  for (const child of namedChildren(body)) {
    if (child.type === 'keyed_element') {
      const key = field(child, 'key') ?? namedChildren(child)[0];
      const value = field(child, 'value') ?? namedChildren(child)[1];
      if (value === undefined) continue;
      const keyInner = key === undefined ? undefined : unwrapElement(key);
      const keyText = keyInner === undefined ? undefined : keyInner.type === 'interpreted_string_literal' ? stringValue(keyInner) : keyInner.text;
      elements.push({ ...(keyText === undefined ? {} : { key: keyText }), value: expression(unwrapElement(value)) });
    } else if (child.type === 'literal_element') {
      elements.push({ value: expression(unwrapElement(child)) });
    } else if (child.type !== 'comment') {
      elements.push({ value: expression(child) });
    }
  }
  return elements;
}

function unwrapElement(node: SyntaxNode): SyntaxNode {
  return node.type === 'literal_element' ? (namedChildren(node)[0] ?? node) : node;
}

/** The outermost calls, function literals and composites inside an unmodelled node. */
function innerExpressions(node: SyntaxNode): GoExpr[] {
  const found: GoExpr[] = [];
  const visit = (current: SyntaxNode): void => {
    for (const child of namedChildren(current)) {
      if (
        child.type === 'call_expression' ||
        child.type === 'func_literal' ||
        child.type === 'composite_literal' ||
        child.type === 'selector_expression' ||
        child.type === 'identifier' ||
        child.type === 'interpreted_string_literal' ||
        child.type === 'raw_string_literal'
      ) {
        found.push(expression(child));
      } else visit(child);
    }
  };
  visit(node);
  return found;
}

/** The value of a Go string literal, escapes decoded. Undefined for a malformed one. */
export function stringValue(node: SyntaxNode): string | undefined {
  const text = node.text;
  if (node.type === 'raw_string_literal') return text.length >= 2 ? text.slice(1, -1).replace(/\r/g, '') : undefined;
  if (node.type !== 'interpreted_string_literal' || text.length < 2 || !text.endsWith('"')) return undefined;
  return unquoteGo(text.slice(1, -1));
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: '\u0007',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
};

/** Decode the escapes of an interpreted Go string's contents. */
export function unquoteGo(body: string): string | undefined {
  let out = '';
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string;
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = body[index + 1];
    if (next === undefined) return undefined;
    const simple = SIMPLE_ESCAPES[next];
    if (simple !== undefined) {
      out += simple;
      index += 1;
      continue;
    }
    const width = next === 'x' ? 2 : next === 'u' ? 4 : next === 'U' ? 8 : /[0-7]/.test(next) ? 3 : 0;
    if (width === 0) return undefined;
    const digits = next === 'x' || next === 'u' || next === 'U' ? body.slice(index + 2, index + 2 + width) : body.slice(index + 1, index + 1 + width);
    const code = Number.parseInt(digits, next === 'x' || next === 'u' || next === 'U' ? 16 : 8);
    if (Number.isNaN(code) || digits.length !== width) return undefined;
    out += String.fromCodePoint(code);
    index += next === 'x' || next === 'u' || next === 'U' ? width + 1 : width;
  }
  return out;
}

/** `a.b.c` for an identifier or selector chain; undefined for anything else. */
export function dottedName(expr: GoExpr): string | undefined {
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind !== 'selector') return undefined;
  const operand = dottedName(expr.operand);
  return operand === undefined ? undefined : `${operand}.${expr.field}`;
}

/** The leftmost identifier of a selector/call chain: `c` for `c.Request.Header.Get(...)`. */
export function rootIdentifier(expr: GoExpr): string | undefined {
  if (expr.kind === 'ident') return expr.name;
  if (expr.kind === 'selector') return rootIdentifier(expr.operand);
  if (expr.kind === 'call') return rootIdentifier(expr.callee);
  return undefined;
}
