import { literalString, ts } from '../../util/ts-ast.js';
import type { JsModule } from './js-routers.js';

/**
 * Syntax helpers for the JavaScript router readers.
 *
 * Nothing here knows about a framework. These answer the questions every
 * reader asks of a syntax tree: what does this name refer to, what sits at the
 * start of this call chain, and what does this module export under that name.
 */

export type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;

export function isFunctionLike(node: ts.Node): node is FunctionNode {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

/** Strip the wrappers that change nothing about what an expression refers to. */
export function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAwaitExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

/**
 * The expression a method chain starts from.
 *
 *   new Hono().basePath('/api').get('/x', h)   ->   new Hono()
 *   router.get('/a', h).post('/b', h)          ->   router
 */
export function chainRoot(expression: ts.Expression): ts.Expression {
  let current = unwrap(expression);
  for (;;) {
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      current = unwrap(current.expression.expression);
      continue;
    }
    return current;
  }
}

/**
 * The declaration a name refers to, by lexical scope.
 *
 * Returns a parameter, a variable declaration or a function declaration, and
 * undefined for anything else — including an imported name, which the caller
 * follows through the module bindings instead. Scope matters: a route file
 * commonly names its plugin parameter `app` while another `app` exists at the
 * top of the module, and the two are different objects.
 */
export function declarationOf(
  identifier: ts.Identifier,
): ts.ParameterDeclaration | ts.VariableDeclaration | ts.FunctionDeclaration | undefined {
  const name = identifier.text;
  let scope: ts.Node | undefined = identifier.parent;

  while (scope !== undefined) {
    if (isFunctionLike(scope) || ts.isConstructorDeclaration(scope)) {
      for (const parameter of scope.parameters) {
        if (ts.isIdentifier(parameter.name) && parameter.name.text === name) return parameter;
      }
    }
    if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)) {
      for (const statement of scope.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
        }
      }
    }
    scope = scope.parent;
  }
  return undefined;
}

/** `require('x')` or `import('x')` — returns 'x'. */
export function requireSpecifier(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
  const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
  return isImport || isRequire ? literalString(node.arguments[0]) : undefined;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

function topLevel(module: JsModule, name: string): ts.Node | undefined {
  for (const statement of module.source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
    }
  }
  return undefined;
}

/** `module.exports`, `exports`, `module.exports.x` and `exports.x` as assignment targets. */
function commonJsTarget(node: ts.Expression): { readonly name: string } | undefined {
  if (ts.isIdentifier(node) && node.text === 'exports') return { name: 'default' };
  if (!ts.isPropertyAccessExpression(node)) return undefined;
  const owner = node.expression;
  if (ts.isIdentifier(owner) && owner.text === 'module' && node.name.text === 'exports') return { name: 'default' };
  if (ts.isIdentifier(owner) && owner.text === 'exports') return { name: node.name.text };
  if (
    ts.isPropertyAccessExpression(owner) &&
    ts.isIdentifier(owner.expression) &&
    owner.expression.text === 'module' &&
    owner.name.text === 'exports'
  ) {
    return { name: node.name.text };
  }
  return undefined;
}

/**
 * The node a module exports under a name, in ES module or CommonJS form.
 *
 * `'default'` and `'*'` both mean "what a consumer gets from the module
 * itself": `export default`, or the value assigned to `module.exports`.
 */
export function exportValue(module: JsModule, exportedName: string): ts.Node | undefined {
  const name = exportedName === '*' ? 'default' : exportedName;
  let objectExport: ts.ObjectLiteralExpression | undefined;

  for (const statement of module.source.statements) {
    if (ts.isExportAssignment(statement) && statement.isExportEquals !== true && name === 'default') {
      return statement.expression;
    }
    if (ts.isFunctionDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword) ? name === 'default' : statement.name?.text === name) {
        return statement;
      }
    }
    if (ts.isVariableStatement(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
      }
    }
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) continue;
    const assignment = statement.expression;
    if (assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const target = commonJsTarget(assignment.left);
    if (target === undefined) continue;
    if (target.name === name) return assignment.right;
    // `module.exports = { users, health: healthRoutes }`
    if (target.name === 'default' && ts.isObjectLiteralExpression(assignment.right)) objectExport = assignment.right;
  }

  const local = module.bindings.exports.get(name);
  if (local?.kind === 'local') return topLevel(module, local.localName);

  if (objectExport !== undefined && name !== 'default') {
    for (const property of objectExport.properties) {
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return topLevel(module, name);
      if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name) {
        return property.initializer;
      }
    }
  }
  return undefined;
}

/** A property of an object literal by name, including shorthand `{ handler }`. */
export function objectProperty(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
      if (key === name) return property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
}
