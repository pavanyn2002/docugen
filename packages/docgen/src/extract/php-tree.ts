import type { SyntaxNode } from '../parse/tree-sitter.js';
import { children, descendants, field, namedChildren } from '../parse/tree-sitter.js';

/**
 * Shared helpers for the PHP readers that work on syntax trees (tree-sitter's
 * PHP grammar, which also reads files that mix PHP with HTML).
 *
 * The centre is a small evaluator for the expressions route code is written
 * with: string literals, interpolation, concatenation, `X::class`, arrays,
 * `base_path()` / `__DIR__` file paths, `sprintf`, and variables whose value is
 * known (bound by an unrolled loop, an inlined call, or assigned a literal
 * exactly once in the file). Anything else evaluates to `unknown`, so a reader
 * records a gap instead of guessing.
 *
 * Values may hold syntax nodes (a closure, the expression of an unknown
 * value). They are valid only while the tree they came from is alive, so a
 * reader must turn them into plain data before its `withTree` callback returns.
 */

/** Test and vendored PHP: never the application being documented. */
export const PHP_TREE_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/tests/**',
  '**/test/**',
  '**/Tests/**',
  '**/*Test.php',
  '**/vendor/**',
  '**/node_modules/**',
  '**/storage/**',
  '**/var/cache/**',
]);

export type PhpValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'null' }
  /** `X::class`, resolved through the file's namespace and `use` statements. */
  | { readonly kind: 'class'; readonly name: string }
  | { readonly kind: 'array'; readonly items: readonly PhpArrayEntry[] }
  /** A closure or arrow function, by its node. */
  | { readonly kind: 'closure'; readonly node: SyntaxNode }
  | { readonly kind: 'unknown'; readonly node?: SyntaxNode };

export interface PhpArrayEntry {
  /** Absent for a positional element. */
  readonly key?: PhpValue;
  readonly value: PhpValue;
}

export const UNKNOWN: PhpValue = Object.freeze({ kind: 'unknown' });

/**
 * File paths are evaluated as strings that start with this marker, followed by
 * the repo-relative path: `__DIR__` in `routes/web.php` is `\0routes`. A path
 * without the marker is relative to a working directory nobody can know.
 */
export const PATH_MARKER = '\u0000';

export interface PhpEvalContext {
  /** Repo-relative file being read. */
  readonly file: string;
  /** Repo-relative application root ('' at the repository root), for `base_path()`. */
  readonly appDir: string;
  readonly namespace: string;
  /** Alias to fully qualified class name, from `use` statements. */
  readonly imports: ReadonlyMap<string, string>;
  /** Variables bound by an unrolled loop or an inlined call. */
  readonly env: ReadonlyMap<string, PhpValue>;
  /** Value of a variable assigned a literal exactly once in the file, before `offset`. */
  readonly fileVariable?: (name: string, offset: number) => PhpValue | undefined;
  /** `$this->name`, from a property's literal default in the enclosing class. */
  readonly property?: (name: string) => PhpValue | undefined;
  /** `Foo::BAR` and `self::BAR`, from a constant declared in a class the repository holds. */
  readonly classConstant?: (className: string, constant: string) => PhpValue | undefined;
  /** Fully qualified name of the enclosing class, for `self::` / `static::`. */
  readonly self?: string;
}

// ── file facts ──────────────────────────────────────────────────────────────

/** `namespace App\Http;`, or '' for the global namespace. */
export function namespaceOf(root: SyntaxNode): string {
  for (const node of namedChildren(root)) {
    if (node.type !== 'namespace_definition') continue;
    return field(node, 'name')?.text ?? '';
  }
  return '';
}

