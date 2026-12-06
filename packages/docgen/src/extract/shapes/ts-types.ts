import type { ShapeField } from '../../types/entries.js';
import { literalString, ts } from '../../util/ts-ast.js';
import { MAX_DEPTH, mergeFields, partial, propertyName, required, sourceOf, textOf, unwrapExpression } from './ts-context.js';
import type { Read, ShapeContext } from './ts-context.js';
import type { TsModule } from './ts-modules.js';
import { readZodShapeLiteral } from './ts-validators.js';

/**
 * Object shapes declared as TypeScript types: classes (NestJS DTOs with
 * class-validator and @nestjs/swagger decorators), interfaces and type
 * aliases (object literal types, intersections, `extends`, and the utility
 * types `Partial`, `Required`, `Readonly`, `Pick`, `Omit`).
 *
 * Optional means `?:`, `| undefined`, `@IsOptional()`, `@ApiPropertyOptional()`
 * or `@ApiProperty({ required: false })`. Nullable means `| null` or
 * `@ApiProperty({ nullable: true })`. A list is `T[]`, `Array<T>`,
 * `@IsArray()`, or `@ApiProperty({ isArray: true })` / `type: [T]`.
 */

const PRIMITIVES = new Set(['string', 'number', 'boolean', 'bigint', 'Date', 'object', 'any', 'unknown', 'never', 'void', 'null', 'undefined', 'symbol', 'Record', 'Map', 'Set', 'Buffer', 'Blob', 'File']);

/** Read a class declaration: own properties after those of its base. */
export async function readClass(context: ShapeContext, module: TsModule, node: ts.ClassDeclaration, depth: number): Promise<Read> {
  let fields: ShapeField[] = [];
  let complete = true;
  for (const clause of node.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      const base = await readHeritage(context, module, type.expression, depth);
      if (base === undefined) complete = false;
      else {
        fields = mergeFields(fields, base.fields);
        complete &&= base.complete;
      }
    }
  }
  for (const member of node.members) {
    if (ts.isConstructorDeclaration(member)) {
      // `constructor(public name: string)`: a parameter property is a field too.
      if (member.parameters.some((parameter) => ts.getModifiers(parameter)?.some((modifier) =>
        modifier.kind === ts.SyntaxKind.PublicKeyword || modifier.kind === ts.SyntaxKind.ReadonlyKeyword) === true)) complete = false;
      continue;
    }
    if (!ts.isPropertyDeclaration(member)) continue;
    const modifiers = ts.getModifiers(member) ?? [];
    if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword || modifier.kind === ts.SyntaxKind.PrivateKeyword ||
      modifier.kind === ts.SyntaxKind.ProtectedKeyword)) continue;
    const declared = propertyName(member.name);
    if (declared === undefined) {
      if (!ts.isPrivateIdentifier(member.name)) complete = false;
      continue;
    }
    const decorators = decoratorsOf(member);
    // class-transformer `@Exclude()` keeps the property off the wire.
    if (decorators.has('Exclude')) continue;
    const field = await readClassProperty(context, module, member, declared, decorators, depth);
    fields = mergeFields(fields, [field]);
  }
  return { fields, complete, kind: 'typescript', source: sourceOf(module, node) };
}

