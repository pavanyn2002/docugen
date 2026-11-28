/**
 * Shared helpers for reading Go source without a Go parser.
 *
 * docgen is a Node tool and does not bundle a Go grammar, so the Go extractors
 * read source heuristically and mark everything they produce `regex` / low
 * certainty. What makes that tolerable is being strict about the two things
 * that fool pattern matching: comments and string literals. Every helper here
 * preserves character offsets, so a line number computed on the processed text
 * is the line number in the file on disk.
 */

/** Globs every Go extractor skips: tests and vendored third-party code are not the repo's own surfaces. */
export const GO_IGNORE: readonly string[] = Object.freeze(['**/*_test.go', '**/vendor/**', '**/testdata/**']);

/** Walk Go source, reporting each character with the lexical state it is in. */
function scan(
  source: string,
  visit: (index: number, state: 'code' | 'comment' | 'string' | 'delimiter') => void,
): void {
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    const next = source[index + 1];

    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        visit(index, 'comment');
        index += 1;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      while (index < stop) {
        visit(index, 'comment');
        index += 1;
      }
      continue;
    }
    if (char === '"' || char === '`' || char === "'") {
      visit(index, 'delimiter');
      index += 1;
      while (index < source.length && source[index] !== char) {
        // A raw string has no escapes; the other two do. An interpreted string
        // cannot span lines, so a newline ends a malformed one instead of
        // swallowing the rest of the file.
        if (char !== '`' && source[index] === '\n') break;
        if (char !== '`' && source[index] === '\\') {
          visit(index, 'string');
          index += 1;
        }
        if (index < source.length) visit(index, 'string');
        index += 1;
      }
      if (index < source.length && source[index] === char) {
        visit(index, 'delimiter');
        index += 1;
      }
      continue;
    }
    visit(index, 'code');
    index += 1;
  }
}

/**
 * Replace comments with spaces so a commented-out route is never read as live.
 * Newlines are kept, so offsets and line numbers do not move.
 */
export function stripGoComments(source: string): string {
  const out = source.split('');
  scan(source, (index, state) => {
    if (state === 'comment' && out[index] !== '\n') out[index] = ' ';
  });
  return out.join('');
}

/**
 * Blank the *contents* of string literals, keeping the quotes.
 *
 * Structure (parentheses, braces, call names) is matched on the masked text so
 * a `(` inside a path cannot unbalance anything; the literal's value is then
 * read from the unmasked text at the same offsets.
 */
export function maskGoStrings(source: string): string {
  const out = source.split('');
  scan(source, (index, state) => {
    if (state === 'string' && out[index] !== '\n') out[index] = ' ';
  });
  return out.join('');
}

/** 1-based line number of a character offset. */
export function goLineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

