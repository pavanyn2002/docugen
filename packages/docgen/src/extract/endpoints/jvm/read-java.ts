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
  Stmt,
  StringPart,
} from './model.js';
import { compactText, decodeEscape, modifierWords, simpleTypeName } from './syntax.js';

/**
 * Java syntax tree → {@link JvmFile} pieces.
 *
 * Grammar: tree-sitter-java 0.23. Node and field names below are that
 * grammar's (`method_invocation` with `object` / `name` / `arguments`, ...).
 */

const TYPE_KINDS: ReadonlyMap<string, JvmTypeKind> = new Map([
  ['class_declaration', 'class'],
  ['interface_declaration', 'interface'],
  ['enum_declaration', 'enum'],
  ['record_declaration', 'record'],
  ['annotation_type_declaration', 'annotation'],
]);

export interface JavaRead {
  readonly packageName?: string;
  readonly imports: readonly JvmImport[];
  readonly types: readonly JvmType[];
}

export function readJava(root: SyntaxNode, keepBodies: boolean): JavaRead {
  let packageName: string | undefined;
  const imports: JvmImport[] = [];
  const types: JvmType[] = [];
  for (const node of namedChildren(root)) {
    if (node.type === 'package_declaration') {
      const name = namedChildren(node).find((child) => child.type === 'scoped_identifier' || child.type === 'identifier');
      packageName = name?.text;
    } else if (node.type === 'import_declaration') {
      const name = namedChildren(node).find((child) => child.type === 'scoped_identifier' || child.type === 'identifier');
      if (name === undefined) continue;
      imports.push({
        path: name.text,
        isStatic: children(node).some((child) => child.type === 'static'),
        wildcard: namedChildren(node).some((child) => child.type === 'asterisk'),
      });
    } else if (TYPE_KINDS.has(node.type)) {
      readType(node, [], keepBodies, types);
    }
  }
  return { ...(packageName === undefined ? {} : { packageName }), imports, types };
}

function readType(node: SyntaxNode, outer: readonly string[], keepBodies: boolean, out: JvmType[]): void {
  const name = field(node, 'name')?.text;
  if (name === undefined) return;
  const kind = TYPE_KINDS.get(node.type) as JvmTypeKind;
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers');
  const superclassNode = field(node, 'superclass');
  const superclass = superclassNode === undefined ? undefined : typeNames(superclassNode)[0];
  const interfaceNodes = namedChildren(node).filter(
    (child) => child.type === 'super_interfaces' || child.type === 'extends_interfaces',
  );
  const interfaces = interfaceNodes.flatMap(typeNames);

  const methods: JvmMethod[] = [];
  const fields: JvmField[] = [];
  const nested: SyntaxNode[] = [];
  const body = field(node, 'body');
  const members = body === undefined ? [] : memberNodes(body);
  for (const member of members) {
    if (member.type === 'method_declaration' || member.type === 'annotation_type_element_declaration') {
      methods.push(readMethod(member, keepBodies));
    } else if (member.type === 'field_declaration' || member.type === 'constant_declaration') {
      fields.push(...readFields(member));
    } else if (TYPE_KINDS.has(member.type)) {
      nested.push(member);
    }
  }

  const path = [...outer, name];
  out.push({
    name,
    nestedName: path.join('.'),
    kind,
    line: lineOf(field(node, 'name') ?? node),
    annotations: annotationsOf(modifiers),
    modifiers: modifierWords(modifiers),
    supertypes: [...(superclass === undefined ? [] : [superclass]), ...interfaces],
    ...(superclass === undefined ? {} : { superclass }),
    methods,
    fields,
  });
  for (const inner of nested) readType(inner, path, keepBodies, out);
}

/** Members of a class, interface, enum or annotation body. */
function memberNodes(body: SyntaxNode): SyntaxNode[] {
  const members: SyntaxNode[] = [];
  for (const child of namedChildren(body)) {
    if (child.type === 'enum_body_declarations') members.push(...namedChildren(child));
    else members.push(child);
  }
  return members;
}

/** Simple names of the types under a `superclass` / `super_interfaces` node. */
function typeNames(node: SyntaxNode): string[] {
  const names: string[] = [];
  const visit = (current: SyntaxNode): void => {
    if (current.type === 'type_identifier' || current.type === 'scoped_type_identifier' || current.type === 'generic_type') {
      names.push(simpleTypeName(current.text));
      return;
    }
    for (const child of namedChildren(current)) visit(child);
  };
  visit(node);
  return names;
}

function readMethod(node: SyntaxNode, keepBodies: boolean): JvmMethod {
  const nameNode = field(node, 'name');
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers');
  const type = field(node, 'type');
  const body = field(node, 'body');
  const returnType = type === undefined || type.type === 'void_type' ? undefined : compactText(type.text, 400);
  return {
    name: nameNode?.text ?? '',
    line: lineOf(nameNode ?? node),
    annotations: annotationsOf(modifiers),
    modifiers: modifierWords(modifiers),
    params: readParams(field(node, 'parameters')),
    ...(returnType === undefined ? {} : { returnType }),
    abstract: body === undefined,
    ...(keepBodies && body !== undefined ? { body: readBlock(body) } : {}),
  };
}

