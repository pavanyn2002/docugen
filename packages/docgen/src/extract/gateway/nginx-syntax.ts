/**
 * nginx configuration syntax: directives, blocks, quoted strings, comments.
 *
 * nginx's grammar is small. A directive is a name and arguments ended by `;`,
 * or followed by a `{ … }` block of more directives. Arguments are bare words
 * or single- or double-quoted strings with backslash escapes; `#` starts a
 * comment where a token could start; `${var}` may appear inside a word
 * (`envsubst` templates). Anything else — an unbalanced brace, a directive
 * left open at the end of the file — is a syntax error reported with its line.
 */

export interface NginxDirective {
  readonly name: string;
  readonly args: readonly string[];
  readonly line: number;
  readonly file: string;
  /** Present for block directives (`server { … }`), even when empty. */
  readonly block?: readonly NginxDirective[];
}

export interface NginxParse {
  readonly directives: readonly NginxDirective[];
  readonly error?: { readonly message: string; readonly line: number };
}

interface Token {
  readonly text: string;
  readonly line: number;
  /** `{`, `}` and `;` outside quotes; a quoted `"{"` is a word. */
  readonly special: boolean;
}

class NginxSyntaxError extends Error {
  constructor(message: string, readonly line: number) {
    super(message);
  }
}

export function tokenizeNginx(text: string): readonly Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let line = 1;
  const source = text.replace(/\r\n/g, '\n');
  while (index < source.length) {
    const char = source[index] as string;
    if (char === '\n') {
      line += 1;
      index += 1;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      index += 1;
      continue;
    }
    if (char === '#') {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '{' || char === '}' || char === ';') {
      tokens.push({ text: char, line, special: true });
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const start = line;
      let value = '';
      index += 1;
      for (;;) {
        if (index >= source.length) throw new NginxSyntaxError('a quoted string is not closed', start);
        const next = source[index] as string;
        if (next === '\\' && index + 1 < source.length) {
          const escaped = source[index + 1] as string;
          value += escaped === char || escaped === '\\' ? escaped : `\\${escaped}`;
          index += 2;
          continue;
        }
        if (next === char) {
          index += 1;
          break;
        }
        if (next === '\n') line += 1;
        value += next;
        index += 1;
      }
      tokens.push({ text: value, line: start, special: false });
      continue;
    }
    let word = '';
    while (index < source.length) {
      const next = source[index] as string;
      if (/\s/.test(next) || next === ';' || next === '{' || next === '}') {
        // `${var}` keeps its braces inside the word.
        if (next === '{' && word.endsWith('$')) {
          const close = source.indexOf('}', index);
          if (close < 0) throw new NginxSyntaxError('a ${…} variable is not closed', line);
          word += source.slice(index, close + 1);
          index = close + 1;
          continue;
        }
        break;
      }
      if (next === '\\' && index + 1 < source.length) {
        word += source.slice(index, index + 2);
        index += 2;
        continue;
      }
      word += next;
      index += 1;
    }
    tokens.push({ text: word, line, special: false });
  }
  return tokens;
}

export function parseNginx(text: string, file: string): NginxParse {
  let tokens: readonly Token[];
  try {
    tokens = tokenizeNginx(text);
  } catch (cause) {
    const error = cause as NginxSyntaxError;
    return { directives: [], error: { message: error.message, line: error.line ?? 1 } };
  }
  let position = 0;
  const block = (depth: number): NginxDirective[] => {
    const out: NginxDirective[] = [];
    while (position < tokens.length) {
      const token = tokens[position] as Token;
      if (token.special && token.text === '}') {
        if (depth === 0) throw new NginxSyntaxError('a `}` closes no block', token.line);
        position += 1;
        return out;
      }
      if (token.special) throw new NginxSyntaxError(`unexpected \`${token.text}\``, token.line);
      const name = token.text;
      const line = token.line;
      position += 1;
      const args: string[] = [];
      for (;;) {
        const next = tokens[position];
        if (next === undefined) throw new NginxSyntaxError(`directive \`${name}\` is not ended by \`;\` or a block`, line);
        position += 1;
        if (next.special && next.text === ';') {
          out.push({ name, args, line, file });
          break;
        }
        if (next.special && next.text === '{') {
          out.push({ name, args, line, file, block: block(depth + 1) });
          break;
        }
        if (next.special) throw new NginxSyntaxError(`unexpected \`}\` in directive \`${name}\``, next.line);
        args.push(next.text);
      }
    }
    if (depth > 0) throw new NginxSyntaxError('a block is not closed by `}`', tokens[tokens.length - 1]?.line ?? 1);
    return out;
  };
  try {
    return { directives: block(0) };
  } catch (cause) {
    if (cause instanceof NginxSyntaxError) return { directives: [], error: { message: cause.message, line: cause.line } };
    throw cause;
  }
}
