import type { ModuleBindings } from '../../util/modules.js';
import { resolveImport, resolveSymbolToFile } from '../../util/modules.js';
import type { PathAlias } from '../../util/tsconfig.js';
import { literalString, ts, walk } from '../../util/ts-ast.js';

export interface StaticStringValue {
  readonly value: string;
  readonly complete: boolean;
  readonly original: string;
}

export interface StaticModule {
  readonly file: string;
  readonly source: ts.SourceFile;
  readonly bindings: ModuleBindings;
}

/**
 * Conservatively evaluate a string without loading or executing the module.
 * Unknown pieces survive as stable `{expression}` placeholders so a mounted
 * router is never mistaken for an unmounted router or shown at a relative URL.
 */
export async function evaluateStaticString(args: {
  module: StaticModule;
  expression: ts.Expression;
  files: ReadonlySet<string>;
  aliases: readonly PathAlias[];
  loadModule: (file: string) => Promise<StaticModule | undefined>;
}): Promise<StaticStringValue> {
  const original = compact(args.expression.getText(args.module.source));
  const evaluated = await evaluate(args.module, args.expression, args, new Set(), 0);
  return { ...evaluated, original };
}

async function evaluate(
  module: StaticModule,
  expression: ts.Expression,
  context: Omit<Parameters<typeof evaluateStaticString>[0], 'module' | 'expression'>,
  seen: Set<string>,
  depth: number,
): Promise<{ value: string; complete: boolean }> {
  if (depth > 16) return unknown(expression, module.source);
  const unwrapped = unwrap(expression);
  const literal = literalString(unwrapped);
  if (literal !== undefined) return { value: literal, complete: true };

  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = await evaluate(module, unwrapped.left, context, seen, depth + 1);
    const right = await evaluate(module, unwrapped.right, context, seen, depth + 1);
    return { value: `${left.value}${right.value}`, complete: left.complete && right.complete };
  }

  if (ts.isTemplateExpression(unwrapped)) {
    let value = unwrapped.head.text;
    let complete = true;
    for (const span of unwrapped.templateSpans) {
      const part = await evaluate(module, span.expression, context, seen, depth + 1);
      value += part.value + span.literal.text;
      complete &&= part.complete;
    }
    return { value, complete };
  }

  const resolved = await resolveExpression(module, unwrapped, context, seen, depth);
  if (resolved !== undefined) return resolved;
  return unknown(unwrapped, module.source);
}

type Context = Omit<Parameters<typeof evaluateStaticString>[0], 'module' | 'expression'>;

async function resolveExpression(
  module: StaticModule,
  expression: ts.Expression,
  context: Context,
  seen: Set<string>,
  depth: number,
): Promise<{ value: string; complete: boolean } | undefined> {
  if (ts.isIdentifier(expression)) {
    // Inside an enum, a bare name is a sibling member: `enum R { Base = 'a', Child = Base + '/b' }`.
    const sibling = siblingEnumMember(expression);
    if (sibling !== undefined) {
      const key = `${module.file}#enum:${expression.text}`;
      if (seen.has(key)) return undefined;
      return evaluate(module, sibling, context, new Set(seen).add(key), depth + 1);
    }
    const target = await declarationOf(module, expression, context, depth);
    if (target === undefined) return undefined;
    const key = `${target.module.file}#${target.name}`;
    if (seen.has(key)) return undefined;
    const value = await declaredValue(target, context, new Set(seen).add(key), depth);
    return value === undefined ? undefined : evaluate(value.module, value.expression, context, new Set(seen).add(key), depth + 1);
  }

  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const propertyName = accessedName(expression);
    if (propertyName === undefined) return undefined;
    // `RouteKey.Asset` where `enum RouteKey { Asset = 'assets' }`: immich names
    // its controller prefixes this way. The enum may be imported under another
    // name, re-exported through a barrel or reached through a namespace import.
    // `ns.PREFIX` through `import * as ns`: a constant in another module.
    const member = await declarationOf(module, expression, context, depth);
    if (member !== undefined) {
      const key = `${member.module.file}#${member.name}`;
      const value = seen.has(key) ? undefined : await declaredValue(member, context, new Set(seen).add(key), depth);
      if (value !== undefined) return evaluate(value.module, value.expression, context, new Set(seen).add(key), depth + 1);
    }
    const owner = await declarationOf(module, expression.expression, context, depth);
    if (owner !== undefined) {
      const enumValue = enumMember(owner.module.source, owner.name, propertyName);
      if (enumValue !== undefined) {
        const key = `${owner.module.file}#${owner.name}.${propertyName}`;
        if (seen.has(key)) return undefined;
        return evaluate(owner.module, enumValue, context, new Set(seen).add(key), depth + 1);
      }
    }
    const root = await expressionInitializer(module, expression.expression, context, seen, depth + 1);
    if (root === undefined) return undefined;
    const property = objectProperty(root.expression, propertyName, root.module.source);
    if (property === undefined) return undefined;
    return evaluate(root.module, property, context, seen, depth + 1);
  }
  return undefined;
}

