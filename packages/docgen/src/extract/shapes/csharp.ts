import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { nullableProjects } from '../schema/efcore-projects.js';
import { collectNested, fillEntryShapes, genericParts, memo, mergeInherited, shapeField, withFields } from './common.js';
import type { NestedRead, NestedRoot, ShapeRole } from './common.js';
import { readCsShapeFile } from './csharp-read.js';
import type { CsShapeFile, CsShapeMember, CsShapeType } from './csharp-read.js';

/**
 * Fields of the C# request and response shapes the ASP.NET Core readers name
 * (`[FromBody]` / inferred body parameters, unwrapped return types,
 * `[ProducesResponseType]`, `TypedResults.Ok(new T(...))`).
 *
 * A name resolves from the handler's file: the only declaration of that name
 * in the repository; otherwise the one declared in the same file, named by a
 * `using X = ...` alias, or in the file's namespace (or an
 * enclosing one), its `using`s or its project's `global using`s. Partial
 * declarations of one type are merged.
 *
 * Property rules (System.Text.Json, with Newtonsoft attributes honoured):
 * - properties are public instance properties with a getter, record
 *   positional parameters, and public fields marked `[JsonInclude]` /
 *   `[JsonProperty]`; `[JsonIgnore]` (unconditional) skips one;
 * - the name is `[JsonPropertyName("x")]` or Newtonsoft `[JsonProperty("x")]`
 *   when given, otherwise the declared name. ASP.NET Core camel-cases names by
 *   default, but that is configuration (`JsonSerializerOptions`), so the
 *   declared name is kept;
 * - optional depends on the direction: in a request a property is required
 *   with the `required` modifier, `[Required]` or `[JsonRequired]` (Newtonsoft
 *   `[JsonProperty(Required = Required.Always)]` too); in a response it is
 *   optional only with `[JsonIgnore(Condition = WhenWritingNull)]` or
 *   `WhenWritingDefault`;
 * - nullable: `T?`, and a reference type where nullable reference types are
 *   off for that line (`#nullable` in the file, else the project's
 *   `<Nullable>` in its `.csproj` or `Directory.Build.props`, read as the
 *   EF Core reader reads it), unless `[Required]` rejects null. Known value
 *   types, and enums and structs of the
 *   repository, are never nullable without `?`;
 * - list: arrays other than `byte[]` (base64 text) and the usual collection
 *   types (`List<T>`, `IEnumerable<T>`, `ICollection<T>`, `HashSet<T>`, ...);
 * - a base class in the repository contributes its properties first; one
 *   outside it (an `I`-prefixed base is taken to be an interface), a
 *   `[JsonPolymorphic]` / `[JsonDerivedType]` type, `[JsonExtensionData]`,
 *   and a syntax error make the shape incomplete;
 * - a collection, an enum or an interface has no fields of its own.
 */

export interface CsShapeSources {
  /** Repository-relative path → contents, for the `.cs` files. */
  readonly sources: ReadonlyMap<string, string>;
  /** `.csproj` and `Directory.Build.props` contents, for the nullable context. */
  readonly projectFiles: ReadonlyMap<string, string>;
}

const COLLECTIONS: ReadonlySet<string> = new Set([
  'List', 'IList', 'IEnumerable', 'ICollection', 'IReadOnlyList', 'IReadOnlyCollection', 'Collection', 'ReadOnlyCollection',
  'HashSet', 'ISet', 'IReadOnlySet', 'SortedSet', 'LinkedList', 'Queue', 'Stack', 'ImmutableArray', 'ImmutableList', 'ImmutableHashSet',
  'IImmutableList', 'IAsyncEnumerable', 'ConcurrentBag', 'ObservableCollection',
]);
const VALUE_TYPES: ReadonlySet<string> = new Set([
  'int', 'long', 'short', 'byte', 'sbyte', 'uint', 'ulong', 'ushort', 'bool', 'char', 'decimal', 'double', 'float', 'nint', 'nuint',
  'Int16', 'Int32', 'Int64', 'UInt16', 'UInt32', 'UInt64', 'Boolean', 'Byte', 'SByte', 'Char', 'Decimal', 'Double', 'Single',
  'Guid', 'DateTime', 'DateTimeOffset', 'TimeSpan', 'DateOnly', 'TimeOnly', 'Half', 'Int128', 'UInt128', 'BigInteger',
  'KeyValuePair', 'ValueTuple', 'Nullable',
]);
const REQUIRED_ATTRIBUTES: ReadonlySet<string> = new Set(['Required', 'JsonRequired']);
const INCOMPLETE_TYPE_ATTRIBUTES: ReadonlySet<string> = new Set(['JsonPolymorphic', 'JsonDerivedType', 'JsonConverter', 'KnownType']);
const TYPE_DECLARATION = /\b(?:class|record|struct|interface|enum)\s+(?:struct\s+|class\s+)?([A-Za-z_]\w*)/g;
const MAX_DEPTH = 12;

