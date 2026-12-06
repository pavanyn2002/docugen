import type { ShapeField } from '../../types/entries.js';
import { literalString, ts } from '../../util/ts-ast.js';
import { MAX_DEPTH, mergeFields, partial, propertyName, required, sourceOf, textOf, unwrapExpression } from './ts-context.js';
import type { Read, ShapeContext } from './ts-context.js';
import type { TsModule } from './ts-modules.js';

/**
 * Object shapes declared as runtime schemas: zod (`z.object({...})` and the
 * statically resolvable `.extend/.merge/.pick/.omit/.partial/.required`),
 * Joi (`Joi.object({...})`, keys optional unless `.required()`), and JSON
 * schema object literals (`{ type: 'object', properties, required }`, as
 * Fastify routes use). Anything else in a chain makes the shape incomplete
 * rather than guessed.
 */

interface Step {
  readonly name: string;
  readonly args: readonly ts.Expression[];
}

/** `base.a(x).b(y)` → base and the calls in application order. */
function chainOf(expression: ts.Expression): { base: ts.Expression; steps: Step[] } {
  const steps: Step[] = [];
  let current = unwrapExpression(expression);
  while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    steps.unshift({ name: current.expression.name.text, args: current.arguments });
    current = unwrapExpression(current.expression.expression);
  }
  return { base: current, steps };
}

/** True for `z`, `zod`, `z.coerce`, or a namespace / named import from zod. */
function isZodNamespace(module: TsModule, expression: ts.Expression): boolean {
  // `z.coerce.number()`, `z.iso.datetime()`: a namespace inside zod's.
  if (ts.isPropertyAccessExpression(expression) && ['coerce', 'iso', 'string_format'].includes(expression.name.text)) return isZodNamespace(module, expression.expression);
  if (!ts.isIdentifier(expression)) return false;
  const imported = module.bindings.imports.get(expression.text);
  if (imported !== undefined) return /^zod(\/|$)/.test(imported.specifier);
  return expression.text === 'z';
}

/** `object({...})` called as an import from zod (`import { object } from 'zod'`). */
function zodImportedCall(module: TsModule, expression: ts.Expression): string | undefined {
  if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return undefined;
  const imported = module.bindings.imports.get(expression.expression.text);
  return imported !== undefined && /^zod(\/|$)/.test(imported.specifier) ? imported.importedName : undefined;
}

const isJoi = (module: TsModule, expression: ts.Expression): boolean => {
  if (!ts.isIdentifier(expression)) return false;
  const imported = module.bindings.imports.get(expression.text);
  return imported !== undefined ? /^(joi|@hapi\/joi)$/.test(imported.specifier) : expression.text === 'Joi';
};

/** Methods that change neither the fields nor whether they may be absent. */
const NEUTRAL = new Set([
  'strict', 'strip', 'passthrough', 'nonstrict', 'describe', 'refine', 'superRefine', 'brand', 'readonly', 'openapi', 'meta',
  'transform', 'pipe', 'catchall', 'check', 'options', 'label', 'description', 'messages', 'prefs', 'id', 'example',
  // Joi object-level constraints between keys; each key keeps its own optionality.
  'rename', 'with', 'without', 'xor', 'or', 'nand', 'oxor',
]);

/** Read a schema value as an object shape. */
export async function readSchemaValue(context: ShapeContext, module: TsModule, expression: ts.Expression, depth: number): Promise<Read | undefined> {
  const value = unwrapExpression(expression);
  if (ts.isObjectLiteralExpression(value)) return readJsonSchema(module, value);
  const { base, steps } = chainOf(value);

  let read: Read | undefined;
  let rest = steps;
  if (isZodNamespace(module, base) && steps[0] !== undefined) {
    const [constructor, ...others] = steps;
    rest = others;
    read = await zodConstructor(context, module, constructor.name, constructor.args, value, depth);
  } else if (zodImportedCall(module, base) !== undefined && ts.isCallExpression(base)) {
    read = await zodConstructor(context, module, zodImportedCall(module, base) as string, base.arguments, value, depth);
  } else if (isJoi(module, base) && steps[0] !== undefined) {
    const [constructor, ...others] = steps;
    rest = others;
    if (constructor.name !== 'object') return undefined;
    const keys = constructor.args[0];
    read = keys === undefined ? { fields: [], complete: true, kind: 'joi', source: sourceOf(module, value) } : await joiKeys(module, keys, value);
  } else if (ts.isIdentifier(base)) {
    const found = await context.find(module, base.text);
    read = found === undefined ? undefined : await context.readFound(found, depth);
  } else if (ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.expression)) {
    // `schemas.create`: a property of an object literal of schemas, or a name in a namespace import.
    read = await memberValue(context, module, base.expression.text, base.name.text, depth);
  }
  if (read === undefined) return undefined;
  for (const step of rest) {
    const next = await applyStep(context, module, read, step, depth);
    if (next === undefined) return undefined;
    read = next;
  }
  return read;
}

