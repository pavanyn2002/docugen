import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, namedChildren, syntaxErrors, withTreeSync } from '../../parse/tree-sitter.js';
import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import type { PhpClassLocator } from '../php-classes.js';
import { classDeclaration, parentNameOf } from '../php-classes.js';
import { argumentAt, argumentsOf, attributesOf, evaluate, importsOf, namespaceOf, resolveClassName, stringOf } from '../php-tree.js';
import type { PhpAttribute, PhpEvalContext } from '../php-tree.js';
import type { NestedRead, NestedRoot } from './common.js';
import { collectNested, fillEntryShapes, memo, mergeInherited, shapeField, withFields } from './common.js';
import { returnedEntries } from './php-arrays.js';
import type { ArrayReader, EntrySet, KeyedEntry } from './php-arrays.js';
import { eitherRule, ruleEntry, ruleFields } from './php-rules.js';
import type { RuleEntry } from './php-rules.js';

/**
 * Fields of the PHP shapes the Laravel and Symfony readers name:
 *
 * - `form-request`: the keys of the FormRequest's `rules()` (see php-rules.ts).
 * - `json-resource`: the keys of the JsonResource's `toArray()`, type `mixed`
 *   unless the value says more (a literal, a cast, a nested resource);
 *   `$this->when(...)`, `whenLoaded(...)` and the other conditional helpers
 *   make a key optional. `json-resource-collection` keeps its name only: the
 *   payload is a list, which a shape cannot say.
 * - `symfony-request-payload`: the `#[MapRequestPayload]` class's constructor
 *   parameters, public properties and setters, with their declared types.
 *
 * A parent class in the repository is read too; one outside it (other than
 * the framework base class) makes the shape incomplete.
 */

const FORM_REQUEST = 'Illuminate\\Foundation\\Http\\FormRequest';
const JSON_RESOURCE = new Set(['Illuminate\\Http\\Resources\\Json\\JsonResource']);
const RESOURCE_COLLECTION = new Set([
  'Illuminate\\Http\\Resources\\Json\\ResourceCollection',
  'Illuminate\\Http\\Resources\\Json\\AnonymousResourceCollection',
]);
const MAX_PARENTS = 8;

/** `$this->when($c, $v)` and friends: the key is sent on some requests only. Value: index of the value argument. */
const CONDITIONAL_HELPERS: ReadonlyMap<string, number | undefined> = new Map([
  ['when', 1],
  ['unless', 1],
  ['whenHas', 1],
  ['whenNotNull', 0],
  ['whenNull', 0],
  ['whenLoaded', 1],
  ['whenCounted', 1],
  ['whenAggregated', undefined],
  ['whenExistsLoaded', 1],
  ['whenPivotLoaded', 1],
  ['whenPivotLoadedAs', 2],
]);
const MERGE_HELPERS: ReadonlyMap<string, boolean> = new Map([
  ['merge', false],
  ['mergeWhen', true],
  ['mergeUnless', true],
]);
const CASTS: ReadonlyMap<string, string> = new Map([
  ['int', 'int'],
  ['integer', 'int'],
  ['float', 'float'],
  ['double', 'float'],
  ['real', 'float'],
  ['string', 'string'],
  ['bool', 'bool'],
  ['boolean', 'bool'],
  ['array', 'array'],
  ['object', 'object'],
]);
const REQUIRED_ATTRIBUTES = new Set(['NotBlank', 'NotNull']);

/** A class declaration and what is needed to read names in its file. Valid inside one `withTreeSync`. */
interface ClassScope {
  readonly className: string;
  readonly file: string;
  readonly declaration: SyntaxNode;
  readonly context: PhpEvalContext;
  readonly methods: ReadonlyMap<string, SyntaxNode>;
  readonly syntaxError: boolean;
  /** Fully qualified parent class, when it extends one. */
  readonly parent?: string;
}

/** The class a field's `shape` names: read as `kind` from `file`. */
interface PhpTarget {
  readonly kind: string;
  readonly file: string;
  /** Short class name, as the endpoint readers name shapes. */
  readonly name: string;
}

/** A read with the classes its fields' `shape` names resolved to. */
type PhpRead = NestedRead<PhpTarget>;

const NO_NESTED: ReadonlyMap<string, PhpTarget> = new Map();

