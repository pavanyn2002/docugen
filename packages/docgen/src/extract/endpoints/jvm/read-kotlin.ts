import type { SyntaxNode } from '../../../parse/tree-sitter.js';
import { children, field, lineOf, namedChildren } from '../../../parse/tree-sitter.js';
import type {
  Arg,
  Expr,
  JvmAnnotation,
  JvmField,
  JvmImport,
  JvmMethod,
  JvmParam,
  JvmType,
  JvmTypeKind,
  LambdaExpr,
  Stmt,
  StringPart,
} from './model.js';
import { compactText, decodeEscape, modifierWords, simpleTypeName } from './syntax.js';

/**
 * Kotlin syntax tree → {@link JvmFile} pieces.
 *
 * Grammar: @tree-sitter-grammars/tree-sitter-kotlin 1.1. Two of its habits
 * matter here. A call with a trailing lambda is a `call_expression` wrapping
 * another (`get("/x") { }` → call(call(get, args), lambda)), and a simple
 * `$name` template is left inside `string_content` rather than parsed as an
 * interpolation, so string literals are re-scanned for it.
 */

const TYPE_NODES: ReadonlySet<string> = new Set(['user_type', 'nullable_type', 'function_type', 'parenthesized_type', 'non_nullable_type']);

export interface KotlinRead {
  readonly packageName?: string;
  readonly imports: readonly JvmImport[];
  readonly types: readonly JvmType[];
  readonly functions: readonly JvmMethod[];
  readonly properties: readonly JvmField[];
}

export function readKotlin(root: SyntaxNode, keepBodies: boolean): KotlinRead {
  let packageName: string | undefined;
  const imports: JvmImport[] = [];
  const types: JvmType[] = [];
  const functions: JvmMethod[] = [];
  const properties: JvmField[] = [];
  const visitTop = (node: SyntaxNode): void => {
    switch (node.type) {
      case 'package_header':
        packageName = namedChildren(node).find((child) => child.type === 'qualified_identifier' || child.type === 'identifier')?.text.replace(/\s+/g, '');
        break;
      case 'import_list':
        for (const child of namedChildren(node)) visitTop(child);
        break;
      case 'import':
      case 'import_header': {
        const name = namedChildren(node).find((child) => child.type === 'qualified_identifier' || child.type === 'identifier');
        if (name === undefined) break;
        const alias = namedChildren(node).find((child) => child !== name && (child.type === 'identifier' || child.type === 'import_alias'));
        imports.push({
          path: name.text.replace(/\s+/g, ''),
          isStatic: false,
          wildcard: children(node).some((child) => child.type === '*' || child.type === 'wildcard_import'),
          ...(alias === undefined ? {} : { alias: alias.text.replace(/^as\s+/, '').trim() }),
        });
        break;
      }
      case 'class_declaration':
      case 'object_declaration':
        readType(node, [], keepBodies, types);
        break;
      case 'function_declaration':
        functions.push(readFunction(node, keepBodies));
        break;
      case 'property_declaration':
        properties.push(...readProperty(node));
        break;
      default:
        break;
    }
  };
  let stray: JvmAnnotation[] = [];
  for (const node of namedChildren(root)) {
    if (node.type === 'annotated_expression') {
      stray = strayAnnotations(node);
      continue;
    }
    if (stray.length > 0 && (node.type === 'class_declaration' || node.type === 'object_declaration')) {
      const before = types.length;
      visitTop(node);
      const own = types[before];
      if (own !== undefined) types[before] = { ...own, annotations: [...stray, ...own.annotations] };
    } else if (stray.length > 0 && node.type === 'function_declaration') {
      const own = readFunction(node, keepBodies);
      functions.push({ ...own, annotations: [...stray, ...own.annotations] });
    } else if (node.type !== 'line_comment' && node.type !== 'block_comment') {
      visitTop(node);
    } else {
      continue;
    }
    stray = [];
  }
  return { ...(packageName === undefined ? {} : { packageName }), imports, types, functions, properties };
}

