import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, namedChildren, syntaxErrors, withTreeSync } from '../../parse/tree-sitter.js';
import type { EndpointEntry, ShapeField, ShapeRef } from '../../types/entries.js';
import type { PhpClassLocator } from '../php-classes.js';
import { classDeclaration, parentNameOf } from '../php-classes.js';
import { argumentAt, argumentsOf, attributesOf, evaluate, importsOf, namespaceOf, resolveClassName, stringOf } from '../php-tree.js';
import type { PhpAttribute, PhpEvalContext } from '../php-tree.js';
import type { ShapeFields } from './common.js';
import { fillEntryShapes, memo, mergeInherited, shapeField, withFields } from './common.js';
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

export function fillPhpShapes(entries: readonly EndpointEntry[], locator: PhpClassLocator): EndpointEntry[] {
  const reader = new PhpShapeReader(locator);
  return fillEntryShapes(entries, (shape) => withFields(shape, reader.read(shape)));
}

class PhpShapeReader {
  private readonly cached: (key: string) => ShapeFields | undefined;

  constructor(private readonly locator: PhpClassLocator) {
    this.cached = memo((key) => {
      const [kind, file, name] = key.split('\0') as [string, string, string];
      return this.compute(kind, file, name);
    });
  }

  read(shape: ShapeRef): ShapeFields | undefined {
    if (shape.source === undefined) return undefined;
    return this.cached(`${shape.kind ?? ''}\0${shape.source.file}\0${shape.name}`);
  }

  /** Nothing certain read (no field, and not complete) counts as not read. */
  private compute(kind: string, file: string, name: string): ShapeFields | undefined {
    const read = this.computeRaw(kind, file, name);
    return read === undefined || (read.fields.length === 0 && !read.complete) ? undefined : read;
  }

  private computeRaw(kind: string, file: string, name: string): ShapeFields | undefined {
    switch (kind) {
      case 'form-request': {
        const set = this.returned(file, name, 'rules', FORM_REQUEST, (scope) => this.ruleReader(scope));
        return set === undefined ? undefined : ruleFields(set);
      }
      case 'json-resource': {
        const set = this.returned(file, name, 'toArray', undefined, (scope) => this.resourceReader(scope));
        return set === undefined ? undefined : { fields: set.entries.map((entry) => entry.field), complete: set.complete };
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
      const described = shown === undefined ? { type: 'mixed' } : this.describeValue(shown, scope);
      const optional = conditional || helper !== undefined;
      return { key, conditional: optional, field: shapeField({ name: key, ...described, optional }) };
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
  private describeValue(node: SyntaxNode, scope: ClassScope): { type: string; list?: boolean; shape?: string } {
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
  private nestedResource(node: SyntaxNode, scope: ClassScope): { type: string; list?: boolean; shape?: string } | undefined {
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
    if (className === undefined || this.locator.factsOf(className) === undefined) return undefined;
    const short = className.split('\\').pop() as string;
    if (this.locator.extendsAny(className, RESOURCE_COLLECTION)) return { type: short, list: true };
    if (!this.locator.extendsAny(className, JSON_RESOURCE)) return undefined;
    return { type: short, ...(list ? { list: true } : {}), shape: short };
  }

  /** A `#[MapRequestPayload]` class: what Symfony's serializer fills from the request body. */
  private payload(file: string, name: string, depth: number): ShapeFields | undefined {
    if (depth > MAX_PARENTS) return undefined;
    return this.withClass(file, name, (scope) => {
      let complete = !scope.syntaxError;
      let inherited: readonly ShapeField[] = [];
      if (scope.parent !== undefined) {
        const parentFile = this.locator.factsOf(scope.parent)?.file;
        const parent = parentFile === undefined ? undefined : this.payload(parentFile, scope.parent, depth + 1);
        if (parent === undefined) complete = false;
        else {
          inherited = parent.fields;
          complete &&= parent.complete;
        }
      }
      const own = payloadFields(scope, (type) => this.payloadShape(type, scope));
      if (own.serializedPath) complete = false;
      return { fields: mergeInherited(inherited, own.fields), complete };
    });
  }

  /** The short name of a class in the repository a property's type names; enums are not shapes. */
  private payloadShape(type: string, scope: ClassScope): string | undefined {
    const bare = type.replace(/^\?/, '');
    if (!/^\\?[A-Z][\w\\]*$/.test(bare)) return undefined;
    const className = resolveClassName(bare, scope.context);
    const facts = className === undefined ? undefined : this.locator.factsOf(className);
    if (className === undefined || facts === undefined) return undefined;
    const short = className.split('\\').pop() as string;
    const text = this.locator.read(facts.file) ?? '';
    return new RegExp(`\\benum\\s+${short}\\b`).test(text) ? undefined : short;
  }
}

interface ResourceEntry extends KeyedEntry {
  readonly field: ShapeField;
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
function payloadFields(scope: ClassScope, shapeOf: (type: string) => string | undefined): { fields: ShapeField[]; serializedPath: boolean } {
  const fields: ShapeField[] = [];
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
    const shape = shapeOf(written);
    const field = shapeField({
      name: wire ?? name,
      type: written,
      optional: !(required || validated),
      nullable: nullable && !validated,
      list,
      ...(shape === undefined ? {} : { shape }),
    });
    const at = fields.findIndex((item) => item.name === field.name);
    if (at === -1) fields.push(field);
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
  return { fields, serializedPath };
}
