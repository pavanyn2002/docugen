import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { children, descendants, field, lineOf, namedChildren, syntaxErrors, withTreeSync } from '../../parse/tree-sitter.js';

/**
 * Java and Kotlin declarations as the shape reader needs them: classes,
 * records and data classes with every property candidate (fields, record
 * components, Kotlin constructor `val` / `var` parameters, body properties)
 * and their annotations.
 *
 * The endpoint reader's model (`endpoints/jvm/model.ts`) keeps declarations
 * without field annotations or constructor properties, and parses only files
 * that can declare routes, so DTO files are read here, on demand, from their
 * own syntax tree. Plain data only: no node survives the parse.
 */

export interface DtoAnnotationArg {
  /** Named argument (`value = ...`, `required = true`); absent for a positional one. */
  readonly name?: string;
  /** Source text, whitespace collapsed. */
  readonly text: string;
  /** The string literals inside the value, in order. */
  readonly strings: readonly string[];
}

export interface DtoAnnotation {
  /** Simple name: `JsonProperty` for `@com.fasterxml.jackson.annotation.JsonProperty`. */
  readonly name: string;
  /** Kotlin use-site target without the colon: `field`, `get`, `param`. */
  readonly target?: string;
  readonly args: readonly DtoAnnotationArg[];
}

export interface DtoMember {
  readonly name: string;
  /** Declared type as written, whitespace collapsed. Absent when Kotlin infers it. */
  readonly type?: string;
  readonly annotations: readonly DtoAnnotation[];
  /** Keywords: `private`, `static`, `transient`, `lateinit`, ... */
  readonly modifiers: readonly string[];
  /** A Kotlin default value or initializer. */
  readonly hasDefault: boolean;
  /** A Kotlin property with a custom getter and no backing value, or a Java getter without a field. */
  readonly computed: boolean;
  /** Where the property is declared. */
  readonly origin: 'field' | 'component' | 'constructor' | 'property' | 'getter';
}

export type DtoKind = 'class' | 'interface' | 'enum' | 'record' | 'object' | 'annotation';

export interface DtoType {
  readonly name: string;
  /** `Outer.Inner` for a nested type. */
  readonly nestedName: string;
  readonly kind: DtoKind;
  readonly line: number;
  readonly annotations: readonly DtoAnnotation[];
  readonly modifiers: readonly string[];
  /** The superclass as written (`Base<String>`): Java `extends`, a Kotlin supertype with a constructor call. */
  readonly superclass?: string;
  /** Kotlin supertypes without a constructor call: interfaces, or a class whose constructor is called elsewhere. */
  readonly otherSupertypes: readonly string[];
  readonly members: readonly DtoMember[];
}

export interface DtoImport {
  readonly path: string;
  readonly wildcard: boolean;
  readonly alias?: string;
}

export interface DtoFile {
  readonly file: string;
  readonly language: 'java' | 'kotlin';
  readonly packageName?: string;
  readonly imports: readonly DtoImport[];
  readonly types: readonly DtoType[];
  /** True when the tree has an error region: a declaration in it may be partly read. */
  readonly syntaxError: boolean;
}

const JAVA_KINDS: ReadonlyMap<string, DtoKind> = new Map([
  ['class_declaration', 'class'],
  ['interface_declaration', 'interface'],
  ['enum_declaration', 'enum'],
  ['record_declaration', 'record'],
  ['annotation_type_declaration', 'annotation'],
]);

const compact = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * A type as written, without type-use annotations: `List<@Pattern(...) String>`
 * is `List<String>`. Annotations say how a value is validated, not what it is.
 */
function typeText(node: SyntaxNode): string {
  const cuts = descendants(node, ['annotation', 'marker_annotation']).map((item) => [item.startIndex - node.startIndex, item.endIndex - node.startIndex] as const);
  if (cuts.length === 0) return compact(node.text);
  let text = '';
  let at = 0;
  for (const [start, end] of cuts.sort((a, b) => a[0] - b[0])) {
    if (start < at) continue;
    text += node.text.slice(at, start);
    at = end;
  }
  return compact(text + node.text.slice(at)).replace(/<\s+/g, '<').replace(/\s+>/g, '>').replace(/\s+,/g, ',');
}

/** Requires the `java` / `kotlin` grammar to be loaded. */
export function readDtoFile(file: string, contents: string): DtoFile {
  const kotlin = file.endsWith('.kt') || file.endsWith('.kts');
  return withTreeSync(kotlin ? 'kotlin' : 'java', contents, (root) => {
    const read = kotlin ? readKotlinFile(root) : readJavaFile(root);
    return { file, language: kotlin ? 'kotlin' : 'java', ...read, syntaxError: syntaxErrors(root, 1).length > 0 } as DtoFile;
  });
}

// ── shared ──────────────────────────────────────────────────────────────────