/**
 * The Kotlin grammar mis-reads `@Resource("/a")\nclass A()` followed by a
 * comment: the annotation becomes a top-level `annotated_expression` holding
 * `@Resource` and a parenthesized `("/a")`, and the class loses it. The
 * annotation is rebuilt here and given back to the class or function that
 * follows (`@OptIn(X::class)` on its own line before `fun main()`, in some
 * files, does the same).
 */
function strayAnnotations(node: SyntaxNode): JvmAnnotation[] {
  const parts = namedChildren(node);
  const annotations: JvmAnnotation[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] as SyntaxNode;
    if (part.type !== 'annotation') return [];
    const annotation = readAnnotation(part);
    const next = parts[index + 1];
    if (annotation.args.length === 0 && next?.type === 'parenthesized_expression') {
      const inner = namedChildren(next)[0];
      annotations.push({ ...annotation, args: inner === undefined ? [] : [{ value: readExpr(inner) }] });
      index += 1;
    } else {
      annotations.push(annotation);
    }
  }
  return annotations;
}

function typeKind(node: SyntaxNode, modifiers: readonly string[]): JvmTypeKind {
  if (node.type === 'object_declaration') return 'object';
  if (children(node).some((child) => child.type === 'interface')) return 'interface';
  if (modifiers.includes('enum')) return 'enum';
  if (modifiers.includes('annotation')) return 'annotation';
  return 'class';
}

function readType(node: SyntaxNode, outer: readonly string[], keepBodies: boolean, out: JvmType[]): void {
  const nameNode = field(node, 'name') ?? namedChildren(node).find((child) => child.type === 'identifier' || child.type === 'type_identifier');
  if (nameNode === undefined) return;
  const name = nameNode.text;
  const modifiersNode = namedChildren(node).find((child) => child.type === 'modifiers');
  const modifiers = modifierWords(modifiersNode);

  let superclass: string | undefined;
  const supertypes: string[] = [];
  for (const specifiers of namedChildren(node).filter((child) => child.type === 'delegation_specifiers')) {
    for (const specifier of namedChildren(specifiers)) {
      const target = specifier.type === 'delegation_specifier' ? namedChildren(specifier)[0] : specifier;
      if (target === undefined) continue;
      if (target.type === 'constructor_invocation') {
        const type = namedChildren(target).find((child) => child.type === 'user_type');
        if (type === undefined) continue;
        superclass ??= simpleTypeName(type.text);
        supertypes.push(simpleTypeName(type.text));
      } else if (TYPE_NODES.has(target.type)) {
        supertypes.push(simpleTypeName(target.text));
      } else if (target.type === 'explicit_delegation') {
        const type = namedChildren(target).find((child) => TYPE_NODES.has(child.type));
        if (type !== undefined) supertypes.push(simpleTypeName(type.text));
      }
    }
  }
  if (superclass !== undefined) {
    supertypes.splice(supertypes.indexOf(superclass), 1);
    supertypes.unshift(superclass);
  }

  const methods: JvmMethod[] = [];
  const fields: JvmField[] = [];
  const nested: SyntaxNode[] = [];
  const body = namedChildren(node).find((child) => child.type === 'class_body' || child.type === 'enum_class_body');
  const collect = (container: SyntaxNode): void => {
    for (const member of namedChildren(container)) {
      if (member.type === 'function_declaration') methods.push(readFunction(member, keepBodies));
      else if (member.type === 'property_declaration') fields.push(...readProperty(member));
      else if (member.type === 'object_declaration' && field(member, 'name')?.text === 'Companion') {
        // The parse retry respells `companion object` as `object Companion`
        // (see parse.ts); fold it like the companion it is.
        const companionBody = namedChildren(member).find((child) => child.type === 'class_body');
        if (companionBody !== undefined) collect(companionBody);
      } else if (member.type === 'class_declaration' || member.type === 'object_declaration') nested.push(member);
      else if (member.type === 'companion_object') {
        // `Owner.NAME` is how Kotlin refers to a companion constant, so its
        // members are folded into the owner.
        const companionBody = namedChildren(member).find((child) => child.type === 'class_body');
        if (companionBody !== undefined) collect(companionBody);
      }
    }
  };
  if (body !== undefined) collect(body);

  const path = [...outer, name];
  out.push({
    name,
    nestedName: path.join('.'),
    kind: typeKind(node, modifiers),
    line: lineOf(nameNode),
    annotations: annotationsOf(modifiersNode),
    modifiers,
    supertypes,
    ...(superclass === undefined ? {} : { superclass }),
    methods,
    fields,
  });
  for (const inner of nested) readType(inner, path, keepBodies, out);
}