async function memberValue(context: ShapeContext, module: TsModule, owner: string, member: string, depth: number): Promise<Read | undefined> {
  const found = await context.find(module, owner);
  if (found !== undefined && ts.isVariableDeclaration(found.node) && found.node.initializer !== undefined) {
    const object = unwrapExpression(found.node.initializer);
    if (!ts.isObjectLiteralExpression(object)) return undefined;
    for (const property of object.properties) {
      if (ts.isPropertyAssignment(property) && propertyName(property.name) === member) {
        return readSchemaValue(context, found.module, property.initializer, depth);
      }
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === member) {
        return readSchemaValue(context, found.module, property.name, depth);
      }
    }
    return undefined;
  }
  const namespace = await context.namespace(module, owner);
  if (namespace === undefined) return undefined;
  const inner = await context.find(namespace, member);
  return inner === undefined ? undefined : context.readFound(inner, depth);
}

/** `z.object({...})` and its variants; undefined for a schema that is not an object. */
async function zodConstructor(context: ShapeContext, module: TsModule, name: string, args: readonly ts.Expression[], node: ts.Node, depth: number): Promise<Read | undefined> {
  if (!['object', 'strictObject', 'looseObject'].includes(name)) return undefined;
  const shape = args[0] === undefined ? undefined : unwrapExpression(args[0]);
  if (shape === undefined) return { fields: [], complete: true, kind: 'zod', source: sourceOf(module, node) };
  if (!ts.isObjectLiteralExpression(shape)) return { fields: [], complete: false, kind: 'zod', source: sourceOf(module, node) };
  const { fields, complete } = await zodProperties(context, module, shape, depth);
  return { fields, complete, kind: 'zod', source: sourceOf(module, node) };
}

/** A zod shape written as a plain object literal (`createZodDto({ force: z.boolean() })`). */
export async function readZodShapeLiteral(context: ShapeContext, module: TsModule, shape: ts.ObjectLiteralExpression, depth: number): Promise<Read> {
  const { fields, complete } = await zodProperties(context, module, shape, depth);
  return { fields, complete, kind: 'zod', source: sourceOf(module, shape) };
}

async function zodProperties(context: ShapeContext, module: TsModule, shape: ts.ObjectLiteralExpression, depth: number): Promise<{ fields: ShapeField[]; complete: boolean }> {
  let fields: ShapeField[] = [];
  let complete = true;
  for (const property of shape.properties) {
    if (ts.isSpreadAssignment(property)) {
      // `...Base.shape`: the fields of another object schema.
      const spread = unwrapExpression(property.expression);
      const owner = ts.isPropertyAccessExpression(spread) && spread.name.text === 'shape' ? spread.expression : undefined;
      const read = owner === undefined ? undefined : await readSchemaValue(context, module, owner, depth);
      if (read === undefined) complete = false;
      else {
        fields = mergeFields(fields, read.fields);
        complete &&= read.complete;
      }
      continue;
    }
    const name = ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) ? propertyName(property.name) : undefined;
    if (name === undefined) { complete = false; continue; }
    const initializer = ts.isPropertyAssignment(property) ? property.initializer : (property as ts.ShorthandPropertyAssignment).name;
    const field = await zodField(context, module, initializer, depth);
    if (!field.known) complete = false;
    fields = mergeFields(fields, [{ name, ...field.field }]);
  }
  return { fields, complete };
}

interface FieldRead {
  readonly field: Omit<ShapeField, 'name'>;
  /** False when the field's base schema could not be read, so its flags may be wrong. */
  readonly known: boolean;
}


