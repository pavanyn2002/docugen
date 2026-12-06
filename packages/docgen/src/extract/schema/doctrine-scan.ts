import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import type { Gap } from '../../types/core.js';
import { attributesOf, docCommentOf, evaluate, importsOf, namespaceOf, resolveClassName } from '../php-tree.js';
import type { PhpArgument, PhpEvalContext } from '../php-tree.js';
import { parseAnnotations } from '../endpoints/symfony-annotations.js';
import type { Annotation, AnnotationArgument, AnnotationValue } from '../endpoints/symfony-annotations.js';

/**
 * What one PHP file declares about Doctrine ORM mapping, read from its syntax
 * tree: PHP 8 attributes (`#[ORM\Column(...)]`) and the docblock annotations
 * older code uses (`@ORM\Column(...)`). Both become the same {@link Annotation}
 * shape, so the rest of the reader does not care which was written.
 *
 * Only what the file itself says is recorded here. Inheritance, traits, the
 * naming strategy and relations between entities are resolved together in
 * doctrine.ts once every file is read.
 */

export const DOCTRINE_MAPPING_NAMESPACE = 'Doctrine\\ORM\\Mapping\\';

export type DoctrineRole = 'entity' | 'mapped-superclass' | 'embeddable' | 'trait' | 'plain';

/** A mapping annotation, by Doctrine short name (`Column`, `ManyToOne`, ...). */
export interface DoctrineMapping {
  readonly name: string;
  readonly args: readonly AnnotationArgument[];
}

export interface DoctrineMember {
  readonly property: string;
  readonly line: number;
  /** The declared PHP type without `?` and leading `\`, when there is one. */
  readonly phpType?: string;
  readonly mappings: readonly DoctrineMapping[];
}

export interface DoctrineClass {
  readonly file: string;
  /** Fully qualified class name. */
  readonly name: string;
  readonly line: number;
  readonly role: DoctrineRole;
  readonly namespace: string;
  readonly imports: ReadonlyMap<string, string>;
  /** Fully qualified parent class, from `extends`. */
  readonly parent?: string;
  /** Fully qualified traits from `use X;` in the class body. */
  readonly traits: readonly string[];
  /** Class-level mappings: Entity, Table, Index, InheritanceType, DiscriminatorColumn, ... */
  readonly mappings: readonly DoctrineMapping[];
  readonly members: readonly DoctrineMember[];
}

export interface DoctrineFile {
  readonly classes: readonly DoctrineClass[];
  /** Backed enums declared in the file: fully qualified name to `string` / `int`. */
  readonly enums: ReadonlyMap<string, string>;
  readonly gaps: readonly Gap[];
}

