import type { ShapeField } from '../../types/entries.js';
import type { SourceRef } from '../../types/core.js';
import { ts } from '../../util/ts-ast.js';
import type { Found, TsModule } from './ts-modules.js';

/**
 * What the TypeScript shape readers share: the fields read from one
 * declaration, and the operations they call on each other (follow a name to
 * its declaration, register a nested shape).
 */

/** The fields of an object shape as read, in declaration order. */
export interface Read {
  readonly fields: readonly ShapeField[];
  /** False when some part could not be read (a base outside the repository, a spread, an index signature). */
  readonly complete: boolean;
  readonly kind: string;
  readonly source?: SourceRef;
}

export interface ShapeContext {
  /** The declaration a name refers to from `module`. */
  find(module: TsModule, name: string): Promise<Found | undefined>;
  /** Read a declaration as an object shape; undefined when it is not one. */
  readFound(found: Found, depth: number): Promise<Read | undefined>;
  /** Read a value expression (a schema) as an object shape. */
  readValue(module: TsModule, expression: ts.Expression, depth: number): Promise<Read | undefined>;
  /**
   * `name` (as written in `module`) when it is a readable object shape, which
   * is then catalogued as a nested shape; undefined otherwise.
   */
  nested(module: TsModule, name: string, depth: number): Promise<string | undefined>;
  /** The module `name` stands for when it is `import * as name from '...'` in `module`. */
  namespace(module: TsModule, name: string): Promise<TsModule | undefined>;
}

/** Deepest nesting followed from an endpoint's own shape. */
export const MAX_DEPTH = 6;

export function sourceOf(module: TsModule, node: ts.Node): SourceRef {
  const { line } = module.source.getLineAndCharacterOfPosition(node.getStart(module.source));
  return { file: module.file, line: line + 1 };
}

/** Source text with runs of whitespace collapsed, so reformatting is not a type change. */
export function textOf(node: ts.Node): string {
  return node.getText().replace(/\s+/g, ' ').trim();
}

/** A property name as it appears on the wire, or undefined for a computed one. */
export function propertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isPrivateIdentifier(name)) return undefined;
  return undefined;
}

/** `(x)`, `x as const`, `x satisfies T`, `<T>x`, `x!`: the expression inside. */
export function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
    else return current;
  }
}

/** Fields of `a` then those of `b`; a later field of the same name replaces the earlier one in place. */
export function mergeFields(a: readonly ShapeField[], b: readonly ShapeField[]): ShapeField[] {
  const out = [...a];
  for (const field of b) {
    const index = out.findIndex((existing) => existing.name === field.name);
    if (index === -1) out.push(field);
    else out[index] = field;
  }
  return out;
}

/** Every field made optional (`Partial<T>`, `PartialType(T)`, zod `.partial()`), or only `only`. */
export function partial(fields: readonly ShapeField[], only?: ReadonlySet<string>): ShapeField[] {
  return fields.map((field) => (only === undefined || only.has(field.name) ? { ...field, optional: true } : field));
}

/** Every field made required (`Required<T>`, zod `.required()`). */
export function required(fields: readonly ShapeField[]): ShapeField[] {
  return fields.map(({ optional: _optional, ...field }) => field);
}