/** One property of a zod object: its base type and the modifiers around it. */
async function zodField(context: ShapeContext, module: TsModule, expression: ts.Expression, depth: number): Promise<FieldRead> {
  const { base, steps } = chainOf(expression);
  let type: string;
  let optional = false;
  let nullable = false;
  let list = false;
  let shape: string | undefined;
  let known = true;
  let modifiers = steps;
  const imported = zodImportedCall(module, base);
  if ((isZodNamespace(module, base) && steps[0] !== undefined) || imported !== undefined) {
    const constructor = imported !== undefined && ts.isCallExpression(base) ? { name: imported, args: base.arguments } : steps[0] as Step;
    modifiers = imported !== undefined ? steps : steps.slice(1);
    const described = await zodBaseType(context, module, constructor, depth);
    ({ type, known } = described);
    list = described.list;
    shape = described.shape;
    optional = described.optional;
    nullable = described.nullable;
  } else if (ts.isIdentifier(base)) {
    // Another schema by name: a nested object shape, or a scalar schema whose flags carry over.
    type = base.text;
    const found = await context.find(module, base.text);
    if (found !== undefined && ts.isVariableDeclaration(found.node) && found.node.initializer !== undefined && depth < MAX_DEPTH) {
      const inner = await zodField(context, found.module, found.node.initializer, depth + 1);
      optional = inner.field.optional === true;
      nullable = inner.field.nullable === true;
      list = inner.field.list === true;
      shape = await context.nested(module, base.text, depth + 1);
      known = inner.known || shape !== undefined;
    } else {
      known = found !== undefined && !ts.isVariableDeclaration(found.node) ? true : false;
    }
  } else {
    type = textOf(base);
    known = false;
  }
  for (const step of modifiers) {
    if (step.name === 'optional' || step.name === 'default' || step.name === 'catch' || step.name === 'prefault') optional = true;
    else if (step.name === 'nullable') nullable = true;
    else if (step.name === 'nullish') { optional = true; nullable = true; }
    else if (step.name === 'array') { list = true; type = `${type}[]`; }
    // `.or(z.null())` and the like widen the type in ways the modifiers above do not show.
    else if (step.name === 'or' || step.name === 'and') known = false;
  }
  return {
    field: {
      type,
      ...(optional ? { optional: true } : {}),
      ...(nullable ? { nullable: true } : {}),
      ...(list ? { list: true } : {}),
      ...(shape === undefined ? {} : { shape }),
    },
    known,
  };
}

async function zodBaseType(
  context: ShapeContext,
  module: TsModule,
  constructor: Step,
  depth: number,
): Promise<{ type: string; known: boolean; list: boolean; shape?: string; optional: boolean; nullable: boolean }> {
  const plain = { known: true, list: false, optional: false, nullable: false };
  const [first] = constructor.args;
  switch (constructor.name) {
    case 'array': {
      if (first === undefined) return { ...plain, type: 'unknown[]', list: true };
      const inner = await zodField(context, module, first, depth);
      return { type: `${inner.field.type}[]`, known: inner.known, list: true, optional: false, nullable: false,
        ...(inner.field.shape === undefined ? {} : { shape: inner.field.shape }) };
    }
    case 'object': case 'strictObject': case 'looseObject': return { ...plain, type: 'object' };
    case 'enum': {
      const values = first !== undefined && ts.isArrayLiteralExpression(unwrapExpression(first))
        ? (unwrapExpression(first) as ts.ArrayLiteralExpression).elements.map((element) => literalString(element) ?? textOf(element))
        : undefined;
      return { ...plain, type: values === undefined ? `enum(${first === undefined ? '' : textOf(first)})` : `enum(${values.join(' | ')})` };
    }
    case 'nativeEnum': return { ...plain, type: first === undefined ? 'enum' : textOf(first) };
    case 'literal': return { ...plain, type: first === undefined ? 'literal' : `literal(${textOf(first)})` };
    case 'union': case 'discriminatedUnion': case 'intersection': case 'tuple': case 'record': case 'map': case 'set':
      return { ...plain, type: `${constructor.name}(${constructor.args.map(textOf).join(', ')})` };
    case 'optional': case 'nullable': case 'nullish': {
      if (first === undefined) return { ...plain, type: 'unknown', known: false };
      const inner = await zodField(context, module, first, depth);
      return { type: inner.field.type, known: inner.known, list: inner.field.list === true,
        optional: constructor.name !== 'nullable' || inner.field.optional === true,
        nullable: constructor.name !== 'optional' || inner.field.nullable === true,
        ...(inner.field.shape === undefined ? {} : { shape: inner.field.shape }) };
    }
    case 'preprocess': {
      // `z.preprocess(fn, schema)`: the schema decides type, absence and null.
      const inner = constructor.args[1];
      if (inner === undefined) return { ...plain, type: 'preprocess', known: false };
      const read = await zodField(context, module, inner, depth);
      return { type: read.field.type, known: read.known, list: read.field.list === true, optional: read.field.optional === true,
        nullable: read.field.nullable === true, ...(read.field.shape === undefined ? {} : { shape: read.field.shape }) };
    }
    default:
      // A scalar zod knows; anything else (lazy, custom, a wrapper of another schema) may hide absence or null.
      return { ...plain, type: constructor.name, known: ZOD_SCALARS.has(constructor.name) };
  }
}