/**
 * Entries with their shapes' fields, and the nested classes those fields name
 * (for `EndpointsResult.shapes`), named like the endpoint readers' shapes: the
 * short class name, the parent's kind and the declaring file.
 */
export function fillPhpShapes(entries: readonly EndpointEntry[], locator: PhpClassLocator): { entries: EndpointEntry[]; shapes: ShapeRef[] } {
  const reader = new PhpShapeReader(locator);
  const roots: NestedRoot<PhpTarget>[] = [];
  const filled = fillEntryShapes(entries, (shape, _entry, role) => {
    const read = reader.read(shape);
    if (read !== undefined && shape.kind !== undefined) roots.push({ kind: shape.kind, role, read });
    return withFields(shape, read);
  });
  const shapes = collectNested(roots, {
    id: (target) => `${target.kind}\0${target.file}\0${target.name}`,
    read: (target) => reader.target(target),
    ref: (name, kind, target) => ({ name, kind, source: { file: target.file } }),
  });
  return { entries: filled, shapes };
}

class PhpShapeReader {
  private readonly cached: (key: string) => PhpRead | undefined;

  constructor(private readonly locator: PhpClassLocator) {
    this.cached = memo((key) => {
      const [kind, file, name] = key.split('\0') as [string, string, string];
      return this.compute(kind, file, name);
    });
  }

  read(shape: ShapeRef): PhpRead | undefined {
    if (shape.source === undefined) return undefined;
    return this.cached(`${shape.kind ?? ''}\0${shape.source.file}\0${shape.name}`);
  }

  /** A nested class, read like an endpoint shape of the same kind. */
  target(target: PhpTarget): PhpRead | undefined {
    return this.cached(`${target.kind}\0${target.file}\0${target.name}`);
  }

  /** Nothing certain read (no field, and not complete) counts as not read. */
  private compute(kind: string, file: string, name: string): PhpRead | undefined {
    const read = this.computeRaw(kind, file, name);
    return read === undefined || (read.fields.length === 0 && !read.complete) ? undefined : read;
  }

  private computeRaw(kind: string, file: string, name: string): PhpRead | undefined {
    switch (kind) {
      case 'form-request': {
        const set = this.returned(file, name, 'rules', FORM_REQUEST, (scope) => this.ruleReader(scope));
        return set === undefined ? undefined : { ...ruleFields(set), nested: NO_NESTED };
      }
      case 'json-resource': {
        const set = this.returned(file, name, 'toArray', undefined, (scope) => this.resourceReader(scope));
        if (set === undefined) return undefined;
        const fields = set.entries.map((entry) => entry.field);
        return { fields, complete: set.complete, nested: nestedOf(fields, set.entries) };
      }
      case 'symfony-request-payload':
        return this.payload(file, name, 0);
      default:
        return undefined;
    }
  }

  /** Runs `read` on the class `name` (short or fully qualified) declared in `file`. */
  private withClass<T>(file: string, name: string, read: (scope: ClassScope) => T): T | undefined {
    const text = this.locator.read(file);
    if (text === undefined) return undefined;
    return withTreeSync('php', text, (root) => {
      const declaration = classDeclaration(root, name);
      if (declaration === undefined) return undefined;
      const namespace = namespaceOf(root);
      const className = [namespace, field(declaration, 'name')?.text ?? ''].filter((part) => part.length > 0).join('\\');
      const context: PhpEvalContext = {
        file,
        appDir: '',
        namespace,
        imports: importsOf(root),
        env: new Map(),
        self: className,
        classConstant: (owner, constant) => this.locator.constantOf(owner, constant),
      };
      const parentName = parentNameOf(declaration);
      const parent = parentName === undefined ? undefined : resolveClassName(parentName, context);
      const methods = new Map<string, SyntaxNode>();
      for (const member of namedChildren(field(declaration, 'body') ?? declaration)) {
        const memberName = member.type === 'method_declaration' ? field(member, 'name')?.text : undefined;
        if (memberName !== undefined) methods.set(memberName, member);
      }
      return read({ className, file, declaration, context, methods, syntaxError: syntaxErrors(root, 1).length > 0, ...(parent === undefined ? {} : { parent }) });
    });
  }