function keywords(modifiers: SyntaxNode | undefined): string[] {
  if (modifiers === undefined) return [];
  const words: string[] = [];
  for (const child of children(modifiers)) {
    if (child.type.endsWith('annotation')) continue;
    if (!child.isNamed) words.push(child.type);
    else if (child.childCount === 0) words.push(child.text);
    else for (const inner of children(child)) words.push(inner.text);
  }
  return words;
}

function stringsIn(node: SyntaxNode): string[] {
  return descendants(node, ['string_fragment', 'string_content']).map((item) => item.text);
}

// ── Java ────────────────────────────────────────────────────────────────────

function readJavaFile(root: SyntaxNode): Omit<DtoFile, 'file' | 'language' | 'syntaxError'> {
  let packageName: string | undefined;
  const imports: DtoImport[] = [];
  const types: DtoType[] = [];
  for (const node of namedChildren(root)) {
    if (node.type === 'package_declaration') {
      packageName = namedChildren(node).find((child) => child.type === 'scoped_identifier' || child.type === 'identifier')?.text;
    } else if (node.type === 'import_declaration') {
      if (children(node).some((child) => child.type === 'static')) continue;
      const name = namedChildren(node).find((child) => child.type === 'scoped_identifier' || child.type === 'identifier');
      if (name !== undefined) imports.push({ path: name.text, wildcard: namedChildren(node).some((child) => child.type === 'asterisk') });
    } else if (JAVA_KINDS.has(node.type)) {
      readJavaType(node, [], types);
    }
  }
  return { ...(packageName === undefined ? {} : { packageName }), imports, types };
}

function javaAnnotations(modifiers: SyntaxNode | undefined): DtoAnnotation[] {
  if (modifiers === undefined) return [];
  return namedChildren(modifiers)
    .filter((child) => child.type === 'annotation' || child.type === 'marker_annotation')
    .map((node) => {
      const written = field(node, 'name')?.text ?? '';
      const list = field(node, 'arguments');
      const args: DtoAnnotationArg[] = [];
      for (const child of list === undefined ? [] : namedChildren(list)) {
        if (child.type === 'line_comment' || child.type === 'block_comment') continue;
        if (child.type === 'element_value_pair') {
          const value = field(child, 'value');
          if (value === undefined) continue;
          const key = field(child, 'key')?.text;
          args.push({ ...(key === undefined ? {} : { name: key }), text: compact(value.text), strings: stringsIn(value) });
        } else {
          args.push({ text: compact(child.text), strings: stringsIn(child) });
        }
      }
      return { name: written.split('.').pop() ?? written, args };
    });
}

function readJavaType(node: SyntaxNode, outer: readonly string[], out: DtoType[]): void {
  const name = field(node, 'name')?.text;
  if (name === undefined) return;
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers');
  const superNode = field(node, 'superclass');
  const superclass = superNode === undefined ? undefined : namedChildren(superNode)[0];
  const members: DtoMember[] = [];
  const getters: DtoMember[] = [];
  const nested: SyntaxNode[] = [];
  // Record components come first: they are the record's properties, in order.
  const components = node.type === 'record_declaration' ? field(node, 'parameters') : undefined;
  for (const parameter of components === undefined ? [] : namedChildren(components)) {
    if (parameter.type !== 'formal_parameter') continue;
    const paramModifiers = namedChildren(parameter).find((child) => child.type === 'modifiers');
    const type = field(parameter, 'type');
    members.push({
      name: field(parameter, 'name')?.text ?? '',
      ...(type === undefined ? {} : { type: typeText(type) }),
      annotations: javaAnnotations(paramModifiers),
      modifiers: keywords(paramModifiers),
      hasDefault: false,
      computed: false,
      origin: 'component',
    });
  }
  const body = field(node, 'body');
  for (const member of body === undefined ? [] : namedChildren(body)) {
    if (member.type === 'field_declaration') {
      const memberModifiers = namedChildren(member).find((child) => child.type === 'modifiers');
      const type = field(member, 'type');
      for (const declarator of namedChildren(member).filter((child) => child.type === 'variable_declarator')) {
        const dimensions = namedChildren(declarator).some((child) => child.type === 'dimensions') ? '[]' : '';
        members.push({
          name: field(declarator, 'name')?.text ?? '',
          ...(type === undefined ? {} : { type: typeText(type) + dimensions }),
          annotations: javaAnnotations(memberModifiers),
          modifiers: keywords(memberModifiers),
          hasDefault: field(declarator, 'value') !== undefined,
          computed: false,
          origin: 'field',
        });
      }
    } else if (member.type === 'method_declaration') {
      const getter = javaGetter(member);
      if (getter !== undefined) getters.push(getter);
    } else if (JAVA_KINDS.has(member.type)) {
      nested.push(member);
    }
  }
  // A getter adds a property only when no field of that name exists (Lombok and hand-written accessors of fields add nothing).
  for (const getter of getters) if (!members.some((member) => member.name === getter.name)) members.push(getter);
  const path = [...outer, name];
  out.push({
    name,
    nestedName: path.join('.'),
    kind: JAVA_KINDS.get(node.type) as DtoKind,
    line: lineOf(field(node, 'name') ?? node),
    annotations: javaAnnotations(modifiers),
    modifiers: keywords(modifiers),
    ...(superclass === undefined ? {} : { superclass: compact(superclass.text) }),
    otherSupertypes: [],
    members,
  });
  for (const inner of nested) readJavaType(inner, path, out);
}

