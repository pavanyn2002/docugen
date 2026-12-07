import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import { collectNested, fillEntryShapes, genericParts, memo, mergeInherited, shapeField, withFields } from './common.js';
import type { NestedRead, NestedRoot, ShapeRole } from './common.js';
import { readDtoFile } from './jvm-read.js';
import type { DtoAnnotation, DtoFile, DtoImport, DtoMember, DtoType } from './jvm-read.js';

/**
 * Fields of the Java and Kotlin request / response shapes the JVM endpoint
 * readers name (`@RequestBody` types and unwrapped return types).
 *
 * A shape name resolves the way the compiler would see it from the handler's
 * file: the same file, an explicit import (Kotlin `as` aliases included), the
 * same package, a wildcard import, and finally the only declaration of that
 * name in the repository. Anything else (a JDK or library type, a name
 * declared in two packages none of which is imported) keeps its name only.
 *
 * Property rules (Jackson, with Bean Validation and jackson-module-kotlin):
 * - properties are the instance fields (Lombok adds accessors, not fields),
 *   record components, Kotlin constructor `val` / `var` parameters and
 *   non-private body properties, plus Java getters (`getX()` / `isX()`)
 *   with no field of that name; `static` and `transient` fields, a member
 *   with `@JsonIgnore`, and names listed in a class `@JsonIgnoreProperties`
 *   are skipped;
 * - the name is `@JsonProperty("x")` when given, otherwise the declared name
 *   converted by a class `@JsonNaming` strategy Jackson ships (snake, kebab,
 *   upper camel, lower case, lower dot), otherwise the declared name;
 * - optional depends on the direction (see `ShapeRole`). In a request a
 *   field is required (not optional) with `@NotNull`, `@NotBlank`,
 *   `@NotEmpty`, `@JsonProperty(required = true)`, or as a Kotlin constructor
 *   property of a non-null type without a default value; any other field is
 *   optional, since Jackson leaves it at its default when absent. In a
 *   response a field is optional only under
 *   `@JsonInclude(NON_NULL | NON_ABSENT | NON_EMPTY | NON_DEFAULT)` on the
 *   member or class: Jackson writes every other property, null included;
 * - nullable: a Kotlin `T?`, a Java `@Nullable` (any package), `Optional<T>`,
 *   unless a Bean Validation constraint or `@NonNull` rejects null (Lombok's
 *   `@NonNull` makes a field non-null, not required);
 * - list: arrays (not `byte[]`, which Jackson writes as base64 text),
 *   `List` / `Set` / `Collection` / `Iterable` and their usual
 *   implementations, Kotlin `Array<T>` and `MutableList<T>` and the like;
 * - a superclass declared in the repository contributes its fields first; one
 *   outside it, `@JsonUnwrapped`, `@JsonAnyGetter` / `@JsonAnySetter`, a
 *   polymorphic base (`@JsonTypeInfo` / `@JsonSubTypes`) and a syntax error in
 *   the declaring file make the shape incomplete;
 * - a shape that is itself a collection or array (`List<UserDto>`), an enum
 *   or an interface has no fields of its own and is left by name.
 */

export interface JvmScope {
  readonly packageName?: string;
  readonly imports: readonly DtoImport[];
}

export interface JvmShapeSources {
  /** Repository-relative path → contents, for every `.java` / `.kt` file read. */
  readonly contents: ReadonlyMap<string, string>;
  /** Simple type name → files whose text declares a type of that name. */
  readonly declaredIn: ReadonlyMap<string, readonly string[]>;
  /** The package and imports of a file the endpoint reader already parsed, when it did. */
  readonly scopeOf?: (file: string) => JvmScope | undefined;
}

interface Located {
  readonly file: DtoFile;
  readonly type: DtoType;
}

const COLLECTIONS: ReadonlySet<string> = new Set([
  'List', 'ArrayList', 'LinkedList', 'Set', 'HashSet', 'LinkedHashSet', 'TreeSet', 'SortedSet', 'NavigableSet', 'Collection',
  'Iterable', 'Queue', 'Deque', 'ArrayDeque', 'Stream', 'Flux', 'MutableList', 'MutableSet', 'MutableCollection', 'Array',
  'IntArray', 'LongArray', 'DoubleArray', 'FloatArray', 'ShortArray', 'BooleanArray', 'CharArray', 'Sequence', 'ImmutableList', 'ImmutableSet',
]);
const REQUIRED_ANNOTATIONS: ReadonlySet<string> = new Set(['NotNull', 'NotBlank', 'NotEmpty']);
/** Lombok / Spring `@NonNull`: a null is rejected when set, but an absent property is never set, so it stays optional. */
const NON_NULL_ANNOTATIONS: ReadonlySet<string> = new Set(['NonNull', 'Nonnull']);
const NULLABLE_ANNOTATIONS: ReadonlySet<string> = new Set(['Nullable', 'CheckForNull']);
const INCOMPLETE_MEMBER_ANNOTATIONS: ReadonlySet<string> = new Set(['JsonUnwrapped', 'JsonAnyGetter', 'JsonAnySetter']);
const POLYMORPHIC_ANNOTATIONS: ReadonlySet<string> = new Set(['JsonTypeInfo', 'JsonSubTypes']);
const OMITTING_INCLUDES = /\b(?:NON_NULL|NON_ABSENT|NON_EMPTY|NON_DEFAULT)\b/;
const MAX_INHERITANCE = 12;

