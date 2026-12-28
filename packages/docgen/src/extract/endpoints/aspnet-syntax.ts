import { field, lineOf, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import type { CsArg, CsAttribute, CsBody, CsConstant, CsExpr, CsFile, CsFunction, CsLambda, CsParam, CsStmt, CsType, CsTypeRef } from './aspnet-ir.js';

/**
 * A C# file read with the c_sharp tree-sitter grammar, kept as plain data.
 *
 * Syntax-tree nodes live in WebAssembly memory and die with their tree, while
 * the ASP.NET readers need several files at once (a controller and its base
 * in another file, a program and the extension method it calls). So each file
 * is parsed once and reduced to this model: its types and their members, its
 * string constants, and — for the functions that can register endpoints — a
 * small statement / expression tree the minimal-API evaluator walks.
 */

export type { CsArg, CsAttribute, CsBody, CsCall, CsConstant, CsExpr, CsFile, CsFunction, CsLambda, CsParam, CsStmt, CsType, CsTypeRef } from './aspnet-ir.js';

/**
 * A function body is kept as a tree only when it can take part in endpoint
 * registration or in the configuration the readers use (authorization
 * policies, service registrations). Controller action bodies, by far the bulk
 * of a large API, are not.
 */
const BODY_RELEVANT =
  /\bMap[A-Z]?\w*\s*[<(]|\bUse(?:Endpoints|Authorization)\b|\bWebApplication\b|\bRequireAuthorization\b|\bAllowAnonymous\b|\bAddEndpointFilter|\bExcludeFromDescription\b|\bAddAuthorization|\bAddPolicy\b|\bFallbackPolicy\b|\b(?:Try)?Add(?:Keyed)?(?:Scoped|Transient|Singleton)\b|DbContext\w*\s*</;
const ROUTER_TYPES: ReadonlySet<string> = new Set(['WebApplication', 'IEndpointRouteBuilder', 'RouteGroupBuilder', 'IApplicationBuilder']);
const MVC_USING = /^Microsoft\.AspNetCore\.Mvc\b/;

/** Read one file. The c_sharp grammar must already be loaded. */
export function readCsFile(file: string, text: string): CsFile {
  return withTreeSync('c_sharp', text, (root) => new FileReader(file).read(root));
}

class FileReader {
  private readonly types: CsType[] = [];
  private readonly functions: CsFunction[] = [];
  private readonly constants: CsConstant[] = [];
  private usesMvc = false;

  constructor(private readonly file: string) {}

  read(root: SyntaxNode): CsFile {
    const fileNamespace = namedChildren(root).find((child) => child.type === 'file_scoped_namespace_declaration');
    const namespace = fileNamespace === undefined ? '' : (field(fileNamespace, 'name')?.text ?? '');
    const program: CsStmt[] = [];
    let programLine: number | undefined;
    for (const child of unwrapDirectives(namedChildren(root))) {
      if (child.type === 'global_statement') {
        programLine ??= lineOf(child);
        program.push(...this.statements(child));
      } else if (child.type.endsWith('_statement')) {
        // A top-level statement inside `#if` is not wrapped in a global_statement.
        programLine ??= lineOf(child);
        program.push(...statement(child));
      } else {
        this.declaration(child, namespace, []);
      }
    }
    if (programLine !== undefined) {
      this.functions.push({
        file: this.file,
        name: '<program>',
        kind: 'program',
        ownerBases: [],
        attributes: [],
        modifiers: [],
        returnType: '',
        params: [],
        isGeneric: false,
        hasBody: true,
        line: programLine,
        startLine: programLine,
        offset: 0,
        body: { kind: 'block', statements: program },
      });
    }
    const gap = syntaxErrorGap('endpoints', this.file, root, 'Endpoints');
    return {
      file: this.file,
      types: this.types,
      functions: this.functions,
      constants: this.constants,
      usesMvc: this.usesMvc,
      ...(gap === undefined ? {} : { syntaxGap: gap }),
    };
  }

  private declaration(node: SyntaxNode, namespace: string, outer: readonly string[]): void {
    switch (node.type) {
      case 'using_directive':
        if (MVC_USING.test(namedChildren(node).map((child) => child.text).pop() ?? '')) this.usesMvc = true;
        return;
      case 'namespace_declaration': {
        const name = field(node, 'name')?.text ?? '';
        const inner = namespace === '' ? name : `${namespace}.${name}`;
        const body = field(node, 'body');
        for (const child of body === undefined ? [] : unwrapDirectives(namedChildren(body))) this.declaration(child, inner, outer);
        return;
      }
      case 'class_declaration':
      case 'record_declaration':
      case 'interface_declaration':
      case 'struct_declaration':
      case 'record_struct_declaration':
        this.type(node, namespace, outer);
        return;
      default:
        return;
    }
  }

  private type(node: SyntaxNode, namespace: string, outer: readonly string[]): void {
    const name = field(node, 'name')?.text;
    if (name === undefined) return;
    const keyword =
      node.type === 'class_declaration'
        ? 'class'
        : node.type === 'interface_declaration'
          ? 'interface'
          : node.type === 'struct_declaration' || node.type === 'record_struct_declaration'
            ? 'struct'
            : 'record';
    const children = namedChildren(node);
    const bases = children
      .filter((child) => child.type === 'base_list')
      .flatMap((list) => namedChildren(list))
      .filter((base) => base.type !== 'argument_list')
      .map((base) => typeRef(base.type === 'primary_constructor_base_type' ? (namedChildren(base)[0] ?? base) : base));
    const methods: CsFunction[] = [];
    const nestedOuter = [...outer, name];
    const body = field(node, 'body');
    for (const member of body === undefined ? [] : unwrapDirectives(namedChildren(body))) {
      if (member.type === 'method_declaration' || member.type === 'constructor_declaration') {
        const fn = this.function(member, member.type === 'method_declaration' ? 'method' : 'constructor', name, bases);
        if (fn !== undefined) methods.push(fn);
      } else if (member.type === 'field_declaration') {
        this.constantsOf(member, name);
      } else {
        this.declaration(member, namespace, nestedOuter);
      }
    }
    this.types.push({
      file: this.file,
      name,
      keyword,
      namespace,
      outer,
      attributes: attributesOf(node),
      modifiers: modifiersOf(node),
      bases,
      isGeneric: children.some((child) => child.type === 'type_parameter_list'),
      line: lineOf(field(node, 'name') ?? node),
      methods,
    });
  }

  private constantsOf(node: SyntaxNode, owner: string): void {
    const modifiers = modifiersOf(node);
    const isConstant = modifiers.includes('const') || (modifiers.includes('static') && modifiers.includes('readonly'));
    if (!isConstant) return;
    const declaration = namedChildren(node).find((child) => child.type === 'variable_declaration');
    if (declaration === undefined || field(declaration, 'type')?.text !== 'string') return;
    for (const declarator of namedChildren(declaration).filter((child) => child.type === 'variable_declarator')) {
      const name = field(declarator, 'name')?.text;
      const value = namedChildren(declarator).find((child) => child.id !== field(declarator, 'name')?.id && child.type !== 'bracketed_argument_list');
      if (name !== undefined && value !== undefined) this.constants.push({ owner, name, value: expr(value) });
    }
  }

  private function(
    node: SyntaxNode,
    kind: CsFunction['kind'],
    ownerType: string | undefined,
    ownerBases: readonly CsTypeRef[],
  ): CsFunction | undefined {
    const nameNode = field(node, 'name');
    if (nameNode === undefined) return undefined;
    const params = paramsOf(field(node, 'parameters'));
    const body = field(node, 'body');
    // A local function declared inside this body is a function of its own.
    if (body !== undefined) this.localFunctions(body, ownerType, ownerBases);
    const keep =
      body !== undefined &&
      (params.some((param) => ROUTER_TYPES.has(simpleType(param.type))) || BODY_RELEVANT.test(body.text));
    const fn: CsFunction = {
      file: this.file,
      name: nameNode.text,
      kind,
      ...(ownerType === undefined ? {} : { ownerType }),
      ownerBases: ownerBases.map((base) => base.simple),
      attributes: attributesOf(node),
      modifiers: modifiersOf(node),
      returnType: compactType(field(node, 'returns') ?? field(node, 'type')),
      params,
      isGeneric: namedChildren(node).some((child) => child.type === 'type_parameter_list'),
      hasBody: body !== undefined,
      line: lineOf(nameNode),
      startLine: lineOf(node),
      offset: nameNode.startIndex,
      ...(keep ? { body: this.body(body) } : {}),
    };
    this.functions.push(fn);
    return fn;
  }

  private localFunctions(body: SyntaxNode, ownerType: string | undefined, ownerBases: readonly CsTypeRef[]): void {
    for (const child of namedChildren(body)) {
      if (child.type === 'local_function_statement') this.function(child, 'local', ownerType, ownerBases);
      else if (STATEMENT_CONTAINERS.has(child.type)) this.localFunctions(child, ownerType, ownerBases);
    }
  }

  private body(node: SyntaxNode): CsBody {
    if (node.type === 'arrow_expression_clause') {
      const inner = namedChildren(node)[0];
      return { kind: 'expr', expr: inner === undefined ? OTHER : expr(inner) };
    }
    return { kind: 'block', statements: this.statements(node) };
  }

  private statements(node: SyntaxNode): CsStmt[] {
    return namedChildren(node).flatMap((child) => statement(child));
  }
}

/** `#if` / `#elif` / `#else` regions: every branch is read, as either may be compiled. */
const DIRECTIVES: ReadonlySet<string> = new Set(['preproc_if', 'preproc_elif', 'preproc_else', 'preproc_region']);

/** Children with conditional-compilation regions replaced by what they contain. */
function unwrapDirectives(nodes: readonly SyntaxNode[]): SyntaxNode[] {
  return nodes.flatMap((node) => (DIRECTIVES.has(node.type) ? unwrapDirectives(namedChildren(node).filter((child) => child.id !== field(node, 'condition')?.id)) : [node]));
}

/** Statement kinds whose children may hold local function declarations. */
const STATEMENT_CONTAINERS: ReadonlySet<string> = new Set([
  'block', 'if_statement', 'for_statement', 'foreach_statement', 'while_statement', 'do_statement', 'using_statement',
  'try_statement', 'catch_clause', 'finally_clause', 'lock_statement', 'switch_statement', 'switch_body', 'switch_section',
  'preproc_if', 'preproc_elif', 'preproc_else',
]);

const OTHER: CsExpr = Object.freeze({ k: 'other', inner: [] });

function statement(node: SyntaxNode): CsStmt[] {
  switch (node.type) {
    case 'global_statement':
    case 'block':
      return [{ k: 'block', body: namedChildren(node).flatMap(statement) }];
    case 'expression_statement': {
      const inner = namedChildren(node)[0];
      if (inner === undefined) return [];
      if (inner.type === 'assignment_expression') {
        const left = field(inner, 'left');
        const right = field(inner, 'right');
        if (left?.type === 'identifier' && right !== undefined) return [{ k: 'local', name: left.text, value: expr(right) }];
      }
      return [{ k: 'expr', expr: expr(inner) }];
    }
    case 'local_declaration_statement':
    case 'using_declaration': {
      const declaration = namedChildren(node).find((child) => child.type === 'variable_declaration');
      if (declaration === undefined) return [];
      const type = compactType(field(declaration, 'type'));
      return namedChildren(declaration)
        .filter((child) => child.type === 'variable_declarator')
        .map((declarator): CsStmt => {
          const name = field(declarator, 'name');
          const value = namedChildren(declarator).find((child) => child.id !== name?.id && child.type !== 'bracketed_argument_list');
          return { k: 'local', name: name?.text ?? '', type, ...(value === undefined ? {} : { value: expr(value) }) };
        });
    }
    case 'return_statement': {
      const inner = namedChildren(node)[0];
      return [{ k: 'return', ...(inner === undefined ? {} : { value: expr(inner) }) }];
    }
    case 'if_statement':
      return [ifChain(node)];
    case 'for_statement':
    case 'foreach_statement':
    case 'while_statement':
    case 'do_statement': {
      const body = field(node, 'body') ?? namedChildren(node).find((child) => child.type === 'block');
      return [{ k: 'loop', body: body === undefined ? [] : statement(body) }];
    }
    case 'using_statement':
    case 'lock_statement':
    case 'fixed_statement':
    case 'checked_statement':
    case 'unsafe_statement':
    case 'labeled_statement':
    case 'try_statement':
    case 'catch_clause':
    case 'finally_clause':
    case 'switch_statement':
    case 'switch_body':
    case 'switch_section':
      return [{ k: 'block', body: namedChildren(node).flatMap(statement) }];
    case 'preproc_if':
    case 'preproc_elif':
    case 'preproc_else':
      return [{ k: 'block', body: unwrapDirectives([node]).flatMap(statement) }];
    default:
      return [];
  }
}

function ifChain(node: SyntaxNode): CsStmt {
  const branches: CsStmt[][] = [];
  let current: SyntaxNode | undefined = node;
  let hasElse = false;
  while (current !== undefined) {
    const consequence = field(current, 'consequence');
    branches.push(consequence === undefined ? [] : statement(consequence));
    const alternative = field(current, 'alternative');
    if (alternative === undefined) break;
    if (alternative.type === 'if_statement') {
      current = alternative;
      continue;
    }
    branches.push(statement(alternative));
    hasElse = true;
    break;
  }
  return { k: 'if', offset: node.startIndex, branches, hasElse };
}

// ── expressions ──────────────────────────────────────────────────────────────

export function expr(node: SyntaxNode): CsExpr {
  switch (node.type) {
    case 'string_literal':
      return { k: 'str', value: stringContent(node) };
    case 'verbatim_string_literal':
      return { k: 'str', value: node.text.replace(/^@"|"$/g, '').replace(/""/g, '"') };
    case 'raw_string_literal':
      return { k: 'str', value: rawContent(node) };
    case 'interpolated_string_expression':
      return interpolation(node);
    case 'identifier':
      return { k: 'name', path: [node.text.replace(/^@/, '')] };
    case 'qualified_name':
    case 'member_access_expression':
      return memberAccess(node);
    case 'invocation_expression':
      return invocation(node);
    case 'typeof_expression':
      return { k: 'typeof', type: compactType(field(node, 'type')) };
    case 'binary_expression': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      const op = node.children.find((child) => child !== null && !child.isNamed)?.type ?? '';
      if (left === undefined || right === undefined) return OTHER;
      return { k: 'binary', op, left: expr(left), right: expr(right) };
    }
    case 'parenthesized_expression':
    case 'await_expression':
    case 'checked_expression': {
      const inner = namedChildren(node)[0];
      return inner === undefined ? OTHER : expr(inner);
    }
    case 'postfix_unary_expression': {
      const inner = namedChildren(node)[0];
      return inner !== undefined && node.text.endsWith('!') ? expr(inner) : other(node);
    }
    case 'cast_expression': {
      const value = field(node, 'value');
      return value === undefined ? OTHER : { k: 'cast', type: compactType(field(node, 'type')), value: expr(value) };
    }
    case 'lambda_expression':
    case 'anonymous_method_expression':
      return lambda(node);
    case 'object_creation_expression':
    case 'implicit_object_creation_expression': {
      const initializer = namedChildren(node).find((child) => child.type === 'initializer_expression');
      return {
        k: 'new',
        type: compactType(field(node, 'type')),
        args: argumentsOf(field(node, 'arguments') ?? namedChildren(node).find((child) => child.type === 'argument_list')),
        items: initializer === undefined ? [] : namedChildren(initializer).map(expr),
      };
    }
    case 'array_creation_expression':
    case 'implicit_array_creation_expression':
    case 'stackalloc_expression': {
      const initializer = namedChildren(node).find((child) => child.type === 'initializer_expression');
      return { k: 'array', items: initializer === undefined ? [] : namedChildren(initializer).map(expr) };
    }
    case 'initializer_expression':
      return { k: 'array', items: namedChildren(node).map(expr) };
    case 'collection_expression':
      return {
        k: 'array',
        items: namedChildren(node).map((element) => {
          const inner = element.type === 'collection_element' ? namedChildren(element)[0] : element;
          const value = inner?.type === 'expression_element' ? namedChildren(inner)[0] : inner;
          return value === undefined ? OTHER : expr(value);
        }),
      };
    case 'anonymous_object_creation_expression':
      return anonymousObject(node);
    case 'assignment_expression': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      return left === undefined || right === undefined ? OTHER : { k: 'assign', target: expr(left), value: expr(right) };
    }
    case 'boolean_literal':
      return { k: 'bool', value: node.text === 'true' };
    case 'integer_literal': {
      const value = Number.parseInt(node.text.replace(/_/g, '').replace(/[uUlL]+$/, ''), 10);
      return Number.isFinite(value) ? { k: 'int', value } : OTHER;
    }
    default:
      return other(node);
  }
}

