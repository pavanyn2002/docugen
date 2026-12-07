import type { Gap, GapSource } from '../types/core.js';
import type { SyntaxNode } from '../parse/tree-sitter.js';
import { children, descendants, field, lineOf, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../parse/tree-sitter.js';

/**
 * Java and Kotlin declarations read from tree-sitter syntax trees, for the
 * schema (JPA) and jobs (Spring, Quartz) readers.
 *
 * Both languages are reduced to one small model: classes with their
 * annotations, supertypes, fields (Kotlin: properties, including those
 * declared in the primary constructor) and methods, plus the string constants
 * a file declares. Annotation arguments keep their structure (arrays, nested
 * annotations, class literals) and their source text, so a reader decides
 * itself what it can prove; nothing here guesses a value.
 *
 * The model is plain data: it is built inside `withTreeSync` and no syntax
 * node outlives the tree.
 */

export type JvmLanguage = 'java' | 'kotlin';

/** A string expression term: a literal piece, or a reference to a constant (`NAME`, `Tables.USERS`). */
export type JvmTerm = { readonly literal: string } | { readonly ref: string };

export type JvmValue =
  /**
   * Any expression. `terms` is set when it is a `+` concatenation of string
   * literals and (possibly qualified) names, the only expressions a name can
   * be resolved from; a lone `InheritanceType.JOINED` is one `ref` term.
   */
  | { readonly kind: 'expr'; readonly text: string; readonly terms?: readonly JvmTerm[] }
  | { readonly kind: 'array'; readonly text: string; readonly items: readonly JvmValue[] }
  | { readonly kind: 'annotation'; readonly text: string; readonly annotation: JvmAnnotation }
  /** `Pet.class`, `Pet::class`, `Pet::class.java`. */
  | { readonly kind: 'class'; readonly text: string; readonly name: string };

export interface JvmAnnotation {
  /** Simple name: `jakarta.persistence.Entity` is `Entity`. */
  readonly name: string;
  readonly line: number;
  /** Kotlin use-site target (`field`, `get`, `param`), when written. */
  readonly target?: string;
  /** Named arguments; a single positional argument is stored as `value`. */
  readonly args: ReadonlyMap<string, JvmValue>;
  /** Positional arguments in order (Kotlin `@Schedules(Scheduled(...), Scheduled(...))`). */
  readonly positional: readonly JvmValue[];
}

export interface JvmField {
  readonly name: string;
  /** The type as written, whitespace normalised; Kotlin's `?` kept. */
  readonly type: string;
  readonly line: number;
  readonly annotations: readonly JvmAnnotation[];
  /** Modifier keywords: `static`, `final`, `transient`, `const`, `lateinit`, ... */
  readonly modifiers: readonly string[];
  /** A Kotlin property declared as a primary-constructor parameter (`val` / `var`). */
  readonly fromConstructor?: boolean;
}

export interface JvmMethod {
  readonly name: string;
  readonly line: number;
  readonly annotations: readonly JvmAnnotation[];
}

export interface JvmClass {
  readonly name: string;
  readonly line: number;
  readonly kind: 'class' | 'interface' | 'enum' | 'record' | 'object' | 'annotation';
  readonly annotations: readonly JvmAnnotation[];
  /** Java `extends`, or Kotlin's supertype written with a constructor call. Simple name, no type arguments. */
  readonly superclass?: string;
  /** Java `implements` / interface `extends`, Kotlin supertypes without a constructor call. Simple names. */
  readonly interfaces: readonly string[];
  readonly fields: readonly JvmField[];
  readonly methods: readonly JvmMethod[];
  /** The enclosing class for a nested one. */
  readonly outer?: string;
  /** Declared `abstract` (a Java or Kotlin abstract class, not an interface). */
  readonly isAbstract?: boolean;
}

export interface JvmFile {
  readonly file: string;
  readonly language: JvmLanguage;
  /** Imported names as written (`jakarta.persistence.Entity`, `jakarta.persistence.*`). */
  readonly imports: readonly string[];
  /** Every class, nested ones included, in document order. */
  readonly classes: readonly JvmClass[];
  /**
   * String constants: a Java `static final String` (or interface constant)
   * and a Kotlin `const val`, initialised with one string literal. Keyed by
   * bare name and by `Class.NAME`; a name declared twice with different values
   * is dropped as ambiguous.
   */
  readonly constants: ReadonlyMap<string, string>;
  /** Set when the file does not parse completely. */
  readonly syntaxGap?: Gap;
}

export function jvmLanguageOf(file: string): JvmLanguage {
  return file.endsWith('.kt') || file.endsWith('.kts') ? 'kotlin' : 'java';
}

/** Load both grammars, so {@link readJvmFile} can run synchronously. */
export async function loadJvmGrammars(): Promise<void> {
  await loadGrammar('java');
  await loadGrammar('kotlin');
}

/**
 * Read one Java or Kotlin file. `extra` runs on the same tree for anything a
 * reader needs beyond the model (Quartz builder chains); it must return plain data.
 */
export function readJvmFile<T = undefined>(
  file: string,
  text: string,
  gap: { readonly extractor: GapSource; readonly what: string },
  extra?: (root: SyntaxNode, language: JvmLanguage) => T,
): JvmFile & { readonly extra: T } {
  const language = jvmLanguageOf(file);
  return withTreeSync(language, text, (root) => {
    const classes: JvmClass[] = [];
    const constants = new Map<string, string>();
    const conflicting = new Set<string>();
    const record = (name: string, value: string): void => {
      if (constants.has(name) && constants.get(name) !== value) conflicting.add(name);
      constants.set(name, value);
    };
    const reader = language === 'java' ? readJavaClasses : readKotlinClasses;
    reader(root, undefined, classes, record);
    for (const name of conflicting) constants.delete(name);
    const syntaxGap = syntaxErrorGap(gap.extractor, file, root, gap.what) ??
      (language === 'kotlin' ? kotlinMisparseGap(gap.extractor, file, root, gap.what) : undefined);
    return {
      file,
      language,
      imports: importsOf(root),
      classes,
      constants,
      ...(syntaxGap === undefined ? {} : { syntaxGap }),
      extra: (extra === undefined ? undefined : extra(root, language)) as T,
    };
  });
}

/**
 * tree-sitter's Kotlin grammar sometimes reads a declaration as an expression
 * without reporting an error: an annotated class whose body starts with a
 * one-line `companion object { ... }` followed by an annotated property comes
 * out as `annotated_expression` / `infix_expression` with `class` as an
 * identifier. A keyword parsed as an identifier means exactly that, so it is
 * reported like a syntax error rather than silently yielding no class.
 */
function kotlinMisparseGap(extractor: GapSource, file: string, root: SyntaxNode, what: string): Gap | undefined {
  const misread = descendants(root, ['identifier', 'simple_identifier']).find(
    (node) => (node.text === 'class' || node.text === 'interface') && node.parent?.type === 'infix_expression',
  );
  if (misread === undefined) return undefined;
  const line = lineOf(misread);
  return {
    extractor,
    kind: 'source-syntax-error',
    message:
      `${file} is not read completely: the Kotlin parser read the declaration at line ${line} as an expression. ` +
      `${what} declared there cannot be read and may be missing.`,
    source: { file, line },
  };
}

function importsOf(root: SyntaxNode): readonly string[] {
  const imports: string[] = [];
  for (const node of namedChildren(root)) {
    if (node.type !== 'import_declaration' && node.type !== 'import' && node.type !== 'import_list') continue;
    const items = node.type === 'import_list' ? namedChildren(node) : [node];
    for (const item of items) {
      const written = item.text.replace(/^import\s+(?:static\s+)?/, '').replace(/[;\s]+$/, '').replace(/\s+as\s+\w+$/, '');
      imports.push(written.replace(/\s+/g, ''));
    }
  }
  return imports;
}

// ── shared value reading ─────────────────────────────────────────────────────

export function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Last segment of a dotted name, without type arguments: `a.b.Foo<X>` is `Foo`. */
export function simpleName(text: string): string {
  const bare = text.replace(/<[\s\S]*$/, '').replace(/\?$/, '').trim();
  return bare.split('.').pop() ?? bare;
}

function decodeEscapes(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, escape: string) => {
    if (escape.startsWith('u') && escape.length === 5) return String.fromCharCode(parseInt(escape.slice(1), 16));
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '0': '\0' };
    return simple[escape] ?? escape;
  });
}

