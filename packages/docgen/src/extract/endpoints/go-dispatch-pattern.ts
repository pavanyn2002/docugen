import { visitStatements } from './go-eval.js';
import type { GoExpr, GoStmt } from './go-syntax.js';
import { stdCall } from './go-wrapper-forms.js';
import type { MethodContext } from './go-wrapper-forms.js';

/**
 * The pattern language of a dispatch group's matchers (go-wrapper-dispatch.ts),
 * read from the function that turns a pattern into a regular expression, and
 * the translation of one pattern into a documented path.
 */

/** How a pattern names its parameters: `<name>`, `<name:expr>`, `<name:*>`. */
export interface PatternSyntax {
  readonly open: string;
  readonly close: string;
  /** Between a parameter's name and its expression. Without one, a parameter is a bare name. */
  readonly separator?: string;
  /** The expression meaning "anything, slashes included". */
  readonly wildcard?: string;
}

const PAIRS: readonly (readonly [string, string])[] = [['<', '>'], ['{', '}'], ['[', ']'], ['(', ')']];
const FINDERS: ReadonlySet<string> = new Set(['Index', 'IndexByte', 'IndexRune', 'Cut', 'SplitN']);

/** A string literal or a rune literal (`'<'`, which the syntax model keeps as text). */
function literalOf(expr: GoExpr | undefined): string | undefined {
  if (expr?.kind === 'string') return expr.value;
  return expr?.kind === 'other' ? /^'([^'\\])'$/.exec(expr.text)?.[1] : undefined;
}

/**
 * The syntax a compile function reads, or undefined when it does not show all
 * of: a pair of delimiters it searches the pattern for, `[^/]+` for a
 * parameter without an expression, and a result anchored at both ends. Without
 * those a pattern could not be written as a path with any certainty.
 */
export function patternSyntaxOf(context: MethodContext, body: readonly GoStmt[]): PatternSyntax | undefined {
  const searched = new Set<string>();
  const compared = new Set<string>();
  const literals = new Set<string>();
  visitStatements(body, () => undefined, (expr) => {
    const literal = literalOf(expr);
    if (literal !== undefined) literals.add(literal);
    // `expr == "*"`, not a character of the pattern (`pattern[i] == '/'`).
    if (expr.kind === 'binary' && expr.operator === '==' && expr.left.kind === 'ident') {
      const side = literalOf(expr.right);
      if (side !== undefined && side !== '') compared.add(side);
    }
    const std = stdCall(context, expr);
    if (std?.pkg !== 'strings' || !FINDERS.has(std.name) || expr.kind !== 'call') return;
    const sought = literalOf(expr.args[1]);
    if (sought !== undefined) searched.add(sought);
  });
  const pairs = PAIRS.filter(([open, close]) => searched.has(open) && searched.has(close));
  const pair = pairs.length === 1 ? pairs[0] : undefined;
  if (pair === undefined) return undefined;
  const separators = [...searched].filter((item) => !pair.includes(item));
  const all = [...literals];
  const oneSegment = all.some((item) => /^\(?\[\^\/\]\+\)?$/.test(item));
  const anchored = all.some((item) => item.startsWith('^')) && all.some((item) => item.endsWith('$'));
  if (separators.length > 1 || !oneSegment || !anchored) return undefined;
  // `<part:*>` is a shorthand only where the function compares the expression with `*` and has a match-anything to put there.
  const matchesAnything = all.some((item) => /^\(?\.\*\??\)?$/.test(item));
  const shorthands = matchesAnything ? [...compared] : [];
  const separator = separators[0];
  return {
    open: pair[0],
    close: pair[1],
    ...(separator === undefined ? {} : { separator }),
    ...(shorthands.length === 1 && separator !== undefined ? { wildcard: shorthands[0] as string } : {}),
  };
}

/**
 * A matcher's pattern as a documented path, or undefined when it does not read
 * as one. Parameters keep the forms docgen already uses for Go routes: `{name}`
 * for one segment, `{name:expr}` for a constraint (chi), and `{name...}`, Go's
 * own notation for a parameter that takes the slashes too, for a wildcard —
 * here also in the middle of a path.
 */
export function patternPath(syntax: PatternSyntax, pattern: string): string | undefined {
  let out = '';
  let index = 0;
  while (index < pattern.length) {
    const start = pattern.indexOf(syntax.open, index);
    if (start < 0) break;
    const end = pattern.indexOf(syntax.close, start);
    if (end < 0) return undefined;
    const inner = pattern.slice(start + syntax.open.length, end);
    const cut = syntax.separator === undefined ? -1 : inner.indexOf(syntax.separator);
    const name = cut < 0 ? inner : inner.slice(0, cut);
    const expr = cut < 0 ? '' : inner.slice(cut + (syntax.separator as string).length);
    if (!/^[A-Za-z_][\w-]*$/.test(name) || !bracesBalance(expr)) return undefined;
    out += pattern.slice(index, start);
    if (expr === '') out += `{${name}}`;
    else out += expr === syntax.wildcard ? `{${name}...}` : `{${name}:${expr}}`;
    index = end + syntax.close.length;
  }
  return out + pattern.slice(index);
}

/** An expression with a stray brace would end the `{name:expr}` around it early. */
function bracesBalance(expr: string): boolean {
  let depth = 0;
  for (const char of expr) {
    if (char === '{') depth += 1;
    else if (char === '}' && (depth -= 1) < 0) return false;
  }
  return depth === 0;
}