function other(node: SyntaxNode): CsExpr {
  const inner = namedChildren(node).map(expr).filter((child) => child !== OTHER);
  return inner.length === 0 ? OTHER : { k: 'other', inner };
}

function memberAccess(node: SyntaxNode): CsExpr {
  const receiverNode = field(node, 'expression') ?? field(node, 'qualifier');
  const nameNode = field(node, 'name');
  if (receiverNode === undefined || nameNode === undefined) return other(node);
  const receiver = expr(receiverNode);
  const name = nameNode.type === 'generic_name' ? (namedChildren(nameNode)[0]?.text ?? nameNode.text) : nameNode.text;
  if (receiver.k === 'name') return { k: 'name', path: [...receiver.path, name] };
  return { k: 'member', receiver, name };
}

function invocation(node: SyntaxNode): CsExpr {
  const fn = field(node, 'function');
  const argumentList = field(node, 'arguments');
  if (fn === undefined) return other(node);
  const args = argumentsOf(argumentList);
  const argsText = compact(argumentList?.text.replace(/^\(|\)$/g, '') ?? '');

  let receiver: CsExpr | undefined;
  let nameNode: SyntaxNode | undefined;
  if (fn.type === 'identifier' || fn.type === 'generic_name') nameNode = fn;
  else if (fn.type === 'member_access_expression') {
    const target = field(fn, 'expression');
    receiver = target === undefined ? undefined : expr(target);
    nameNode = field(fn, 'name');
  } else if (fn.type === 'conditional_access_expression') {
    const target = field(fn, 'condition');
    receiver = target === undefined ? undefined : expr(target);
    const binding = namedChildren(fn).find((child) => child.type === 'member_binding_expression');
    nameNode = binding === undefined ? undefined : field(binding, 'name');
  }
  if (nameNode === undefined) return { k: 'other', inner: [expr(fn), ...args.map((arg) => arg.value)] };

  const name = nameNode.type === 'generic_name' ? (namedChildren(nameNode)[0]?.text ?? '') : nameNode.text;
  if (name === 'nameof' && receiver === undefined && args.length === 1) {
    const value = args[0]?.value;
    if (value?.k === 'name') return { k: 'nameof', name: value.path[value.path.length - 1] as string };
  }
  const typeArguments = nameNode.type === 'generic_name' ? namedChildren(nameNode).find((child) => child.type === 'type_argument_list') : undefined;
  return {
    k: 'call',
    ...(receiver === undefined ? {} : { receiver }),
    name,
    generic: typeArguments === undefined ? [] : namedChildren(typeArguments).map((child) => compactType(child)),
    args,
    argsText,
    line: lineOf(nameNode),
    offset: nameNode.startIndex,
  };
}