/** Class imports by alias: `use App\A as B;` maps B to App\A. Function and constant imports are skipped. */
export function importsOf(root: SyntaxNode): ReadonlyMap<string, string> {
  const imports = new Map<string, string>();
  for (const declaration of descendants(root, 'namespace_use_declaration')) {
    if (children(declaration).some((child) => child.type === 'function' || child.type === 'const')) continue;
    const group = field(declaration, 'body');
    const prefix = group === undefined ? '' : (namedChildren(declaration).find((child) => child.type === 'namespace_name')?.text ?? '');
    const clauses = (group ?? declaration).namedChildren.filter(
      (child): child is SyntaxNode => child !== null && child.type === 'namespace_use_clause',
    );
    for (const clause of clauses) {
      const alias = field(clause, 'alias');
      const named = namedChildren(clause).find((child) => child.id !== alias?.id && (child.type === 'qualified_name' || child.type === 'name'));
      if (named === undefined) continue;
      const full = [prefix, named.text.replace(/^\\/, '')].filter((part) => part.length > 0).join('\\');
      imports.set(alias?.text ?? (full.split('\\').pop() as string), full);
    }
  }
  return imports;
}

/** A class name as written, resolved through `use` statements and the namespace. */
export function resolveClassName(
  written: string,
  context: Pick<PhpEvalContext, 'namespace' | 'imports' | 'self'>,
): string | undefined {
  if (written.length === 0) return undefined;
  if (written.startsWith('\\')) return written.slice(1);
  const lower = written.toLowerCase();
  if (lower === 'self' || lower === 'static') return context.self;
  if (lower === 'parent') return undefined;
  const [head, ...rest] = written.split('\\');
  const imported = context.imports.get(head as string);
  if (imported !== undefined) return [imported, ...rest].join('\\');
  return [context.namespace, written].filter((part) => part.length > 0).join('\\');
}

/** 1-based line of a byte offset in the source text. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) if (text.charCodeAt(index) === 10) line += 1;
  return line;
}

// ── call shapes ─────────────────────────────────────────────────────────────

export interface PhpCallLink {
  readonly name: string;
  readonly args: readonly PhpArgument[];
  /** The node of the call, for its line. */
  readonly node: SyntaxNode;
}

export interface PhpArgument {
  /** Named argument (`only: [...]`), or undefined for a positional one. */
  readonly name?: string;
  readonly value: SyntaxNode;
  /** `...$rest`: its values are not known. */
  readonly spread: boolean;
}

/** Arguments of a call, attribute or `new` expression. */
export function argumentsOf(node: SyntaxNode | undefined): readonly PhpArgument[] {
  if (node === undefined) return [];
  const list = node.type === 'arguments' ? node : (field(node, 'arguments') ?? field(node, 'parameters') ?? namedChildren(node).find((child) => child.type === 'arguments'));
  if (list === undefined) return [];
  const result: PhpArgument[] = [];
  for (const argument of namedChildren(list)) {
    if (argument.type !== 'argument') continue;
    const nameNode = field(argument, 'name');
    const value = namedChildren(argument).find((child) => child.id !== nameNode?.id && child.type !== 'comment');
    if (value === undefined) continue;
    result.push({
      ...(nameNode === undefined ? {} : { name: nameNode.text }),
      value,
      spread: children(argument).some((child) => child.type === '...'),
    });
  }
  return result;
}

/**
 * The argument for a parameter given positionally at `position` or by `name`.
 * A positional argument after a spread cannot be placed and yields undefined.
 */
export function argumentAt(args: readonly PhpArgument[], position: number, name?: string): PhpArgument | undefined {
  if (name !== undefined) {
    const named = args.find((arg) => arg.name === name);
    if (named !== undefined) return named;
  }
  const positional = args.filter((arg) => arg.name === undefined);
  if (positional.slice(0, position + 1).some((arg) => arg.spread)) return undefined;
  return positional[position];
}

/**
 * `Base::a(...)->b(...)->c(...)` as its base and links in call order. Undefined
 * when the expression is not a call chain that starts with a static call.
 */
export function staticCallChain(node: SyntaxNode): { scope: string; links: readonly PhpCallLink[] } | undefined {
  const links: PhpCallLink[] = [];
  let current: SyntaxNode | undefined = node;
  while (current?.type === 'member_call_expression') {
    const name = field(current, 'name');
    if (name === undefined || name.type !== 'name') return undefined;
    links.unshift({ name: name.text, args: argumentsOf(current), node: current });
    current = field(current, 'object');
  }
  if (current?.type !== 'scoped_call_expression') return undefined;
  const scope = field(current, 'scope');
  const name = field(current, 'name');
  if (scope === undefined || name === undefined || name.type !== 'name') return undefined;
  links.unshift({ name: name.text, args: argumentsOf(current), node: current });
  return { scope: scope.text, links };
}

