/**
 * Small text helpers for the gRPC server scanners.
 *
 * Server registrations are narrow, distinctive calls (`RegisterGreeterServer`,
 * `add_GreeterServicer_to_server`, `extends GreeterGrpc.GreeterImplBase`). They
 * are found in source with comments removed, so a commented-out registration
 * or one quoted in a docstring is never read as a real one. Offsets and line
 * numbers are kept: removed text is replaced by spaces, newlines stay.
 */

export type CommentStyle = 'c' | 'python';

/**
 * Blank out comments. String contents are kept for C-like languages (Go
 * import paths are strings) and blanked for Python triple-quoted strings
 * (docstrings often quote example code).
 */
export function stripComments(text: string, style: CommentStyle): string {
  let out = '';
  let index = 0;
  const blank = (value: string): string => value.replace(/[^\n]/g, ' ');
  while (index < text.length) {
    const char = text[index] as string;
    const next = text[index + 1] ?? '';
    if (style === 'c' && char === '/' && next === '/') {
      const end = text.indexOf('\n', index);
      const stop = end === -1 ? text.length : end;
      out += blank(text.slice(index, stop));
      index = stop;
      continue;
    }
    if (style === 'c' && char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += blank(text.slice(index, stop));
      index = stop;
      continue;
    }
    if (style === 'python' && char === '#') {
      const end = text.indexOf('\n', index);
      const stop = end === -1 ? text.length : end;
      out += blank(text.slice(index, stop));
      index = stop;
      continue;
    }
    if (style === 'python' && (text.startsWith('"""', index) || text.startsWith("'''", index))) {
      const quote = text.slice(index, index + 3);
      const end = text.indexOf(quote, index + 3);
      const stop = end === -1 ? text.length : end + 3;
      out += `${quote}${blank(text.slice(index + 3, Math.max(index + 3, stop - 3)))}${end === -1 ? '' : quote}`;
      index = stop;
      continue;
    }
    if (char === '`' && style === 'c') {
      // Go raw strings and JS templates: kept verbatim, but a `//` inside is not a comment.
      const end = text.indexOf('`', index + 1);
      const stop = end === -1 ? text.length : end + 1;
      out += text.slice(index, stop);
      index = stop;
      continue;
    }
    if (char === '"' || char === "'") {
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== char && text[cursor] !== '\n') {
        cursor += text[cursor] === '\\' ? 2 : 1;
      }
      const stop = Math.min(text.length, cursor + 1);
      out += text.slice(index, stop);
      index = stop;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/** 1-based line of an offset. */
export function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) if (text[index] === '\n') line += 1;
  return line;
}

/**
 * The text between the bracket at `open` and its balancing close, or
 * undefined when it is not closed. Brackets inside strings are ignored.
 */
export function bracketed(text: string, open: number): string | undefined {
  const opener = text[open];
  const closer = opener === '(' ? ')' : opener === '[' ? ']' : opener === '{' ? '}' : undefined;
  if (closer === undefined) return undefined;
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '"' || char === "'" || char === '`') {
      const end = text.indexOf(char, index + 1);
      if (end === -1) return undefined;
      index = end;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return char === closer ? text.slice(open + 1, index) : undefined;
    }
  }
  return undefined;
}

/** Split an argument list at top-level commas. */
export function splitArguments(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '"' || char === "'" || char === '`') {
      const end = text.indexOf(char, index + 1);
      const stop = end === -1 ? text.length : end;
      current += text.slice(index, stop + 1);
      index = stop;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') parts.push(current.trim());
  return parts;
}

/**
 * A guard label for an interceptor expression: `auth` for a name,
 * `auth.UnaryServerInterceptor()` for a call (arguments dropped, as the
 * other readers label guard factories).
 */
export function interceptorLabel(expression: string): string | undefined {
  const trimmed = expression.trim().replace(/^new\s+/, '').replace(/^&/, '').replace(/(?:\.class|::class)$/, '');
  const call = /^([A-Za-z_$][\w$.]*)\s*\(/.exec(trimmed);
  if (call !== null) return `${call[1] as string}()`;
  if (/^[A-Za-z_$][\w$.]*$/.test(trimmed)) return trimmed;
  return undefined;
}

/** Normalised rpc / handler name for matching `SayHello`, `sayHello` and `say_hello`. */
export function methodKey(name: string): string {
  return name.replace(/_/g, '').toLowerCase();
}