  /**
   * The array `method` returns in class `name`, or in the nearest parent in
   * the repository that declares it. Reaching `base` (the framework class)
   * without one means nothing was read.
   */
  private returned<E extends KeyedEntry>(
    file: string,
    name: string,
    method: string,
    base: string | undefined,
    makeReader: (scope: ClassScope) => ArrayReader<E>,
    depth = 0,
  ): EntrySet<E> | undefined {
    if (depth > MAX_PARENTS) return undefined;
    return this.withClass(file, name, (scope) => {
      const own = scope.methods.get(method);
      if (own === undefined) {
        const parentFile = scope.parent === undefined || scope.parent === base ? undefined : this.locator.factsOf(scope.parent)?.file;
        return parentFile === undefined ? undefined : this.returned(parentFile, scope.parent as string, method, base, makeReader, depth + 1);
      }
      const reader = makeReader(scope);
      const parent = (called: string): EntrySet<E> | undefined => {
        const parentFile = scope.parent === undefined ? undefined : this.locator.factsOf(scope.parent)?.file;
        return parentFile === undefined ? undefined : this.returned(parentFile, scope.parent as string, called, base, makeReader, depth + 1);
      };
      const set = returnedEntries(own, { ...reader, parent });
      return set === undefined || !scope.syntaxError ? set : { ...set, complete: false };
    });
  }

  private ruleReader(scope: ClassScope): ArrayReader<RuleEntry> {
    return {
      context: scope.context,
      methods: scope.methods,
      entry: (key, value, conditional) => ruleEntry(key, value, conditional, scope.context),
      parent: () => undefined,
      either: eitherRule,
    };
  }

  private resourceReader(scope: ClassScope): ArrayReader<ResourceEntry> {
    const entry = (key: string, value: SyntaxNode, conditional: boolean): ResourceEntry => {
      const helper = conditionalHelper(value);
      const shown = helper === undefined ? value : helper.value;
      const { target, ...described } = shown === undefined ? { type: 'mixed' } : this.describeValue(shown, scope);
      const optional = conditional || helper !== undefined;
      const resourceField = shapeField({ name: key, ...described, optional });
      return { key, conditional: optional, field: resourceField, ...(target === undefined || resourceField.shape === undefined ? {} : { target }) };
    };
    return {
      context: scope.context,
      methods: scope.methods,
      entry,
      positional: (value, conditional, read) => {
        const call = value.type === 'member_call_expression' && field(value, 'object')?.text === '$this' ? field(value, 'name')?.text : undefined;
        const merging = call === undefined ? undefined : MERGE_HELPERS.get(call);
        if (merging === undefined) return undefined;
        const args = argumentsOf(value);
        const array = argumentAt(args, merging ? 1 : 0)?.value;
        const set = array === undefined ? undefined : read(array);
        if (set === undefined) return undefined;
        const optional = merging || conditional;
        const entries = set.entries.map((item) => (optional ? { ...item, conditional: true, field: { ...item.field, optional: true } } : item));
        return { entries, complete: set.complete };
      },
      parent: () => undefined,
      // The key is sent either way; it is optional when either value may leave it out.
      either: (a, b) => {
        const optional = a.field.optional === true || b.field.optional === true;
        return { ...b, conditional: a.conditional && b.conditional, field: { ...b.field, ...(optional ? { optional: true } : {}) } };
      },
    };
  }

  /** Type, list and nested shape of a resource value as far as the code shows them. */
  private describeValue(node: SyntaxNode, scope: ClassScope): Described {
    switch (node.type) {
      case 'string':
      case 'encapsed_string':
        return { type: 'string' };
      case 'integer':
        return { type: 'int' };
      case 'float':
        return { type: 'float' };
      case 'boolean':
        return { type: 'bool' };
      case 'array_creation_expression':
        return { type: 'array' };
      case 'cast_expression': {
        const cast = field(node, 'type')?.text.replace(/[()\s]/g, '').toLowerCase() ?? '';
        return { type: CASTS.get(cast) ?? 'mixed' };
      }
      case 'object_creation_expression':
      case 'scoped_call_expression':
        return this.nestedResource(node, scope) ?? { type: 'mixed' };
      default:
        return { type: 'mixed' };
    }
  }