export function argumentsOf(list: SyntaxNode | undefined): CsArg[] {
  if (list === undefined) return [];
  return namedChildren(list)
    .filter((child) => child.type === 'argument')
    .map((argument): CsArg => {
      const nameNode = field(argument, 'name');
      const valueNode = namedChildren(argument).filter((child) => child.id !== nameNode?.id && child.type !== 'modifier').pop();
      return { ...(nameNode === undefined ? {} : { name: nameNode.text }), value: valueNode === undefined ? OTHER : expr(valueNode) };
    });
}

function lambda(node: SyntaxNode): CsLambda {
  const parameters = field(node, 'parameters') ?? namedChildren(node).find((child) => child.type === 'parameter_list');
  const params =
    parameters?.type === 'implicit_parameter' || parameters?.type === 'identifier'
      ? [{ name: parameters.text, type: '', attributes: [], isThis: false, optional: false, variadic: false }]
      : paramsOf(parameters);
  const bodyNode = field(node, 'body') ?? namedChildren(node).find((child) => child.type === 'block');
  const body: CsBody =
    bodyNode === undefined
      ? { kind: 'block', statements: [] }
      : bodyNode.type === 'block'
        ? { kind: 'block', statements: namedChildren(bodyNode).flatMap(statement) }
        : { kind: 'expr', expr: expr(bodyNode) };
  const returns = field(node, 'type');
  return { k: 'lambda', params, ...(returns === undefined ? {} : { returnType: compactType(returns) }), attributes: attributesOf(node), body, line: lineOf(node) };
}