/**
 * A public instance `getX()` / `isX()` (boolean) with no parameters, as the
 * property Jackson derives from it: the leading capitals lowercased
 * (`getURL` → `url`), as Jackson's default naming does.
 */
function javaGetter(node: SyntaxNode): DtoMember | undefined {
  const name = field(node, 'name')?.text ?? '';
  const match = /^(get|is)([A-Z][\w$]*)$/.exec(name);
  if (match === null) return undefined;
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers');
  const words = keywords(modifiers);
  if (!words.includes('public') || words.includes('static') || words.includes('abstract')) return undefined;
  const parameters = field(node, 'parameters');
  if (parameters !== undefined && namedChildren(parameters).some((child) => child.type === 'formal_parameter' || child.type === 'spread_parameter')) return undefined;
  const type = field(node, 'type');
  if (type === undefined || type.type === 'void_type') return undefined;
  if (match[1] === 'is' && type.text !== 'boolean') return undefined;
  if (name === 'getClass') return undefined;
  const bare = match[2] as string;
  const leading = /^[A-Z]+/.exec(bare)?.[0] ?? '';
  // Jackson's default (legacy) mangling lowercases the whole leading run of capitals: `getURLValue` → `urlvalue`.
  const property = leading.toLowerCase() + bare.slice(leading.length);
  return { name: property, type: typeText(type), annotations: javaAnnotations(modifiers), modifiers: words, hasDefault: false, computed: true, origin: 'getter' };
}

// ── Kotlin ──────────────────────────────────────────────────────────────────

function readKotlinFile(root: SyntaxNode): Omit<DtoFile, 'file' | 'language' | 'syntaxError'> {
  let packageName: string | undefined;
  const imports: DtoImport[] = [];
  const types: DtoType[] = [];
  const visit = (node: SyntaxNode): void => {
    for (const child of namedChildren(node)) {
      if (child.type === 'package_header') {
        packageName = namedChildren(child).find((item) => item.type === 'qualified_identifier' || item.type === 'identifier')?.text;
      } else if (child.type === 'import' || child.type === 'import_header') {
        const name = namedChildren(child).find((item) => item.type === 'qualified_identifier' || item.type === 'identifier');
        if (name === undefined) continue;
        const alias = namedChildren(child).find((item) => item.type === 'import_alias');
        const aliasName = alias === undefined ? undefined : namedChildren(alias).find((item) => item.type === 'identifier' || item.type === 'type_identifier')?.text;
        imports.push({ path: name.text, wildcard: /\.\*\s*$/.test(child.text), ...(aliasName === undefined ? {} : { alias: aliasName }) });
      } else if (child.type === 'import_list') {
        visit(child);
      } else if (child.type === 'class_declaration' || child.type === 'object_declaration') {
        readKotlinType(child, [], types);
      }
    }
  };
  visit(root);
  return { ...(packageName === undefined ? {} : { packageName }), imports, types };
}

function kotlinAnnotations(modifiers: SyntaxNode | undefined): DtoAnnotation[] {
  if (modifiers === undefined) return [];
  return namedChildren(modifiers)
    .filter((child) => child.type === 'annotation')
    .flatMap((node) => {
      const target = namedChildren(node).find((child) => child.type === 'use_site_target')?.text.replace(/:\s*$/, '');
      const invocation = namedChildren(node).find((child) => child.type === 'constructor_invocation');
      const typeNode = invocation === undefined ? namedChildren(node).find((child) => child.type === 'user_type') : namedChildren(invocation).find((child) => child.type === 'user_type');
      if (typeNode === undefined) return [];
      const written = typeNode.text.replace(/<[\s\S]*$/, '');
      const args: DtoAnnotationArg[] = [];
      const list = invocation === undefined ? undefined : namedChildren(invocation).find((child) => child.type === 'value_arguments');
      for (const argument of list === undefined ? [] : namedChildren(list)) {
        if (argument.type !== 'value_argument') continue;
        const parts = namedChildren(argument);
        const named = parts.length >= 2 && parts[0]?.type === 'identifier' && children(argument).some((child) => child.type === '=');
        const value = named ? parts[parts.length - 1] : parts[0];
        if (value === undefined) continue;
        args.push({ ...(named ? { name: parts[0]?.text as string } : {}), text: compact(value.text), strings: stringsIn(value) });
      }
      return [{ name: written.split('.').pop() ?? written, ...(target === undefined ? {} : { target }), args }];
    });
}