interface Declared {
  readonly type: CsShapeType;
  /** Every partial part of the type, in path order. */
  readonly parts: readonly CsShapeType[];
  readonly file: CsShapeFile;
}

/** A read with the declarations its fields' `shape` names resolved to. */
type CsRead = NestedRead<Declared>;

/**
 * Entries with their shapes' fields, and the nested types those fields name
 * (for `EndpointsResult.shapes`), named like the ASP.NET readers' shapes: the
 * field's `shape` text, kind `csharp`, no source.
 */
export function fillCSharpShapes(entries: readonly EndpointEntry[], sources: CsShapeSources): { entries: EndpointEntry[]; shapes: ShapeRef[] } {
  if (!entries.some((entry) => entry.requestShape?.kind === 'csharp' || entry.responseShape?.kind === 'csharp')) return { entries: [...entries], shapes: [] };
  const resolver = new CsShapeResolver(sources);
  const read = memo((key: string) => {
    const [file, name, role] = key.split('\u0000') as [string, string, ShapeRole];
    return resolver.fieldsOf(name, file, role);
  });
  const roots: NestedRoot<Declared>[] = [];
  const filled = fillEntryShapes(entries, (shape, entry, role) => {
    if (shape.kind !== 'csharp') return shape;
    const fields = read(`${entry.handler?.file ?? entry.source.file}\u0000${shape.name}\u0000${role}`);
    if (fields !== undefined) roots.push({ kind: shape.kind, role, read: fields });
    return withFields(shape, fields);
  });
  const idOf = (target: Declared): string => `${target.type.file}#${target.type.nestedName}`;
  const reads = new Map<string, CsRead>();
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

class CsShapeResolver {
  private readonly declaredIn = new Map<string, string[]>();
  private readonly parsed = new Map<string, CsShapeFile | null>();
  private readonly nullableOf: (file: string) => boolean;
  private readonly globalUsings = new Map<string, readonly string[]>();
  private readonly projectDirs: ReadonlySet<string>;

  constructor(private readonly sources: CsShapeSources) {
    for (const [file, text] of [...sources.sources].sort(([a], [b]) => compareStrings(a, b))) {
      if (!file.endsWith('.cs')) continue;
      for (const match of text.matchAll(TYPE_DECLARATION)) {
        const name = match[1] as string;
        const bucket = this.declaredIn.get(name) ?? [];
        if (!bucket.includes(file)) bucket.push(file);
        this.declaredIn.set(name, bucket);
      }
    }
    this.nullableOf = nullableProjects(new Map([...sources.projectFiles].map(([file, text]) => [file, withEvaluatedNullable(text)])));
    this.projectDirs = new Set([...sources.projectFiles.keys()].filter((file) => file.endsWith('.csproj')).map((file) => file.split('/').slice(0, -1).join('/')));
  }

  private file(path: string): CsShapeFile | undefined {
    if (!this.parsed.has(path)) {
      const text = this.sources.sources.get(path);
      let value: CsShapeFile | null = null;
      if (text !== undefined) {
        try {
          value = readCsShapeFile(path, text);
        } catch {
          value = null;
        }
      }
      this.parsed.set(path, value);
    }
    return this.parsed.get(path) ?? undefined;
  }

  /** The directory of the nearest `.csproj` at or above a file; '' when none. */
  private projectOf(file: string): string {
    const parts = file.split('/').slice(0, -1);
    for (let length = parts.length; length >= 0; length -= 1) {
      const dir = parts.slice(0, length).join('/');
      if (this.projectDirs.has(dir)) return dir;
    }
    return '';
  }

  /** `global using` namespaces of the project `file` belongs to: they apply to every file of that project. */
  private globals(file: string): readonly string[] {
    const project = this.projectOf(file);
    let found = this.globalUsings.get(project);
    if (found === undefined) {
      const namespaces = new Set<string>();
      for (const [path, text] of this.sources.sources) {
        if (!/\bglobal\s+using\b/.test(text) || this.projectOf(path) !== project) continue;
        for (const using of this.file(path)?.usings ?? []) if (using.isGlobal) namespaces.add(using.namespace);
      }
      found = [...namespaces].sort(compareStrings);
      this.globalUsings.set(project, found);
    }
    return found;
  }

  /** The declaration a type name written in `fromFile` refers to; undefined when outside the repository or ambiguous. */
  resolve(written: string, fromFile: string, fromNamespace?: string): Declared | undefined {
    let name = written.replace(/^global::/, '').replace(/<[\s\S]*$/, '').replace(/\?$/, '');
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)) return undefined;
    const from = this.file(fromFile);
    // `using Order = Shop.Queries.Order;` names the type exactly.
    const [head, ...rest] = name.split('.');
    const aliased = from?.aliases.get(head as string);
    if (aliased !== undefined) name = [aliased.replace(/<[\s\S]*$/, ''), ...rest].join('.');
    const simple = name.split('.').pop() as string;
    const candidates: { type: CsShapeType; file: CsShapeFile }[] = [];
    for (const path of this.declaredIn.get(simple) ?? []) {
      const file = this.file(path);
      for (const type of file?.types ?? []) if (type.name === simple) candidates.push({ type, file: file as CsShapeFile });
    }
    const full = (type: CsShapeType): string => (type.namespace === undefined ? type.nestedName : `${type.namespace}.${type.nestedName}`);
    // Partial parts of one type share a full name: group them.
    const groups = new Map<string, { type: CsShapeType; file: CsShapeFile }[]>();
    for (const candidate of candidates) groups.set(full(candidate.type), [...(groups.get(full(candidate.type)) ?? []), candidate]);
    let pool = [...groups.keys()];
    if (name.includes('.')) pool = pool.filter((key) => key === name || key.endsWith(`.${name}`));
    const sameFile = pool.filter((key) => groups.get(key)?.some((item) => item.file.file === fromFile) === true);
    if (pool.length > 1 && sameFile.length === 1) pool = sameFile;
    if (pool.length > 1) {
      const namespaces = new Set<string>([...(from?.usings.map((using) => using.namespace) ?? []), ...this.globals(fromFile)]);
      const own = fromNamespace ?? from?.types[0]?.namespace;
      for (let ns = own; ns !== undefined && ns !== ''; ns = ns.includes('.') ? ns.slice(0, ns.lastIndexOf('.')) : undefined) namespaces.add(ns);
      const visible = pool.filter((key) => {
        const group = groups.get(key) as { type: CsShapeType }[];
        const ns = group[0]?.type.namespace ?? '';
        const nested = group[0]?.type.nestedName.includes('.') === true;
        return !nested && (namespaces.has(ns) || ns === '');
      });
      pool = visible;
    }
    if (pool.length !== 1) return undefined;
    const group = groups.get(pool[0] as string) as { type: CsShapeType; file: CsShapeFile }[];
    const primary = group[0] as { type: CsShapeType; file: CsShapeFile };
    return { type: primary.type, parts: group.map((item) => item.type), file: primary.file };
  }

  fieldsOf(written: string, fromFile: string, role: ShapeRole): CsRead | undefined {
    const text = written.trim().replace(/\?$/, '');
    if (text.endsWith('[]')) return undefined;
    const base = genericParts(text).base.split('.').pop() as string;
    if (COLLECTIONS.has(base) || base === 'Dictionary' || base === 'IDictionary' || base === 'IReadOnlyDictionary') return undefined;
    const found = this.resolve(text, fromFile);
    if (found === undefined || found.type.kind === 'enum' || found.type.kind === 'interface') return undefined;
    return this.typeFields(found, role, new Set());
  }

  /** Fields of a declaration a field's `shape` named. */
  nestedFields(declared: Declared, role: ShapeRole): CsRead {
    return this.typeFields(declared, role, new Set());
  }

  private typeFields(declared: Declared, role: ShapeRole, visited: Set<CsShapeType>): CsRead {
    visited.add(declared.type);
    let complete = true;
    let inherited: readonly ShapeField[] = [];
    const own: ShapeField[] = [];
    const nested = new Map<string, Declared>();
    for (const part of declared.parts) {
      const file = this.file(part.file);
      if (file?.syntaxError === true) complete = false;
      if (part.attributes.some((attribute) => INCOMPLETE_TYPE_ATTRIBUTES.has(attribute.name))) complete = false;
      const baseText = part.bases[0];
      if (baseText !== undefined && inherited.length === 0) {
        const parent = visited.size >= MAX_DEPTH ? undefined : this.resolve(baseText, part.file, part.namespace);
        if (parent === undefined) {
          // An unresolved base: an interface (`IEntity`) adds no data; anything else may.
          if (!/^(?:[\w.]*\.)?I[A-Z]\w*(?:<[\s\S]*>)?$/.test(baseText) && part.kind !== 'struct') complete = false;
        } else if (parent.type.kind !== 'interface' && !visited.has(parent.type)) {
          const read = this.typeFields(parent, role, visited);
          inherited = read.fields;
          complete &&= read.complete;
          for (const [name, target] of read.nested) nested.set(name, target);
        }
      }
      for (const member of part.members) {
        if (!isProperty(member)) continue;
        if (member.attributes.some((attribute) => attribute.name === 'JsonExtensionData')) {
          complete = false;
          continue;
        }
        const { field, target } = this.memberField(part, member, role);
        own.push(field);
        if (field.shape !== undefined && target !== undefined && !nested.has(field.shape)) nested.set(field.shape, target);
      }
    }
    const fields = mergeInherited(inherited, own);
    const named = new Set(fields.map((field) => field.shape).filter((shape): shape is string => shape !== undefined));
    return { fields, complete, nested: new Map([...nested].filter(([name]) => named.has(name))) };
  }

  private memberField(owner: CsShapeType, member: CsShapeMember, role: ShapeRole): { field: ShapeField; target?: Declared } {
    const attributes = member.attributes;
    const named = attributes.find((attribute) => attribute.name === 'JsonPropertyName')?.args[0]?.expr;
    const newtonsoft = attributes.find((attribute) => attribute.name === 'JsonProperty');
    const newtonsoftName = newtonsoft?.args.find((arg) => arg.name === undefined || arg.name === 'PropertyName')?.expr;
    const wire = [named, newtonsoftName].map((expr) => (expr?.kind === 'literal' ? expr.value : undefined)).find((value) => value !== undefined && value !== '');
    const required =
      member.modifiers.includes('required') ||
      attributes.some((attribute) => REQUIRED_ATTRIBUTES.has(attribute.name)) ||
      newtonsoft?.args.some((arg) => arg.name === 'Required' && /Required\.(?:Always|AllowNull)/.test(arg.text)) === true;
    const ignore = attributes.find((attribute) => attribute.name === 'JsonIgnore');
    const omits = ignore !== undefined && ignore.args.some((arg) => /WhenWriting(?:Null|Default)/.test(arg.text));
    const type = member.type;
    const element = elementOf(type);
    const target = element.type === undefined ? undefined : this.resolve(element.type, owner.file, owner.namespace);
    const shape = target !== undefined && (target.type.kind === 'class' || target.type.kind === 'record' || target.type.kind === 'struct') ? element.type : undefined;
    const field = shapeField({
      name: wire ?? member.name,
      type,
      optional: role === 'request' ? !required : omits,
      // DataAnnotations `[Required]` rejects null as well as absence; `required` and `[JsonRequired]` only demand presence.
      nullable: !attributes.some((attribute) => attribute.name === 'Required') && this.isNullable(owner, member, type),
      list: element.list,
      ...(shape === undefined ? {} : { shape }),
    });
    return shape === undefined || target === undefined ? { field } : { field, target };
  }

  private isNullable(owner: CsShapeType, member: CsShapeMember, type: string): boolean {
    if (type.endsWith('?')) return true;
    const base = (genericParts(type).base.split('.').pop() as string).replace(/\[\]$/, '');
    if (!type.endsWith('[]') && VALUE_TYPES.has(base)) return false;
    if (!type.endsWith('[]')) {
      const declared = this.resolve(type, owner.file, owner.namespace);
      if (declared !== undefined && (declared.type.kind === 'enum' || declared.type.valueType)) return false;
    }
    const enabled = member.nullableDirective ?? this.nullableOf(owner.file);
    return !enabled;
  }
}

