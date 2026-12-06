/**
 * Tokenizer for Protocol Buffers source (proto2, proto3 and editions).
 *
 * Hand-written because the grammar is small and regular, and because a
 * tolerant reader is needed: a file with a stray character still yields its
 * other declarations, and the problem is reported with its line. Comments are
 * dropped; strings are decoded (escapes, adjacent literals are joined by the
 * parser, as protoc does).
 */

export type TokenKind = 'ident' | 'number' | 'string' | 'symbol' | 'error';

export interface Token {
  readonly kind: TokenKind;
  /** Identifier text, number text, decoded string value, the symbol, or the error message. */
  readonly text: string;
  readonly line: number;
  readonly column: number;
}

const SYMBOLS = new Set(['{', '}', '(', ')', '[', ']', '<', '>', '=', ';', ',', '.', ':', '-', '+', '/']);

const ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};

/** Split a `.proto` file into tokens. Never throws; unreadable input becomes `error` tokens. */
export function tokenize(text: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  const length = text.length;
  const push = (kind: TokenKind, value: string, start: number, startLine: number, startColumn: number): void => {
    void start;
    tokens.push({ kind, text: value, line: startLine, column: startColumn });
  };

  while (index < length) {
    const char = text[index] as string;
    if (char === '\n') {
      index += 1;
      line += 1;
      lineStart = index;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r' || char === '\f' || char === '\v' || char === '﻿') {
      index += 1;
      continue;
    }
    const column = index - lineStart + 1;
    if (char === '/' && text[index + 1] === '/') {
      while (index < length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      const startLine = line;
      const end = text.indexOf('*/', index + 2);
      const stop = end === -1 ? length : end + 2;
      for (let cursor = index; cursor < stop; cursor += 1) {
        if (text[cursor] === '\n') {
          line += 1;
          lineStart = cursor + 1;
        }
      }
      if (end === -1) push('error', 'unterminated block comment', index, startLine, column);
      index = stop;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < length && /[\w]/.test(text[end] as string)) end += 1;
      push('ident', text.slice(index, end), index, line, column);
      index = end;
      continue;
    }
    if (/\d/.test(char) || (char === '.' && /\d/.test(text[index + 1] ?? ''))) {
      let end = index + 1;
      while (end < length) {
        const next = text[end] as string;
        if (/[\w.]/.test(next)) {
          end += 1;
          continue;
        }
        // An exponent sign: `1e-5`.
        if ((next === '-' || next === '+') && /[eE]/.test(text[end - 1] ?? '') && !/^0[xX]/.test(text.slice(index, end))) {
          end += 1;
          continue;
        }
        break;
      }
      push('number', text.slice(index, end), index, line, column);
      index = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const decoded = readString(text, index);
      push(decoded.ok ? 'string' : 'error', decoded.ok ? decoded.value : 'unterminated string literal', index, line, column);
      index = decoded.end;
      continue;
    }
    if (SYMBOLS.has(char)) {
      push('symbol', char, index, line, column);
      index += 1;
      continue;
    }
    push('error', `unexpected character ${JSON.stringify(char)}`, index, line, column);
    index += 1;
  }
  return tokens;
}

/** Decode a quoted literal starting at `start`. A newline inside it ends it as unterminated. */
function readString(text: string, start: number): { ok: boolean; value: string; end: number } {
  const quote = text[start] as string;
  let value = '';
  let index = start + 1;
  while (index < text.length) {
    const char = text[index] as string;
    if (char === quote) return { ok: true, value, end: index + 1 };
    if (char === '\n') return { ok: false, value, end: index };
    if (char !== '\\') {
      value += char;
      index += 1;
      continue;
    }
    const next = text[index + 1] ?? '';
    if (next in ESCAPES) {
      value += ESCAPES[next] as string;
      index += 2;
    } else if (/[xX]/.test(next)) {
      const hex = /^[0-9a-fA-F]{1,2}/.exec(text.slice(index + 2))?.[0] ?? '';
      value += String.fromCharCode(Number.parseInt(hex || '0', 16));
      index += 2 + hex.length;
    } else if (/[0-7]/.test(next)) {
      const octal = /^[0-7]{1,3}/.exec(text.slice(index + 1))?.[0] ?? '0';
      value += String.fromCharCode(Number.parseInt(octal, 8));
      index += 1 + octal.length;
    } else if (next === 'u' || next === 'U') {
      const digits = next === 'u' ? 4 : 8;
      const hex = text.slice(index + 2, index + 2 + digits);
      const code = Number.parseInt(hex, 16);
      value += Number.isNaN(code) ? '' : String.fromCodePoint(code);
      index += 2 + digits;
    } else {
      value += next;
      index += 2;
    }
  }
  return { ok: false, value, end: index };
}