function kotlinKind(node: SyntaxNode, words: readonly string[]): DtoKind {
  if (node.type === 'object_declaration') return 'object';
  if (children(node).some((child) => child.type === 'interface')) return 'interface';
  if (words.includes('enum')) return 'enum';
  if (words.includes('annotation')) return 'annotation';
  return 'class';
}

function readKotlinType(node: SyntaxNode, outer: readonly string[], out: DtoType[]): void {
  const nameNode = field(node, 'name') ?? namedChildren(node).find((child) => child.type === 'identifier' || child.type === 'type_identifier');
  const name = nameNode?.text;
  if (name === undefined) return;
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers');
  const words = keywords(modifiers);
  const members: DtoMember[] = [];
  const nested: SyntaxNode[] = [];
  const constructor = namedChildren(node).find((child) => child.type === 'primary_constructor');
  const parameters = constructor === undefined ? undefined : namedChildren(constructor).find((child) => child.type === 'class_parameters');
  for (const parameter of parameters === undefined ? [] : namedChildren(parameters)) {
    if (parameter.type !== 'class_parameter') continue;
    // A constructor parameter without `val` / `var` is not a property.
    if (!children(parameter).some((child) => child.type === 'val' || child.type === 'var')) continue;
    const paramModifiers = namedChildren(parameter).find((child) => child.type === 'modifiers');
    const parts = namedChildren(parameter).filter((child) => child.type !== 'modifiers');
    const type = parts.find((child) => child.type === 'user_type' || child.type === 'nullable_type' || child.type === 'function_type' || child.type === 'parenthesized_type');
    members.push({
      name: parts.find((child) => child.type === 'identifier' || child.type === 'simple_identifier')?.text ?? '',
      ...(type === undefined ? {} : { type: typeText(type) }),
      annotations: kotlinAnnotations(paramModifiers),
      modifiers: keywords(paramModifiers),
      hasDefault: children(parameter).some((child) => child.type === '='),
      computed: false,
      origin: 'constructor',
    });
  }
  let superclass: string | undefined;
  const otherSupertypes: string[] = [];
  const delegation = namedChildren(node).find((child) => child.type === 'delegation_specifiers');
  for (const specifier of delegation === undefined ? [] : namedChildren(delegation)) {
    const invocation = namedChildren(specifier).find((child) => child.type === 'constructor_invocation');
    if (invocation !== undefined) {
      const type = namedChildren(invocation).find((child) => child.type === 'user_type');
      if (type !== undefined && superclass === undefined) superclass = compact(type.text);
      continue;
    }
    const type = namedChildren(specifier).find((child) => child.type === 'user_type');
    if (type !== undefined) otherSupertypes.push(compact(type.text));
  }
  const body = namedChildren(node).find((child) => child.type === 'class_body' || child.type === 'enum_class_body');
  for (const member of body === undefined ? [] : namedChildren(body)) {
    if (member.type === 'property_declaration') {
      const memberModifiers = namedChildren(member).find((child) => child.type === 'modifiers');
      const declaration = namedChildren(member).find((child) => child.type === 'variable_declaration');
      if (declaration === undefined) continue;
      const type = namedChildren(declaration).find((child) => child.type !== 'identifier' && child.type !== 'simple_identifier');
      const getter = namedChildren(member).some((child) => child.type === 'getter');
      const initialized = children(member).some((child) => child.type === '=') || children(member).some((child) => child.type === 'property_delegate');
      members.push({
        name: namedChildren(declaration).find((child) => child.type === 'identifier' || child.type === 'simple_identifier')?.text ?? '',
        ...(type === undefined ? {} : { type: typeText(type) }),
        annotations: kotlinAnnotations(memberModifiers),
        modifiers: keywords(memberModifiers),
        hasDefault: initialized,
        computed: getter && !initialized,
        origin: 'property',
      });
    } else if (member.type === 'class_declaration' || member.type === 'object_declaration') {
      nested.push(member);
    } else if (member.type === 'companion_object') {
      // Companion members are static: never properties of an instance.
    }
  }
  const path = [...outer, name];
  out.push({
    name,
    nestedName: path.join('.'),
    kind: kotlinKind(node, words),
    line: lineOf(nameNode ?? node),
    annotations: kotlinAnnotations(modifiers),
    modifiers: words,
    ...(superclass === undefined ? {} : { superclass }),
    otherSupertypes,
    members,
  });
  for (const inner of nested) readKotlinType(inner, path, out);
}