/**
 * The value of a string literal, or undefined. A Kotlin template with an
 * interpolation (`"$id"`, `"${x}"`) has no static value; `"\${x}"` is the
 * literal text `${x}` (a Spring placeholder).
 */
export function stringValue(node: SyntaxNode, language: JvmLanguage): string | undefined {
  if (node.type !== 'string_literal' && node.type !== 'text_block' && node.type !== 'multiline_string_literal') return undefined;
  const raw = node.text;
  if (language === 'kotlin') {
    const isRaw = raw.startsWith('"""');
    const body = isRaw ? raw.slice(3, -3) : raw.slice(1, -1);
    // An unescaped `$` before a name or `{` interpolates.
    if (/(^|[^\\])\$(?:\{|[A-Za-z_])/.test(isRaw ? body.replace(/\$\{'\$'\}/g, '') : body)) return undefined;
    return isRaw ? body : decodeEscapes(body);
  }
  if (raw.startsWith('"""')) return raw.slice(3, -3).replace(/^[ \t]*\r?\n/, '');
  return decodeEscapes(raw.slice(1, -1));
}

function concatTerms(node: SyntaxNode, language: JvmLanguage): readonly JvmTerm[] | undefined {
  const literal = stringValue(node, language);
  if (literal !== undefined) return [{ literal }];
  if (node.type === 'parenthesized_expression') {
    const inner = namedChildren(node)[0];
    return inner === undefined ? undefined : concatTerms(inner, language);
  }
  if (node.type === 'binary_expression' || node.type === 'additive_expression') {
    const operator = children(node).find((child) => !child.isNamed && child.type.trim() !== '');
    if (operator?.type !== '+') return undefined;
    const [left, right] = namedChildren(node);
    if (left === undefined || right === undefined) return undefined;
    const a = concatTerms(left, language);
    const b = concatTerms(right, language);
    return a === undefined || b === undefined ? undefined : [...a, ...b];
  }
  if (/^(?:identifier|simple_identifier|field_access|navigation_expression|scoped_identifier)$/.test(node.type)) {
    const text = node.text.replace(/\s+/g, '');
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(text)) return [{ ref: text }];
  }
  return undefined;
}