/** `$var->a(...)->b(...)` as the variable name and links, or undefined. */
export function variableCallChain(node: SyntaxNode): { variable: string; links: readonly PhpCallLink[] } | undefined {
  const links: PhpCallLink[] = [];
  let current: SyntaxNode | undefined = node;
  while (current?.type === 'member_call_expression') {
    const name = field(current, 'name');
    if (name === undefined || name.type !== 'name') return undefined;
    links.unshift({ name: name.text, args: argumentsOf(current), node: current });
    current = field(current, 'object');
  }
  if (current?.type !== 'variable_name' || links.length === 0) return undefined;
  return { variable: current.text.replace(/^\$/, ''), links };
}

/** The body of a closure or arrow function: a compound statement or an expression. */
export function closureBody(node: SyntaxNode): SyntaxNode | undefined {
  return field(node, 'body');
}

/** Attributes on a declaration, by short name, with their arguments. */
export interface PhpAttribute {
  readonly name: string;
  readonly args: readonly PhpArgument[];
  readonly node: SyntaxNode;
}

export function attributesOf(declaration: SyntaxNode): readonly PhpAttribute[] {
  const list = field(declaration, 'attributes') ?? namedChildren(declaration).find((child) => child.type === 'attribute_list');
  if (list === undefined) return [];
  const result: PhpAttribute[] = [];
  for (const attribute of descendants(list, 'attribute')) {
    const name = namedChildren(attribute).find((child) => child.type === 'name' || child.type === 'qualified_name');
    if (name === undefined) continue;
    result.push({ name: name.text, args: argumentsOf(field(attribute, 'parameters')), node: attribute });
  }
  return result;
}

/** The doc comment directly above a declaration, if any. */
export function docCommentOf(declaration: SyntaxNode): string | undefined {
  let previous = declaration.previousNamedSibling;
  // Attributes are part of the declaration; a plain comment between doc block and code is skipped.
  while (previous !== null && previous.type === 'comment' && !previous.text.startsWith('/**')) previous = previous.previousNamedSibling;
  return previous !== null && previous.type === 'comment' && previous.text.startsWith('/**') ? previous.text : undefined;
}

// ── evaluation ──────────────────────────────────────────────────────────────

const MAX_DEPTH = 24;

export function evaluate(node: SyntaxNode | undefined, context: PhpEvalContext, depth = 0): PhpValue {
  if (node === undefined || depth > MAX_DEPTH) return UNKNOWN;
  const unknown: PhpValue = { kind: 'unknown', node };
  switch (node.type) {
    case 'string':
      return singleQuoted(node) ?? unknown;
    case 'encapsed_string':
      return interpolated(node, context, depth) ?? unknown;
    case 'integer':
    case 'float':
      return { kind: 'number', value: node.text };
    case 'boolean':
      return { kind: 'bool', value: node.text.toLowerCase() === 'true' };
    case 'null':
      return { kind: 'null' };
    case 'parenthesized_expression':
      return evaluate(namedChildren(node)[0], context, depth + 1);
    case 'binary_expression':
      return concatenation(node, context, depth) ?? unknown;
    case 'class_constant_access_expression':
      return classConstantAccess(node, context, depth) ?? unknown;
    case 'array_creation_expression':
      return arrayLiteral(node, context, depth) ?? unknown;
    case 'anonymous_function':
    case 'arrow_function':
      return { kind: 'closure', node };
    case 'variable_name': {
      const name = node.text.replace(/^\$/, '');
      const bound = context.env.get(name) ?? context.fileVariable?.(name, node.startIndex);
      return bound ?? unknown;
    }
    case 'name':
      return node.text === '__DIR__' ? { kind: 'string', value: PATH_MARKER + dirOf(context.file) } : unknown;
    case 'member_access_expression': {
      const object = field(node, 'object');
      const name = field(node, 'name');
      if (object?.text === '$this' && name?.type === 'name') return context.property?.(name.text) ?? unknown;
      return unknown;
    }
    case 'function_call_expression':
      return functionCall(node, context, depth) ?? unknown;
    default:
      return unknown;
  }
}

