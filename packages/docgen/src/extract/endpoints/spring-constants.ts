import { annotationArguments, arrayElements, enclosingType, stringLiteral } from '../java-source.js';
import type { JavaAnnotation, JavaSource } from '../java-source.js';

/**
 * String constants a Spring mapping may name instead of a literal.
 *
 * Keyed two ways: by bare name (`ORDERS`), valid only inside the file that
 * declares it, and by `Class.NAME` (`Routes.ORDERS`), which is how another file
 * refers to it. Only a constant initialised with a single string literal is
 * recorded — one built from other values is left unresolved rather than half
 * evaluated.
 */
export type SpringConstants = ReadonlyMap<string, string>;

const JAVA_STRING_FIELD = /\bString\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"/g;
const KOTLIN_CONST = /\bconst\s+val\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*String\s*)?=\s*"/g;

export function readSpringConstants(source: JavaSource): Map<string, string> {
  const constants = new Map<string, string>();
  const conflicting = new Set<string>();

  const record = (name: string, value: string): void => {
    if (constants.has(name) && constants.get(name) !== value) conflicting.add(name);
    constants.set(name, value);
  };

  const pattern = source.isKotlin ? KOTLIN_CONST : JAVA_STRING_FIELD;
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source.masked)) !== null) {
    const owner = enclosingType(source, match.index);

    if (!source.isKotlin) {
      // A local variable or an instance field can be reassigned; only a
      // `static final` field (or an interface constant, which is implicitly
      // both) has one value that the annotation is guaranteed to see.
      const statementStart =
        Math.max(
          source.flat.lastIndexOf(';', match.index),
          source.flat.lastIndexOf('{', match.index),
          source.flat.lastIndexOf('}', match.index),
        ) + 1;
      const modifiers = source.flat.slice(statementStart, match.index);
      const isConstant = /\bstatic\b/.test(modifiers) && /\bfinal\b/.test(modifiers);
      if (!isConstant && owner?.keyword !== 'interface') continue;
    }

    const quote = match.index + match[0].length - 1;
    const close = closingQuote(source.masked, quote);
    if (close === -1) continue;
    // `"/api" + VERSION` is an expression, not a literal.
    if (!/^\s*(?:;|$|\n|\r)/.test(source.masked.slice(close + 1, close + 40))) continue;

    const value = stringLiteral(source.code.slice(quote, close + 1));
    if (value === undefined) continue;

    const name = match[1] as string;
    record(name, value);
    if (owner !== undefined) record(`${owner.name}.${name}`, value);
  }

  for (const name of conflicting) constants.delete(name);
  return constants;
}

/** String contents are blanked in the masked view, so the next quote closes it. */
function closingQuote(masked: string, open: number): number {
  return masked.indexOf('"', open + 1);
}

/**
 * Evaluate a mapping's path expression: a literal, a known constant, or a `+`
 * concatenation of those. Anything else is undefined — the caller reports it.
 */
export function evaluateSpringPath(expression: string, constants: SpringConstants): string | undefined {
  const terms = splitConcatenation(expression);
  if (terms.length === 0) return undefined;

  let value = '';
  for (const term of terms) {
    const literal = stringLiteral(term);
    if (literal !== undefined) {
      value += literal;
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(term)) return undefined;
    // `com.example.Routes.ORDERS` and `Routes.ORDERS` name the same constant.
    const segments = term.split('.');
    const key = segments.length === 1 ? term : segments.slice(-2).join('.');
    const resolved = constants.get(key);
    if (resolved === undefined) return undefined;
    value += resolved;
  }
  return value;
}

function splitConcatenation(expression: string): readonly string[] {
  const terms: string[] = [];
  let current = '';
  let inString = false;
  for (let i = 0; i < expression.length; i += 1) {
    const char = expression[i] as string;
    if (inString) {
      current += char;
      if (char === '\\') {
        current += expression[i + 1] ?? '';
        i += 1;
      } else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      current += char;
    } else if (char === '+') {
      terms.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  terms.push(current.trim());
  return terms.some((term) => term === '') ? [] : terms;
}

/**
 * Constants visible from other files, gathered one source at a time.
 *
 * Only the `Class.NAME` form is shared: a bare name means something only inside
 * the file that declares it. A name declared twice with different values is
 * ambiguous by simple name, and resolving it either way could document the
 * wrong URL or table, so it is dropped.
 */
export function createSharedConstants(): {
  add(source: JavaSource): void;
  result(): Map<string, string>;
} {
  const shared = new Map<string, string>();
  const ambiguous = new Set<string>();
  return {
    add(source: JavaSource): void {
      for (const [name, value] of readSpringConstants(source)) {
        if (!name.includes('.')) continue;
        if (shared.has(name) && shared.get(name) !== value) ambiguous.add(name);
        shared.set(name, value);
      }
    },
    result(): Map<string, string> {
      const resolved = new Map(shared);
      for (const name of ambiguous) resolved.delete(name);
      return resolved;
    },
  };
}

/** The `value` / `path` argument as its element expressions. No argument is one empty path. */
export function pathExpressions(annotation: JavaAnnotation): readonly string[] {
  const args = annotationArguments(annotation.args);
  const expression = args.get('value') ?? args.get('path');
  return expression === undefined ? ['""'] : arrayElements(expression);
}

/**
 * What a class contributes to the controllers that extend it.
 *
 * Spring inherits a type-level `@RequestMapping` from a superclass when the
 * controller declares none of its own, so `class UserController extends
 * BaseController` can be served under a prefix that appears nowhere in its file.
 */
export interface SpringBaseType {
  /**
   * The type-level mapping's paths. Undefined when the class declares none;
   * null when it declares one that could not be evaluated.
   */
  readonly prefixes?: readonly string[] | null;
  readonly superclass?: string;
}

export type SpringBaseLookup = (name: string) => SpringBaseType | undefined;

export function describeSpringTypes(
  source: JavaSource,
  constants: SpringConstants,
): Map<string, SpringBaseType> {
  const described = new Map<string, SpringBaseType>();
  for (const type of source.types) {
    if (described.has(type.name)) continue;
    const mapping = type.annotations.find((candidate) => candidate.name === 'RequestMapping');
    const evaluated = mapping === undefined
      ? undefined
      : pathExpressions(mapping).map((expression) => evaluateSpringPath(expression, constants));
    const prefixes = evaluated === undefined
      ? undefined
      : evaluated.some((value) => value === undefined)
        ? null
        : (evaluated as readonly string[]);
    described.set(type.name, {
      ...(prefixes === undefined ? {} : { prefixes }),
      ...(type.superclass === undefined ? {} : { superclass: type.superclass }),
    });
  }
  return described;
}

const PLACEHOLDER = /\$\{([^}:]*)(?::([^}]*))?\}/g;

/** `${api.prefix:/api}` placeholders in a mapping path, with their defaults. */
export function propertyPlaceholders(
  routePath: string,
): readonly { readonly text: string; readonly fallback?: string }[] {
  return [...routePath.matchAll(PLACEHOLDER)].map((match) => ({
    text: match[0],
    ...(match[2] === undefined ? {} : { fallback: match[2] }),
  }));
}

export function withoutPlaceholders(routePath: string): string {
  return routePath.replace(PLACEHOLDER, '');
}