const CLASS_LITERAL = /^([\w.]+?)(?:\.class|::class(?:\.java)?)$/;

function valueOf(node: SyntaxNode, language: JvmLanguage): JvmValue {
  const text = compact(node.text);
  if (node.type === 'element_value_array_initializer' || node.type === 'collection_literal' || node.type === 'array_initializer') {
    return { kind: 'array', text, items: namedChildren(node).map((item) => valueOf(item, language)) };
  }
  if (node.type === 'annotation' || node.type === 'marker_annotation') {
    return { kind: 'annotation', text, annotation: readAnnotation(node, language) };
  }
  // Kotlin writes a nested annotation as a call (`Index(name = "x")`) and an
  // array as `arrayOf(...)` / `[...]`.
  if (language === 'kotlin' && node.type === 'call_expression') {
    const callee = namedChildren(node)[0];
    const args = namedChildren(node).find((child) => child.type === 'value_arguments');
    if (callee !== undefined && args !== undefined) {
      const calleeName = callee.text.replace(/\s+/g, '');
      const values = namedChildren(args).map((arg) => argumentValue(arg, language));
      if (/^(?:arrayOf|listOf|setOf)$/.test(calleeName)) return { kind: 'array', text, items: values.map((value) => value.value) };
      if (/^[A-Z][\w.]*$/.test(calleeName)) {
        return { kind: 'annotation', text, annotation: annotationFromArguments(simpleName(calleeName), lineOf(node), undefined, values) };
      }
    }
  }
  const classMatch = CLASS_LITERAL.exec(text.replace(/\s+/g, ''));
  if (node.type === 'class_literal' || classMatch !== null) {
    const name = classMatch?.[1] ?? text.replace(/\.class$/, '');
    return { kind: 'class', text, name: simpleName(name) };
  }
  const terms = concatTerms(node, language);
  return { kind: 'expr', text, ...(terms === undefined ? {} : { terms }) };
}