/**
 * Entries with their shapes' fields, and the nested shapes those fields name
 * (for `EndpointsResult.shapes`). Nested shapes are named like the reader's
 * endpoint shapes: the field's `shape` text, the parent's kind, no source.
 */
export function fillJvmShapes(entries: readonly EndpointEntry[], sources: JvmShapeSources): { entries: EndpointEntry[]; shapes: ShapeRef[] } {
  const resolver = new JvmShapeResolver(sources);
  const read = memo((key: string) => {
    const [file, name, role] = key.split('\u0000') as [string, string, ShapeRole];
    return resolver.fieldsOf(name, file, role);
  });
  const roots: NestedRoot<Located>[] = [];
  const filled = fillEntryShapes(entries, (shape, entry, role) => {
    if (shape.kind !== 'java' && shape.kind !== 'kotlin') return shape;
    const fields = read(`${entry.source.file}\u0000${shape.name}\u0000${role}`);
    if (fields !== undefined) roots.push({ kind: shape.kind, role, read: fields });
    return withFields(shape, fields);
  });
  const idOf = (target: Located): string => `${target.file.file}#${target.type.nestedName}`;
  const reads = new Map<string, JvmRead>();
  const shapes = collectNested(roots, {
    id: idOf,
    read: (target, role) => {
      const key = `${idOf(target)}\u0000${role}`;
      const known = reads.get(key) ?? resolver.nestedFields(target, role);
      reads.set(key, known);
      return known;
    },
    ref: (name, kind) => ({ name, kind }),
  });
  return { entries: filled, shapes };
}

/** A read with the declarations its fields' `shape` names resolved to. */
type JvmRead = NestedRead<Located>;

class JvmShapeResolver {
  private readonly parsed = new Map<string, DtoFile | null>();

  constructor(private readonly sources: JvmShapeSources) {}

  private file(path: string): DtoFile | undefined {
    if (!this.parsed.has(path)) {
      const text = this.sources.contents.get(path);
      let read: DtoFile | null = null;
      if (text !== undefined) {
        try {
          read = readDtoFile(path, text);
        } catch {
          read = null;
        }
      }
      this.parsed.set(path, read);
    }
    return this.parsed.get(path) ?? undefined;
  }

  private scope(path: string): JvmScope | undefined {
    return this.sources.scopeOf?.(path) ?? this.file(path);
  }