  /** `new UserResource($u)`, `UserResource::make($u)`, `UserResource::collection($us)`. */
  private nestedResource(node: SyntaxNode, scope: ClassScope): Described | undefined {
    let written: string | undefined;
    let list = false;
    if (node.type === 'object_creation_expression') {
      written = namedChildren(node).find((child) => child.type === 'name' || child.type === 'qualified_name')?.text;
    } else {
      const name = field(node, 'name')?.text;
      if (name !== 'make' && name !== 'collection') return undefined;
      list = name === 'collection';
      written = field(node, 'scope')?.text;
    }
    const className = written === undefined ? undefined : resolveClassName(written, scope.context);
    const facts = className === undefined ? undefined : this.locator.factsOf(className);
    if (className === undefined || facts === undefined) return undefined;
    const short = className.split('\\').pop() as string;
    if (this.locator.extendsAny(className, RESOURCE_COLLECTION)) return { type: short, list: true };
    if (!this.locator.extendsAny(className, JSON_RESOURCE)) return undefined;
    return { type: short, ...(list ? { list: true } : {}), shape: short, target: { kind: 'json-resource', file: facts.file, name: short } };
  }

  /** A `#[MapRequestPayload]` class: what Symfony's serializer fills from the request body. */
  private payload(file: string, name: string, depth: number): PhpRead | undefined {
    if (depth > MAX_PARENTS) return undefined;
    return this.withClass(file, name, (scope) => {
      let complete = !scope.syntaxError;
      let inherited: readonly ShapeField[] = [];
      let inheritedNested: ReadonlyMap<string, PhpTarget> = NO_NESTED;
      if (scope.parent !== undefined) {
        const parentFile = this.locator.factsOf(scope.parent)?.file;
        const parent = parentFile === undefined ? undefined : this.payload(parentFile, scope.parent, depth + 1);
        if (parent === undefined) complete = false;
        else {
          inherited = parent.fields;
          inheritedNested = parent.nested;
          complete &&= parent.complete;
        }
      }
      const own = payloadFields(scope, (type) => this.payloadShape(type, scope));
      if (own.serializedPath) complete = false;
      const fields = mergeInherited(inherited, own.fields);
      const targets = [...inheritedNested].map(([shape, target]) => ({ field: { shape }, target }));
      return { fields, complete, nested: nestedOf(fields, [...own.targets, ...targets]) };
    });
  }

  /** The class in the repository a property's type names; enums are not shapes. */
  private payloadShape(type: string, scope: ClassScope): PhpTarget | undefined {
    const bare = type.replace(/^\?/, '');
    if (!/^\\?[A-Z][\w\\]*$/.test(bare)) return undefined;
    const className = resolveClassName(bare, scope.context);
    const facts = className === undefined ? undefined : this.locator.factsOf(className);
    if (className === undefined || facts === undefined) return undefined;
    const short = className.split('\\').pop() as string;
    const text = this.locator.read(facts.file) ?? '';
    return new RegExp(`\\benum\\s+${short}\\b`).test(text) ? undefined : { kind: 'symfony-request-payload', file: facts.file, name: short };
  }
}

/** What the code shows of a resource value; `target` is the class `shape` names. */
interface Described {
  readonly type: string;
  readonly list?: boolean;
  readonly shape?: string;
  readonly target?: PhpTarget;
}

interface ResourceEntry extends KeyedEntry {
  readonly field: ShapeField;
  readonly target?: PhpTarget;
}

/** The first target for each `shape` the final fields still name. */
function nestedOf(fields: readonly ShapeField[], found: readonly { readonly field: { readonly shape?: string }; readonly target?: PhpTarget }[]): ReadonlyMap<string, PhpTarget> {
  const named = new Set(fields.map((item) => item.shape).filter((shape): shape is string => shape !== undefined));
  const nested = new Map<string, PhpTarget>();
  for (const item of found) {
    const shape = item.field.shape;
    if (shape !== undefined && item.target !== undefined && named.has(shape) && !nested.has(shape)) nested.set(shape, item.target);
  }
  return nested;
}

/** The value argument of `$this->when(...)` and the other conditional helpers, or undefined for any other value. */
function conditionalHelper(node: SyntaxNode): { value?: SyntaxNode } | undefined {
  if (node.type !== 'member_call_expression' || field(node, 'object')?.text !== '$this') return undefined;
  const name = field(node, 'name')?.text ?? '';
  if (!CONDITIONAL_HELPERS.has(name)) return undefined;
  const position = CONDITIONAL_HELPERS.get(name);
  const value = position === undefined ? undefined : argumentAt(argumentsOf(node), position)?.value;
  return value === undefined ? {} : { value };
}

function shortName(attribute: PhpAttribute): string {
  return attribute.name.split('\\').pop() as string;
}