/** Index of the bracket closing the one at `open`, on masked text. -1 when unbalanced. */
export function matchingClose(masked: string, open: number): number {
  const opener = masked[open];
  const closer = opener === '(' ? ')' : opener === '{' ? '}' : ']';
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const char = masked[i];
    if (char === opener) depth += 1;
    else if (char === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Index of the bracket opening the one that closes at `close`, on masked text. -1 when unbalanced. */
export function matchingOpen(masked: string, close: number): number {
  const closer = masked[close];
  const opener = closer === ')' ? '(' : closer === '}' ? '{' : '[';
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    const char = masked[i];
    if (char === closer) depth += 1;
    else if (char === opener) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** A half-open `[start, end)` slice of a file. */
export interface GoSpan {
  readonly start: number;
  readonly end: number;
}

/** Split `[start, end)` at top-level commas. Offsets, not text, so both views can be read. */
export function splitGoArgs(masked: string, start: number, end: number): readonly GoSpan[] {
  const spans: GoSpan[] = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < end; i += 1) {
    const char = masked[i];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') depth -= 1;
    else if (char === ',' && depth === 0) {
      spans.push({ start: from, end: i });
      from = i + 1;
    }
  }
  if (masked.slice(from, end).trim().length > 0) spans.push({ start: from, end });
  return spans;
}

/** The value of `text` when it is exactly one string literal; otherwise undefined. */
export function goStringLiteral(text: string): string | undefined {
  const trimmed = text.trim();
  const interpreted = /^"((?:[^"\\\n]|\\.)*)"$/.exec(trimmed);
  if (interpreted?.[1] !== undefined) return interpreted[1].replace(/\\(.)/g, '$1');
  const raw = /^`([^`]*)`$/.exec(trimmed);
  return raw?.[1];
}

/** The file's `package` clause. */
export function goPackageName(stripped: string): string | undefined {
  return /^\s*package\s+([A-Za-z_]\w*)/m.exec(stripped)?.[1];
}

/**
 * Imports as `local name -> import path`.
 *
 * Without an alias Go binds the package's own name, which by convention is the
 * last path element — skipping a trailing major-version element, so
 * `github.com/labstack/echo/v4` binds `echo`.
 */
export function readGoImports(stripped: string): ReadonlyMap<string, string> {
  const imports = new Map<string, string>();
  const add = (alias: string | undefined, importPath: string): void => {
    if (alias === '_' || alias === '.') return;
    const segments = importPath.split('/');
    const last = segments[segments.length - 1] ?? '';
    const base = /^v\d+$/.test(last) && segments.length > 1 ? (segments[segments.length - 2] as string) : last;
    imports.set(alias ?? base.replace(/^go-/, '').replace(/\.v\d+$/, ''), importPath);
  };

  const block = /^\s*import\s*\(([\s\S]*?)\)/gm;
  let match: RegExpExecArray | null;
  while ((match = block.exec(stripped)) !== null) {
    for (const line of (match[1] as string).split('\n')) {
      const spec = /^\s*(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/.exec(line);
      if (spec?.[2] !== undefined) add(spec[1], spec[2]);
    }
  }
  const single = /^\s*import\s+(?:([A-Za-z_.]\w*)\s+)?"([^"]+)"/gm;
  while ((match = single.exec(stripped)) !== null) add(match[1], match[2] as string);
  return imports;
}

/** A top-level function or method declaration. */
export interface GoFunction {
  readonly name: string;
  /** Receiver variable name for a method, e.g. `s` in `func (s *Server) routes()`. */
  readonly receiver?: string;
  /** Receiver type without pointer, e.g. `Server`. */
  readonly receiverType?: string;
  readonly params: readonly { readonly name: string; readonly type: string }[];
  /** The result list as written, '' when the function returns nothing. */
  readonly result: string;
  /** Offset of the `func` keyword. */
  readonly start: number;
  /** The body, excluding its braces. */
  readonly body: GoSpan;
}

const FUNC_HEADER = /^func\s*(?:\(\s*(?:([A-Za-z_]\w*)\s+)?\*?\s*([A-Za-z_]\w*)[^)]*\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?\(/gm;

/** Every top-level function with a body. Function literals are not listed; they belong to their parent. */
export function findGoFunctions(masked: string): readonly GoFunction[] {
  const functions: GoFunction[] = [];
  FUNC_HEADER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FUNC_HEADER.exec(masked)) !== null) {
    const paramsOpen = match.index + match[0].length - 1;
    const paramsClose = matchingClose(masked, paramsOpen);
    if (paramsClose === -1) continue;

    // The body is the first `{` after the result list. A result list can hold
    // parentheses but never a brace, except `interface{}` / `struct{}` types,
    // which are skipped as balanced pairs.
    let cursor = paramsClose + 1;
    let bodyOpen = -1;
    while (cursor < masked.length) {
      const char = masked[cursor];
      // A declaration with no body (an assembly or linkname stub) ends at the line.
      if (char === '\n') break;
      if (char === '(') {
        const close = matchingClose(masked, cursor);
        if (close === -1) break;
        cursor = close + 1;
        continue;
      }
      if (char === '{') {
        const before = masked.slice(Math.max(0, cursor - 12), cursor);
        if (/(?:interface|struct)\s*$/.test(before)) {
          const close = matchingClose(masked, cursor);
          if (close === -1) break;
          cursor = close + 1;
          continue;
        }
        bodyOpen = cursor;
        break;
      }
      cursor += 1;
    }
    if (bodyOpen === -1) continue;
    const bodyClose = matchingClose(masked, bodyOpen);
    if (bodyClose === -1) continue;

    functions.push({
      name: match[3] as string,
      ...(match[1] === undefined ? {} : { receiver: match[1] }),
      ...(match[2] === undefined ? {} : { receiverType: match[2] }),
      params: parseGoParams(masked, paramsOpen + 1, paramsClose),
      result: masked.slice(paramsClose + 1, bodyOpen).trim(),
      start: match.index,
      body: { start: bodyOpen + 1, end: bodyClose },
    });
    FUNC_HEADER.lastIndex = bodyClose;
  }
  return functions;
}

/** `a, b *T, c U` -> three named params; a group shares the type that follows it. */
export function parseGoParams(
  masked: string,
  start: number,
  end: number,
): readonly { readonly name: string; readonly type: string }[] {
  const pieces = splitGoArgs(masked, start, end).map((span) => masked.slice(span.start, span.end).trim());
  const params: { name: string; type: string }[] = [];
  let pendingType = '';
  for (let i = pieces.length - 1; i >= 0; i -= 1) {
    const piece = pieces[i] as string;
    const named = /^([A-Za-z_]\w*)\s+(.+)$/s.exec(piece);
    if (named !== null) {
      pendingType = (named[2] as string).trim();
      params.unshift({ name: named[1] as string, type: pendingType });
    } else {
      // A bare identifier takes the type of the group it leads into. With no
      // such group it is an unnamed parameter and the piece is itself a type.
      params.unshift(pendingType === '' ? { name: '', type: piece } : { name: piece, type: pendingType });
    }
  }
  return params;
}

/**
 * GORM's column/table snake-casing: `PasswordHash` -> `password_hash`,
 * `AuthorID` -> `author_id`, `HTTPStatus` -> `http_status`.
 */
export function goSnakeCase(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * The scanned directory an import path names: the longest one the path ends
 * with. The module prefix in go.mod is deliberately not needed — a suffix match
 * finds `example.com/shop/users` at `users/` whatever the module is called.
 * The repo root is never matched; nothing imports package main.
 */
export function resolveGoImportDir(importPath: string, dirs: Iterable<string>): string | undefined {
  let best: string | undefined;
  for (const dir of dirs) {
    if (dir === '') continue;
    const matches = importPath === dir || importPath.endsWith(`/${dir}`);
    if (matches && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best;
}

/** A call expression located in masked source. */
export interface GoCall {
  readonly name: string;
  readonly nameStart: number;
  /** Start of the whole expression, including any receiver chain. */
  readonly start: number;
  /** The receiver as written, for messages; undefined for a plain call. */
  readonly receiver: string | undefined;
  /** Where the receiver sits, so it can be evaluated from the unmasked text. */
  readonly receiverSpan: GoSpan | undefined;
  readonly open: number;
  readonly close: number;
  readonly args: readonly GoSpan[];
}

const GO_KEYWORDS: ReadonlySet<string> = new Set(['func', 'if', 'for', 'switch', 'return', 'go', 'defer', 'select', 'range']);

/** Every call expression in a span, in source order, with its receiver chain resolved textually. */
export function goCallsIn(masked: string, span: GoSpan): readonly GoCall[] {
  const calls: GoCall[] = [];
  const pattern = /([A-Za-z_]\w*)\s*\(/g;
  pattern.lastIndex = span.start;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(masked)) !== null) {
    if (match.index >= span.end) break;
    const name = match[1] as string;
    if (GO_KEYWORDS.has(name)) continue;
    const open = match.index + match[0].length - 1;
    const close = matchingClose(masked, open);
    if (close === -1 || close > span.end) continue;

    const start = receiverStart(masked, match.index, span.start);
    const receiverSpan = start === match.index ? undefined : { start, end: masked.lastIndexOf('.', match.index) };
    calls.push({
      name,
      nameStart: match.index,
      start,
      receiver: receiverSpan === undefined ? undefined : masked.slice(receiverSpan.start, receiverSpan.end).trim(),
      receiverSpan,
      open,
      close,
      args: splitGoArgs(masked, open + 1, close),
    });
  }
  return calls;
}

/** Walk left from a method name over `a.b.Group("/x").` to where the expression starts. */
function receiverStart(masked: string, nameStart: number, floor: number): number {
  let start = nameStart;
  let cursor = nameStart - 1;
  for (;;) {
    while (cursor >= floor && /\s/.test(masked[cursor] as string)) cursor -= 1;
    if (cursor < floor || masked[cursor] !== '.') return start;
    cursor -= 1;
    while (cursor >= floor && /\s/.test(masked[cursor] as string)) cursor -= 1;
    if (cursor >= floor && masked[cursor] === ')') {
      const open = matchingOpen(masked, cursor);
      if (open === -1 || open < floor) return start;
      cursor = open - 1;
    }
    const end = cursor;
    while (cursor >= floor && /\w/.test(masked[cursor] as string)) cursor -= 1;
    if (cursor === end) return start;
    start = cursor + 1;
  }
}

/**
 * How a middleware argument is named in the docs.
 *
 * Literal arguments are kept, because they are what tells two uses apart:
 * `AuthMiddleware(false)` and `AuthMiddleware(true)` on the same group are
 * different guards. Anything longer is reduced to the function name.
 */
export function goMiddlewareName(expression: string): string {
  const trimmed = expression.trim().replace(/^[&*]/, '');
  if (/^func\b/.test(trimmed)) return '(inline)';
  const call = /^([A-Za-z_][\w.]*)\s*\(([^()]*)\)$/.exec(trimmed);
  if (call === null) return (trimmed.split('(')[0] ?? trimmed).trim();
  const args = (call[2] as string).trim().replace(/\s+/g, ' ');
  const literalArgs = /^(?:(?:true|false|nil|-?\d[\w.]*|"[^"]*")(?:, )?)+$/.test(args);
  return literalArgs && args.length <= 40 ? `${call[1] as string}(${args})` : (call[1] as string);
}

/**
 * Line lookup for a file that is asked about many times.
 *
 * `goLineOf` rescans from the top on every call, which made a file with tens
 * of thousands of routes quadratic. This indexes the line starts once.
 */
export function goLineIndex(source: string): (index: number) => number {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\n') starts.push(i + 1);
  }
  return (index: number): number => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] as number) <= index) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}
