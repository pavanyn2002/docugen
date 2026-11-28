/**
 * Shared reading of Java and Kotlin source for the Spring and JPA extractors.
 *
 * docgen bundles no JVM-language parser, so these helpers are a careful lexer
 * rather than a grammar: they know what a comment, a string literal, a balanced
 * parenthesis and an annotation are, and nothing else. That is enough to read
 * declarations — a mapping annotation on a method, a column annotation on a
 * field — which are the most regular code a Spring project contains. Everything
 * built on this is stamped `regex` / low certainty, and anything irregular is
 * skipped and reported as a gap rather than guessed.
 *
 * Three views of one file are produced, all the same length as the original so
 * an offset means the same thing in each and line numbers never drift:
 *
 *   code   comments blanked            — annotation arguments are read from here
 *   masked string contents blanked too — safe for brace and keyword matching
 *   flat   annotation arguments blanked — safe for splitting declarations, since
 *          `@GetMapping({ "/a" })` would otherwise look like a block
 */

export interface JavaAnnotation {
  /** Simple name: `GetMapping` for `@org.springframework...GetMapping`. */
  readonly name: string;
  /** Text between the parentheses, comments stripped. Undefined when there are none. */
  readonly args?: string;
  /** Offset of the `@`. */
  readonly start: number;
  /** Offset just past the name or the closing parenthesis. */
  readonly end: number;
  readonly line: number;
}

export interface JavaTypeDecl {
  readonly keyword: 'class' | 'interface' | 'record' | 'enum' | 'object';
  readonly name: string;
  /** Simple name of the superclass, when one is declared. */
  readonly superclass?: string;
  readonly annotations: readonly JavaAnnotation[];
  /** Offset of the declaring keyword. */
  readonly start: number;
  readonly line: number;
  /** Offsets of the body's braces. Undefined for a body-less Kotlin class. */
  readonly bodyStart?: number;
  readonly bodyEnd?: number;
}

export interface JavaSource {
  readonly code: string;
  readonly masked: string;
  readonly flat: string;
  readonly isKotlin: boolean;
  readonly annotations: readonly JavaAnnotation[];
  readonly types: readonly JavaTypeDecl[];
  lineAt(offset: number): number;
}

/** Blank out comments, keeping every newline so line numbers stay correct. */
export function stripJavaComments(source: string): string {
  return lex(source).code;
}

interface Lexed {
  readonly code: string;
  readonly masked: string;
}

/** One pass over the file, tracking whether we are in a comment or a literal. */
function lex(source: string): Lexed {
  const code: string[] = [];
  const masked: string[] = [];
  const blank = (char: string): string => (char === '\n' || char === '\r' ? char : ' ');
  let i = 0;

  const copyLiteral = (terminator: string): void => {
    // The delimiters survive in `masked` so a literal is still visibly a literal.
    for (let k = 0; k < terminator.length; k += 1) {
      code.push(source[i + k] as string);
      masked.push(source[i + k] as string);
    }
    i += terminator.length;
    while (i < source.length && !source.startsWith(terminator, i)) {
      // A single-line literal that reaches a newline is malformed; stop rather
      // than swallow the rest of the file into one string.
      if (terminator.length === 1 && source[i] === '\n') return;
      const take = source[i] === '\\' && i + 1 < source.length ? 2 : 1;
      for (let k = 0; k < take; k += 1) {
        code.push(source[i + k] as string);
        masked.push(blank(source[i + k] as string));
      }
      i += take;
    }
    for (let k = 0; k < terminator.length && i < source.length; k += 1) {
      code.push(source[i] as string);
      masked.push(source[i] as string);
      i += 1;
    }
  };

  while (i < source.length) {
    if (source.startsWith('//', i)) {
      while (i < source.length && source[i] !== '\n') {
        code.push(' ');
        masked.push(' ');
        i += 1;
      }
    } else if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2);
      const end = close === -1 ? source.length : close + 2;
      for (; i < end; i += 1) {
        code.push(blank(source[i] as string));
        masked.push(blank(source[i] as string));
      }
    } else if (source.startsWith('"""', i)) {
      copyLiteral('"""');
    } else if (source[i] === '"') {
      copyLiteral('"');
    } else if (source[i] === "'" && isCharLiteral(source, i)) {
      copyLiteral("'");
    } else {
      code.push(source[i] as string);
      masked.push(source[i] as string);
      i += 1;
    }
  }

  return { code: code.join(''), masked: masked.join('') };
}

/** `'a'`, `'\n'`, `'\u0041'` — and not the apostrophe of a Kotlin label or generic. */
function isCharLiteral(source: string, index: number): boolean {
  return /^'(?:\\u[0-9a-fA-F]{4}|\\.|[^'\\\n])'/.test(source.slice(index, index + 8));
}