function readFunction(node: SyntaxNode, keepBodies: boolean): JvmMethod {
  const nameNode = field(node, 'name');
  const modifiersNode = namedChildren(node).find((child) => child.type === 'modifiers');
  const parameters = namedChildren(node).find((child) => child.type === 'function_value_parameters');
  let receiver: string | undefined;
  let returnType: string | undefined;
  const nameIndex = nameNode?.startIndex ?? 0;
  const parametersEnd = parameters?.endIndex ?? nameIndex;
  for (const child of namedChildren(node)) {
    if (!TYPE_NODES.has(child.type)) continue;
    if (child.startIndex < nameIndex) receiver = simpleTypeName(child.text);
    else if (child.startIndex >= parametersEnd) returnType ??= compactText(child.text, 400);
  }
  const body = namedChildren(node).find((child) => child.type === 'function_body');
  return {
    name: nameNode?.text ?? '',
    line: lineOf(nameNode ?? node),
    annotations: annotationsOf(modifiersNode),
    modifiers: modifierWords(modifiersNode),
    params: readParams(parameters),
    ...(returnType === undefined || returnType === 'Unit' ? {} : { returnType }),
    ...(receiver === undefined ? {} : { receiver }),
    abstract: body === undefined,
    ...(keepBodies && body !== undefined ? { body: readFunctionBody(body) } : {}),
  };
}

function readFunctionBody(body: SyntaxNode): Stmt[] {
  const block = namedChildren(body).find((child) => child.type === 'block');
  if (block !== undefined) return readStatements(block);
  const expression = namedChildren(body)[0];
  return expression === undefined ? [] : [{ kind: 'return', value: readExpr(expression), line: lineOf(expression) }];
}

function readParams(node: SyntaxNode | undefined): JvmParam[] {
  if (node === undefined) return [];
  const params: JvmParam[] = [];
  let pending: JvmAnnotation[] = [];
  for (const child of namedChildren(node)) {
    if (child.type === 'parameter_modifiers') {
      pending = [...pending, ...annotationsOf(child)];
    } else if (child.type === 'parameter') {
      const name = namedChildren(child).find((inner) => inner.type === 'identifier' || inner.type === 'simple_identifier');
      const type = namedChildren(child).find((inner) => TYPE_NODES.has(inner.type));
      const ownModifiers = namedChildren(child).find((inner) => inner.type === 'parameter_modifiers' || inner.type === 'modifiers');
      params.push({
        name: name?.text ?? '',
        ...(type === undefined ? {} : { type: compactText(type.text, 400) }),
        annotations: [...pending, ...annotationsOf(ownModifiers)],
      });
      pending = [];
    }
  }
  return params;
}

function readProperty(node: SyntaxNode): JvmField[] {
  const modifiersNode = namedChildren(node).find((child) => child.type === 'modifiers');
  const declaration = namedChildren(node).find((child) => child.type === 'variable_declaration');
  if (declaration === undefined) return [];
  const name = namedChildren(declaration).find((child) => child.type === 'identifier' || child.type === 'simple_identifier');
  const type = namedChildren(declaration).find((child) => TYPE_NODES.has(child.type));
  const value = valueAfterEquals(node);
  return [
    {
      name: name?.text ?? '',
      ...(type === undefined ? {} : { type: compactText(type.text, 200) }),
      modifiers: [...modifierWords(modifiersNode), ...children(node).filter((child) => child.type === 'val' || child.type === 'var').map((child) => child.type)],
      ...(value === undefined ? {} : { value: readExpr(value) }),
      line: lineOf(node),
    },
  ];
}

