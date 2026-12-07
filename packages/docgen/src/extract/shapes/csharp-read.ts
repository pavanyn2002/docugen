import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { children, descendants, field, lineOf, namedChildren, syntaxErrors, withTreeSync } from '../../parse/tree-sitter.js';
import { TYPE_DECLARATIONS, attributesOf, baseTextsOf, modifiersOf, namespaceOf, nullableDirectives, typeText, usingsOf } from '../csharp-tree.js';
import type { CsAttribute, CsUsing } from '../csharp-tree.js';

/**
 * C# declarations as the shape reader needs them: classes, records and
 * structs with their public properties (and record positional parameters),
 * attributes, base types and the `#nullable` context in force at each one.
 * Plain data only: no node survives the parse.
 */

export interface CsShapeMember {
  readonly name: string;
  /** Type as written, whitespace removed. */
  readonly type: string;
  readonly attributes: readonly CsAttribute[];
  readonly modifiers: readonly string[];
  readonly origin: 'parameter' | 'property' | 'field';
  /** True for a property with a getter (an expression-bodied property included). */
  readonly readable: boolean;
  /** `#nullable` in force at the member when the file sets it; undefined means the project's setting. */
  readonly nullableDirective?: boolean;
}

export type CsShapeKind = 'class' | 'record' | 'struct' | 'interface' | 'enum';

export interface CsShapeType {
  readonly name: string;
  /** `Outer.Inner` for a nested type. */
  readonly nestedName: string;
  readonly namespace?: string;
  readonly kind: CsShapeKind;
  readonly file: string;
  readonly line: number;
  readonly modifiers: readonly string[];
  readonly attributes: readonly CsAttribute[];
  /** Base types as written, whitespace removed, the base class (if any) first. */
  readonly bases: readonly string[];
  readonly members: readonly CsShapeMember[];
  /** True for a record struct / struct: a value type. */
  readonly valueType: boolean;
}

export interface CsShapeFile {
  readonly file: string;
  readonly usings: readonly CsUsing[];
  /** `using Order = Shop.Queries.Order;`: alias → the name it stands for. */
  readonly aliases: ReadonlyMap<string, string>;
  readonly types: readonly CsShapeType[];
  readonly syntaxError: boolean;
}

const KINDS: ReadonlyMap<string, CsShapeKind> = new Map([
  ['class_declaration', 'class'],
  ['record_declaration', 'record'],
  ['struct_declaration', 'struct'],
  ['interface_declaration', 'interface'],
  ['enum_declaration', 'enum'],
]);

/** Requires the `c_sharp` grammar to be loaded. */
export function readCsShapeFile(file: string, contents: string): CsShapeFile {
  return withTreeSync('c_sharp', contents, (root) => {
    const directives = nullableDirectives(root);
    const nullableAt = (line: number): boolean | undefined => {
      const state = directives.filter((directive) => directive.line < line).at(-1)?.state;
      return state === undefined || state === 'restore' ? undefined : state === 'enable';
    };
    const types: CsShapeType[] = [];
    const visit = (node: SyntaxNode, outer: readonly string[]): void => {
      for (const child of namedChildren(node)) {
        if (TYPE_DECLARATIONS.includes(child.type)) {
          const type = readType(file, child, root, outer, nullableAt);
          if (type === undefined) continue;
          types.push(type);
          const body = field(child, 'body');
          if (body !== undefined) visit(body, [...outer, type.name]);
        } else if (child.type === 'namespace_declaration' || child.type === 'declaration_list' || child.type === 'file_scoped_namespace_declaration') {
          visit(child, outer);
        }
      }
    };
    visit(root, []);
    const aliases = new Map<string, string>();
    for (const directive of descendants(root, 'using_directive')) {
      const match = /^(?:global\s+)?using\s+([A-Za-z_]\w*)\s*=\s*([^;]+);/.exec(directive.text.trim());
      if (match !== null) aliases.set(match[1] as string, (match[2] as string).replace(/\s+/g, '').replace(/^global::/, ''));
    }
    return { file, usings: usingsOf(root), aliases, types, syntaxError: syntaxErrors(root, 1).length > 0 };
  });
}

function readType(
  file: string,
  node: SyntaxNode,
  root: SyntaxNode,
  outer: readonly string[],
  nullableAt: (line: number) => boolean | undefined,
): CsShapeType | undefined {
  const name = field(node, 'name')?.text;
  if (name === undefined) return undefined;
  const modifiers = modifiersOf(node);
  const members: CsShapeMember[] = [];
  const parameters = namedChildren(node).find((child) => child.type === 'parameter_list');
  if (node.type === 'record_declaration' || node.type === 'struct_declaration' || node.type === 'class_declaration') {
    // A record's positional parameters are public properties; a class or struct primary constructor's are not.
    for (const parameter of node.type === 'record_declaration' && parameters !== undefined ? namedChildren(parameters) : []) {
      const parameterName = field(parameter, 'name')?.text;
      if (parameter.type !== 'parameter' || parameterName === undefined) continue;
      const nullable = nullableAt(lineOf(parameter));
      members.push({
        name: parameterName.replace(/^@/, ''),
        type: typeText(field(parameter, 'type')),
        attributes: attributesOf(parameter),
        modifiers: [],
        origin: 'parameter',
        readable: true,
        ...(nullable === undefined ? {} : { nullableDirective: nullable }),
      });
    }
  }
  const body = field(node, 'body');
  for (const member of body === undefined ? [] : namedChildren(body)) {
    if (member.type === 'property_declaration') {
      const memberName = field(member, 'name')?.text;
      if (memberName === undefined) continue;
      const accessors = field(member, 'accessors');
      const readable = field(member, 'value')?.type === 'arrow_expression_clause' || (accessors !== undefined && /\bget\b/.test(accessors.text));
      const nullable = nullableAt(lineOf(member));
      members.push({
        name: memberName.replace(/^@/, ''),
        type: typeText(field(member, 'type')),
        attributes: attributesOf(member),
        modifiers: modifiersOf(member),
        origin: 'property',
        readable,
        ...(nullable === undefined ? {} : { nullableDirective: nullable }),
      });
    } else if (member.type === 'field_declaration') {
      const variables = namedChildren(member).find((child) => child.type === 'variable_declaration');
      if (variables === undefined) continue;
      const type = typeText(field(variables, 'type'));
      const nullable = nullableAt(lineOf(member));
      for (const declarator of namedChildren(variables).filter((child) => child.type === 'variable_declarator')) {
        const fieldName = field(declarator, 'name')?.text;
        if (fieldName === undefined) continue;
        members.push({
          name: fieldName.replace(/^@/, ''),
          type,
          attributes: attributesOf(member),
          modifiers: modifiersOf(member),
          origin: 'field',
          readable: true,
          ...(nullable === undefined ? {} : { nullableDirective: nullable }),
        });
      }
    }
  }
  const kind = KINDS.get(node.type) as CsShapeKind;
  const namespace = namespaceOf(node, root);
  return {
    name,
    nestedName: [...outer, name].join('.'),
    ...(namespace === undefined ? {} : { namespace }),
    kind,
    file,
    line: lineOf(field(node, 'name') ?? node),
    modifiers,
    attributes: attributesOf(node),
    bases: baseTextsOf(node),
    members,
    valueType: kind === 'struct' || (kind === 'record' && children(node).some((child) => child.type === 'struct')),
  };
}
