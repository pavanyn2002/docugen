/**
 * Shared helpers for the Ruby readers.
 *
 * No Ruby parser is bundled, so Ruby is read as text. Two same-length views of
 * a file make that safe: `code` has comments blanked, and `masked` additionally
 * has the contents of every string blanked. Structure (`do` / `end`, commas,
 * brackets) is matched on `masked`, so a keyword inside a string or a comment
 * can never be mistaken for code; values are then read from `code` at the same
 * offsets. Line breaks survive in both, so line numbers stay true.
 */

/** Test and vendored Ruby: never the application being documented. */
export const RUBY_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/spec/**',
  '**/test/**',
  '**/tests/**',
  '**/features/**',
  '**/*_spec.rb',
  '**/*_test.rb',
  '**/vendor/**',
  '**/node_modules/**',
  '**/tmp/**',
]);

export interface RubySource {
  readonly code: string;
  readonly masked: string;
}

const HEREDOC = /<<[~-]?(['"]?)([A-Za-z_]\w*)\1/g;

export function readRubySource(raw: string): RubySource {
  const source = raw.replace(/\r\n/g, '\n');
  const code: string[] = [];
  const masked: string[] = [];
  const lines = source.split('\n');

  let inBlockComment = false;
  /** Terminators of heredocs opened on an earlier line, in order. */
  const heredocs: string[] = [];
  /** Quote that opened a string still running from an earlier line. */
  let openQuote: string | undefined;

  for (const line of lines) {
    if (inBlockComment) {
      if (/^=end\b/.test(line)) inBlockComment = false;
      code.push(blank(line));
      masked.push(blank(line));
      continue;
    }
    if (openQuote === undefined && /^=begin\b/.test(line)) {
      inBlockComment = true;
      code.push(blank(line));
      masked.push(blank(line));
      continue;
    }
    if (heredocs.length > 0) {
      if (line.trim() === heredocs[0]) heredocs.shift();
      code.push(blank(line));
      masked.push(blank(line));
      continue;
    }

    let codeLine = '';
    let maskedLine = '';
    let index = 0;
    while (index < line.length) {
      const char = line[index] as string;

      if (openQuote !== undefined) {
        if (char === '\\' && index + 1 < line.length) {
          codeLine += line.slice(index, index + 2);
          maskedLine += '  ';
          index += 2;
          continue;
        }
        if (char === openQuote) {
          openQuote = undefined;
          codeLine += char;
          maskedLine += char;
        } else {
          codeLine += char;
          maskedLine += ' ';
        }
        index += 1;
        continue;
      }

      // A regex literal: its body is blanked in `masked` like a string's, so a
      // quote or `#` inside `/'/` or `/a#b/` cannot open a string or a comment
      // that swallows the rest of the file.
      const regexEnd = regexLiteralEnd(line, index, maskedLine);
      if (regexEnd !== -1) {
        const bodyStart = char === '/' ? index + 1 : index + 3;
        codeLine += line.slice(index, regexEnd + 1);
        maskedLine += line.slice(index, bodyStart) + ' '.repeat(regexEnd - bodyStart) + (line[regexEnd] as string);
        index = regexEnd + 1;
        continue;
      }

      if (char === '#') {
        const rest = line.length - index;
        codeLine += ' '.repeat(rest);
        maskedLine += ' '.repeat(rest);
        break;
      }
      // `?"` is a character literal, not the start of a string.
      if ((char === '"' || char === "'") && line[index - 1] !== '?') openQuote = char;
      codeLine += char;
      maskedLine += char;
      index += 1;
    }

    HEREDOC.lastIndex = 0;
    let heredoc: RegExpExecArray | null;
    while ((heredoc = HEREDOC.exec(maskedLine)) !== null) {
      // `x << y` is an append, not a heredoc; a heredoc tag is upper case by
      // convention and that is the only form recognised here.
      if (/^[A-Z_][A-Z0-9_]*$/.test(heredoc[2] as string)) heredocs.push(heredoc[2] as string);
    }

    code.push(codeLine);
    masked.push(maskedLine);
  }

  return { code: code.join('\n'), masked: masked.join('\n') };
}

const REGEX_CLOSER: Readonly<Record<string, string>> = { '{': '}', '(': ')', '[': ']', '<': '>' };

/** Words after which a `/` begins a regex, not a division. */
const BEFORE_REGEX = /(?:^|[^\w.])(?:if|unless|elsif|when|while|until|and|or|not|return|then|in)$/;

/**
 * Offset of the delimiter closing a regex literal that starts at `index`, or
 * -1 when the character there does not start one.
 *
 * `/` is also division. It is read as a regex only where Ruby's own grammar
 * expects a value — after an operator, an opening bracket, a comma or a keyword
 * — or where a method is called without parentheses (`constraints /x/`), and
 * only when the literal closes on the same line. `total / 2` and `a/b` stay
 * divisions.
 */
function regexLiteralEnd(line: string, index: number, maskedBefore: string): number {
  const char = line[index];

  if (char === '%' && line[index + 1] === 'r') {
    const open = line[index + 2];
    if (open === undefined || /[\w\s]/.test(open)) return -1;
    return closingDelimiter(line, index + 3, open, REGEX_CLOSER[open] ?? open);
  }
  if (char !== '/') return -1;

  const before = maskedBefore.trimEnd();
  const spaced = before.length < maskedBefore.length;
  const last = before[before.length - 1];
  const next = line[index + 1];

  let expected: boolean;
  if (last === undefined || /[(,=:[{|&!~;>]/.test(last)) {
    // Start of a statement, or after an operator or opening bracket (`=>` and
    // comparisons end in `>`): a value follows.
    expected = true;
  } else if (BEFORE_REGEX.test(before)) {
    expected = true;
  } else {
    // `get /re/`: a bare method name, a space, and no space after the slash.
    expected = spaced && /[A-Za-z_?!]/.test(last) && next !== undefined && !/[\s=]/.test(next);
  }
  if (!expected) return -1;
  return closingDelimiter(line, index + 1, '/', '/');
}

/** Scan for an unescaped closing delimiter, honouring `[...]` classes and nested pairs. */
function closingDelimiter(line: string, from: number, open: string, close: string): number {
  let depth = 0;
  let inClass = false;
  for (let index = from; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[' && open !== '[') {
      inClass = true;
      continue;
    }
    if (open !== close && char === open) depth += 1;
    else if (char === close) {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return -1;
}

function blank(line: string): string {
  return ' '.repeat(line.length);
}

/** 1-based line of an offset. */
export function rubyLineOf(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) {
    if (text[index] === '\n') line += 1;
  }
  return line;
}

/** Split on commas that are not inside brackets, using the masked text for structure. */
export function splitRubyArgs(code: string, masked: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(code.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(code.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

/**
 * The literal value of `'text'`, `"text"`, or `:symbol`.
 *
 * A double-quoted string containing `#{...}` is computed at runtime, so it has
 * no literal value and undefined is returned.
 */
export function rubyLiteral(expression: string): string | undefined {
  const text = expression.trim();
  const single = /^'((?:[^'\\]|\\.)*)'$/.exec(text);
  if (single?.[1] !== undefined) return single[1].replace(/\\(['\\])/g, '$1');
  const double = /^"((?:[^"\\]|\\.)*)"$/.exec(text);
  if (double?.[1] !== undefined) return double[1].includes('#{') ? undefined : double[1].replace(/\\(["\\])/g, '$1');
  const symbol = /^:([A-Za-z_]\w*[?!]?)$/.exec(text) ?? /^:"([^"#]*)"$/.exec(text);
  return symbol?.[1];
}

/** Literal elements of `[:a, 'b']`, `%i[a b]`, `%w(a b)`, or a single literal. Undefined when any is computed. */
export function rubyLiteralList(expression: string): readonly string[] | undefined {
  const text = expression.trim();
  const words = /^%[iwIW]([[({<])\s*([\s\S]*?)\s*[\])}>]$/.exec(text);
  if (words?.[2] !== undefined) return words[2].split(/\s+/).filter((word) => word.length > 0);

  const array = /^\[([\s\S]*)\]$/.exec(text);
  if (array?.[1] === undefined) {
    const single = rubyLiteral(text);
    return single === undefined ? undefined : [single];
  }
  const inner = array[1];
  const values: string[] = [];
  for (const element of splitRubyArgs(inner, readRubySource(inner).masked)) {
    const value = rubyLiteral(element);
    if (value === undefined) return undefined;
    values.push(value);
  }
  return values;
}

export interface RubyCallArgs {
  /** Arguments given by position, as written. */
  readonly positional: readonly string[];
  /** `key: value` and `key => value` options, as written. */
  readonly options: ReadonlyMap<string, string>;
  /** `'path' => 'target'` pairs whose key is not a symbol or bare word. */
  readonly rockets: readonly { readonly key: string; readonly value: string }[];
}

/** Split the argument text of a Ruby call into positional arguments and options. */
export function parseRubyArgs(argumentCode: string): RubyCallArgs {
  const masked = readRubySource(argumentCode).masked;
  const positional: string[] = [];
  const options = new Map<string, string>();
  const rockets: { key: string; value: string }[] = [];

  for (const part of splitRubyArgs(argumentCode, masked)) {
    const keyword = /^([A-Za-z_]\w*):(?!:)\s*([\s\S]*)$/.exec(part);
    if (keyword?.[1] !== undefined) {
      options.set(keyword[1], (keyword[2] ?? '').trim());
      continue;
    }
    const partMasked = readRubySource(part).masked;
    const arrow = topLevelIndex(partMasked, '=>');
    if (arrow === -1) {
      positional.push(part);
      continue;
    }
    const key = part.slice(0, arrow).trim();
    const value = part.slice(arrow + 2).trim();
    const symbolKey = /^:([A-Za-z_]\w*)$/.exec(key)?.[1];
    if (symbolKey !== undefined) options.set(symbolKey, value);
    else rockets.push({ key, value });
  }
  return { positional, options, rockets };
}

function topLevelIndex(masked: string, token: string): number {
  let depth = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (depth === 0 && masked.startsWith(token, index)) return index;
  }
  return -1;
}

export interface RubyStatement {
  /** The statement with comments removed, continuation lines joined by spaces. */
  readonly code: string;
  readonly masked: string;
  /** 1-based line the statement starts on. */
  readonly line: number;
}

/**
 * Split a file into statements, joining lines that continue a call.
 *
 * A Ruby statement continues when the line ends in a comma, a backslash, an
 * operator, or leaves a bracket open. Blank lines and comment-only lines are
 * dropped.
 */
export function rubyStatements(source: RubySource): readonly RubyStatement[] {
  const codeLines = source.code.split('\n');
  const maskedLines = source.masked.split('\n');
  const statements: RubyStatement[] = [];

  let index = 0;
  while (index < codeLines.length) {
    if ((maskedLines[index] as string).trim().length === 0) {
      index += 1;
      continue;
    }
    const line = index + 1;
    let code = (codeLines[index] as string).trim();
    let masked = (maskedLines[index] as string).trim();
    while (index + 1 < codeLines.length && continues(masked)) {
      index += 1;
      const nextMasked = (maskedLines[index] as string).trim();
      if (nextMasked.length === 0) continue;
      code = `${code.replace(/\\$/, '')} ${(codeLines[index] as string).trim()}`;
      masked = `${masked.replace(/\\$/, '')} ${nextMasked}`;
    }
    index += 1;
    statements.push({ code, masked, line });
  }
  return statements;
}

function continues(masked: string): boolean {
  if (/[,\\]$/.test(masked) || /(?:=>|&&|\|\||[+*=.])$/.test(masked)) return true;
  let depth = 0;
  for (const char of masked) {
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
  }
  return depth > 0;
}

/** True when a statement opens a block that a later `end` closes. */
export function opensRubyBlock(masked: string): boolean {
  if (/\bdo(?:\s*\|[^|]*\|)?\s*$/.test(masked)) return true;
  return /^(?:if|unless|case|begin|while|until|for|def|class|module)\b/.test(masked) && !/\bend\s*$/.test(masked);
}

export function closesRubyBlock(masked: string): boolean {
  return /^end\b/.test(masked);
}
