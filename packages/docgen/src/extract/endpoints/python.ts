import path from 'node:path';

/**
 * Shared helpers for the Python endpoint extractors.
 *
 * FastAPI decorators and Django URL declarations are read heuristically and
 * marked low certainty. Django additionally uses the official Python grammar
 * to attach view decorators to their definitions. Computed declarations that
 * cannot be resolved are skipped and recorded, never guessed.
 */

/** Extraction method and certainty every Python endpoint carries. */
export const PYTHON_METHOD = 'regex' as const;

/** Strip comments so a commented-out route is never read as a live one. */
export function stripPythonComments(source: string): string {
  const out: string[] = [];
  for (const line of blankTripleQuoted(source).split('\n')) {
    let inSingle = false;
    let inDouble = false;
    let cut = line.length;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if (char === '\\') {
        i += 1;
        continue;
      }
      if (char === "'" && !inDouble) inSingle = !inSingle;
      else if (char === '"' && !inSingle) inDouble = !inDouble;
      else if (char === '#' && !inSingle && !inDouble) {
        cut = i;
        break;
      }
    }
    // Replaced with spaces rather than removed so line numbers stay correct;
    // a link to the wrong line is worse than no link.
    out.push(line.slice(0, cut));
  }
  return out.join('\n');
}

/**
 * Blank the body of every triple-quoted string, keeping its line breaks.
 *
 * Django's own project template opens urls.py with a docstring full of example
 * `path(...)` and `include(...)` lines. Read as code, those examples became
 * endpoints and unresolved-include findings for routes that do not exist.
 */
function blankTripleQuoted(source: string): string {
  let out = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    if (char === '#') {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      out += source.slice(index, stop);
      index = stop;
      continue;
    }
    if (char !== '"' && char !== "'") {
      out += char;
      index += 1;
      continue;
    }
    const triple = char.repeat(3);
    if (source.startsWith(triple, index)) {
      const close = source.indexOf(triple, index + 3);
      const stop = close === -1 ? source.length : close;
      out += triple + source.slice(index + 3, stop).replace(/[^\n]/g, ' ') + (close === -1 ? '' : triple);
      index = close === -1 ? source.length : close + 3;
      continue;
    }
    // An ordinary string: copy it whole so a quote inside it is not misread.
    let end = index + 1;
    while (end < source.length && source[end] !== char && source[end] !== '\n') {
      end += source[end] === '\\' ? 2 : 1;
    }
    const stop = Math.min(end + 1, source.length);
    out += source.slice(index, stop);
    index = stop;
  }
  return out;
}

/**
 * Dynamic segment names in the two Python syntaxes.
 *
 *   FastAPI  /items/{item_id}
 *   Django   /users/<int:pk>/  and  /posts/<slug>/
 */
export function pythonParams(routePath: string): readonly string[] {
  const names: string[] = [];
  for (const segment of routePath.split('/')) {
    const brace = /^\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]+)?\}$/.exec(segment);
    if (brace?.[1] !== undefined) {
      names.push(brace[1]);
      continue;
    }
    const angle = /^<(?:[A-Za-z_][A-Za-z0-9_]*:)?([A-Za-z_][A-Za-z0-9_]*)>$/.exec(segment);
    if (angle?.[1] !== undefined) names.push(angle[1]);
  }
  return names;
}

/**
 * Resolve a Python import to a repo-relative file that was actually scanned.
 *
 * Handles the shapes route files actually use: `from .routers import items`,
 * `from app.routers.items import router`, and plain `import app.urls`. A
 * specifier that resolves to nothing is the caller's gap to report — guessing a
 * file would attach routes to the wrong module and therefore the wrong URL.
 */
export function resolvePythonModule(
  fromFile: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | undefined {
  const leadingDots = /^\.*/.exec(specifier)?.[0].length ?? 0;
  const bare = specifier.slice(leadingDots);
  const parts = bare.split('.').filter((part) => part.length > 0);

  const candidates: string[] = [];

  if (leadingDots > 0) {
    // `.` is the current package, `..` its parent, and so on.
    let base = path.posix.dirname(fromFile);
    for (let up = 1; up < leadingDots; up += 1) base = path.posix.dirname(base);
    candidates.push(path.posix.join(base, ...parts));
  } else {
    // An absolute import is rooted at the repo, or at a top-level package
    // directory next to it — both layouts are common.
    candidates.push(parts.join('/'));
    const firstSegment = path.posix.dirname(fromFile).split('/')[0];
    if (firstSegment !== undefined && firstSegment !== '' && firstSegment !== '.') {
      candidates.push(path.posix.join(firstSegment, ...parts));
    }
  }

  for (const candidate of candidates) {
    for (const suffix of ['.py', '/__init__.py']) {
      const resolved = `${candidate}${suffix}`.replace(/^\.\//, '');
      if (files.has(resolved)) return resolved;
    }
  }
  return undefined;
}

/** `from X import a, b as c` and `import X` — name in this file to its module. */
export function readPythonImports(source: string): ReadonlyMap<string, string> {
  const bindings = new Map<string, string>();

  // The clause is either parenthesised, and may then span lines (the layout
  // Black and Ruff produce for any long import), or runs to the end of the
  // line, following backslash continuations.
  const fromImport =
    /^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]*(\([^)]*\)|(?:[^\n]*\\\r?\n)*[^\n]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = fromImport.exec(source)) !== null) {
    const module = match[1] as string;
    const clause = (match[2] as string)
      .replace(/#[^\n]*/g, '')
      .replace(/\\\r?\n/g, ' ')
      .split(';')[0]
      ?.replace(/[()]/g, '')
      .replace(/\s+/g, ' ') ?? '';
    for (const raw of clause.split(',')) {
      const piece = raw.trim();
      if (piece === '' || piece === '*') continue;
      const aliased = /^([\w.]+)\s+as\s+(\w+)$/.exec(piece);
      const localName = aliased?.[2] ?? piece.split('.')[0];
      const importedName = aliased?.[1] ?? piece;
      if (localName === undefined || localName === '') continue;
      // `from .routers import items` binds `items` to the module `.routers.items`;
      // `from .routers.items import router` binds `router` inside that module.
      // The separator is dropped when the module is itself just dots, or
      // `from . import views` would bind `..views` — the parent package, which
      // is one level too high and resolves to nothing.
      const separator = module.endsWith('.') ? '' : '.';
      bindings.set(localName, `${module}${separator}${importedName}`);
    }
  }

  const plainImport = /^[ \t]*import[ \t]+([.\w]+)(?:[ \t]+as[ \t]+(\w+))?[ \t]*$/gm;
  while ((match = plainImport.exec(source)) !== null) {
    const module = match[1] as string;
    const alias = match[2];
    bindings.set(alias ?? (module.split('.')[0] as string), module);
  }

  return bindings;
}