function argumentValue(node: SyntaxNode, language: JvmLanguage): { readonly key?: string; readonly value: JvmValue } {
  // Kotlin `value_argument`: [identifier '='] expression; a spread `*arrayOf(...)` keeps its expression.
  const parts = namedChildren(node);
  const hasKey = children(node).some((child) => child.type === '=');
  if (hasKey && parts.length >= 2) {
    const key = parts[0] as SyntaxNode;
    return { key: key.text, value: valueOf(parts[parts.length - 1] as SyntaxNode, language) };
  }
  const expression = parts[parts.length - 1];
  return { value: expression === undefined ? { kind: 'expr', text: '' } : valueOf(expression, language) };
}

function annotationFromArguments(
  name: string,
  line: number,
  target: string | undefined,
  values: readonly { readonly key?: string; readonly value: JvmValue }[],
): JvmAnnotation {
  const args = new Map<string, JvmValue>();
  const positional: JvmValue[] = [];
  for (const entry of values) {
    if (entry.key === undefined) positional.push(entry.value);
    else args.set(entry.key, entry.value);
  }
  // Java's single positional argument is `value`; Kotlin allows several
  // (a vararg `value`), which become one array.
  if (positional.length === 1 && !args.has('value')) args.set('value', positional[0] as JvmValue);
  else if (positional.length > 1 && !args.has('value')) {
    args.set('value', { kind: 'array', text: positional.map((value) => value.text).join(', '), items: positional });
  }
  return { name, line, ...(target === undefined ? {} : { target }), args, positional };
}

function readAnnotation(node: SyntaxNode, language: JvmLanguage): JvmAnnotation {
  if (language === 'java') {
    const name = simpleName(field(node, 'name')?.text ?? '');
    const list = field(node, 'arguments');
    const values = list === undefined
      ? []
      : namedChildren(list).map((arg) =>
          arg.type === 'element_value_pair'
            ? { key: field(arg, 'key')?.text ?? '', value: valueOf(field(arg, 'value') as SyntaxNode, language) }
            : { value: valueOf(arg, language) },
        );
    return annotationFromArguments(name, lineOf(node), undefined, values);
  }
  // Kotlin: annotation -> [use_site_target] (user_type | constructor_invocation)
  const target = namedChildren(node).find((child) => child.type === 'use_site_target')?.text.replace(/:\s*$/, '');
  const invocation = namedChildren(node).find((child) => child.type === 'constructor_invocation');
  if (invocation !== undefined) {
    const type = namedChildren(invocation).find((child) => child.type === 'user_type');
    const args = namedChildren(invocation).find((child) => child.type === 'value_arguments');
    const values = args === undefined ? [] : namedChildren(args).map((arg) => argumentValue(arg, language));
    return annotationFromArguments(simpleName(type?.text ?? ''), lineOf(node), target, values);
  }
  const type = namedChildren(node).find((child) => child.type === 'user_type');
  return annotationFromArguments(simpleName(type?.text ?? node.text.replace(/^@/, '')), lineOf(node), target, []);
}

/** Annotations and modifier keywords of a declaration's `modifiers` node. */
function readModifiers(node: SyntaxNode | undefined, language: JvmLanguage): { annotations: JvmAnnotation[]; keywords: string[] } {
  const annotations: JvmAnnotation[] = [];
  const keywords: string[] = [];
  if (node === undefined) return { annotations, keywords };
  for (const child of children(node)) {
    if (child.type === 'annotation' || child.type === 'marker_annotation') annotations.push(readAnnotation(child, language));
    else if (child.isNamed && language === 'kotlin') keywords.push(child.text.trim());
    else if (!child.isNamed) keywords.push(child.type);
  }
  return { annotations, keywords };
}