/** Offset of the bracket closing the one at `open`, or -1 when unbalanced. */
export function matchingBracket(masked: string, open: number): number {
  const opener = masked[open];
  const closer = opener === '(' ? ')' : opener === '{' ? '}' : opener === '[' ? ']' : undefined;
  if (closer === undefined) return -1;
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    if (masked[i] === opener) depth += 1;
    else if (masked[i] === closer) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Kotlin use-site targets: `@field:NotNull`, `@get:JsonProperty`. */
const USE_SITE_TARGET = /@(?:field|get|set|param|property|file|delegate|setparam|receiver):/y;

function readAnnotations(code: string, masked: string, lineAt: (offset: number) => number): JavaAnnotation[] {
  const found: JavaAnnotation[] = [];
  let i = 0;
  while (i < masked.length) {
    if (masked[i] !== '@') {
      i += 1;
      continue;
    }
    USE_SITE_TARGET.lastIndex = i;
    const target = USE_SITE_TARGET.exec(masked);
    const nameStart = target === null ? i + 1 : i + target[0].length;
    const qualified = readIdentifierAt(masked, nameStart);
    if (qualified === undefined || qualified === 'interface') {
      // `@interface` declares an annotation type; it annotates nothing.
      i += 1;
      continue;
    }
    let end = nameStart + qualified.length;
    let args: string | undefined;

    let cursor = end;
    while (cursor < masked.length && (masked[cursor] === ' ' || masked[cursor] === '\t')) cursor += 1;
    if (masked[cursor] === '(') {
      const close = matchingBracket(masked, cursor);
      if (close !== -1) {
        args = code.slice(cursor + 1, close);
        end = close + 1;
      }
    }

    found.push({
      name: qualified.split('.').pop() as string,
      ...(args === undefined ? {} : { args }),
      start: i,
      end,
      line: lineAt(i),
    });
    // Jumping past the arguments is what keeps a nested `@JoinColumn` inside
    // `@JoinTable(...)` from being read as an annotation on the field.
    i = end;
  }
  return found;
}

function readIdentifierAt(masked: string, index: number): string | undefined {
  return /^(?:[A-Za-z_][A-Za-z0-9_]*\.)*[A-Za-z_][A-Za-z0-9_]*/.exec(masked.slice(index, index + 200))?.[0];
}

const TYPE_DECL = /\b(class|interface|record|enum|object)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
/** Words allowed between a declaration's annotations and its keyword. */
const MODIFIERS =
  /^(?:\s|\b(?:public|protected|private|internal|abstract|final|static|open|sealed|data|inner|strictfp|non-sealed|value|annotation|enum|override|lateinit|suspend|default|synchronized|native|transient|volatile|const)\b)*$/;

/**
 * The annotations that sit directly in front of `offset`.
 *
 * Walks backwards while only whitespace and modifiers separate one annotation
 * from the next. Anything else — a `;`, a brace, an identifier — ends the run,
 * which is what stops a field's annotations from leaking onto the next member.
 */
export function annotationsBefore(source: JavaSource, offset: number): readonly JavaAnnotation[] {
  const run: JavaAnnotation[] = [];
  let boundary = offset;
  for (let index = source.annotations.length - 1; index >= 0; index -= 1) {
    const annotation = source.annotations[index] as JavaAnnotation;
    if (annotation.end > boundary) continue;
    if (!MODIFIERS.test(source.flat.slice(annotation.end, boundary))) break;
    run.unshift(annotation);
    boundary = annotation.start;
  }
  return run;
}

/** The annotations that follow `offset` with nothing but whitespace between them. */
export function annotationsAfter(source: JavaSource, offset: number): readonly JavaAnnotation[] {
  const run: JavaAnnotation[] = [];
  let boundary = offset;
  for (const annotation of source.annotations) {
    if (annotation.start < boundary) continue;
    if (source.flat.slice(boundary, annotation.start).trim() !== '') break;
    run.push(annotation);
    boundary = annotation.end;
  }
  return run;
}

/** Lex a Java or Kotlin file and index its annotations and type declarations. */
export function readJavaSource(file: string, contents: string): JavaSource {
  const { code, masked } = lex(contents);

  const lineStarts: number[] = [0];
  for (let i = 0; i < contents.length; i += 1) {
    if (contents[i] === '\n') lineStarts.push(i + 1);
  }
  const lineAt = (offset: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((lineStarts[mid] as number) <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };

  const annotations = readAnnotations(code, masked, lineAt);

  const flatChars = masked.split('');
  for (const annotation of annotations) {
    if (annotation.args === undefined) continue;
    const open = masked.indexOf('(', annotation.start);
    for (let i = open + 1; i < annotation.end - 1; i += 1) {
      if (flatChars[i] !== '\n' && flatChars[i] !== '\r') flatChars[i] = ' ';
    }
  }
  const flat = flatChars.join('');

  const partial: JavaSource = {
    code,
    masked,
    flat,
    isKotlin: file.endsWith('.kt') || file.endsWith('.kts'),
    annotations,
    types: [],
    lineAt,
  };

  const types: JavaTypeDecl[] = [];
  TYPE_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TYPE_DECL.exec(flat)) !== null) {
    const keyword = match[1] as JavaTypeDecl['keyword'];
    // `Foo.class` and `::class` are expressions, and `enum class` is one
    // declaration whose keyword that matters is `class`.
    const before = flat[match.index - 1];
    if (before === '.' || before === ':' || before === '@') continue;
    if (keyword === 'enum' && match[2] === 'class') continue;

    const headerEnd = endOfHeader(flat, match.index + match[0].length, partial.isKotlin);
    const header = flat.slice(match.index, headerEnd.offset);
    const superclass = partial.isKotlin
      ? kotlinSuperclass(header)
      :/\bextends\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(header)?.[1];
    const bodyEnd = headerEnd.hasBody ? matchingBracket(flat, headerEnd.offset) : -1;

    types.push({
      keyword,
      name: match[2] as string,
      ...(superclass === undefined || keyword === 'interface'
        ? {}
        : { superclass: superclass.split('.').pop() as string }),
      annotations: annotationsBefore(partial, match.index),
      start: match.index,
      line: lineAt(match.index),
      ...(bodyEnd === -1 ? {} : { bodyStart: headerEnd.offset, bodyEnd }),
    });
  }

  return { ...partial, types };
}