function readParams(node: SyntaxNode | undefined): JvmParam[] {
  if (node === undefined) return [];
  return namedChildren(node)
    .filter((child) => child.type === 'formal_parameter' || child.type === 'spread_parameter')
    .map((parameter) => {
      const modifiers = namedChildren(parameter).find((child) => child.type === 'modifiers');
      const type = field(parameter, 'type') ?? namedChildren(parameter).find((child) => child.type.endsWith('type') || child.type === 'type_identifier');
      const name = field(parameter, 'name') ?? namedChildren(parameter).find((child) => child.type === 'variable_declarator');
      return {
        name: name?.type === 'variable_declarator' ? (field(name, 'name')?.text ?? '') : (name?.text ?? ''),
        ...(type === undefined ? {} : { type: compactText(type.text, 400) }),
        annotations: annotationsOf(modifiers),
      };
    });
}

function readFields(node: SyntaxNode): JvmField[] {
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers');
  const type = field(node, 'type');
  const words = modifierWords(modifiers);
  return namedChildren(node)
    .filter((child) => child.type === 'variable_declarator')
    .map((declarator) => {
      const name = field(declarator, 'name');
      const value = field(declarator, 'value');
      return {
        name: name?.text ?? '',
        ...(type === undefined ? {} : { type: compactText(type.text, 200) }),
        modifiers: words,
        ...(value === undefined ? {} : { value: readExpr(value) }),
        line: lineOf(declarator),
      };
    });
}

function annotationsOf(modifiers: SyntaxNode | undefined): JvmAnnotation[] {
  if (modifiers === undefined) return [];
  return namedChildren(modifiers)
    .filter((child) => child.type === 'annotation' || child.type === 'marker_annotation')
    .map(readAnnotation);
}

export function readAnnotation(node: SyntaxNode): JvmAnnotation {
  const written = field(node, 'name')?.text ?? '';
  const argumentList = field(node, 'arguments');
  const args: Arg[] = [];
  for (const child of argumentList === undefined ? [] : namedChildren(argumentList)) {
    if (child.type === 'element_value_pair') {
      const key = field(child, 'key')?.text;
      const value = field(child, 'value');
      if (value !== undefined) args.push({ ...(key === undefined ? {} : { name: key }), value: readExpr(value) });
    } else if (child.type !== 'line_comment' && child.type !== 'block_comment') {
      args.push({ value: readExpr(child) });
    }
  }
  return { name: written.split('.').pop() ?? written, written, args, line: lineOf(node) };
}

// ── expressions ──────────────────────────────────────────────────────────────

export function readExpr(node: SyntaxNode): Expr {
  const line = lineOf(node);
  switch (node.type) {
    case 'string_literal':
      return { kind: 'string', parts: stringParts(node), line };
    case 'identifier':
    case 'this':
      return { kind: 'name', path: [node.text], line };
    case 'scoped_identifier':
      return { kind: 'name', path: node.text.split('.').map((part) => part.trim()), line };
    case 'field_access': {
      const object = field(node, 'object');
      const name = field(node, 'field')?.text ?? '';
      if (object === undefined) return { kind: 'name', path: [name], line };
      const target = readExpr(object);
      return target.kind === 'name'
        ? { kind: 'name', path: [...target.path, name], line }
        : { kind: 'field', target, name, line };
    }
    case 'method_invocation': {
      const object = field(node, 'object');
      return {
        kind: 'call',
        ...(object === undefined ? {} : { target: readExpr(object) }),
        name: field(node, 'name')?.text ?? '',
        args: argumentsOf(field(node, 'arguments')),
        line: lineOf(field(node, 'name') ?? node),
        text: compactText(node.text),
      };
    }
    case 'object_creation_expression':
      return {
        kind: 'new',
        type: simpleTypeName(field(node, 'type')?.text ?? ''),
        args: argumentsOf(field(node, 'arguments')),
        line,
        text: compactText(node.text),
      };
    case 'lambda_expression': {
      const parameters = field(node, 'parameters');
      const params = parameters === undefined
        ? []
        : parameters.type === 'identifier'
          ? [parameters.text]
          : namedChildren(parameters).map((child) => (field(child, 'name') ?? child).text);
      const body = field(node, 'body');
      const statements: Stmt[] = body === undefined
        ? []
        : body.type === 'block'
          ? readBlock(body)
          : [{ kind: 'expr', expr: readExpr(body) }];
      return { kind: 'lambda', params, body: statements, line };
    }
    case 'method_reference': {
      const parts = children(node);
      const separator = parts.findIndex((child) => child.type === '::');
      const targetNode = separator > 0 ? parts[0] : undefined;
      const nameNode = parts[separator + 1];
      return {
        kind: 'ref',
        ...(targetNode === undefined ? {} : { target: readExpr(targetNode) }),
        name: nameNode?.text ?? '',
        line,
        text: compactText(node.text),
      };
    }
    case 'binary_expression': {
      const left = field(node, 'left');
      const right = field(node, 'right');
      if (left === undefined || right === undefined) break;
      return {
        kind: 'binary',
        op: field(node, 'operator')?.text ?? '',
        left: readExpr(left),
        right: readExpr(right),
        line,
        text: compactText(node.text),
      };
    }
    case 'parenthesized_expression': {
      const inner = namedChildren(node)[0];
      if (inner !== undefined) return readExpr(inner);
      break;
    }
    case 'cast_expression': {
      const value = field(node, 'value');
      if (value !== undefined) return readExpr(value);
      break;
    }
    case 'array_initializer':
    case 'element_value_array_initializer':
      return { kind: 'array', items: namedChildren(node).filter(isValue).map(readExpr), line };
    case 'array_creation_expression': {
      const value = field(node, 'value');
      if (value !== undefined) return readExpr(value);
      break;
    }
    case 'decimal_integer_literal':
    case 'hex_integer_literal':
    case 'octal_integer_literal':
    case 'binary_integer_literal': {
      const value = Number(node.text.replace(/[_lL]/g, ''));
      if (Number.isFinite(value)) return { kind: 'number', value, line };
      break;
    }
    case 'unary_expression': {
      const operand = field(node, 'operand');
      const operator = field(node, 'operator')?.text;
      if (operand !== undefined && operator === '-') {
        const inner = readExpr(operand);
        if (inner.kind === 'number') return { kind: 'number', value: -inner.value, line };
      }
      break;
    }
    default:
      break;
  }
  return { kind: 'other', text: compactText(node.text), line };
}