/** The named child following a `=` token: a property's initializer. */
function valueAfterEquals(node: SyntaxNode): SyntaxNode | undefined {
  let seenEquals = false;
  for (const child of children(node)) {
    if (child.type === '=') seenEquals = true;
    else if (seenEquals && child.isNamed) return child;
  }
  return undefined;
}

function annotationsOf(modifiers: SyntaxNode | undefined): JvmAnnotation[] {
  if (modifiers === undefined) return [];
  return namedChildren(modifiers).filter((child) => child.type === 'annotation').map(readAnnotation);
}

function readAnnotation(node: SyntaxNode): JvmAnnotation {
  const invocation = namedChildren(node).find((child) => child.type === 'constructor_invocation');
  const type = (invocation === undefined ? namedChildren(node) : namedChildren(invocation)).find((child) => child.type === 'user_type');
  const written = type?.text.replace(/\s+/g, '') ?? '';
  const valueArguments = invocation === undefined ? undefined : namedChildren(invocation).find((child) => child.type === 'value_arguments');
  return {
    name: simpleTypeName(written),
    written,
    args: valueArgumentsOf(valueArguments),
    line: lineOf(node),
  };
}

function valueArgumentsOf(node: SyntaxNode | undefined): Arg[] {
  if (node === undefined) return [];
  const args: Arg[] = [];
  for (const argument of namedChildren(node)) {
    if (argument.type !== 'value_argument') continue;
    const named = children(argument).some((child) => child.type === '=');
    const parts = namedChildren(argument);
    if (named && parts.length >= 2) {
      args.push({ name: (parts[0] as SyntaxNode).text, value: readExpr(parts[parts.length - 1] as SyntaxNode) });
    } else if (parts.length > 0) {
      args.push({ value: readExpr(parts[parts.length - 1] as SyntaxNode) });
    }
  }
  return args;
}

// ── expressions ──────────────────────────────────────────────────────────────

export function readExpr(node: SyntaxNode): Expr {
  const line = lineOf(node);
  switch (node.type) {
    case 'string_literal':
    case 'multiline_string_literal':
      return { kind: 'string', parts: stringParts(node), line };
    case 'identifier':
    case 'simple_identifier':
      return { kind: 'name', path: [node.text], line };
    case 'this_expression':
      return { kind: 'name', path: ['this'], line };
    case 'navigation_expression': {
      const parts = children(node);
      const named = parts.filter((child) => child.isNamed);
      const last = named[named.length - 1];
      const first = named[0];
      if (first === undefined || last === undefined || first === last) break;
      if (parts.some((child) => child.type === '::')) {
        return { kind: 'ref', target: readExpr(first), name: last.text, line, text: compactText(node.text) };
      }
      const target = readExpr(first);
      return target.kind === 'name' && target.path[0] !== 'this'
        ? { kind: 'name', path: [...target.path, last.text], line }
        : { kind: 'field', target, name: last.text, line };
    }
    case 'call_expression':
      return readCall(node);
    case 'annotated_lambda':
    case 'lambda_literal':
      return readLambda(node);
    case 'binary_expression': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      const operator = field(node, 'operator')?.text ?? '';
      if (left === undefined || right === undefined) break;
      // `get<Article> { }` parses as `(get < Article) > { }`.
      if (operator === '>' && left.type === 'binary_expression' && right.type === 'lambda_literal') {
        const callee = field(left, 'left');
        const typeArgument = field(left, 'right');
        if (field(left, 'operator')?.text === '<' && callee?.type === 'identifier' && typeArgument !== undefined) {
          return {
            kind: 'call',
            name: callee.text,
            args: [],
            lambda: readLambda(right),
            typeArgs: [typeArgument.text],
            line,
            text: compactText(node.text),
          };
        }
      }
      return { kind: 'binary', op: operator, left: readExpr(left), right: readExpr(right), line, text: compactText(node.text) };
    }
    case 'infix_expression': {
      const named = namedChildren(node);
      if (named.length === 3) {
        return {
          kind: 'call',
          target: readExpr(named[0] as SyntaxNode),
          name: (named[1] as SyntaxNode).text,
          args: [{ value: readExpr(named[2] as SyntaxNode) }],
          line,
          text: compactText(node.text),
        };
      }
      break;
    }
    case 'parenthesized_expression': {
      const inner = namedChildren(node)[0];
      if (inner !== undefined) return readExpr(inner);
      break;
    }
    case 'as_expression': {
      const inner = namedChildren(node)[0];
      if (inner !== undefined) return readExpr(inner);
      break;
    }
    case 'collection_literal':
      return { kind: 'array', items: namedChildren(node).filter(isValue).map(readExpr), line };
    case 'callable_reference': {
      const named = namedChildren(node);
      const nameNode = named[named.length - 1];
      const targetNode = named.length > 1 ? named[0] : undefined;
      return {
        kind: 'ref',
        ...(targetNode === undefined ? {} : { target: readExpr(targetNode) }),
        name: nameNode?.text ?? '',
        line,
        text: compactText(node.text),
      };
    }
    case 'number_literal':
    case 'integer_literal':
    case 'long_literal': {
      const value = Number(node.text.replace(/[_lLuU]/g, ''));
      if (Number.isFinite(value)) return { kind: 'number', value, line };
      break;
    }
    case 'prefix_expression':
    case 'unary_expression': {
      const inner = namedChildren(node)[0];
      if (inner !== undefined && node.text.trim().startsWith('-')) {
        const value = readExpr(inner);
        if (value.kind === 'number') return { kind: 'number', value: -value.value, line };
      }
      break;
    }
    default:
      break;
  }
  return { kind: 'other', text: compactText(node.text), line };
}