/** `a.b` and `a['b']`: the name accessed, when it is static. */
function accessedName(expression: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | undefined {
  return ts.isPropertyAccessExpression(expression) ? expression.name.text : literalString(expression.argumentExpression);
}

async function expressionInitializer(
  module: StaticModule,
  expression: ts.Expression,
  context: Context,
  seen: Set<string>,
  depth: number,
): Promise<{ module: StaticModule; expression: ts.Expression } | undefined> {
  if (depth > 16) return undefined;
  const unwrapped = unwrap(expression);
  if (ts.isObjectLiteralExpression(unwrapped)) return { module, expression: unwrapped };
  if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
    const name = accessedName(unwrapped);
    if (name === undefined) return undefined;
    // `ns.ROUTES` through `import * as ns`: a declaration in another module.
    const declared = await declarationOf(module, unwrapped, context, depth);
    if (declared !== undefined) {
      return declaredValue(declared, context, seen, depth);
    }
    const root = await expressionInitializer(module, unwrapped.expression, context, seen, depth + 1);
    if (root === undefined) return undefined;
    const property = objectProperty(root.expression, name, root.module.source);
    return property === undefined ? undefined : { module: root.module, expression: unwrap(property) };
  }
  if (!ts.isIdentifier(unwrapped)) return undefined;
  const target = await declarationOf(module, unwrapped, context, depth);
  if (target === undefined) return undefined;
  return declaredValue(target, context, seen, depth);
}

/** The expression a declared name holds, following `const { a: { b } } = SOURCE`. */
async function declaredValue(
  target: { module: StaticModule; name: string },
  context: Context,
  seen: Set<string>,
  depth: number,
): Promise<{ module: StaticModule; expression: ts.Expression } | undefined> {
  const initializer = variableInitializer(target.module, target.name);
  if (initializer !== undefined) return { module: target.module, expression: unwrap(initializer) };
  const pattern = destructuredFrom(target.module.source, target.name);
  if (pattern === undefined || depth > 16) return undefined;
  let value = await expressionInitializer(target.module, pattern.source, context, seen, depth + 1);
  for (const property of pattern.path) {
    if (value === undefined) return undefined;
    const next = objectProperty(value.expression, property, value.module.source);
    value = next === undefined ? undefined : { module: value.module, expression: unwrap(next) };
  }
  return value;
}

/** `const { users: USERS, nested: { deep } } = ALL`: where `deep` comes from (`ALL`, `['nested', 'deep']`). */
function destructuredFrom(source: ts.SourceFile, name: string): { source: ts.Expression; path: readonly string[] } | undefined {
  let found: { source: ts.Expression; path: readonly string[] } | undefined;
  const search = (pattern: ts.ObjectBindingPattern, initializer: ts.Expression, prefix: readonly string[]): void => {
    for (const element of pattern.elements) {
      // A rest element or a default value makes the result depend on more than the property.
      if (element.dotDotDotToken !== undefined || element.initializer !== undefined) continue;
      const key = element.propertyName ?? element.name;
      if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) continue;
      const path = [...prefix, key.text];
      if (ts.isIdentifier(element.name)) {
        if (element.name.text === name) found ??= { source: initializer, path };
      } else if (ts.isObjectBindingPattern(element.name)) search(element.name, initializer, path);
    }
  };
  walk(source, (node) => {
    if (found === undefined && ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined) {
      search(node.name, node.initializer, []);
    }
  });
  return found;
}

/**
 * The module and top-level name that an expression refers to: a local name, an
 * imported one (renamed, through re-export barrels and `export *`), or a member
 * of a namespace import (`import * as routes` then `routes.Keys`).
 */
async function declarationOf(
  module: StaticModule,
  expression: ts.Expression,
  context: Context,
  depth: number,
): Promise<{ module: StaticModule; name: string } | undefined> {
  const unwrapped = unwrap(expression);
  if (ts.isIdentifier(unwrapped)) {
    // A name declared in this file, at any depth (a `const base = '/api'` inside the
    // setup function that mounts a router), before any import of the same name.
    if (
      localInitializer(module.source, unwrapped.text) !== undefined || declaresTopLevel(module.source, unwrapped.text) ||
      destructuredFrom(module.source, unwrapped.text) !== undefined
    ) {
      return { module, name: unwrapped.text };
    }
    const imported = module.bindings.imports.get(unwrapped.text);
    if (imported === undefined || imported.importedName === '*') return undefined;
    return exportedFrom(module, unwrapped.text, context);
  }
  if ((ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) && ts.isIdentifier(unwrap(unwrapped.expression))) {
    const namespace = module.bindings.imports.get((unwrap(unwrapped.expression) as ts.Identifier).text);
    const name = accessedName(unwrapped);
    if (namespace?.importedName !== '*' || name === undefined || depth > 16) return undefined;
    const file = resolveImport(module.file, namespace.specifier, context.files, context.aliases);
    const target = file === undefined ? undefined : await context.loadModule(file);
    return target === undefined ? undefined : findExport(target, name, context, 0);
  }
  return undefined;
}