/** Zod constructors of a plain value: their flags are exactly the modifiers around them. */
const ZOD_SCALARS = new Set([
  'string', 'number', 'boolean', 'date', 'bigint', 'any', 'unknown', 'null', 'undefined', 'void', 'never', 'nan', 'symbol',
  'int', 'int32', 'int64', 'uint32', 'uint64', 'float32', 'float64', 'email', 'uuid', 'uuidv4', 'uuidv6', 'uuidv7', 'guid',
  'url', 'httpUrl', 'file', 'datetime', 'time', 'duration', 'cuid', 'cuid2', 'ulid', 'nanoid', 'ipv4', 'ipv6', 'cidrv4',
  'cidrv6', 'base64', 'base64url', 'jwt', 'emoji', 'e164', 'hex', 'hostname', 'stringbool', 'json', 'instanceof',
]);

/** `.extend({...})`, `.merge(B)`, `.pick({a: true})`, `.omit(...)`, `.partial()`, `.required()`, or a neutral method. */
async function applyStep(context: ShapeContext, module: TsModule, read: Read, step: Step, depth: number): Promise<Read | undefined> {
  const [first] = step.args;
  if (NEUTRAL.has(step.name)) return read;
  if (step.name === 'extend' || step.name === 'keys' || step.name === 'append') {
    const shape = first === undefined ? undefined : unwrapExpression(first);
    // `.extend(Other.shape)`: the fields of another object schema.
    if (shape !== undefined && ts.isPropertyAccessExpression(shape) && shape.name.text === 'shape') {
      const other = await readSchemaValue(context, module, shape.expression, depth);
      if (other === undefined) return { ...read, complete: false };
      return { ...read, fields: mergeFields(read.fields, other.fields), complete: read.complete && other.complete };
    }
    if (shape === undefined || !ts.isObjectLiteralExpression(shape)) return { ...read, complete: false };
    const extra = read.kind === 'joi' ? await joiKeys(module, shape, shape) : { ...(await zodProperties(context, module, shape, depth)) };
    return { ...read, fields: mergeFields(read.fields, extra.fields), complete: read.complete && extra.complete };
  }
  if (step.name === 'merge' || step.name === 'and' || step.name === 'concat') {
    const other = first === undefined ? undefined : await readSchemaValue(context, module, first, depth);
    if (other === undefined) return { ...read, complete: false };
    return { ...read, fields: mergeFields(read.fields, other.fields), complete: read.complete && other.complete };
  }
  if (step.name === 'pick' || step.name === 'omit') {
    const mask = first === undefined ? undefined : maskKeys(unwrapExpression(first));
    if (mask === undefined) return { ...read, complete: false };
    return { ...read, fields: read.fields.filter((field) => (step.name === 'pick') === mask.has(field.name)) };
  }
  if (step.name === 'partial' || step.name === 'deepPartial') {
    const mask = first === undefined ? undefined : maskKeys(unwrapExpression(first));
    return { ...read, fields: partial(read.fields, mask) };
  }
  if (step.name === 'required') return { ...read, fields: required(read.fields) };
  // `.optional()` / `.nullable()` on the whole object say nothing about its fields.
  if (['optional', 'nullable', 'nullish', 'default', 'catch'].includes(step.name)) return read;
  // `.array()` and anything unknown: no longer this object, or not provably so.
  return undefined;
}