function isValue(node: SyntaxNode): boolean {
  return node.type !== 'line_comment' && node.type !== 'block_comment';
}

function argumentsOf(node: SyntaxNode | undefined): Arg[] {
  if (node === undefined) return [];
  return namedChildren(node).filter(isValue).map((child) => ({ value: readExpr(child) }));
}

function stringParts(node: SyntaxNode): StringPart[] {
  let text = '';
  for (const child of children(node)) {
    if (child.type === 'string_fragment' || child.type === 'multiline_string_fragment') text += child.text;
    else if (child.type === 'escape_sequence') text += decodeEscape(child.text);
  }
  return [{ text }];
}

// ── statements ───────────────────────────────────────────────────────────────

export function readBlock(node: SyntaxNode): Stmt[] {
  const statements: Stmt[] = [];
  for (const child of namedChildren(node)) statements.push(...readStatement(child));
  return statements;
}

function readStatement(node: SyntaxNode): Stmt[] {
  const line = lineOf(node);
  switch (node.type) {
    case 'expression_statement': {
      const inner = namedChildren(node)[0];
      return inner === undefined ? [] : [{ kind: 'expr', expr: readExpr(inner) }];
    }
    case 'local_variable_declaration':
      return namedChildren(node)
        .filter((child) => child.type === 'variable_declarator')
        .map((declarator) => {
          const value = field(declarator, 'value');
          return {
            kind: 'let' as const,
            name: field(declarator, 'name')?.text ?? '',
            ...(value === undefined ? {} : { value: readExpr(value) }),
            line: lineOf(declarator),
          };
        });
    case 'return_statement': {
      const value = namedChildren(node)[0];
      return [{ kind: 'return', ...(value === undefined ? {} : { value: readExpr(value) }), line }];
    }
    case 'if_statement': {
      const consequence = field(node, 'consequence');
      const alternative = field(node, 'alternative');
      return [
        {
          kind: 'if',
          condition: compactText(field(node, 'condition')?.text ?? ''),
          then: consequence === undefined ? [] : readStatement(consequence),
          otherwise: alternative === undefined ? [] : readStatement(alternative),
          line,
        },
      ];
    }
    case 'enhanced_for_statement': {
      const name = field(node, 'name')?.text;
      const value = field(node, 'value');
      const body = field(node, 'body');
      return [
        {
          kind: 'loop',
          ...(name === undefined ? {} : { variable: name }),
          ...(value === undefined ? {} : { iterable: readExpr(value) }),
          body: body === undefined ? [] : readStatement(body),
          line,
        },
      ];
    }
    case 'for_statement':
    case 'while_statement':
    case 'do_statement': {
      const body = field(node, 'body');
      return [{ kind: 'loop', body: body === undefined ? [] : readStatement(body), line }];
    }
    case 'block':
      return readBlock(node);
    case 'try_statement':
    case 'try_with_resources_statement': {
      const body = field(node, 'body');
      const statements = body === undefined ? [] : readBlock(body);
      const finallyClause = namedChildren(node).find((child) => child.type === 'finally_clause');
      const finallyBlock = finallyClause === undefined ? undefined : namedChildren(finallyClause).find((child) => child.type === 'block');
      return [...statements, ...(finallyBlock === undefined ? [] : readBlock(finallyBlock))];
    }
    case 'synchronized_statement':
    case 'labeled_statement': {
      const block = namedChildren(node).find((child) => child.type === 'block' || child.type.endsWith('statement'));
      return block === undefined ? [] : readStatement(block);
    }
    case 'line_comment':
    case 'block_comment':
      return [];
    default:
      return [{ kind: 'other', text: compactText(node.text, 80), line }];
  }
}