/**
 * `<Nullable Condition="'$(Nullable)' == '' and '$(IsTestProject)' != 'true'">enable</Nullable>`
 * (bitwarden's Directory.Build.props): a condition made only of `$(Nullable)`
 * and `$(IsTestProject)` comparisons is evaluated for an application project
 * (neither property set: test projects are never read), and the element that
 * applies is written unconditionally, so the shared project reader sees it.
 * Any other condition is left as is, and the element is not read.
 */
function withEvaluatedNullable(text: string): string {
  if (!/<Nullable\s+Condition/i.test(text)) return text;
  let chosen: string | undefined;
  const rest = text.replace(/<Nullable\s+Condition\s*=\s*"([^"]*)"\s*>\s*(\w+)\s*<\/Nullable>/gi, (whole, condition: string, value: string) => {
    const result = evaluateCondition(condition);
    if (result === undefined) return whole;
    if (result && chosen === undefined) chosen = value;
    return '';
  });
  return chosen === undefined ? rest : `${rest}\n<Nullable>${chosen}</Nullable>`;
}

function evaluateCondition(condition: string): boolean | undefined {
  const values: Readonly<Record<string, string>> = { Nullable: '', IsTestProject: '' };
  let result = true;
  for (const clause of condition.split(/\s+and\s+/i)) {
    const match = /^\s*'\$\((\w+)\)'\s*(==|!=)\s*'([^']*)'\s*$/.exec(clause);
    if (match === null || !((match[1] as string) in values)) return undefined;
    const equal = values[match[1] as string] === match[3];
    result &&= match[2] === '==' ? equal : !equal;
  }
  return result;
}