function isValue(node: SyntaxNode): boolean {
  return !node.type.includes('comment');
}

function readCall(node: SyntaxNode): Expr {
  const named = namedChildren(node);
  const callee = named[0];
  const valueArguments = named.find((child) => child.type === 'value_arguments');
  const lambdaNode = named.find((child) => child.type === 'annotated_lambda');
  const typeArguments = named.find((child) => child.type === 'type_arguments');
  const lambda = lambdaNode === undefined ? undefined : readLambda(lambdaNode);
  const text = compactText(node.text);
  const typeArgs = typeArguments === undefined ? undefined : namedChildren(typeArguments).map((child) => child.text);

  if (callee === undefined) return { kind: 'other', text, line: lineOf(node) };
  // `get("/x") { }`: the outer call only adds the lambda to the inner one.
  if (callee.type === 'call_expression' && valueArguments === undefined && lambda !== undefined) {
    const inner = readCall(callee);
    if (inner.kind === 'call' && inner.lambda === undefined) return { ...inner, lambda, text };
  }
  const args = valueArgumentsOf(valueArguments);
  const extras = {
    ...(lambda === undefined ? {} : { lambda }),
    ...(typeArgs === undefined ? {} : { typeArgs }),
  };
  if (callee.type === 'identifier' || callee.type === 'simple_identifier') {
    return { kind: 'call', name: callee.text, args, ...extras, line: lineOf(callee), text };
  }
  if (callee.type === 'navigation_expression') {
    const parts = namedChildren(callee);
    const nameNode = parts[parts.length - 1];
    const targetNode = parts[0];
    if (nameNode !== undefined && targetNode !== undefined && nameNode !== targetNode) {
      return { kind: 'call', target: readExpr(targetNode), name: nameNode.text, args, ...extras, line: lineOf(nameNode), text };
    }
  }
  return { kind: 'call', target: readExpr(callee), name: '', args, ...extras, line: lineOf(node), text };
}

function readLambda(node: SyntaxNode): LambdaExpr {
  const literal = node.type === 'lambda_literal' ? node : (namedChildren(node).find((child) => child.type === 'lambda_literal') ?? node);
  const parameters = namedChildren(literal).find((child) => child.type === 'lambda_parameters');
  const params = parameters === undefined
    ? []
    : namedChildren(parameters).map((child) => (namedChildren(child).find((inner) => inner.type === 'identifier') ?? child).text);
  return { kind: 'lambda', params, body: readStatements(literal), line: lineOf(literal) };
}