/** The literal value of a string-literal value, or undefined. */
export function literalOf(value: JvmValue | undefined): string | undefined {
  if (value?.kind !== 'expr' || value.terms === undefined) return undefined;
  let out = '';
  for (const term of value.terms) {
    if (!('literal' in term)) return undefined;
    out += term.literal;
  }
  return out;
}

/**
 * Evaluate a name: literals, known constants, and `+` concatenations of them.
 * `com.example.Tables.USERS` and `Tables.USERS` name the same constant.
 */
export function evaluateName(value: JvmValue | undefined, constants: ReadonlyMap<string, string>): string | undefined {
  if (value?.kind !== 'expr' || value.terms === undefined) return undefined;
  let out = '';
  for (const term of value.terms) {
    if ('literal' in term) {
      out += term.literal;
      continue;
    }
    const segments = term.ref.split('.');
    const key = segments.length === 1 ? term.ref : segments.slice(-2).join('.');
    const resolved = constants.get(key);
    if (resolved === undefined) return undefined;
    out += resolved;
  }
  return out;
}

/** An array's items, or the value itself. */
export function elementsOf(value: JvmValue | undefined): readonly JvmValue[] {
  if (value === undefined) return [];
  return value.kind === 'array' ? value.items : [value];
}

/** Nested annotations named `name` inside a value (an array of them, or one). */
export function nestedAnnotations(value: JvmValue | undefined, name: string): readonly JvmAnnotation[] {
  return elementsOf(value).flatMap((item) => (item.kind === 'annotation' && item.annotation.name === name ? [item.annotation] : []));
}

/** `true` / `false` written as a literal, else undefined. */
export function booleanOf(value: JvmValue | undefined): boolean | undefined {
  if (value?.kind !== 'expr') return undefined;
  return value.text === 'true' ? true : value.text === 'false' ? false : undefined;
}

// ── Java ─────────────────────────────────────────────────────────────────────

const JAVA_TYPES: Readonly<Record<string, JvmClass['kind']>> = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  enum_declaration: 'enum',
  record_declaration: 'record',
  annotation_type_declaration: 'annotation',
};

function normaliseType(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/\s*([<>,])\s*/g, (_, mark: string) => (mark === ',' ? ', ' : mark)).trim();
}

function readJavaClasses(
  scope: SyntaxNode,
  outer: string | undefined,
  out: JvmClass[],
  record: (name: string, value: string) => void,
): void {
  for (const node of namedChildren(scope)) {
    const kind = JAVA_TYPES[node.type];
    if (kind === undefined) {
      // Declarations tree-sitter could not attach (an ERROR region) are still read.
      if (node.type === 'ERROR') readJavaClasses(node, outer, out, record);
      continue;
    }
    const name = field(node, 'name')?.text ?? '';
    const { annotations, keywords } = readModifiers(namedChildren(node).find((child) => child.type === 'modifiers'), 'java');
    const superclassNode = field(node, 'superclass');
    const superclass = superclassNode === undefined ? undefined : simpleName(namedChildren(superclassNode)[0]?.text ?? '');
    const interfaceNode = field(node, 'interfaces') ?? namedChildren(node).find((child) => child.type === 'extends_interfaces');
    const interfaces = interfaceNode === undefined
      ? []
      : namedChildren(namedChildren(interfaceNode)[0] ?? interfaceNode).map((type) => simpleName(type.text));
    const body = field(node, 'body');
    const fields: JvmField[] = [];
    const methods: JvmMethod[] = [];
    const members = body === undefined ? [] : bodyMembers(body);
    for (const member of members) {
      if (member.type === 'field_declaration' || member.type === 'constant_declaration') {
        const modifiers = readModifiers(namedChildren(member).find((child) => child.type === 'modifiers'), 'java');
        const keywords = kind === 'interface' ? [...modifiers.keywords, 'static', 'final'] : modifiers.keywords;
        const type = normaliseType(field(member, 'type')?.text ?? '');
        for (const declarator of namedChildren(member).filter((child) => child.type === 'variable_declarator')) {
          const variable = field(declarator, 'name')?.text ?? '';
          const dimensions = namedChildren(declarator).find((child) => child.type === 'dimensions')?.text ?? '';
          fields.push({ name: variable, type: `${type}${dimensions.replace(/\s+/g, '')}`, line: lineOf(member), annotations: modifiers.annotations, modifiers: keywords });
          const value = field(declarator, 'value');
          if (type === 'String' && value !== undefined && keywords.includes('static') && keywords.includes('final')) {
            const literal = stringValue(value, 'java');
            if (literal !== undefined) {
              record(variable, literal);
              record(`${name}.${variable}`, literal);
            }
          }
        }
      } else if (member.type === 'method_declaration') {
        const modifiers = readModifiers(namedChildren(member).find((child) => child.type === 'modifiers'), 'java');
        methods.push({ name: field(member, 'name')?.text ?? '', line: lineOf(member), annotations: modifiers.annotations });
      }
    }
    out.push({
      name,
      line: lineOf(field(node, 'name') ?? node),
      kind,
      annotations,
      ...(superclass === undefined || superclass === '' ? {} : { superclass }),
      interfaces,
      fields,
      methods,
      ...(outer === undefined ? {} : { outer }),
      ...(keywords.includes('abstract') ? { isAbstract: true } : {}),
    });
    if (body !== undefined) readJavaClasses(body, name, out, record);
    // An enum's constants and members sit one level further down.
    const enumMembers = body === undefined ? undefined : namedChildren(body).find((child) => child.type === 'enum_body_declarations');
    if (enumMembers !== undefined) readJavaClasses(enumMembers, name, out, record);
  }
}