/** `extends Base`, or a NestJS mapped type: `PartialType(X)`, `PickType(X, [...])`, `OmitType(X, [...])`, `IntersectionType(A, B)`. */
async function readHeritage(context: ShapeContext, module: TsModule, expression: ts.Expression, depth: number): Promise<Read | undefined> {
  const value = unwrapExpression(expression);
  if (ts.isIdentifier(value)) {
    const found = await context.find(module, value.text);
    return found === undefined ? undefined : context.readFound(found, depth);
  }
  if (!ts.isCallExpression(value)) return undefined;
  const callee = ts.isIdentifier(value.expression) ? value.expression.text
    : ts.isPropertyAccessExpression(value.expression) ? value.expression.name.text : undefined;
  const [first, second] = value.arguments;
  if (first === undefined) return undefined;
  // nestjs-zod: `class AlbumResponseDto extends createZodDto(AlbumResponseSchema) {}`.
  if (callee === 'createZodDto') {
    const schema = unwrapExpression(first);
    return ts.isObjectLiteralExpression(schema) ? readZodShapeLiteral(context, module, schema, depth) : context.readValue(module, first, depth);
  }
  if (callee === 'PartialType') {
    const base = await readHeritage(context, module, first, depth);
    return base === undefined ? undefined : { ...base, fields: partial(base.fields) };
  }
  if (callee === 'PickType' || callee === 'OmitType') {
    const base = await readHeritage(context, module, first, depth);
    const keys = second === undefined ? undefined : literalKeys(unwrapExpression(second));
    if (base === undefined || keys === undefined) return base === undefined ? undefined : { ...base, complete: false };
    const fields = base.fields.filter((field) => (callee === 'PickType') === keys.has(field.name));
    return { ...base, fields };
  }
  if (callee === 'IntersectionType') {
    let fields: ShapeField[] = [];
    let complete = true;
    let source;
    for (const argument of value.arguments) {
      const part = await readHeritage(context, module, argument, depth);
      if (part === undefined) complete = false;
      else {
        fields = mergeFields(fields, part.fields);
        complete &&= part.complete;
        source ??= part.source;
      }
    }
    return { fields, complete, kind: 'typescript', ...(source === undefined ? {} : { source }) };
  }
  return undefined;
}

/** `['a', 'b'] as const`: the literal keys, or undefined when any is not a literal. */
function literalKeys(expression: ts.Expression): ReadonlySet<string> | undefined {
  if (!ts.isArrayLiteralExpression(expression)) return undefined;
  const keys = expression.elements.map((element) => literalString(unwrapExpression(element)));
  return keys.every((key): key is string => key !== undefined) ? new Set(keys) : undefined;
}

/** Decorator name → its first argument (an object literal when it has one). */
function decoratorsOf(node: ts.Node): ReadonlyMap<string, ts.Expression | undefined> {
  const out = new Map<string, ts.Expression | undefined>();
  for (const decorator of (ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined) ?? []) {
    const expression = decorator.expression;
    const call = ts.isCallExpression(expression) ? expression : undefined;
    const callee = call === undefined ? expression : call.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
    if (name !== undefined && !out.has(name)) out.set(name, call?.arguments[0]);
  }
  return out;
}

const objectProperty = (object: ts.Expression | undefined, name: string): ts.Expression | undefined => {
  if (object === undefined || !ts.isObjectLiteralExpression(object)) return undefined;
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && propertyName(property.name) === name) return unwrapExpression(property.initializer);
  }
  return undefined;
};

async function readClassProperty(
  context: ShapeContext,
  module: TsModule,
  member: ts.PropertyDeclaration,
  declared: string,
  decorators: ReadonlyMap<string, ts.Expression | undefined>,
  depth: number,
): Promise<ShapeField> {
  const api = decorators.get('ApiProperty') ?? decorators.get('ApiPropertyOptional') ?? decorators.get('ApiResponseProperty');
  const exposed = literalString(objectProperty(decorators.get('Expose'), 'name'));
  const fromType = member.type === undefined ? undefined : await typeField(context, module, member.type, depth);
  const apiType = objectProperty(api, 'type');
  // `@Type(() => LineDto)` (class-transformer) names the element class of a nested DTO.
  const transformed = decorators.get('Type');
  const typeTarget = transformed !== undefined && (ts.isArrowFunction(transformed) || ts.isFunctionExpression(transformed)) && ts.isIdentifier(transformed.body as ts.Node)
    ? (transformed.body as ts.Identifier).text : undefined;
  const shape = fromType?.shape ?? (typeTarget === undefined ? undefined : await context.nested(module, typeTarget, depth + 1));
  const list = fromType?.list === true || decorators.has('IsArray') ||
    objectProperty(api, 'isArray')?.kind === ts.SyntaxKind.TrueKeyword ||
    (apiType !== undefined && ts.isArrayLiteralExpression(apiType));
  const optional = member.questionToken !== undefined || fromType?.optional === true || decorators.has('IsOptional') ||
    decorators.has('ApiPropertyOptional') || objectProperty(api, 'required')?.kind === ts.SyntaxKind.FalseKeyword;
  const nullable = fromType?.nullable === true || objectProperty(api, 'nullable')?.kind === ts.SyntaxKind.TrueKeyword;
  return {
    name: exposed ?? declared,
    type: member.type === undefined ? (member.initializer === undefined ? '' : literalType(member.initializer)) : textOf(member.type),
    ...(optional ? { optional: true } : {}),
    ...(nullable ? { nullable: true } : {}),
    ...(list ? { list: true } : {}),
    ...(shape === undefined ? {} : { shape }),
  };
}