/** A string value, or undefined. Numbers count, as PHP turns them into strings. */
export function stringOf(value: PhpValue): string | undefined {
  if (value.kind === 'string' || value.kind === 'number') return value.value;
  return undefined;
}

/** The strings of a literal list (or one string), or undefined when any element is not one. */
export function stringListOf(value: PhpValue): readonly string[] | undefined {
  const single = stringOf(value);
  if (single !== undefined) return [single];
  if (value.kind !== 'array') return undefined;
  const result: string[] = [];
  for (const item of value.items) {
    const text = stringOf(item.value);
    if (text === undefined) return undefined;
    result.push(text);
  }
  return result;
}

/** Value under a literal key of an array value. */
export function arrayGet(value: PhpValue, key: string): PhpValue | undefined {
  if (value.kind !== 'array') return undefined;
  for (const item of value.items) {
    if (item.key !== undefined && stringOf(item.key) === key) return item.value;
  }
  return undefined;
}

function singleQuoted(node: SyntaxNode): PhpValue | undefined {
  const text = node.text;
  // Prefixed b'...' strings are rare; the quote is the first character otherwise.
  const quote = text.startsWith('b') || text.startsWith('B') ? text[1] : text[0];
  if (quote === '"') return interpolatedText(node);
  if (quote !== "'") return undefined;
  const body = text.slice(text.indexOf("'") + 1, -1);
  return { kind: 'string', value: body.replace(/\\([\\'])/g, '$1') };
}

/** A double-quoted string the grammar did not split: decode its escapes. */
function interpolatedText(node: SyntaxNode): PhpValue | undefined {
  const body = node.text.slice(node.text.indexOf('"') + 1, -1);
  if (/(?<!\\)\$[A-Za-z_{]/.test(body)) return undefined;
  return { kind: 'string', value: decodeDoubleQuoted(body) };
}

const ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  n: '\n',
  t: '\t',
  r: '\r',
  v: '\v',
  e: '\u001b',
  f: '\f',
  '\\': '\\',
  $: '$',
  '"': '"',
  '0': '\u0000',
});

function decodeDoubleQuoted(text: string): string {
  return text.replace(/\\([ntrvef\\$"0])/g, (_whole, char: string) => ESCAPES[char] ?? char);
}

function interpolated(node: SyntaxNode, context: PhpEvalContext, depth: number): PhpValue | undefined {
  let value = '';
  for (const child of children(node)) {
    switch (child.type) {
      case '"':
      case '{':
      case '}':
        break;
      case 'string_content':
      case 'string_value':
        value += child.text;
        break;
      case 'escape_sequence':
        value += decodeDoubleQuoted(child.text);
        break;
      case 'variable_name': {
        const text = stringOf(evaluate(child, context, depth + 1));
        if (text === undefined) return undefined;
        value += text;
        break;
      }
      default:
        if (child.isNamed) return undefined;
        value += child.text;
    }
  }
  return { kind: 'string', value };
}

function concatenation(node: SyntaxNode, context: PhpEvalContext, depth: number): PhpValue | undefined {
  const operator = children(node).find((child) => !child.isNamed && child.type !== '(' && child.type !== ')');
  if (operator?.type !== '.') return undefined;
  const left = stringOf(evaluate(field(node, 'left'), context, depth + 1));
  const right = stringOf(evaluate(field(node, 'right'), context, depth + 1));
  return left === undefined || right === undefined ? undefined : { kind: 'string', value: left + right };
}

function classConstantAccess(node: SyntaxNode, context: PhpEvalContext, depth: number): PhpValue | undefined {
  const [scope, constant] = namedChildren(node);
  if (scope === undefined || constant === undefined) return undefined;
  if (scope.type !== 'name' && scope.type !== 'qualified_name' && scope.type !== 'relative_scope') return undefined;
  const className = resolveClassName(scope.text, context);
  if (className === undefined) return undefined;
  if (constant.text === 'class') return { kind: 'class', name: className };
  if (depth > MAX_DEPTH / 2) return undefined;
  return context.classConstant?.(className, constant.text);
}

function arrayLiteral(node: SyntaxNode, context: PhpEvalContext, depth: number): PhpValue | undefined {
  const items: PhpArrayEntry[] = [];
  for (const element of namedChildren(node)) {
    if (element.type !== 'array_element_initializer') continue;
    if (children(element).some((child) => child.type === '...' || child.type === 'by_ref')) return undefined;
    const parts = namedChildren(element).filter((child) => child.type !== 'comment');
    if (parts.length === 2) {
      items.push({ key: evaluate(parts[0], context, depth + 1), value: evaluate(parts[1], context, depth + 1) });
    } else if (parts.length === 1) {
      items.push({ value: evaluate(parts[0], context, depth + 1) });
    } else {
      return undefined;
    }
  }
  return { kind: 'array', items };
}

function functionCall(node: SyntaxNode, context: PhpEvalContext, depth: number): PhpValue | undefined {
  const name = field(node, 'function')?.text.replace(/^\\/, '');
  const args = argumentsOf(node);
  const arg = (position: number): string | undefined => {
    const argument = args[position];
    return argument === undefined || argument.spread ? undefined : stringOf(evaluate(argument.value, context, depth + 1));
  };
  const inApp = (relative: string): string =>
    PATH_MARKER + [context.appDir, relative.replace(/^\/+/, '')].filter((part) => part.length > 0).join('/');

  switch (name) {
    case 'base_path': {
      if (args.length === 0) return { kind: 'string', value: inApp('') };
      const relative = arg(0);
      return relative === undefined ? undefined : { kind: 'string', value: inApp(relative) };
    }
    case 'app_path': {
      const relative = args.length === 0 ? '' : arg(0);
      return relative === undefined ? undefined : { kind: 'string', value: inApp(`app/${relative}`) };
    }
    case 'module_path': {
      // nwidart/laravel-modules: module_path('Blog', '/routes/api.php').
      const module = arg(0);
      const relative = args.length < 2 ? '' : arg(1);
      return module === undefined || relative === undefined
        ? undefined
        : { kind: 'string', value: inApp(`Modules/${module}/${relative}`) };
    }
    case 'dirname': {
      const path = arg(0);
      const levels = args.length < 2 ? 1 : Number(arg(1));
      if (path === undefined || !path.startsWith(PATH_MARKER) || !Number.isInteger(levels)) return undefined;
      let parts = normalisePath(path.slice(1)).split('/').filter((part) => part.length > 0);
      parts = parts.slice(0, Math.max(0, parts.length - levels));
      return { kind: 'string', value: PATH_MARKER + parts.join('/') };
    }
    case 'sprintf': {
      const format = arg(0);
      if (format === undefined) return undefined;
      const values = args.slice(1).map((_argument, index) => arg(index + 1));
      let next = 0;
      let failed = false;
      const result = format.replace(/%(%|s|d)/g, (_whole, spec: string) => {
        if (spec === '%') return '%';
        const value = values[next];
        next += 1;
        if (value === undefined) failed = true;
        return value ?? '';
      });
      return failed ? undefined : { kind: 'string', value: result };
    }
    default:
      return undefined;
  }
}

function dirOf(file: string): string {
  return file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
}

/** `a/./b/../c` to `a/c`, dropping empty segments. */
export function normalisePath(file: string): string {
  const parts: string[] = [];
  for (const part of file.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/** The repo-relative file a path value names, or undefined when it is not anchored to a known directory. */
export function pathOf(value: PhpValue): string | undefined {
  const text = stringOf(value);
  if (text === undefined || !text.startsWith(PATH_MARKER) || text.slice(1).includes(PATH_MARKER)) return undefined;
  return normalisePath(text.slice(1));
}

// ── variables assigned once ─────────────────────────────────────────────────

const MUTATING_FUNCTIONS: ReadonlySet<string> = new Set([
  'array_push',
  'array_unshift',
  'array_splice',
  'array_pop',
  'array_shift',
  'sort',
  'rsort',
  'usort',
  'uasort',
  'uksort',
  'ksort',
  'krsort',
  'asort',
  'arsort',
  'shuffle',
  'array_walk',
  'settype',
  'extract',
  'parse_str',
  'preg_match',
  'preg_match_all',
]);

export interface FileVariables {
  /** The literal value node of a variable written exactly once, by plain assignment, and its offset. */
  readonly single: ReadonlyMap<string, { readonly value: SyntaxNode; readonly offset: number }>;
}

/**
 * Variables written exactly once in the file, by a plain assignment. A write
 * includes compound assignment, `$x[] = ...`, a reference, a loop variable, a
 * parameter, `list()`, `unset()` and a call to a function that changes its
 * argument, so a variable whose value at some point is not the literal it was
 * first given is never treated as known. `extract()`, `$$name` or `compact` in
 * the file disable the whole table.
 */
export function fileVariables(root: SyntaxNode): FileVariables {
  const writes = new Map<string, number>();
  const assigned = new Map<string, { value: SyntaxNode; offset: number }>();
  let dynamic = false;
  const write = (name: string): void => {
    writes.set(name, (writes.get(name) ?? 0) + 1);
  };

  for (const variable of descendants(root, 'variable_name')) {
    const name = variable.text.replace(/^\$/, '');
    const parent = variable.parent;
    if (parent === null) continue;
    if (parent.type === 'dynamic_variable_name') dynamic = true;
    if (isWritePosition(variable)) {
      write(name);
      if (parent.type === 'assignment_expression' && field(parent, 'left')?.id === variable.id) {
        const right = field(parent, 'right');
        if (right !== undefined && !children(parent).some((child) => child.type === '&' || child.type === 'by_ref')) {
          assigned.set(name, { value: right, offset: parent.startIndex });
        }
      }
    }
  }
  for (const call of descendants(root, 'function_call_expression')) {
    const name = field(call, 'function')?.text;
    if (name === 'extract' || name === 'compact' || name === 'get_defined_vars') dynamic = true;
  }

  const single = new Map<string, { value: SyntaxNode; offset: number }>();
  if (!dynamic) {
    for (const [name, count] of writes) {
      const entry = assigned.get(name);
      if (count === 1 && entry !== undefined) single.set(name, entry);
    }
  }
  return { single };
}

function isWritePosition(variable: SyntaxNode): boolean {
  let node = variable;
  let parent = variable.parent;
  // `$x['a']['b'] = ...` and `$x->y = ...` write $x.
  while (parent !== null && (parent.type === 'subscript_expression' || parent.type === 'member_access_expression') && namedChildren(parent)[0]?.id === node.id) {
    node = parent;
    parent = parent.parent;
  }
  if (parent === null) return false;
  switch (parent.type) {
    case 'assignment_expression':
    case 'reference_assignment_expression':
    case 'augmented_assignment_expression':
      return field(parent, 'left')?.id === node.id;
    case 'update_expression':
    case 'by_ref':
    case 'list_literal':
    case 'unset_statement':
    case 'global_declaration':
    case 'static_variable_declaration':
    case 'catch_clause':
      return true;
    case 'simple_parameter':
    case 'variadic_parameter':
    case 'property_promotion_parameter':
      return field(parent, 'name')?.id === node.id;
    case 'pair':
      return parent.parent?.type === 'foreach_statement';
    case 'foreach_statement':
      // The subject is read; the value variable is written.
      return namedChildren(parent)[0]?.id !== node.id && node.type === 'variable_name';
    case 'argument': {
      const call = parent.parent?.parent;
      const fn = call?.type === 'function_call_expression' ? field(call, 'function')?.text.replace(/^\\/, '') : undefined;
      return fn !== undefined && MUTATING_FUNCTIONS.has(fn);
    }
    default:
      return false;
  }
}