/**
 * Where a type's header stops: at its opening brace, or — for a Kotlin class
 * with no body — at the end of its constructor.
 */
function endOfHeader(flat: string, from: number, isKotlin: boolean): { offset: number; hasBody: boolean } {
  let depth = 0;
  for (let i = from; i < flat.length; i += 1) {
    const char = flat[i];
    if (char === '(' || char === '<') depth += 1;
    else if (char === ')' || char === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0 && char === '{') return { offset: i, hasBody: true };
    else if (depth === 0 && (char === ';' || char === '}')) return { offset: i, hasBody: false };
    else if (isKotlin && depth === 0 && char === '\n' && /^\s*(?:@|\w+\s+(?:class|interface|fun)\b|class\b|fun\b|$)/.test(flat.slice(i + 1, i + 80))) {
      // Kotlin: the next line starts a new declaration, so this one had no body.
      const rest = flat.slice(from, i).trim();
      if (rest !== '' && !/[,:(]$/.test(rest)) return { offset: i, hasBody: false };
    }
  }
  return { offset: flat.length, hasBody: false };
}

/**
 * Kotlin puts the superclass after a colon, as a constructor call:
 * `class Pet(val id: Long) : NamedEntity(), Serializable`. Interfaces in the
 * same list carry no parentheses, which is what tells the two apart.
 */
function kotlinSuperclass(header: string): string | undefined {
  let depth = 0;
  for (let i = 0; i < header.length; i += 1) {
    const char = header[i];
    if (char === '(' || char === '<') depth += 1;
    else if (char === ')' || char === '>') depth = Math.max(0, depth - 1);
    else if (char === ':' && depth === 0) {
      for (const candidate of splitTopLevelCommas(header.slice(i + 1))) {
        const call = /^([A-Za-z_][A-Za-z0-9_.]*)\s*(?:<[^>]*>)?\s*\(/.exec(candidate);
        if (call?.[1] !== undefined) return call[1];
      }
      return undefined;
    }
  }
  return undefined;
}

/** The innermost type whose body contains `offset`. */
export function enclosingType(source: JavaSource, offset: number): JavaTypeDecl | undefined {
  let best: JavaTypeDecl | undefined;
  for (const type of source.types) {
    if (type.bodyStart === undefined || type.bodyEnd === undefined) continue;
    if (offset <= type.bodyStart || offset >= type.bodyEnd) continue;
    if (best === undefined || type.bodyStart > (best.bodyStart as number)) best = type;
  }
  return best;
}

/** Split on commas that are not inside a string, bracket, or nested call. */
export function splitTopLevelCommas(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quote !== undefined) {
      current += char;
      if (char === '\\') {
        current += text[i + 1] ?? '';
        i += 1;
      } else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim() !== '') parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/**
 * An annotation's arguments by name. A lone positional argument is `value`,
 * which is exactly how Java itself reads `@GetMapping("/x")`.
 */
export function annotationArguments(args: string | undefined): ReadonlyMap<string, string> {
  const named = new Map<string, string>();
  if (args === undefined) return named;
  for (const part of splitTopLevelCommas(args)) {
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]*)$/.exec(part);
    if (assignment === null) named.set('value', part);
    else named.set(assignment[1] as string, (assignment[2] as string).trim());
  }
  return named;
}

/** The value of a plain string literal, or undefined when the text is anything else. */
export function stringLiteral(expression: string): string | undefined {
  const match = /^"((?:[^"\\]|\\.)*)"$/.exec(expression.trim());
  if (match === null) return undefined;
  return (match[1] as string).replace(/\\(["\\])/g, '$1');
}

/** `{a, b}` (Java) or `[a, b]` (Kotlin) to its elements; anything else to itself. */
export function arrayElements(expression: string): readonly string[] {
  const trimmed = expression.trim();
  const array = /^[{[]([\s\S]*)[}\]]$/.exec(trimmed);
  return array === null ? [trimmed] : splitTopLevelCommas(array[1] as string);
}

/** `firstName` → `first_name`, `URLPath` → `url_path`: Spring Boot's default physical naming. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}
