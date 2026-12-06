/**
 * A small TOML reader for Traefik's dynamic configuration files.
 *
 * It reads what those files use: `[a.b.c]` tables, `[[a.b]]` arrays of
 * tables, dotted keys, basic and literal strings (single-line and multi-line),
 * numbers, booleans, arrays (across lines) and inline tables. Dates and other
 * rarer forms are kept as raw text. A line it cannot read stops the read with
 * an error naming the line, so a partially read file is never mistaken for a
 * whole one.
 */

export type TomlValue = string | number | boolean | readonly TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export interface TomlRead {
  readonly value: TomlTable;
  /** Line of each table header and key, by dotted path (`http.routers.api.rule`). */
  readonly lines: ReadonlyMap<string, number>;
  readonly error?: { readonly message: string; readonly line: number };
}

class TomlError extends Error {
  constructor(message: string, readonly line: number) {
    super(message);
  }
}

export function readToml(text: string): TomlRead {
  const root: TomlTable = {};
  const lines = new Map<string, number>();
  const source = text.replace(/\r\n/g, '\n');
  let position = 0;
  let line = 1;
  let current: TomlTable = root;
  let currentPath: string[] = [];

  const peek = (): string => source[position] ?? '';
  const advance = (): string => {
    const char = source[position] ?? '';
    position += 1;
    if (char === '\n') line += 1;
    return char;
  };
  const skipSpace = (newlines: boolean): void => {
    for (;;) {
      const char = peek();
      if (char === ' ' || char === '\t' || (newlines && char === '\n')) advance();
      else if (char === '#') while (peek() !== '\n' && peek() !== '') advance();
      else return;
    }
  };

  const readKey = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      skipSpace(false);
      const char = peek();
      if (char === '"' || char === "'") parts.push(readString());
      else {
        let bare = '';
        while (/[A-Za-z0-9_-]/.test(peek())) bare += advance();
        if (bare === '') throw new TomlError('expected a key', line);
        parts.push(bare);
      }
      skipSpace(false);
      if (peek() !== '.') return parts;
      advance();
    }
  };

  const readString = (): string => {
    const quote = advance();
    const multi = source.startsWith(quote.repeat(2), position);
    if (multi) {
      position += 2;
      if (peek() === '\n') advance();
      let out = '';
      while (!source.startsWith(quote.repeat(3), position)) {
        if (position >= source.length) throw new TomlError('unterminated multi-line string', line);
        const char = advance();
        if (quote === '"' && char === '\\') out += escape();
        else out += char;
      }
      position += 3;
      return out;
    }
    let out = '';
    for (;;) {
      const char = advance();
      if (char === '' || char === '\n') throw new TomlError('unterminated string', line);
      if (char === quote) return out;
      out += quote === '"' && char === '\\' ? escape() : char;
    }
  };

  const escape = (): string => {
    const char = advance();
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f' };
    if (simple[char] !== undefined) return simple[char] as string;
    if (char === 'u' || char === 'U') {
      const length = char === 'u' ? 4 : 8;
      const hex = source.slice(position, position + length);
      position += length;
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }
    if (char === '\n') {
      skipSpace(true);
      return '';
    }
    return char;
  };

  const readValue = (): TomlValue => {
    skipSpace(false);
    const char = peek();
    if (char === '"' || char === "'") return readString();
    if (char === '[') {
      advance();
      const items: TomlValue[] = [];
      for (;;) {
        skipSpace(true);
        if (peek() === ']') {
          advance();
          return items;
        }
        items.push(readValue());
        skipSpace(true);
        if (peek() === ',') advance();
        else if (peek() !== ']') throw new TomlError('expected , or ] in an array', line);
      }
    }
    if (char === '{') {
      advance();
      const table: TomlTable = {};
      for (;;) {
        skipSpace(false);
        if (peek() === '}') {
          advance();
          return table;
        }
        const key = readKey();
        skipSpace(false);
        if (advance() !== '=') throw new TomlError('expected = in an inline table', line);
        assign(table, key, readValue());
        skipSpace(false);
        if (peek() === ',') advance();
        else if (peek() !== '}') throw new TomlError('expected , or } in an inline table', line);
      }
    }
    let raw = '';
    while (!/[,\]}\n#]/.test(peek()) && peek() !== '') raw += advance();
    raw = raw.trim();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^[+-]?\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) return Number(raw.replace(/_/g, ''));
    if (raw === '') throw new TomlError('expected a value', line);
    return raw;
  };

  const assign = (table: TomlTable, key: readonly string[], value: TomlValue): void => {
    let target = table;
    for (const part of key.slice(0, -1)) {
      const next = target[part];
      if (next === undefined) target[part] = {};
      else if (typeof next !== 'object' || Array.isArray(next)) throw new TomlError(`key ${key.join('.')} redefines a value`, line);
      target = target[part] as TomlTable;
    }
    target[key[key.length - 1] as string] = value;
  };

  const tableAt = (path: readonly string[], arrayItem: boolean): TomlTable => {
    let target = root;
    for (const [index, part] of path.entries()) {
      const last = index === path.length - 1;
      let next = target[part];
      if (last && arrayItem) {
        if (next === undefined) next = target[part] = [];
        if (!Array.isArray(next)) throw new TomlError(`[[${path.join('.')}]] is not an array of tables`, line);
        const item: TomlTable = {};
        (next as TomlValue[]).push(item);
        return item;
      }
      if (next === undefined) next = target[part] = {};
      if (Array.isArray(next)) next = next[next.length - 1] as TomlValue;
      if (typeof next !== 'object' || next === null || Array.isArray(next)) throw new TomlError(`[${path.join('.')}] redefines a value`, line);
      target = next as TomlTable;
    }
    return target;
  };

  try {
    for (;;) {
      skipSpace(true);
      if (position >= source.length) break;
      if (peek() === '[') {
        advance();
        const arrayItem = peek() === '[';
        if (arrayItem) advance();
        const key = readKey();
        if (advance() !== ']' || (arrayItem && advance() !== ']')) throw new TomlError('expected ] after a table name', line);
        currentPath = key;
        lines.set(key.join('.'), line);
        current = tableAt(key, arrayItem);
        continue;
      }
      const key = readKey();
      const keyLine = line;
      skipSpace(false);
      if (advance() !== '=') throw new TomlError('expected = after a key', line);
      assign(current, key, readValue());
      lines.set([...currentPath, ...key].join('.'), keyLine);
      skipSpace(false);
      if (peek() !== '\n' && peek() !== '') throw new TomlError('unexpected text after a value', line);
    }
  } catch (cause) {
    if (cause instanceof TomlError) return { value: root, lines, error: { message: cause.message, line: cause.line } };
    throw cause;
  }
  return { value: root, lines };
}
