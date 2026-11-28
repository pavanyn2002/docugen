/**
 * Shared helpers for the PHP readers.
 *
 * No PHP parser is bundled, so PHP is read as text through two same-length
 * views of a file: `code` with comments blanked, and `masked` with the contents
 * of every string blanked as well. Brackets, commas and call chains are matched
 * on `masked`, where a string or comment can never look like code; values are
 * then read from `code` at the same offsets. Line breaks survive in both.
 */

/** Test and vendored PHP: never the application being documented. */
export const PHP_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/tests/**',
  '**/test/**',
  '**/Tests/**',
  '**/*Test.php',
  '**/vendor/**',
  '**/node_modules/**',
  '**/storage/**',
]);

export interface PhpSource {
  readonly code: string;
  readonly masked: string;
}

export function readPhpSource(raw: string): PhpSource {
  const source = raw.replace(/\r\n/g, '\n');
  let code = '';
  let masked = '';
  let index = 0;

  const blankTo = (end: number): void => {
    const text = source.slice(index, end).replace(/[^\n]/g, ' ');
    code += text;
    masked += text;
    index = end;
  };

  while (index < source.length) {
    const char = source[index] as string;
    const next = source[index + 1];

    // `#[Attribute]` is PHP 8 syntax, not a comment.
    if ((char === '/' && next === '/') || (char === '#' && next !== '[')) {
      const end = source.indexOf('\n', index);
      blankTo(end === -1 ? source.length : end);
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      blankTo(end === -1 ? source.length : end + 2);
      continue;
    }

    if (source.startsWith('<<<', index)) {
      const opener = /^<<<[ \t]*(['"]?)([A-Za-z_]\w*)\1[ \t]*\n/.exec(source.slice(index, index + 200));
      if (opener !== null) {
        const bodyStart = index + opener[0].length;
        const closer = new RegExp(`\\n[ \\t]*${opener[2] as string}\\b`).exec(source.slice(bodyStart - 1));
        const end = closer === null ? source.length : bodyStart - 1 + closer.index + closer[0].length;
        // The whole heredoc becomes an opaque, empty double-quoted string.
        const text = source.slice(index, end).replace(/[^\n]/g, ' ');
        code += text;
        masked += text;
        index = end;
        continue;
      }
    }

    if (char === "'" || char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== char) end += source[end] === '\\' ? 2 : 1;
      end = Math.min(end, source.length - 1);
      code += source.slice(index, end + 1);
      masked += char + source.slice(index + 1, end).replace(/[^\n]/g, ' ') + (source[end] === char ? char : ' ');
      index = end + 1;
      continue;
    }

    code += char;
    masked += char;
    index += 1;
  }

  return { code, masked };
}

/** 1-based line of an offset. */
export function phpLineOf(text: string, offset: number): number {
  // Counting from the top for every route made a large route file quadratic.
  // The line starts of the text last asked about are kept, and searched.
  if (lineIndex.text !== text) {
    const starts: number[] = [];
    for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index);
    lineIndex = { text, breaks: starts };
  }
  const { breaks } = lineIndex;
  let low = 0;
  let high = breaks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((breaks[middle] as number) < offset) low = middle + 1;
    else high = middle;
  }
  return low + 1;
}

/** Offsets of the line breaks in the most recently measured text. */
let lineIndex: { text: string; breaks: readonly number[] } = { text: '', breaks: [] };

const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/** Offset of the bracket matching the one at `open`, or -1 when unbalanced. */
export function phpMatching(masked: string, open: number): number {
  const opener = masked[open] as string;
  const closer = CLOSER[opener];
  if (closer === undefined) return -1;
  let depth = 0;
  for (let index = open; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === opener) depth += 1;
    else if (char === closer) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** A slice of a file, carried with its offset so nested content keeps true line numbers. */
export interface PhpSpan {
  readonly start: number;
  readonly end: number;
}

/** Split a span on top-level commas. Empty trailing elements are dropped. */
export function splitPhpArgs(masked: string, span: PhpSpan): readonly PhpSpan[] {
  const parts: PhpSpan[] = [];
  let depth = 0;
  let start = span.start;
  const push = (end: number): void => {
    let from = start;
    let to = end;
    while (from < to && /\s/.test(masked[from] as string)) from += 1;
    while (to > from && /\s/.test(masked[to - 1] as string)) to -= 1;
    if (to > from) parts.push({ start: from, end: to });
  };
  for (let index = span.start; index < span.end; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      push(index);
      start = index + 1;
    }
  }
  push(span.end);
  return parts;
}

/**
 * The literal value of `'text'` or `"text"`.
 *
 * A double-quoted string containing a variable is computed at runtime, so it
 * has no literal value and undefined is returned.
 */