/** Read one file. Synchronous: the PHP grammar must be loaded (`await loadGrammar('php')`). */
export function scanDoctrineFile(file: string, contents: string): DoctrineFile {
  return withTreeSync('php', contents, (root) => {
    const context: PhpEvalContext = { file, appDir: '', namespace: namespaceOf(root), imports: importsOf(root), env: new Map() };
    const enums = new Map<string, string>();
    for (const declaration of descendants(root, 'enum_declaration')) {
      const backing = namedChildren(declaration).find((child) => child.type === 'primitive_type')?.text;
      const name = field(declaration, 'name')?.text;
      if (backing !== undefined && name !== undefined) enums.set(qualify(context.namespace, name), backing);
    }
    const classes = descendants(root, ['class_declaration', 'trait_declaration']).map((node) => readClass(file, node, context));
    const mapped = classes.filter((item) => item.role !== 'plain' || item.members.some((member) => member.mappings.length > 0));
    const syntax = mapped.length > 0 || /[#@]\[?ORM\\/.test(contents) ? syntaxErrorGap('schema', file, root, 'Doctrine mappings') : undefined;
    return { classes: mapped, enums, gaps: syntax === undefined ? [] : [syntax] };
  });
}

function qualify(namespace: string, name: string): string {
  return namespace === '' ? name : `${namespace}\\${name}`;
}

function readClass(file: string, node: SyntaxNode, context: PhpEvalContext): DoctrineClass {
  const short = field(node, 'name')?.text ?? '';
  const mappings = mappingsOf(node, context);
  const roleOf = (name: string): boolean => mappings.some((mapping) => mapping.name === name);
  const role: DoctrineRole =
    node.type === 'trait_declaration'
      ? 'trait'
      : roleOf('Entity')
        ? 'entity'
        : roleOf('MappedSuperclass')
          ? 'mapped-superclass'
          : roleOf('Embeddable')
            ? 'embeddable'
            : 'plain';
  const base = namedChildren(node).find((child) => child.type === 'base_clause');
  const parentWritten = base === undefined ? undefined : namedChildren(base)[0]?.text;
  const parent = parentWritten === undefined ? undefined : resolveClassName(parentWritten, context);
  const body = field(node, 'body');
  const traits: string[] = [];
  const members: DoctrineMember[] = [];
  for (const member of body === undefined ? [] : namedChildren(body)) {
    if (member.type === 'use_declaration') {
      for (const used of namedChildren(member).filter((child) => child.type === 'name' || child.type === 'qualified_name')) {
        const resolved = resolveClassName(used.text, context);
        if (resolved !== undefined) traits.push(resolved);
      }
    } else if (member.type === 'property_declaration') {
      const memberMappings = mappingsOf(member, context);
      const phpType = typeOf(field(member, 'type'));
      for (const element of namedChildren(member).filter((child) => child.type === 'property_element')) {
        const property = field(element, 'name')?.text.replace(/^\$/, '');
        if (property === undefined) continue;
        members.push({ property, line: lineOf(member), ...(phpType === undefined ? {} : { phpType: resolveType(phpType, context) }), mappings: memberMappings });
      }
    } else if (member.type === 'method_declaration' && field(member, 'name')?.text === '__construct') {
      // Constructor property promotion: `public function __construct(#[ORM\Column] private string $name)`.
      for (const parameter of descendants(member, 'property_promotion_parameter')) {
        const property = field(parameter, 'name')?.text.replace(/^\$/, '');
        const memberMappings = mappingsOf(parameter, context);
        if (property === undefined || memberMappings.length === 0) continue;
        const phpType = typeOf(field(parameter, 'type'));
        members.push({ property, line: lineOf(parameter), ...(phpType === undefined ? {} : { phpType: resolveType(phpType, context) }), mappings: memberMappings });
      }
    }
  }
  return {
    file,
    name: qualify(context.namespace, short),
    line: lineOf(node),
    role,
    namespace: context.namespace,
    imports: context.imports,
    ...(parent === undefined ? {} : { parent }),
    traits,
    mappings,
    members,
  };
}

/** `?int` → `int`, `\DateTimeImmutable` → `DateTimeImmutable`; union types are kept as written. */
function typeOf(node: SyntaxNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  const text = node.text.replace(/\s+/g, '');
  const parts = text.replace(/^\?/, '').split('|').filter((part) => part.toLowerCase() !== 'null');
  return parts.length === 1 ? (parts[0] as string) : text;
}

const BUILTIN_TYPES: ReadonlySet<string> = new Set(['int', 'string', 'bool', 'float', 'array', 'mixed', 'object', 'iterable', 'self', 'static']);

/** A class type resolved through the file's imports; built-in types unchanged. */
function resolveType(type: string, context: PhpEvalContext): string {
  if (BUILTIN_TYPES.has(type.toLowerCase()) || type.includes('|')) return type;
  return resolveClassName(type, context) ?? type;
}

/** Doctrine mappings on a declaration: its attributes, then its docblock annotations. */
function mappingsOf(declaration: SyntaxNode, context: PhpEvalContext): readonly DoctrineMapping[] {
  const mappings: DoctrineMapping[] = [];
  for (const attribute of attributesOf(declaration)) {
    const name = doctrineName(attribute.name, context);
    if (name === undefined) continue;
    mappings.push({ name, args: attribute.args.map((arg) => convertArgument(arg, context)) });
  }
  const comment = docCommentOf(declaration);
  if (comment !== undefined && comment.includes('@')) {
    for (const annotation of parseAnnotations(comment)) {
      const name = doctrineName(annotation.name, context);
      if (name === undefined) continue;
      // An annotation that does not parse keeps its name, so the reader can report it.
      mappings.push({ name, args: annotation.args ?? [UNPARSED] });
    }
  }
  return mappings;
}

/** Marks an annotation whose arguments could not be parsed. */
const UNPARSED_VALUE: AnnotationValue = { kind: 'constant', value: '?' };
export const UNPARSED: AnnotationArgument = Object.freeze({ key: '\u0000unparsed', value: UNPARSED_VALUE });

/** The Doctrine short name of an attribute or annotation, or undefined when it is not one of Doctrine's. */
function doctrineName(written: string, context: PhpEvalContext): string | undefined {
  const resolved = resolveClassName(written, context) ?? written;
  if (resolved.startsWith(DOCTRINE_MAPPING_NAMESPACE)) return resolved.slice(DOCTRINE_MAPPING_NAMESPACE.length);
  // `ORM\Column` with the conventional alias, where the import is missing or unusual.
  if (/^ORM\\\w+$/.test(written)) return written.slice(4);
  return undefined;
}

/** An attribute argument in the annotation value shape. */
function convertArgument(arg: PhpArgument, context: PhpEvalContext): AnnotationArgument {
  const value = convertValue(arg.value, context);
  return arg.name === undefined ? { value } : { key: arg.name, value };
}

function convertValue(node: SyntaxNode, context: PhpEvalContext): AnnotationValue {
  if (node.type === 'object_creation_expression') {
    const created = namedChildren(node).find((child) => child.type === 'name' || child.type === 'qualified_name');
    const name = created === undefined ? undefined : doctrineName(created.text, context);
    if (name !== undefined) {
      const args = argumentsOfNew(node).map((arg) => convertArgument(arg, context));
      const annotation: Annotation = { name, args, lineOffset: 0 };
      return { kind: 'annotation', annotation };
    }
  }
  if (node.type === 'array_creation_expression') {
    const items: AnnotationArgument[] = [];
    for (const element of namedChildren(node).filter((child) => child.type === 'array_element_initializer')) {
      const parts = namedChildren(element).filter((child) => child.type !== 'comment');
      if (parts.length === 2) {
        const key = evaluate(parts[0], context);
        const keyText = key.kind === 'string' || key.kind === 'number' ? key.value : (parts[0] as SyntaxNode).text;
        items.push({ key: keyText, value: convertValue(parts[1] as SyntaxNode, context) });
      } else if (parts.length === 1) {
        items.push({ value: convertValue(parts[0] as SyntaxNode, context) });
      }
    }
    return { kind: 'list', items };
  }
  const value = evaluate(node, context);
  switch (value.kind) {
    case 'string':
    case 'number':
      return { kind: value.kind, value: value.value };
    case 'bool':
      return { kind: 'bool', value: value.value };
    case 'null':
      return { kind: 'constant', value: 'null' };
    case 'class':
      // Already resolved: the leading backslash keeps it from being resolved again.
      return { kind: 'constant', value: `\\${value.name}::class` };
    default:
      // `Types::STRING` and other constants are kept as written; doctrine.ts knows Doctrine's.
      return { kind: 'constant', value: node.text };
  }
}

function argumentsOfNew(node: SyntaxNode): readonly PhpArgument[] {
  const list = namedChildren(node).find((child) => child.type === 'arguments');
  if (list === undefined) return [];
  const result: PhpArgument[] = [];
  for (const argument of namedChildren(list).filter((child) => child.type === 'argument')) {
    const nameNode = field(argument, 'name');
    const value = namedChildren(argument).find((child) => child.id !== nameNode?.id && child.type !== 'comment');
    if (value === undefined) continue;
    result.push({ ...(nameNode === undefined ? {} : { name: nameNode.text }), value, spread: false });
  }
  return result;
}
