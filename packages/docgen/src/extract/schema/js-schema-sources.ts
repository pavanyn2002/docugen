import { ts } from '../../util/ts-ast.js';

/**
 * Shared pieces for schema readers that work on JavaScript / TypeScript source
 * (Drizzle, Knex, MikroORM).
 */

/** Source files a schema declaration can live in. */
export const JS_SOURCE_GLOB = '**/*.{ts,mts,cts,js,mjs,cjs}';

/**
 * Test code and type declarations.
 *
 * A test suite declares throwaway tables to exercise a query builder, and a
 * migration fixture is not a migration. Documenting either describes a schema
 * nobody ships.
 */
export const JS_TEST_GLOBS: readonly string[] = Object.freeze([
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/__mocks__/**',
  '**/__fixtures__/**',
  '**/test/**',
  '**/tests/**',
  '**/e2e/**',
  '**/*.d.ts',
]);

/** One link of a method chain: `.notNull()` -> `{ name: 'notNull', args: [] }`. */
export interface ChainCall {
  readonly name: string;
  readonly args: readonly ts.Expression[];
  readonly node: ts.CallExpression;
}

export interface Chain {
  /** The innermost call: `varchar('email')` in `varchar('email').notNull().unique()`. */
  readonly root: ts.CallExpression;
  /** Calls applied to it, innermost first. */
  readonly calls: readonly ChainCall[];
}

/**
 * Split `a(x).b().c()` into its root call and the methods chained onto it.
 *
 * Returns undefined when the expression is not a call at all — a bare
 * identifier is a value the reader cannot see into.
 */
export function unwindChain(expression: ts.Expression): Chain | undefined {
  const calls: ChainCall[] = [];
  let current = stripWrappers(expression);

  while (ts.isCallExpression(current)) {
    const callee = current.expression;
    if (ts.isPropertyAccessExpression(callee) && ts.isCallExpression(stripWrappers(callee.expression))) {
      calls.unshift({ name: callee.name.text, args: [...current.arguments], node: current });
      current = stripWrappers(callee.expression);
      continue;
    }
    return { root: current, calls };
  }
  return undefined;
}

/** Remove parentheses, `as` casts, `satisfies` and non-null assertions. */
export function stripWrappers(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    if (ts.isAwaitExpression(current)) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

/** The key of an object-literal member when it is a plain name or string. */
export function propertyKey(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

/**
 * The object literal a function returns: `(t) => ({ ... })` or
 * `(t) => { return { ... }; }`. Undefined for anything with more logic than that.
 */
export function returnedExpression(
  fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration,
): ts.Expression | undefined {
  const body = fn.body;
  if (body === undefined) return undefined;
  if (!ts.isBlock(body)) return stripWrappers(body);
  const returns = body.statements.filter(ts.isReturnStatement);
  if (returns.length !== 1 || body.statements.length !== 1) return undefined;
  const value = returns[0]?.expression;
  return value === undefined ? undefined : stripWrappers(value);
}

export function isFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/** Source text of a literal default, or undefined when the value is computed. */
export function literalText(node: ts.Expression | undefined, source: ts.SourceFile): string | undefined {
  if (node === undefined) return undefined;
  const value = stripWrappers(node);
  if (
    ts.isStringLiteral(value) ||
    ts.isNoSubstitutionTemplateLiteral(value) ||
    ts.isNumericLiteral(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
  ) {
    return value.getText(source);
  }
  if (
    ts.isPrefixUnaryExpression(value) &&
    value.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(value.operand)
  ) {
    return value.getText(source);
  }
  return undefined;
}
