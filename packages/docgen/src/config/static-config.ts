import ts from 'typescript';

/**
 * Reads a `docgen.config.{ts,mts,mjs,js,cjs}` without executing it.
 *
 * Executing a config file runs code from the repository being analyzed, which
 * breaks docgen's rule never to execute analyzed code. Almost every config is a
 * plain object, though: `export default defineConfig({ outDir: 'docs' })`. This
 * evaluates exactly that subset from the syntax tree — literals, arrays,
 * objects, and top-level `const`s holding them — and refuses anything else with
 * the line that is not a literal. Nothing in the file runs.
 *
 * Accepted forms of the exported value:
 *   export default { ... }
 *   export default defineConfig({ ... })
 *   const config = { ... }; export default config;
 *   module.exports = { ... }          (CommonJS)
 * with `satisfies T`, `as T`, `as const` and parentheses unwrapped.
 */

export class StaticConfigError extends Error {
  constructor(
    message: string,
    readonly line?: number,
  ) {
    super(message);
    this.name = 'StaticConfigError';
  }
}

/** Calls that only return their argument. `defineConfig` is docgen's own identity helper. */
const IDENTITY_CALLS: ReadonlySet<string> = new Set(['defineConfig']);

/** Longest expression text quoted in an error. */
const MAX_QUOTED = 60;

export function readStaticConfig(fileName: string, text: string): unknown {
  const kind = /\.(c|m)?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const constants = topLevelConstants(source);
  const exported = exportedExpression(source);
  if (exported === undefined) {
    throw new StaticConfigError('it has no `export default` or `module.exports =` value');
  }
  return evaluate(exported, source, constants, new Set());
}

function topLevelConstants(source: ts.SourceFile): ReadonlyMap<string, ts.Expression> {
  const constants = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        constants.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return constants;
}

function exportedExpression(source: ts.SourceFile): ts.Expression | undefined {
  for (const statement of source.statements) {
    if (ts.isExportAssignment(statement)) return statement.expression;
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isModuleExports(statement.expression.left)
    ) {
      return statement.expression.right;
    }
  }
  return undefined;
}

function isModuleExports(node: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'module' &&
    node.name.text === 'exports'
  );
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current)) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function refuse(node: ts.Node, source: ts.SourceFile, why: string): never {
  const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const text = node.getText(source).replace(/\s+/g, ' ');
  const quoted = text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text;
  throw new StaticConfigError(`${why} at line ${line}: \`${quoted}\``, line);
}

function evaluate(
  raw: ts.Expression,
  source: ts.SourceFile,
  constants: ReadonlyMap<string, ts.Expression>,
  resolving: Set<string>,
): unknown {
  const node = unwrap(raw);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text);
  }
  if (ts.isIdentifier(node)) {
    if (node.text === 'undefined') return undefined;
    const initializer = constants.get(node.text);
    if (initializer === undefined || resolving.has(node.text)) {
      refuse(node, source, 'a name that is not a top-level const holding a literal');
    }
    resolving.add(node.text);
    try {
      return evaluate(initializer, source, constants, resolving);
    } finally {
      resolving.delete(node.text);
    }
  }
  if (ts.isArrayLiteralExpression(node)) {
    const values: unknown[] = [];
    for (const element of node.elements) {
      if (ts.isSpreadElement(element)) {
        const spread = evaluate(element.expression, source, constants, resolving);
        if (!Array.isArray(spread)) refuse(element, source, 'a spread of something that is not an array');
        values.push(...spread);
      } else {
        values.push(evaluate(element, source, constants, resolving));
      }
    }
    return values;
  }
  if (ts.isObjectLiteralExpression(node)) return evaluateObject(node, source, constants, resolving);
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && IDENTITY_CALLS.has(node.expression.text)) {
    const [argument] = node.arguments;
    if (node.arguments.length !== 1 || argument === undefined) refuse(node, source, 'a defineConfig call without exactly one argument');
    return evaluate(argument, source, constants, resolving);
  }
  return refuse(node, source, 'an expression that is not a literal');
}

function evaluateObject(
  node: ts.ObjectLiteralExpression,
  source: ts.SourceFile,
  constants: ReadonlyMap<string, ts.Expression>,
  resolving: Set<string>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = evaluate(property.expression, source, constants, resolving);
      if (spread === null || typeof spread !== 'object' || Array.isArray(spread)) {
        refuse(property, source, 'a spread of something that is not an object');
      }
      Object.assign(result, spread);
      continue;
    }
    if (ts.isShorthandPropertyAssignment(property)) {
      result[property.name.text] = evaluate(property.name, source, constants, resolving);
      continue;
    }
    if (!ts.isPropertyAssignment(property)) refuse(property, source, 'a method or accessor');
    const name = property.name;
    let key: string;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
      key = name.text;
    } else {
      refuse(name, source, 'a computed property name');
    }
    // `__proto__` would change the object's prototype instead of adding a key.
    if (key === '__proto__') refuse(name, source, 'a `__proto__` key');
    result[key] = evaluate(property.initializer, source, constants, resolving);
  }
  return result;
}