  /** The declaration `written` names, seen from `fromFile`; undefined when not in the repository or ambiguous. */
  resolve(written: string, fromFile: string): Located | undefined {
    const name = written.replace(/<[\s\S]*$/, '').replace(/[?\s]/g, '');
    if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name)) return undefined;
    const scope = this.scope(fromFile);
    const segments = name.split('.');
    // An aliased Kotlin import: `import a.b.Order as ApiOrder`.
    const aliased = scope?.imports.find((entry) => entry.alias === segments[0]);
    const qualified = aliased === undefined ? name : [aliased.path, ...segments.slice(1)].join('.');
    const simple = qualified.split('.').pop() as string;
    const candidates: Located[] = [];
    for (const path of this.sources.declaredIn.get(simple) ?? []) {
      const file = this.file(path);
      for (const type of file?.types ?? []) if (type.name === simple) candidates.push({ file: file as DtoFile, type });
    }
    if (candidates.length === 0) return undefined;
    const full = (item: Located): string => `${item.file.packageName === undefined ? '' : `${item.file.packageName}.`}${item.type.nestedName}`;
    if (qualified.includes('.')) {
      const exact = candidates.filter((item) => full(item) === qualified);
      if (exact.length === 1) return exact[0];
      const nested = candidates.filter((item) => item.type.nestedName === qualified || full(item).endsWith(`.${qualified}`));
      if (nested.length === 1 && aliased === undefined) return nested[0];
      if (aliased !== undefined) return undefined;
    }
    const sameFile = candidates.filter((item) => item.file.file === fromFile);
    if (sameFile.length === 1) return sameFile[0];
    const imported = scope?.imports.find((entry) => !entry.wildcard && entry.alias === undefined && entry.path.split('.').pop() === simple);
    if (imported !== undefined) {
      const match = candidates.filter((item) => full(item) === imported.path);
      return match.length === 1 ? match[0] : undefined;
    }
    const samePackage = candidates.filter((item) => item.file.packageName === scope?.packageName && !item.type.nestedName.includes('.'));
    if (samePackage.length === 1) return samePackage[0];
    if (samePackage.length > 1) return undefined;
    const wildcard = candidates.filter((item) => scope?.imports.some((entry) => entry.wildcard && full(item) === `${entry.path}.${simple}`) === true);
    if (wildcard.length === 1) return wildcard[0];
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  fieldsOf(written: string, fromFile: string, role: ShapeRole): JvmRead | undefined {
    const text = written.trim();
    if (text.endsWith('[]')) return undefined;
    const base = genericParts(text).base.replace(/\?$/, '');
    if (COLLECTIONS.has(base.split('.').pop() as string)) return undefined;
    const found = this.resolve(text, fromFile);
    if (found === undefined) return undefined;
    if (found.type.kind === 'enum' || found.type.kind === 'interface' || found.type.kind === 'annotation') return undefined;
    return this.typeFields(found, new Set(), role);
  }

  /** Fields of a declaration a field's `shape` named (see {@link JvmRead.nested}). */
  nestedFields(located: Located, role: ShapeRole): JvmRead {
    return this.typeFields(located, new Set(), role);
  }

  private typeFields(located: Located, visited: Set<DtoType>, role: ShapeRole): JvmRead {
    visited.add(located.type);
    const { file, type } = located;
    let complete = !file.syntaxError && !type.annotations.some((annotation) => POLYMORPHIC_ANNOTATIONS.has(annotation.name));
    let inherited: readonly ShapeField[] = [];
    const nested = new Map<string, Located>();
    if (type.superclass !== undefined && simpleName(type.superclass) !== 'Object' && simpleName(type.superclass) !== 'Any') {
      const parent = visited.size >= MAX_INHERITANCE ? undefined : this.resolve(type.superclass, file.file);
      if (parent === undefined || visited.has(parent.type) || parent.type.kind === 'interface') {
        if (parent?.type.kind !== 'interface') complete = false;
      } else {
        const read = this.typeFields(parent, visited, role);
        inherited = read.fields;
        complete &&= read.complete;
        for (const [name, target] of read.nested) nested.set(name, target);
      }
    }
    const ignored = new Set(ignoredNames(type.annotations));
    const naming = namingStrategy(type.annotations);
    const classOmits = type.annotations.some((annotation) => annotation.name === 'JsonInclude' && annotation.args.some((arg) => OMITTING_INCLUDES.test(arg.text)));
    const own: ShapeField[] = [];
    for (const member of type.members) {
      if (!isProperty(file, member)) continue;
      if (member.annotations.some((annotation) => INCOMPLETE_MEMBER_ANNOTATIONS.has(annotation.name))) {
        complete = false;
        continue;
      }
      const { field, target } = this.memberField(located, member, naming, classOmits, role);
      if (ignored.has(field.name) || ignored.has(member.name)) continue;
      own.push(field);
      if (field.shape !== undefined && target !== undefined && !nested.has(field.shape)) nested.set(field.shape, target);
    }
    const fields = mergeInherited(inherited, own);
    // Only the declarations a listed field still names (a redeclared field may have replaced an inherited one).
    const named = new Set(fields.map((field) => field.shape).filter((shape): shape is string => shape !== undefined));
    return { fields, complete, nested: new Map([...nested].filter(([name]) => named.has(name))) };
  }

  private memberField(
    located: Located,
    member: DtoMember,
    naming: ((name: string) => string) | undefined,
    classOmits: boolean,
    role: ShapeRole,
  ): { field: ShapeField; target?: Located } {
    const { file } = located;
    const annotations = member.annotations;
    const property = annotations.find((annotation) => annotation.name === 'JsonProperty');
    const explicit = property?.args.find((arg) => arg.name === undefined || arg.name === 'value')?.strings[0];
    const name = explicit !== undefined && explicit !== '' ? explicit : naming === undefined ? member.name : naming(member.name);
    const type = member.type ?? '';
    const kotlinNullable = file.language === 'kotlin' && type.endsWith('?');
    // Bean Validation's non-null constraints reject null as well as absence.
    const validatedNonNull = annotations.some((annotation) => REQUIRED_ANNOTATIONS.has(annotation.name));
    const nonNull = validatedNonNull || annotations.some((annotation) => NON_NULL_ANNOTATIONS.has(annotation.name));
    const required =
      validatedNonNull ||
      property?.args.some((arg) => arg.name === 'required' && arg.text === 'true') === true ||
      (member.origin === 'constructor' && !kotlinNullable && !member.hasDefault && type !== '');
    const omits = classOmits || annotations.some((annotation) => annotation.name === 'JsonInclude' && annotation.args.some((arg) => OMITTING_INCLUDES.test(arg.text)));
    const nullable =
      !nonNull &&
      (kotlinNullable ||
      annotations.some((annotation) => NULLABLE_ANNOTATIONS.has(annotation.name)) ||
      /^(?:java\.util\.)?Optional\s*</.test(type));
    const element = elementType(type);
    const target = element === undefined ? undefined : this.resolve(element.type, file.file);
    const shape = target !== undefined && (target.type.kind === 'class' || target.type.kind === 'record' || target.type.kind === 'object') ? element?.type.replace(/\?$/, '') : undefined;
    const field = shapeField({
      name,
      type,
      optional: role === 'request' ? !required : omits,
      nullable,
      list: element?.list === true,
      ...(shape === undefined ? {} : { shape }),
    });
    return shape === undefined || target === undefined ? { field } : { field, target };
  }
}