function stringParts(node: SyntaxNode): StringPart[] {
  const parts: StringPart[] = [];
  let text = '';
  let raw = '';
  const flushRaw = (): void => {
    // `$name` stays inside string_content in this grammar.
    let last = 0;
    for (const match of raw.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
      text += raw.slice(last, match.index);
      if (text !== '') parts.push({ text });
      text = '';
      parts.push({ expr: { kind: 'name', path: [match[1] as string], line: lineOf(node) } });
      last = (match.index ?? 0) + match[0].length;
    }
    text += raw.slice(last);
    raw = '';
  };
  for (const child of children(node)) {
    if (child.type === 'string_content') {
      raw += child.text;
    } else if (child.type === 'escape_sequence') {
      flushRaw();
      text += decodeEscape(child.text);
    } else if (child.type === 'interpolation') {
      flushRaw();
      if (text !== '') parts.push({ text });
      text = '';
      const inner = namedChildren(child)[0];
      parts.push({ expr: inner === undefined ? { kind: 'other', text: child.text, line: lineOf(child) } : readExpr(inner) });
    }
  }
  flushRaw();
  if (text !== '' || parts.length === 0) parts.push({ text });
  return parts;
}

// ── statements ───────────────────────────────────────────────────────────────

function readStatements(container: SyntaxNode): Stmt[] {
  const statements: Stmt[] = [];
  for (const child of namedChildren(container)) {
    if (child.type === 'lambda_parameters' || child.type.includes('comment') || child.type === 'label') continue;
    if (child.type === 'statements') statements.push(...readStatements(child));
    else statements.push(...readStatement(child));
  }
  return statements;
}

function readStatement(node: SyntaxNode): Stmt[] {
  const line = lineOf(node);
  switch (node.type) {
    case 'property_declaration': {
      const declaration = namedChildren(node).find((child) => child.type === 'variable_declaration');
      const name = declaration === undefined ? undefined : namedChildren(declaration).find((child) => child.type === 'identifier');
      const value = valueAfterEquals(node);
      return [{ kind: 'let', name: name?.text ?? '', ...(value === undefined ? {} : { value: readExpr(value) }), line }];
    }
    case 'return_expression':
    case 'jump_expression': {
      const value = namedChildren(node).find((child) => !child.type.includes('label'));
      return [{ kind: 'return', ...(value === undefined ? {} : { value: readExpr(value) }), line }];
    }
    case 'if_expression': {
      const condition = field(node, 'condition');
      const branches = namedChildren(node).filter((child) => child !== condition);
      const [consequence, alternative] = branches;
      return [
        {
          kind: 'if',
          condition: compactText(condition?.text ?? ''),
          then: consequence === undefined ? [] : branch(consequence),
          otherwise: alternative === undefined ? [] : branch(alternative),
          line,
        },
      ];
    }
    case 'for_statement': {
      const declaration = namedChildren(node).find((child) => child.type === 'variable_declaration');
      const variable = declaration === undefined ? undefined : namedChildren(declaration).find((child) => child.type === 'identifier')?.text;
      const rest = namedChildren(node).filter((child) => child !== declaration);
      const body = rest.find((child) => child.type === 'block' || child.type === 'control_structure_body');
      const iterable = rest.find((child) => child !== body);
      return [
        {
          kind: 'loop',
          ...(variable === undefined ? {} : { variable }),
          ...(iterable === undefined ? {} : { iterable: readExpr(iterable) }),
          body: body === undefined ? [] : branch(body),
          line,
        },
      ];
    }
    case 'while_statement':
    case 'do_while_statement': {
      const body = namedChildren(node).find((child) => child.type === 'block' || child.type === 'control_structure_body');
      return [{ kind: 'loop', body: body === undefined ? [] : branch(body), line }];
    }
    case 'try_expression': {
      const block = namedChildren(node).find((child) => child.type === 'block');
      return block === undefined ? [] : readStatements(block);
    }
    case 'block':
      return readStatements(node);
    case 'assignment':
      return [{ kind: 'other', text: compactText(node.text, 80), line }];
    default:
      return [{ kind: 'expr', expr: readExpr(node) }];
  }
}

function branch(node: SyntaxNode): Stmt[] {
  if (node.type === 'block' || node.type === 'control_structure_body') return readStatements(node);
  return readStatement(node);
}