/** Fields of one payload class, own members only, constructor parameters first. */
function payloadFields(
  scope: ClassScope,
  shapeOf: (type: string) => PhpTarget | undefined,
): { fields: ShapeField[]; serializedPath: boolean; targets: { field: ShapeField; target: PhpTarget }[] } {
  const fields: ShapeField[] = [];
  const targets: { field: ShapeField; target: PhpTarget }[] = [];
  let serializedPath = false;
  const body = field(scope.declaration, 'body');
  const members = body === undefined ? [] : namedChildren(body);
  const propertyNodes = new Map<string, SyntaxNode[]>();
  for (const member of members.filter((item) => item.type === 'property_declaration')) {
    for (const element of namedChildren(member).filter((child) => child.type === 'property_element')) {
      const name = field(element, 'name')?.text.replace(/^\$/, '');
      if (name !== undefined) propertyNodes.set(name, [member]);
    }
  }
  const add = (node: SyntaxNode, name: string, type: SyntaxNode | undefined, required: boolean): void => {
    // A setter's serializer attributes sit on the property it sets.
    const attributes = [...attributesOf(node), ...(node.type === 'method_declaration' ? (propertyNodes.get(name) ?? []).flatMap(attributesOf) : [])];
    if (attributes.some((attribute) => shortName(attribute) === 'Ignore')) return;
    if (attributes.some((attribute) => shortName(attribute) === 'SerializedPath')) serializedPath = true;
    const serialized = attributes.find((attribute) => shortName(attribute) === 'SerializedName');
    const wire = serialized === undefined ? undefined : stringOf(evaluate(argumentAt(serialized.args, 0, 'serializedName')?.value, scope.context));
    const written = type?.text.replace(/\s+/g, '') ?? 'mixed';
    const nullable = written.startsWith('?') || written.split('|').includes('null') || written === 'mixed';
    const validated = attributes.some((attribute) => REQUIRED_ATTRIBUTES.has(shortName(attribute)));
    const list = /^\??(array|iterable)$/i.test(written);
    const target = shapeOf(written);
    const field = shapeField({
      name: wire ?? name,
      type: written,
      optional: !(required || validated),
      nullable: nullable && !validated,
      list,
      ...(target === undefined ? {} : { shape: target.name }),
    });
    const at = fields.findIndex((item) => item.name === field.name);
    if (at === -1) {
      fields.push(field);
      if (target !== undefined) targets.push({ field, target });
    }
  };

  const constructor = members.find((member) => member.type === 'method_declaration' && field(member, 'name')?.text === '__construct');
  const parameters = constructor === undefined ? undefined : field(constructor, 'parameters');
  for (const parameter of parameters === undefined ? [] : namedChildren(parameters)) {
    if (parameter.type !== 'simple_parameter' && parameter.type !== 'property_promotion_parameter') continue;
    const name = field(parameter, 'name')?.text.replace(/^\$/, '');
    if (name === undefined) continue;
    const type = field(parameter, 'type');
    const nullableType = type === undefined || /^\?|\bnull\b|^mixed$/i.test(type.text);
    // The serializer throws when a constructor argument with no default and no null is missing.
    add(parameter, name, type, field(parameter, 'default_value') === undefined && !nullableType);
  }
  for (const member of members) {
    if (member.type === 'property_declaration') {
      const modifiers = namedChildren(member).map((child) => child.text);
      if (!modifiers.includes('public') || modifiers.includes('static')) continue;
      for (const element of namedChildren(member).filter((child) => child.type === 'property_element')) {
        const name = field(element, 'name')?.text.replace(/^\$/, '');
        if (name !== undefined) add(member, name, field(member, 'type'), false);
      }
    } else if (member.type === 'method_declaration') {
      const methodName = field(member, 'name')?.text ?? '';
      const visibility = namedChildren(member).find((child) => child.type === 'visibility_modifier')?.text ?? 'public';
      const setterParameters = namedChildren(field(member, 'parameters') ?? member).filter((child) => child.type === 'simple_parameter');
      if (!/^set[A-Z]/.test(methodName) || visibility !== 'public' || setterParameters.length !== 1) continue;
      const property = methodName.charAt(3).toLowerCase() + methodName.slice(4);
      add(member, property, field(setterParameters[0] as SyntaxNode, 'type'), false);
    }
  }
  return { fields, serializedPath, targets };
}