/** 1-based line number of a character offset. */
export function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

/**
 * String constants assigned at module level: `user_prefix = "/users"`,
 * `base = "/organizers"`, `full = f"{base}/categories"`. Evaluated in source
 * order, so a constant may build on an earlier one.
 */
export function moduleStringConstants(source: string): ReadonlyMap<string, string> {
  const constants = new Map<string, string>();
  for (const match of source.matchAll(/^([A-Za-z_]\w*)[ \t]*(?::[^=\n]+)?=[ \t]*([^\n]+)$/gm)) {
    const value = evaluatePythonString(match[2] as string, constants);
    if (value !== undefined) constants.set(match[1] as string, value);
    else constants.delete(match[1] as string);
  }
  return constants;
}

/**
 * The value of a Python string expression, when it is statically known: a
 * literal, a name bound to a known constant, an f-string whose fields are such
 * names, or a `+` concatenation of those. Anything else is `undefined`, so a
 * caller can report it instead of guessing.
 */
export function evaluatePythonString(expression: string, constants: ReadonlyMap<string, string>): string | undefined {
  const parts = splitTopLevel(expression.trim(), '+');
  if (parts === undefined || parts.length === 0) return undefined;
  let out = '';
  for (const raw of parts) {
    const part = raw.trim();
    // `"/a" "/b"`: Python joins adjacent string literals at compile time.
    const adjacent = adjacentLiterals(part);
    if (adjacent !== undefined && adjacent.length > 1) {
      for (const piece of adjacent) {
        const value = evaluatePythonString(piece, constants);
        if (value === undefined) return undefined;
        out += value;
      }
      continue;
    }
    const literal = /^([rRuUbBfF]{0,2})(["'])((?:\\.|(?!\2).)*)\2$/s.exec(part);
    if (literal !== null) {
      const flags = (literal[1] as string).toLowerCase();
      const body = literal[3] as string;
      if (!flags.includes('f')) {
        out += body;
        continue;
      }
      let failed = false;
      const value = body
        .replace(/\{\{|\}\}|\{([^{}]*)\}/g, (whole: string, field: string | undefined) => {
          if (whole === '{{') return '{';
          if (whole === '}}') return '}';
          const name = (field ?? '').trim();
          const known = /^[A-Za-z_]\w*$/.test(name) ? constants.get(name) : undefined;
          if (known === undefined) failed = true;
          return known ?? '';
        });
      if (failed) return undefined;
      out += value;
      continue;
    }
    const known = /^[A-Za-z_]\w*$/.test(part) ? constants.get(part) : undefined;
    if (known === undefined) return undefined;
    out += known;
  }
  return out;
}

/** A run of string literals separated only by whitespace, as its literals; otherwise undefined. */
function adjacentLiterals(text: string): string[] | undefined {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const literal = /^([rRuUbBfF]{0,2})(["'])((?:\\.|(?!\2).)*)\2\s*/s.exec(rest);
    if (literal === null) return undefined;
    pieces.push(literal[0].trim());
    rest = rest.slice(literal[0].length);
  }
  return pieces;
}

/** Split on `separator` outside quotes and brackets; undefined when unbalanced. */
function splitTopLevel(text: string, separator: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quote !== undefined) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    if (depth < 0) return undefined;
  }
  if (quote !== undefined || depth !== 0) return undefined;
  parts.push(text.slice(start));
  return parts;
}

/**
 * The expression given for keyword `name` in a call's argument text, up to the
 * next top-level comma: `prefix=f"{base}/x"` gives `f"{base}/x"`.
 */
export function keywordArgument(argumentText: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|[,(\\s])${name}\\s*=(?!=)\\s*`).exec(argumentText);
  if (match === null) return undefined;
  const rest = argumentText.slice(match.index + match[0].length);
  return firstArgument(rest);
}

/** The text of the first top-level argument in `text` (up to `,` or the end). */
export function firstArgument(text: string): string {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quote !== undefined) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) return text.slice(0, i).trim();
      depth -= 1;
    } else if (char === ',' && depth === 0) return text.slice(0, i).trim();
  }
  return text.trim();
}