function anonymousObject(node: SyntaxNode): CsExpr {
  const props: { name: string; value: CsExpr }[] = [];
  const parts = node.children.filter((child): child is SyntaxNode => child !== null);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as SyntaxNode;
    if (part.type === 'identifier' && parts[index + 1]?.type === '=') {
      const value = parts[index + 2];
      if (value !== undefined) props.push({ name: part.text, value: expr(value) });
      index += 2;
    }
  }
  return { k: 'anon', props };
}

function interpolation(node: SyntaxNode): CsExpr {
  const parts: (string | CsExpr)[] = [];
  for (const child of namedChildren(node)) {
    if (child.type === 'string_content' || child.type === 'raw_string_content') parts.push(child.text.replace(/\{\{/g, '{').replace(/\}\}/g, '}'));
    else if (child.type === 'escape_sequence') parts.push(unescape(child.text));
    else if (child.type === 'interpolation') {
      const inner = namedChildren(child).filter((part) => part.type !== 'interpolation_brace');
      // An alignment or format clause makes the value depend on formatting rules: not a constant.
      parts.push(inner.length === 1 ? expr(inner[0] as SyntaxNode) : OTHER);
    }
  }
  return { k: 'interp', parts };
}

function stringContent(node: SyntaxNode): string {
  return namedChildren(node)
    .map((child) => (child.type === 'escape_sequence' ? unescape(child.text) : child.text))
    .join('');
}