/** The type of an initializer that is a plain literal (`= 0`, `= 'x'`, `= false`); empty otherwise. */
function literalType(initializer: ts.Expression): string {
  if (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) return 'string';
  if (ts.isNumericLiteral(initializer)) return 'number';
  if (initializer.kind === ts.SyntaxKind.TrueKeyword || initializer.kind === ts.SyntaxKind.FalseKeyword) return 'boolean';
  return '';
}

/** Flags and nested shape of a field's type annotation. */
async function typeField(context: ShapeContext, module: TsModule, type: ts.TypeNode, depth: number): Promise<Omit<ShapeField, 'name' | 'type'>> {
  let node = type;
  while (ts.isParenthesizedTypeNode(node)) node = node.type;
  let nullable = false;
  let optional = false;
  if (ts.isUnionTypeNode(node)) {
    const rest = node.types.filter((part) => {
      if (ts.isLiteralTypeNode(part) && part.literal.kind === ts.SyntaxKind.NullKeyword) { nullable = true; return false; }
      if (part.kind === ts.SyntaxKind.UndefinedKeyword) { optional = true; return false; }
      return true;
    });
    if (rest.length === 1) node = rest[0] as ts.TypeNode;
  }
  let list = false;
  if (ts.isArrayTypeNode(node)) {
    list = true;
    node = node.elementType;
  } else if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) &&
    (node.typeName.text === 'Array' || node.typeName.text === 'ReadonlyArray') && node.typeArguments?.length === 1) {
    list = true;
    node = node.typeArguments[0] as ts.TypeNode;
  } else if (ts.isTypeOperatorNode(node) && ts.isArrayTypeNode(node.type)) {
    list = true;
    node = node.type.elementType;
  }
  const name = ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeArguments === undefined &&
    !PRIMITIVES.has(node.typeName.text) ? node.typeName.text : undefined;
  const shape = name === undefined || depth >= MAX_DEPTH ? undefined : await context.nested(module, name, depth + 1);
  return {
    ...(optional ? { optional: true } : {}),
    ...(nullable ? { nullable: true } : {}),
    ...(list ? { list: true } : {}),
    ...(shape === undefined ? {} : { shape }),
  };
}

/** Property signatures of an interface or object literal type. */
async function readMembers(context: ShapeContext, module: TsModule, members: readonly ts.TypeElement[], depth: number): Promise<{ fields: ShapeField[]; complete: boolean }> {
  const fields: ShapeField[] = [];
  let complete = true;
  for (const member of members) {
    if (ts.isIndexSignatureDeclaration(member)) { complete = false; continue; }
    if (!ts.isPropertySignature(member)) continue;
    const name = propertyName(member.name);
    if (name === undefined) { complete = false; continue; }
    const flags = member.type === undefined ? {} : await typeField(context, module, member.type, depth);
    fields.push({
      name,
      type: member.type === undefined ? '' : textOf(member.type),
      ...flags,
      ...(member.questionToken !== undefined ? { optional: true } : {}),
    });
  }
  return { fields: mergeFields([], fields), complete };
}