/** `{ a: true, b: true }`: the keys of a zod pick/omit/partial mask. */
function maskKeys(expression: ts.Expression): ReadonlySet<string> | undefined {
  if (!ts.isObjectLiteralExpression(expression)) return undefined;
  const keys: string[] = [];
  for (const property of expression.properties) {
    const name = ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) ? propertyName(property.name) : undefined;
    if (name === undefined) return undefined;
    keys.push(name);
  }
  return new Set(keys);
}

/** Joi keys: optional unless `.required()`, nullable with `.allow(null)`, a list for `Joi.array()`. */
async function joiKeys(module: TsModule, keys: ts.Expression, node: ts.Node): Promise<Read> {
  const object = unwrapExpression(keys);
  if (!ts.isObjectLiteralExpression(object)) return { fields: [], complete: false, kind: 'joi', source: sourceOf(module, node) };
  const fields: ShapeField[] = [];
  let complete = true;
  for (const property of object.properties) {
    const name = ts.isPropertyAssignment(property) ? propertyName(property.name) : undefined;
    if (name === undefined || !ts.isPropertyAssignment(property)) { complete = false; continue; }
    const { base, steps } = chainOf(property.initializer);
    const known = isJoi(module, base) && steps[0] !== undefined;
    if (!known) complete = false;
    const constructor = known ? (steps[0] as Step).name : textOf(base);
    const isRequired = steps.some((step) => step.name === 'required' || step.name === 'exist');
    const nullable = steps.some((step) => step.name === 'allow' && step.args.some((arg) => arg.kind === ts.SyntaxKind.NullKeyword));
    const list = constructor === 'array';
    fields.push({ name, type: constructor, ...(isRequired ? {} : { optional: true }), ...(nullable ? { nullable: true } : {}), ...(list ? { list: true } : {}) });
  }
  return { fields, complete, kind: 'joi', source: sourceOf(module, node) };
}

/** A JSON schema object literal: `{ type: 'object', properties: {...}, required: [...] }`. */
function readJsonSchema(module: TsModule, object: ts.ObjectLiteralExpression): Read | undefined {
  const get = (from: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
    for (const property of from.properties) {
      if (ts.isPropertyAssignment(property) && propertyName(property.name) === name) return unwrapExpression(property.initializer);
    }
    return undefined;
  };
  const properties = get(object, 'properties');
  if (properties === undefined || !ts.isObjectLiteralExpression(properties)) return undefined;
  const requiredList = get(object, 'required');
  const requiredNames = new Set(requiredList !== undefined && ts.isArrayLiteralExpression(requiredList)
    ? requiredList.elements.map((element) => literalString(element)).filter((name): name is string => name !== undefined)
    : []);
  let complete = requiredList === undefined || ts.isArrayLiteralExpression(requiredList);
  const fields: ShapeField[] = [];
  for (const property of properties.properties) {
    const name = ts.isPropertyAssignment(property) ? propertyName(property.name) : undefined;
    const schema = ts.isPropertyAssignment(property) ? unwrapExpression(property.initializer) : undefined;
    if (name === undefined || schema === undefined || !ts.isObjectLiteralExpression(schema)) { complete = false; continue; }
    const typeNode = get(schema, 'type');
    const types = typeNode === undefined ? [] : ts.isArrayLiteralExpression(typeNode)
      ? typeNode.elements.map((element) => literalString(element) ?? '?') : [literalString(typeNode) ?? textOf(typeNode)];
    const ref = literalString(get(schema, '$ref'));
    const nullable = types.includes('null') || get(schema, 'nullable')?.kind === ts.SyntaxKind.TrueKeyword;
    const named = types.filter((type) => type !== 'null');
    const list = named.includes('array');
    const items = get(schema, 'items');
    const itemType = items !== undefined && ts.isObjectLiteralExpression(items) ? literalString(get(items, 'type')) ?? literalString(get(items, '$ref')) : undefined;
    const type = ref ?? (list ? `${itemType ?? 'unknown'}[]` : named.join(' | ') || 'unknown');
    // No `type` or `$ref` (an `allOf`/`oneOf`/`anyOf` or a computed schema): not guessed.
    if (ref === undefined && named.length === 0) complete = false;
    fields.push({ name, type, ...(requiredNames.has(name) ? {} : { optional: true }), ...(nullable ? { nullable: true } : {}), ...(list ? { list: true } : {}) });
  }
  return { fields, complete, kind: 'json-schema', source: sourceOf(module, object) };
}