function simpleName(written: string): string {
  return (written.replace(/<[\s\S]*$/, '').split('.').pop() ?? written).trim();
}

function isProperty(file: DtoFile, member: DtoMember): boolean {
  if (member.name === '') return false;
  if (member.modifiers.includes('static') || member.modifiers.includes('transient')) return false;
  if (file.language === 'kotlin' && (member.modifiers.includes('private') || member.modifiers.includes('protected') || member.modifiers.includes('const'))) return false;
  return !member.annotations.some((annotation) => annotation.name === 'JsonIgnore' && (annotation.args.length === 0 || annotation.args[0]?.text === 'true'));
}

/** Names listed in a class `@JsonIgnoreProperties({"a", "b"})` / `(value = [...])`. */
function ignoredNames(annotations: readonly DtoAnnotation[]): string[] {
  const annotation = annotations.find((item) => item.name === 'JsonIgnoreProperties');
  if (annotation === undefined) return [];
  return annotation.args.filter((arg) => arg.name === undefined || arg.name === 'value').flatMap((arg) => arg.strings);
}

/** The renaming a class `@JsonNaming(...)` applies, for the strategies Jackson ships. */
function namingStrategy(annotations: readonly DtoAnnotation[]): ((name: string) => string) | undefined {
  const text = annotations.find((item) => item.name === 'JsonNaming')?.args[0]?.text;
  if (text === undefined) return undefined;
  const words = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(' ');
  // Upper snake first: `SnakeCase` would also match `UpperSnakeCase`.
  if (/UpperSnakeCase|UPPER_SNAKE_CASE/.test(text)) return (name) => words(name).join('_').toUpperCase();
  if (/SnakeCase|SNAKE_CASE/.test(text)) return (name) => words(name).join('_').toLowerCase();
  if (/KebabCase|KEBAB_CASE/.test(text)) return (name) => words(name).join('-').toLowerCase();
  if (/LowerDotCase|LOWER_DOT_CASE/.test(text)) return (name) => words(name).join('.').toLowerCase();
  if (/UpperCamelCase|UPPER_CAMEL_CASE/.test(text)) return (name) => name.charAt(0).toUpperCase() + name.slice(1);
  if (/LowerCase|LOWER_CASE/.test(text)) return (name) => name.toLowerCase();
  return undefined;
}

/** The element a field's type refers to, and whether the field is a list. */
function elementType(type: string): { readonly type: string; readonly list: boolean } | undefined {
  let text = type.trim().replace(/\?$/, '');
  if (text === '') return undefined;
  if (text.endsWith('[]')) {
    const inner = text.slice(0, -2).trim();
    return inner === 'byte' ? undefined : { type: inner, list: true };
  }
  const optional = /^(?:java\.util\.)?Optional$/.test(genericParts(text).base);
  if (optional) text = genericParts(text).args[0] ?? '';
  const { base, args } = genericParts(text);
  const simple = base.split('.').pop() as string;
  if (COLLECTIONS.has(simple)) {
    if (/Array$/.test(simple) && simple !== 'Array') return { type: simple.replace(/Array$/, ''), list: true };
    const inner = (args[0] ?? '').replace(/^(?:out|in)\s+/, '').replace(/^\?\s+extends\s+/, '').replace(/\?$/, '');
    return inner === '' ? { type: '', list: true } : { type: inner, list: true };
  }
  return { type: text, list: false };
}