/** Follow an imported name to the module that declares it. */
async function exportedFrom(
  module: StaticModule,
  localName: string,
  context: Context,
): Promise<{ module: StaticModule; name: string } | undefined> {
  const target = await resolveSymbolToFile({
    fromFile: module.file,
    symbol: localName,
    loadBindings: async (file) => (await context.loadModule(file))?.bindings,
    files: context.files,
    aliases: context.aliases,
  });
  if (target === undefined) return undefined;
  const targetModule = await context.loadModule(target.file);
  if (targetModule === undefined) return undefined;
  return findExport(targetModule, target.exportedName, context, 0);
}

/**
 * The declaration of `name` as exported by `module`: declared there, exported
 * under another local name, re-exported, or forwarded by `export * from`.
 * Bounded, so a cycle of barrels ends.
 */
async function findExport(
  module: StaticModule,
  name: string,
  context: Context,
  depth: number,
): Promise<{ module: StaticModule; name: string } | undefined> {
  if (depth > 6) return undefined;
  const binding = module.bindings.exports.get(name);
  if (binding?.kind === 'local') return { module, name: binding.localName };
  if (binding?.kind === 'reexport') {
    const file = resolveImport(module.file, binding.specifier, context.files, context.aliases);
    const target = file === undefined ? undefined : await context.loadModule(file);
    return target === undefined ? undefined : findExport(target, binding.importedName, context, depth + 1);
  }
  if (declaresTopLevel(module.source, name) || destructuredFrom(module.source, name) !== undefined) return { module, name };
  // `export default '/api'` or `export default { base: '/api' }`.
  if (name === 'default' && module.source.statements.some((statement) => ts.isExportAssignment(statement) && statement.isExportEquals !== true)) {
    return { module, name };
  }
  for (const specifier of module.bindings.starExports) {
    const file = resolveImport(module.file, specifier, context.files, context.aliases);
    const target = file === undefined ? undefined : await context.loadModule(file);
    const found = target === undefined ? undefined : await findExport(target, name, context, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** True when the file declares `name` at top level as a variable, enum, class or function. */
function declaresTopLevel(source: ts.SourceFile, name: string): boolean {
  return source.statements.some((statement) =>
    (ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name)) ||
    ((ts.isEnumDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) && statement.name?.text === name));
}

/** The initializer of `const name = ...` declared in the module, or of its `export default` expression. */
function variableInitializer(module: StaticModule, name: string): ts.Expression | undefined {
  if (name === 'default') {
    for (const statement of module.source.statements) {
      if (ts.isExportAssignment(statement) && statement.isExportEquals !== true) {
        return ts.isIdentifier(statement.expression) ? localInitializer(module.source, statement.expression.text) : statement.expression;
      }
    }
  }
  return localInitializer(module.source, name);
}

/** The initializer of the enum member a bare identifier inside an enum refers to. */
function siblingEnumMember(identifier: ts.Identifier): ts.Expression | undefined {
  const declaration = ts.findAncestor(identifier, ts.isEnumDeclaration);
  if (declaration === undefined) return undefined;
  for (const member of declaration.members) {
    const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : undefined;
    if (name === identifier.text && member.initializer !== undefined && member.initializer !== identifier) return member.initializer;
  }
  return undefined;
}

function enumMember(source: ts.SourceFile, enumName: string, memberName: string): ts.Expression | undefined {
  let found: ts.Expression | undefined;
  walk(source, (node) => {
    if (found !== undefined || !ts.isEnumDeclaration(node) || node.name.text !== enumName) return;
    for (const member of node.members) {
      const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : undefined;
      if (name === memberName && member.initializer !== undefined) found = member.initializer;
    }
  });
  return found;
}

function localInitializer(source: ts.SourceFile, name: string): ts.Expression | undefined {
  let found: ts.Expression | undefined;
  walk(source, (node) => {
    if (found !== undefined || !ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) return;
    if (node.name.text === name && node.initializer !== undefined) found = node.initializer;
  });
  return found;
}

function objectProperty(expression: ts.Expression, name: string, source: ts.SourceFile): ts.Expression | undefined {
  const object = unwrap(expression);
  if (!ts.isObjectLiteralExpression(object)) return undefined;
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const propertyName = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
      ? property.name.text
      : property.name.getText(source);
    if (propertyName === name) return property.initializer;
  }
  return undefined;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) current = current.expression;
  return current;
}

function unknown(expression: ts.Expression, source: ts.SourceFile): { value: string; complete: false } {
  return { value: `{${compact(expression.getText(source))}}`, complete: false };
}

function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}