function rawContent(node: SyntaxNode): string {
  return namedChildren(node)
    .filter((child) => child.type === 'raw_string_content')
    .map((child) => child.text)
    .join('');
}

const ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', '0': '\0', '"': '"', "'": "'", '\\': '\\', '/': '/' };

function unescape(text: string): string {
  const unicode = /^\\[uU]([0-9a-fA-F]+)$/.exec(text);
  if (unicode !== null) return String.fromCodePoint(Number.parseInt(unicode[1] as string, 16));
  return ESCAPES[text.slice(1)] ?? text.slice(1);
}

// ── declarations ─────────────────────────────────────────────────────────────

/** Attributes written on a declaration; `[return: …]`-style targeted lists are left out. */
export function attributesOf(node: SyntaxNode): CsAttribute[] {
  const attributes: CsAttribute[] = [];
  for (const list of namedChildren(node).filter((child) => child.type === 'attribute_list')) {
    const target = namedChildren(list).find((child) => child.type === 'attribute_target_specifier');
    if (target !== undefined && !/^(?:method|type)\s*:/.test(target.text)) continue;
    for (const attribute of namedChildren(list).filter((child) => child.type === 'attribute')) {
      const nameNode = field(attribute, 'name');
      if (nameNode === undefined) continue;
      const generic = nameNode.type === 'generic_name' ? namedChildren(nameNode).find((child) => child.type === 'type_argument_list') : undefined;
      const written = nameNode.type === 'generic_name' ? (namedChildren(nameNode)[0]?.text ?? '') : nameNode.text;
      const simple = written.split('.').pop() ?? written;
      const argumentList = namedChildren(attribute).find((child) => child.type === 'attribute_argument_list');
      attributes.push({
        name: simple.length > 9 && simple.endsWith('Attribute') ? simple.slice(0, -9) : simple,
        generic: generic === undefined ? [] : namedChildren(generic).map((child) => compactType(child)),
        args: (argumentList === undefined ? [] : namedChildren(argumentList))
          .filter((child) => child.type === 'attribute_argument')
          .map((argument): CsArg => {
            const named = field(argument, 'name');
            const value = namedChildren(argument).filter((child) => child.id !== named?.id).pop();
            return { ...(named === undefined ? {} : { name: named.text }), value: value === undefined ? OTHER : expr(value) };
          }),
        argsText: compact(argumentList?.text.replace(/^\(|\)$/g, '') ?? ''),
        line: lineOf(attribute),
      });
    }
  }
  return attributes;
}