function bodyMembers(body: SyntaxNode): SyntaxNode[] {
  const direct = namedChildren(body);
  const enumMembers = direct.find((child) => child.type === 'enum_body_declarations');
  return enumMembers === undefined ? direct : [...direct, ...namedChildren(enumMembers)];
}

// ── Kotlin ───────────────────────────────────────────────────────────────────

function kotlinKind(node: SyntaxNode): JvmClass['kind'] {
  if (node.type === 'object_declaration' || node.type === 'companion_object') return 'object';
  const tokens = children(node).map((child) => child.type);
  if (tokens.includes('interface')) return 'interface';
  const modifiers = namedChildren(node).find((child) => child.type === 'modifiers')?.text ?? '';
  if (/\benum\b/.test(modifiers)) return 'enum';
  if (/\bannotation\b/.test(modifiers)) return 'annotation';
  return 'class';
}

function readKotlinClasses(
  scope: SyntaxNode,
  outer: string | undefined,
  out: JvmClass[],
  record: (name: string, value: string) => void,
): void {
  for (const node of namedChildren(scope)) {
    if (node.type === 'ERROR') {
      readKotlinClasses(node, outer, out, record);
      continue;
    }
    if (node.type !== 'class_declaration' && node.type !== 'object_declaration' && node.type !== 'companion_object') continue;
    const isCompanion = node.type === 'companion_object';
    const name = isCompanion ? (field(node, 'name')?.text ?? 'Companion') : (field(node, 'name')?.text ?? '');
    const kind = kotlinKind(node);
    const { annotations, keywords } = readModifiers(namedChildren(node).find((child) => child.type === 'modifiers'), 'kotlin');

    let superclass: string | undefined;
    const interfaces: string[] = [];
    const delegation = namedChildren(node).find((child) => child.type === 'delegation_specifiers');
    for (const specifier of delegation === undefined ? [] : namedChildren(delegation)) {
      const invocation = namedChildren(specifier).find((child) => child.type === 'constructor_invocation');
      const type = invocation === undefined
        ? namedChildren(specifier).find((child) => child.type === 'user_type' || child.type === 'explicit_delegation')
        : namedChildren(invocation).find((child) => child.type === 'user_type');
      const written = simpleName((type ?? specifier).text.replace(/\s+by\s+[\s\S]*$/, ''));
      if (invocation !== undefined && superclass === undefined) superclass = written;
      else interfaces.push(written);
    }

    const fields: JvmField[] = [];
    const methods: JvmMethod[] = [];
    const constructor = namedChildren(node).find((child) => child.type === 'primary_constructor');
    const parameters = constructor === undefined ? undefined : namedChildren(constructor).find((child) => child.type === 'class_parameters');
    for (const parameter of parameters === undefined ? [] : namedChildren(parameters)) {
      if (parameter.type !== 'class_parameter') continue;
      // Only `val` / `var` parameters are properties; a plain parameter is not a field.
      const tokens = children(parameter).map((child) => child.type);
      if (!tokens.includes('val') && !tokens.includes('var')) continue;
      const modifiers = readModifiers(namedChildren(parameter).find((child) => child.type === 'modifiers'), 'kotlin');
      const parts = namedChildren(parameter).filter((child) => child.type !== 'modifiers');
      const identifier = parts.find((child) => child.type === 'identifier' || child.type === 'simple_identifier');
      const type = parts.find((child) => /type$/.test(child.type));
      if (identifier === undefined) continue;
      fields.push({
        name: identifier.text,
        type: normaliseType(type?.text ?? ''),
        line: lineOf(parameter),
        annotations: modifiers.annotations,
        modifiers: modifiers.keywords,
        fromConstructor: true,
      });
    }

    const body = namedChildren(node).find((child) => child.type === 'class_body' || child.type === 'enum_class_body');
    for (const member of body === undefined ? [] : namedChildren(body)) {
      if (member.type === 'property_declaration') {
        const modifiers = readModifiers(namedChildren(member).find((child) => child.type === 'modifiers'), 'kotlin');
        const declaration = namedChildren(member).find((child) => child.type === 'variable_declaration');
        const identifier = declaration === undefined ? undefined : namedChildren(declaration).find((child) => child.type === 'identifier' || child.type === 'simple_identifier');
        if (identifier === undefined) continue;
        const type = declaration === undefined ? undefined : namedChildren(declaration).find((child) => /type$/.test(child.type));
        const keywords = isCompanion || kind === 'object' ? [...modifiers.keywords, 'static'] : modifiers.keywords;
        fields.push({ name: identifier.text, type: normaliseType(type?.text ?? ''), line: lineOf(member), annotations: modifiers.annotations, modifiers: keywords });
        if (modifiers.keywords.includes('const')) {
          const initialiser = namedChildren(member).find((child) => child.type === 'string_literal' || child.type === 'multiline_string_literal');
          const literal = initialiser === undefined ? undefined : stringValue(initialiser, 'kotlin');
          if (literal !== undefined) {
            record(identifier.text, literal);
            // A companion's constant is referred to through its class: `Pet.TABLE`.
            record(`${isCompanion && outer !== undefined ? outer : name}.${identifier.text}`, literal);
          }
        }
      } else if (member.type === 'function_declaration') {
        const modifiers = readModifiers(namedChildren(member).find((child) => child.type === 'modifiers'), 'kotlin');
        methods.push({ name: field(member, 'name')?.text ?? namedChildren(member).find((child) => child.type === 'identifier' || child.type === 'simple_identifier')?.text ?? '', line: lineOf(member), annotations: modifiers.annotations });
      }
    }

    out.push({
      name,
      line: lineOf(field(node, 'name') ?? node),
      kind,
      annotations,
      ...(superclass === undefined ? {} : { superclass }),
      interfaces,
      fields,
      methods,
      ...(outer === undefined ? {} : { outer }),
      ...(keywords.includes('abstract') ? { isAbstract: true } : {}),
    });
    if (body !== undefined) readKotlinClasses(body, name, out, record);
  }
  // Top-level `const val` in a Kotlin file.
  if (scope.type === 'source_file') {
    for (const member of namedChildren(scope)) {
      if (member.type !== 'property_declaration') continue;
      const modifiers = readModifiers(namedChildren(member).find((child) => child.type === 'modifiers'), 'kotlin');
      if (!modifiers.keywords.includes('const')) continue;
      const declaration = namedChildren(member).find((child) => child.type === 'variable_declaration');
      const identifier = declaration === undefined ? undefined : namedChildren(declaration)[0];
      const initialiser = namedChildren(member).find((child) => child.type === 'string_literal');
      const literal = initialiser === undefined ? undefined : stringValue(initialiser, 'kotlin');
      if (identifier !== undefined && literal !== undefined) record(identifier.text, literal);
    }
  }
}