function isProperty(member: CsShapeMember): boolean {
  if (member.modifiers.includes('static') || member.modifiers.includes('const')) return false;
  const ignore = member.attributes.find((attribute) => attribute.name === 'JsonIgnore');
  if (ignore !== undefined && !ignore.args.some((arg) => /WhenWriting(?:Null|Default)|Never/.test(arg.text))) return false;
  if (member.origin === 'parameter') return true;
  const included = member.attributes.some((attribute) => attribute.name === 'JsonInclude' || attribute.name === 'JsonProperty' || attribute.name === 'JsonPropertyName');
  if (member.origin === 'field') return included && !member.modifiers.includes('static');
  return member.readable && (member.modifiers.includes('public') || included);
}

/** `List<Item>` → `{ type: 'Item', list: true }`; `byte[]` is base64 text; dictionaries have no element shape. */
function elementOf(type: string): { readonly type?: string; readonly list: boolean } {
  const text = type.replace(/\?$/, '');
  if (text.endsWith('[]')) {
    const inner = text.slice(0, -2);
    return inner === 'byte' || inner === 'Byte' ? { list: false } : { type: inner.replace(/\?$/, ''), list: true };
  }
  const { base, args } = genericParts(text);
  const simple = base.split('.').pop() as string;
  if (COLLECTIONS.has(simple)) return args.length === 1 ? { type: (args[0] as string).replace(/\?$/, ''), list: true } : { list: true };
  if (args.length > 0 && /Dictionary$/.test(simple)) return { list: false };
  return { type: text, list: false };
}