/** Read an interface, its bases first, and any other declaration of the same name in the file (declaration merging). */
export async function readInterface(context: ShapeContext, module: TsModule, node: ts.InterfaceDeclaration, depth: number): Promise<Read> {
  let fields: ShapeField[] = [];
  let complete = true;
  const declarations = module.source.statements.filter((statement): statement is ts.InterfaceDeclaration =>
    ts.isInterfaceDeclaration(statement) && statement.name.text === node.name.text);
  for (const declaration of declarations) {
    for (const clause of declaration.heritageClauses ?? []) {
      for (const type of clause.types) {
        const base = ts.isIdentifier(type.expression)
          ? await readTypeReference(context, module, type.expression.text, type.typeArguments, depth)
          : undefined;
        if (base === undefined) complete = false;
        else {
          fields = mergeFields(fields, base.fields);
          complete &&= base.complete;
        }
      }
    }
    const own = await readMembers(context, module, declaration.members, depth);
    fields = mergeFields(fields, own.fields);
    complete &&= own.complete;
  }
  return { fields, complete, kind: 'typescript', source: sourceOf(module, node) };
}

/** A named type with optional type arguments: a utility type, `z.infer<typeof X>`, or a declaration. */
async function readTypeReference(
  context: ShapeContext,
  module: TsModule,
  name: string,
  typeArguments: ts.NodeArray<ts.TypeNode> | undefined,
  depth: number,
): Promise<Read | undefined> {
  const [first, second] = typeArguments ?? [];
  const short = name.split('.').pop() ?? name;
  if (first !== undefined && ['Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'DeepPartial'].includes(short)) {
    const base = await readTypeNode(context, module, first, depth);
    if (base === undefined) return undefined;
    if (short === 'Partial' || short === 'DeepPartial') return { ...base, fields: partial(base.fields) };
    if (short === 'Required') return { ...base, fields: required(base.fields) };
    if (short === 'Readonly') return base;
    const keys = second === undefined ? undefined : literalUnion(second);
    if (keys === undefined) return { ...base, complete: false };
    return { ...base, fields: base.fields.filter((field) => (short === 'Pick') === keys.has(field.name)) };
  }
  // `z.infer<typeof Schema>`, `z.input<...>`, `z.output<...>`, `TypeOf<...>`.
  if (first !== undefined && ['infer', 'input', 'output', 'TypeOf', 'Infer'].includes(short) && ts.isTypeQueryNode(first) && ts.isIdentifier(first.exprName)) {
    const found = await context.find(module, first.exprName.text);
    return found === undefined ? undefined : context.readFound(found, depth);
  }
  if (name.includes('.')) return undefined;
  const found = await context.find(module, name);
  return found === undefined ? undefined : context.readFound(found, depth);
}

/** `'a' | 'b'`: the literal members, or undefined when any is not a string literal. */
function literalUnion(type: ts.TypeNode): ReadonlySet<string> | undefined {
  const parts = ts.isUnionTypeNode(type) ? type.types : [type];
  const keys = parts.map((part) => (ts.isLiteralTypeNode(part) && ts.isStringLiteral(part.literal) ? part.literal.text : undefined));
  return keys.every((key): key is string => key !== undefined) ? new Set(keys) : undefined;
}

/** Read a type node as an object shape: a literal, an intersection, or a reference. */
export async function readTypeNode(context: ShapeContext, module: TsModule, type: ts.TypeNode, depth: number): Promise<Read | undefined> {
  if (ts.isParenthesizedTypeNode(type)) return readTypeNode(context, module, type.type, depth);
  if (ts.isTypeLiteralNode(type)) {
    const { fields, complete } = await readMembers(context, module, type.members, depth);
    return { fields, complete, kind: 'typescript', source: sourceOf(module, type) };
  }
  if (ts.isTypeReferenceNode(type)) {
    const name = ts.isIdentifier(type.typeName) ? type.typeName.text : `${textOf(type.typeName.left)}.${type.typeName.right.text}`;
    return readTypeReference(context, module, name, type.typeArguments, depth);
  }
  if (ts.isIntersectionTypeNode(type)) {
    let fields: ShapeField[] = [];
    let complete = true;
    let any = false;
    for (const part of type.types) {
      const read = await readTypeNode(context, module, part, depth);
      if (read === undefined) complete = false;
      else {
        any = true;
        fields = mergeFields(fields, read.fields);
        complete &&= read.complete;
      }
    }
    return any ? { fields, complete, kind: 'typescript', source: sourceOf(module, type) } : undefined;
  }
  return undefined;
}