function modifiersOf(node: SyntaxNode): string[] {
  return namedChildren(node)
    .filter((child) => child.type === 'modifier')
    .map((child) => child.text);
}

/**
 * Parameters of a parameter list. The grammar writes a `params T[] x`
 * parameter as loose children of the list rather than as a `parameter` node,
 * so both shapes are read.
 */
function paramsOf(list: SyntaxNode | undefined): CsParam[] {
  if (list === undefined) return [];
  const params: CsParam[] = [];
  const parts = list.children.filter((child): child is SyntaxNode => child !== null);
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as SyntaxNode;
    if (part.type === 'parameter') {
      const modifiers = modifiersOf(part);
      const nameNode = field(part, 'name');
      params.push({
        name: nameNode?.text.replace(/^@/, '') ?? '',
        type: compactType(field(part, 'type')),
        attributes: attributesOf(part),
        isThis: modifiers.includes('this'),
        optional: part.children.some((child) => child?.type === '=') || namedChildren(part).some((child) => child.type === 'default_expression' || child.type === 'equals_value_clause'),
        variadic: modifiers.includes('params'),
      });
    } else if (part.type === 'params') {
      const typeNode = parts.slice(index + 1).find((candidate) => candidate.isNamed && candidate.type !== 'attribute_list');
      const nameNode = parts.slice(index + 1).find((candidate) => candidate.type === 'identifier' && candidate.id !== typeNode?.id);
      if (typeNode !== undefined && nameNode !== undefined) {
        params.push({ name: nameNode.text, type: compactType(typeNode), attributes: [], isThis: false, optional: false, variadic: true });
        index = parts.findIndex((candidate) => candidate.id === nameNode.id);
      }
    }
  }
  return params;
}

