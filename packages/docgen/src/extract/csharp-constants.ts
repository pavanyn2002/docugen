import { enclosingType } from './csharp-source.js';
import type { CSharpSource } from './csharp-source.js';

/**
 * String constants, and the small expression language route templates and
 * table names are written in.
 *
 * `[Route(Routes.Orders)]` and `.ToTable(Tables.Orders)` are as common as the
 * literal form in real projects. Following a `const string` is safe — the
 * compiler requires it to be a compile-time constant — and anything else
 * (a field, a method call, configuration) is left unresolved for the caller to
 * report. A wrong URL is worse than a reported gap.
 */

/** Constant values by `NAME` and by `Class.NAME`. A key seen with two values is ambiguous. */
export type CSharpConstants = ReadonlyMap<string, string | typeof AMBIGUOUS>;

export const AMBIGUOUS = Symbol('ambiguous constant');

const CONST_STRING =
  /\b(?:const\s+string|static\s+readonly\s+string|readonly\s+static\s+string)\s+([A-Za-z_]\w*)\s*=\s*([^;]*);/g;

/** Constants declared in one file, keyed `NAME` and `Type.NAME`. */
export function readCSharpConstants(source: CSharpSource): Map<string, string | typeof AMBIGUOUS> {
  const found = new Map<string, string | typeof AMBIGUOUS>();
  const pending: { name: string; owner: string | undefined; expression: string }[] = [];

  CONST_STRING.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CONST_STRING.exec(source.masked)) !== null) {
    const valueStart = match.index + match[0].length - 1 - (match[2] as string).length;
    pending.push({
      name: match[1] as string,
      owner: enclosingType(source, match.index)?.name,
      expression: source.code.slice(valueStart, valueStart + (match[2] as string).length),
    });
  }

  // Constants are often built from one another (`Base + "/orders"`), in any
  // order, so resolve until a pass adds nothing.
  for (let pass = 0; pass < 4; pass += 1) {
    let progressed = false;
    for (const item of pending) {
      const key = item.owner === undefined ? item.name : `${item.owner}.${item.name}`;
      if (found.has(key)) continue;
      const value = evaluateCSharpString(item.expression, found, item.owner);
      if (value === undefined) continue;
      record(found, key, value);
      record(found, item.name, value);
      progressed = true;
    }
    if (!progressed) break;
  }
  return found;
}

function record(into: Map<string, string | typeof AMBIGUOUS>, key: string, value: string | typeof AMBIGUOUS): void {
  const existing = into.get(key);
  into.set(key, existing === undefined || existing === value ? value : AMBIGUOUS);
}

/** Constants from many files; a name declared with different values in two places is ambiguous. */
export function mergeCSharpConstants(
  sources: readonly ReadonlyMap<string, string | typeof AMBIGUOUS>[],
): Map<string, string | typeof AMBIGUOUS> {
  const merged = new Map<string, string | typeof AMBIGUOUS>();
  for (const constants of sources) {
    for (const [key, value] of constants) record(merged, key, value);
  }
  return merged;
}

/**
 * The value of a compile-time string expression, or undefined when any part of
 * it cannot be established: a literal, a constant, `nameof(X)`, `a + b`, or an
 * interpolated string whose holes are constants.
 */
export function evaluateCSharpString(
  expression: string,
  constants: CSharpConstants,
  ownerType?: string,
): string | undefined {
  const parts = splitConcatenation(expression);
  if (parts.length === 0) return undefined;
  let result = '';
  for (const part of parts) {
    const value = evaluateTerm(part.trim(), constants, ownerType);
    if (value === undefined) return undefined;
    result += value;
  }
  return result;
}

function evaluateTerm(term: string, constants: CSharpConstants, ownerType: string | undefined): string | undefined {
  const regular = /^"((?:[^"\\]|\\.)*)"$/.exec(term);
  if (regular !== null) return unescape(regular[1] as string);

  const verbatim = /^@"((?:[^"]|"")*)"$/.exec(term);
  if (verbatim !== null) return (verbatim[1] as string).replace(/""/g, '"');

  const interpolated = /^\$"((?:[^"\\]|\\.)*)"$/.exec(term);
  if (interpolated !== null) return evaluateInterpolation(interpolated[1] as string, constants, ownerType);

  const nameOf = /^nameof\s*\(\s*(?:[A-Za-z_]\w*\s*\.\s*)*([A-Za-z_]\w*)\s*\)$/.exec(term);
  if (nameOf !== null) return nameOf[1];

  if (/^(?:[A-Za-z_]\w*\s*\.\s*)*[A-Za-z_]\w*$/.test(term)) return lookup(term, constants, ownerType);
  return undefined;
}

/** `Routes.V1.Orders` is looked up as `V1.Orders`, then `Orders`; a bare name prefers its own class. */
function lookup(reference: string, constants: CSharpConstants, ownerType: string | undefined): string | undefined {
  const segments = reference.split('.').map((segment) => segment.trim());
  const name = segments[segments.length - 1] as string;
  const candidates =
    segments.length >= 2
      ? [`${segments[segments.length - 2] as string}.${name}`]
      : ownerType === undefined
        ? [name]
        : [`${ownerType}.${name}`, name];
  for (const key of candidates) {
    const value = constants.get(key);
    if (typeof value === 'string') return value;
    if (value === AMBIGUOUS) return undefined;
  }
  return undefined;
}

function evaluateInterpolation(
  body: string,
  constants: CSharpConstants,
  ownerType: string | undefined,
): string | undefined {
  let result = '';
  let i = 0;
  while (i < body.length) {
    const char = body[i] as string;
    if ((char === '{' || char === '}') && body[i + 1] === char) {
      result += char;
      i += 2;
    } else if (char === '{') {
      const close = body.indexOf('}', i);
      if (close === -1) return undefined;
      const value = evaluateTerm(body.slice(i + 1, close).trim(), constants, ownerType);
      if (value === undefined) return undefined;
      result += value;
      i = close + 1;
    } else if (char === '\\') {
      result += unescape(body.slice(i, i + 2));
      i += 2;
    } else {
      result += char;
      i += 1;
    }
  }
  return result;
}

function unescape(text: string): string {
  return text.replace(/\\(["\\/])/g, '$1');
}

/** Split on `+` outside strings and brackets. */
function splitConcatenation(expression: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let inString = false;
  let verbatim = false;
  let current = '';
  for (let i = 0; i < expression.length; i += 1) {
    const char = expression[i] as string;
    if (inString) {
      current += char;
      if (!verbatim && char === '\\') {
        current += expression[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        if (verbatim && expression[i + 1] === '"') {
          current += '"';
          i += 1;
        } else inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      verbatim = /@[$]?$/.test(current);
    } else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === '+' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') parts.push(current);
  return parts;
}