export function phpString(expression: string): string | undefined {
  const text = expression.trim();
  const single = /^'((?:[^'\\]|\\[\s\S])*)'$/.exec(text);
  if (single?.[1] !== undefined) return single[1].replace(/\\(['\\])/g, '$1');
  const double = /^"((?:[^"\\]|\\[\s\S])*)"$/.exec(text);
  if (double?.[1] === undefined || /(?<!\\)\$|\{\$/.test(double[1])) return undefined;
  return double[1].replace(/\\(["\\$])/g, '$1');
}

/** `Foo\Bar::class` -> `Foo\Bar`. */
export function phpClassConstant(expression: string): string | undefined {
  return /^\\?((?:[A-Za-z_]\w*\\)*[A-Za-z_]\w*)::class$/.exec(expression.trim())?.[1];
}

/** The inside of `[ ... ]` or `array( ... )`, as a span; undefined for anything else. */
export function phpArrayBody(masked: string, span: PhpSpan): PhpSpan | undefined {
  const text = masked.slice(span.start, span.end);
  const short = /^\s*\[/.exec(text);
  const long = /^\s*array\s*\(/.exec(text);
  const opener = short ?? long;
  if (opener === null) return undefined;
  const open = span.start + opener[0].length - 1;
  const close = phpMatching(masked, open);
  if (close === -1 || masked.slice(close + 1, span.end).trim().length > 0) return undefined;
  return { start: open + 1, end: close };
}

export interface PhpArrayItem {
  /** Literal key of `'key' => value`; undefined for a positional item. */
  readonly key?: string;
  readonly value: PhpSpan;
}

/** Items of an array literal; undefined when the span is not one, or a key is computed. */
export function phpArrayItems(source: PhpSource, span: PhpSpan): readonly PhpArrayItem[] | undefined {
  const body = phpArrayBody(source.masked, span);
  if (body === undefined) return undefined;
  const items: PhpArrayItem[] = [];
  for (const part of splitPhpArgs(source.masked, body)) {
    const arrow = topLevelArrow(source.masked, part);
    if (arrow === -1) {
      items.push({ value: part });
      continue;
    }
    const key = phpString(source.code.slice(part.start, arrow));
    if (key === undefined) return undefined;
    let valueStart = arrow + 2;
    while (valueStart < part.end && /\s/.test(source.masked[valueStart] as string)) valueStart += 1;
    items.push({ key, value: { start: valueStart, end: part.end } });
  }
  return items;
}

function topLevelArrow(masked: string, span: PhpSpan): number {
  let depth = 0;
  for (let index = span.start; index < span.end - 1; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (depth === 0 && char === '=' && masked[index + 1] === '>') return index;
  }
  return -1;
}

/** Literal strings of `['a', 'b']`, or of a single `'a'`. Undefined when any element is computed. */
export function phpStringList(source: PhpSource, span: PhpSpan): readonly string[] | undefined {
  const items = phpArrayItems(source, span);
  if (items === undefined) {
    const single = phpString(source.code.slice(span.start, span.end));
    return single === undefined ? undefined : [single];
  }
  const values: string[] = [];
  for (const item of items) {
    const value = phpString(source.code.slice(item.value.start, item.value.end));
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

export interface PhpCall {
  readonly name: string;
  /** Offset of the call's name. */
  readonly at: number;
  /** The text between the call's parentheses. */
  readonly args: PhpSpan;
}

export interface PhpChain {
  readonly calls: readonly PhpCall[];
  /** Offset just past the last call's closing parenthesis. */
  readonly end: number;
}

/**
 * Read `Receiver::a(...)->b(...)->c(...)` starting at the `::` or `->` found at
 * `from`. Stops at the first link that is not a method call.
 */
export function readPhpChain(masked: string, from: number): PhpChain {
  const calls: PhpCall[] = [];
  let cursor = from;
  for (;;) {
    const link = /^\s*(?:::|->|\?->)\s*([A-Za-z_]\w*)\s*\(/.exec(masked.slice(cursor, cursor + 400));
    if (link === null) break;
    const open = cursor + link[0].length - 1;
    const close = phpMatching(masked, open);
    if (close === -1) break;
    calls.push({ name: link[1] as string, at: open - (link[1] as string).length, args: { start: open + 1, end: close } });
    cursor = close + 1;
  }
  return { calls, end: cursor };
}

/** The body of a closure or arrow function passed as an argument: the part to scan for nested calls. */
export function phpClosureBody(masked: string, span: PhpSpan): PhpSpan | undefined {
  const text = masked.slice(span.start, span.end);
  const closure = /^\s*(?:static\s+)?function\s*\(/.exec(text);
  if (closure !== null) {
    const params = phpMatching(masked, span.start + closure[0].length - 1);
    if (params === -1) return undefined;
    const open = masked.indexOf('{', params);
    if (open === -1 || open >= span.end) return undefined;
    const close = phpMatching(masked, open);
    return close === -1 ? undefined : { start: open + 1, end: close };
  }
  const arrow = /^\s*(?:static\s+)?fn\s*\(/.exec(text);
  if (arrow !== null) {
    const params = phpMatching(masked, span.start + arrow[0].length - 1);
    const body = params === -1 ? -1 : masked.indexOf('=>', params);
    return body === -1 || body >= span.end ? undefined : { start: body + 2, end: span.end };
  }
  return undefined;
}

/** `use App\Http\Controllers\UserController;` and `use A\B as C;` — short name to full name. */
export function phpImports(source: PhpSource): ReadonlyMap<string, string> {
  const imports = new Map<string, string>();
  for (const match of source.code.matchAll(/^[ \t]*use\s+([^;()]+);/gm)) {
    const clause = (match[1] as string).trim();
    if (/^(?:function|const)\s/.test(clause)) continue;
    const group = /^(.*?)\\\{([\s\S]*)\}$/.exec(clause);
    const names = group === null ? clause.split(',') : (group[2] as string).split(',').map((name) => `${group[1] as string}\\${name.trim()}`);
    for (const written of names) {
      const aliased = /^\\?([\w\\]+?)(?:\s+as\s+(\w+))?$/.exec(written.trim());
      if (aliased?.[1] === undefined) continue;
      imports.set(aliased[2] ?? (aliased[1].split('\\').pop() as string), aliased[1]);
    }
  }
  return imports;
}

/** The file's `namespace X\Y;` declaration, without a leading backslash. */
export function phpNamespace(source: PhpSource): string {
  return /^[ \t]*namespace\s+([\w\\]+)\s*[;{]/m.exec(source.code)?.[1] ?? '';
}