function typeRef(node: SyntaxNode): CsTypeRef {
  const text = compactType(node);
  const withoutGenerics = text.replace(/<[\s\S]*$/, '');
  const segments = withoutGenerics.split('.');
  const generic = /<([\s\S]*)>$/.exec(text)?.[1];
  return {
    text,
    simple: segments[segments.length - 1] ?? text,
    ...(segments.length >= 2 ? { qualifier: segments[segments.length - 2] as string } : {}),
    args: generic === undefined ? [] : splitTypeArguments(generic),
  };
}

function compactType(node: SyntaxNode | undefined): string {
  return node === undefined ? '' : node.text.replace(/\s+/g, '');
}

export function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** `Namespace.Repository<Order>?` → `Repository`. */
export function simpleType(text: string): string {
  const withoutGenerics = text.replace(/<[\s\S]*$/, '').replace(/[?\s]/g, '');
  return withoutGenerics.split('.').pop() ?? withoutGenerics;
}

/** `A, B<C, D>, E` → `['A', 'B<C,D>', 'E']`. */
export function splitTypeArguments(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '<' || char === '(' || char === '[') depth += 1;
    else if (char === '>' || char === ')' || char === ']') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

/** `Task<ActionResult<Order>>` → `{ name: 'Task', args: ['ActionResult<Order>'] }`. */
export function genericParts(type: string): { readonly name: string; readonly args: readonly string[] } {
  const open = type.indexOf('<');
  if (open === -1 || !type.endsWith('>')) return { name: simpleType(type), args: [] };
  return { name: simpleType(type.slice(0, open)), args: splitTypeArguments(type.slice(open + 1, -1)) };
}

export function isRouterType(type: string): boolean {
  return ROUTER_TYPES.has(simpleType(type));
}
