/**
 * Shared reading of C# source for the ASP.NET Core and EF Core extractors.
 *
 * docgen bundles no C# parser, so this is a careful lexer rather than a
 * grammar, in the same spirit as java-source.ts: it knows what a comment, a
 * string literal, a balanced bracket, an attribute list and a type declaration
 * are, and nothing else. Everything built on it is stamped `regex` / low
 * certainty, and anything irregular is reported as a gap rather than guessed.
 *
 * Three views of one file are produced, all the same length as the original so
 * an offset means the same thing in each and line numbers never drift:
 *
 *   code   comments blanked              — attribute and call arguments are read from here
 *   masked string contents blanked too   — safe for bracket and keyword matching
 *   flat   attribute lists blanked too   — safe for reading declarations, since
 *          `([FromBody] Order order)` would otherwise not look like a parameter
 */

/** Sources no C# reader should document: build output, generated code, and tests. */
export const CSHARP_IGNORE_GLOBS: readonly string[] = Object.freeze([
  '**/bin/**',
  '**/obj/**',
  '**/*.Designer.cs',
  '**/*.g.cs',
  '**/*Tests/**',
  '**/*.Tests/**',
  '**/*Test/**',
  '**/*Test.cs',
  '**/*Tests.cs',
  '**/test/**',
  '**/tests/**',
]);

export interface CSharpAttribute {
  /** Simple name without the optional `Attribute` suffix: `HttpGet`. */
  readonly name: string;
  /** Text between the parentheses, comments stripped. Undefined when there are none. */
  readonly args?: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  /** Offsets of the brackets of the `[...]` list this attribute sits in. */
  readonly listStart: number;
  readonly listEnd: number;
}

export interface CSharpTypeDecl {
  readonly keyword: 'class' | 'interface' | 'struct' | 'record';
  readonly name: string;
  /** Simple names of everything after the colon, in order: `ControllerBase`, `IDisposable`. */
  readonly bases: readonly string[];
  /** The same list as written, generics kept: `IEntityTypeConfiguration<Order>`. */
  readonly baseTexts: readonly string[];
  readonly isAbstract: boolean;
  readonly isStatic: boolean;
  /** Declared `partial`: other declarations of the same name are the same type. */
  readonly isPartial: boolean;
  /** Declared with type parameters: `class OrganizationConnection<T>`. */
  readonly isGeneric?: true;
  /** The nearest `namespace` declared above it in the file, when there is one. */
  readonly namespace?: string;
  readonly attributes: readonly CSharpAttribute[];
  readonly start: number;
  readonly line: number;
  readonly bodyStart?: number;
  readonly bodyEnd?: number;
}

export interface CSharpSource {
  readonly file: string;
  readonly code: string;
  readonly masked: string;
  readonly flat: string;
  readonly attributes: readonly CSharpAttribute[];
  readonly types: readonly CSharpTypeDecl[];
  lineAt(offset: number): number;
}

interface Lexed {
  readonly code: string;
  readonly masked: string;
}

const blank = (char: string): string => (char === '\n' || char === '\r' ? char : ' ');

/** One pass over the file, tracking whether we are in a comment or a literal. */
function lex(source: string): Lexed {
  const code: string[] = new Array<string>(source.length);
  const masked: string[] = new Array<string>(source.length);
  let i = 0;

  const keep = (count: number): void => {
    for (let k = 0; k < count && i < source.length; k += 1, i += 1) {
      code[i] = source[i] as string;
      masked[i] = source[i] as string;
    }
  };
  const content = (count: number): void => {
    for (let k = 0; k < count && i < source.length; k += 1, i += 1) {
      code[i] = source[i] as string;
      masked[i] = blank(source[i] as string);
    }
  };
  const drop = (until: number): void => {
    for (; i < until; i += 1) {
      code[i] = blank(source[i] as string);
      masked[i] = blank(source[i] as string);
    }
  };

  /** A `"..."` nested inside an interpolation hole: all of it is string content. */
  const nestedString = (): void => {
    content(1);
    while (i < source.length && source[i] !== '"' && source[i] !== '\n') content(source[i] === '\\' ? 2 : 1);
    content(1);
  };

  const readString = (prefix: string, quotes: number): void => {
    keep(prefix.length + quotes);
    const interpolated = prefix.includes('$');
    const verbatim = prefix.includes('@');
    const raw = quotes >= 3;
    const terminator = '"'.repeat(quotes);
    let holeDepth = 0;

    while (i < source.length) {
      const char = source[i] as string;
      if (interpolated && !raw) {
        if (char === '{' && source[i + 1] === '{' && holeDepth === 0) {
          content(2);
          continue;
        }
        if (char === '{') holeDepth += 1;
        else if (char === '}' && holeDepth > 0) holeDepth -= 1;
        else if (char === '"' && holeDepth > 0) {
          nestedString();
          continue;
        }
      }
      if (raw) {
        if (source.startsWith(terminator, i)) break;
      } else if (verbatim) {
        if (char === '"' && source[i + 1] === '"') {
          content(2);
          continue;
        }
        if (char === '"') break;
      } else {
        if (char === '\\') {
          content(2);
          continue;
        }
        // A single-line literal that reaches a newline is malformed; stop
        // rather than swallow the rest of the file into one string.
        if (char === '"' || char === '\n') break;
      }
      content(1);
    }
    if (source.startsWith(terminator, i)) keep(quotes);
  };

  while (i < source.length) {
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      drop(end === -1 ? source.length : end);
      continue;
    }
    if (source.startsWith('/*', i)) {
      const close = source.indexOf('*/', i + 2);
      drop(close === -1 ? source.length : close + 2);
      continue;
    }
    const char = source[i] as string;
    if (char === '#' && /^[ \t]*$/.test(source.slice(source.lastIndexOf('\n', i - 1) + 1, i))) {
      // A preprocessor line (`#region [x]`, `#if DEBUG`) is not code.
      const end = source.indexOf('\n', i);
      drop(end === -1 ? source.length : end);
      continue;
    }
    if (char === '"' || char === '$' || char === '@') {
      const opener = /^(\$+@|@\$+|\$+|@)?("{3,}|")/.exec(source.slice(i, i + 16));
      if (opener !== null) {
        readString(opener[1] ?? '', (opener[2] as string).length);
        continue;
      }
    }
    if (char === "'" && /^'(?:\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{1,4}|\\.|[^'\\\n])'/.test(source.slice(i, i + 9))) {
      keep(1);
      while (i < source.length && source[i] !== "'") content(source[i] === '\\' ? 2 : 1);
      keep(1);
      continue;
    }
    keep(1);
  }

  return { code: code.join(''), masked: masked.join('') };
}

/** Offset of the bracket closing the one at `open`, or -1 when unbalanced. */
export function matchingBracket(masked: string, open: number): number {
  const opener = masked[open];
  const closer =
    opener === '(' ? ')' : opener === '{' ? '}' : opener === '[' ? ']' : opener === '<' ? '>' : undefined;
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

/** Ranges of the comma-separated parts of `masked[from, to)`, at bracket depth zero. */
export function topLevelRanges(masked: string, from: number, to: number): readonly (readonly [number, number])[] {
  const ranges: [number, number][] = [];
  let depth = 0;
  let start = from;
  for (let i = from; i < to; i += 1) {
    const char = masked[i];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      ranges.push([start, i]);
      start = i + 1;
    }
  }
  if (masked.slice(start, to).trim() !== '') ranges.push([start, to]);
  return ranges;
}

const ATTRIBUTE_TARGET = /^\s*(?:assembly|module|return|field|property|method|param|type|event|typevar)\s*:/;
const ATTRIBUTE_SHAPE = /^\s*((?:[A-Za-z_]\w*\s*\.\s*)*[A-Za-z_]\w*)\s*(?:<[^<>()]*>)?\s*(\()?/;

/**
 * Every `[Name(args)]` attribute in the file.
 *
 * Square brackets are also indexers and collection expressions. An attribute
 * list can only start where a declaration can: after `{`, `}`, `;`, `(`, `,`,
 * another attribute list, or at the top of the file. `xs[0]` follows an
 * identifier and `= [1, 2]` follows an operator, so neither qualifies.
 */
function readAttributes(code: string, masked: string, lineAt: (offset: number) => number): CSharpAttribute[] {
  const found: CSharpAttribute[] = [];
  let lastListEnd = -1;
  let i = 0;

  while (i < masked.length) {
    if (masked[i] !== '[') {
      i += 1;
      continue;
    }
    const close = matchingBracket(masked, i);
    let before = i - 1;
    while (before >= 0 && /\s/.test(masked[before] as string)) before -= 1;
    const previous = before < 0 ? undefined : masked[before];
    const allowed =
      previous === undefined ||
      previous === '{' ||
      previous === '}' ||
      previous === ';' ||
      previous === '(' ||
      previous === ',' ||
      (previous === ']' && before === lastListEnd);
    if (close === -1 || !allowed) {
      i += 1;
      continue;
    }

    let from = i + 1;
    const target = ATTRIBUTE_TARGET.exec(masked.slice(from, close));
    if (target !== null) from += target[0].length;

    const list: CSharpAttribute[] = [];
    let valid = true;
    for (const [start, end] of topLevelRanges(masked, from, close)) {
      const text = masked.slice(start, end);
      const shape = ATTRIBUTE_SHAPE.exec(text);
      if (shape === null) {
        valid = false;
        break;
      }
      let args: string | undefined;
      let attributeEnd = start + shape[0].length;
      if (shape[2] !== undefined) {
        const open = start + shape[0].length - 1;
        const argsClose = matchingBracket(masked, open);
        if (argsClose === -1 || argsClose >= end) {
          valid = false;
          break;
        }
        args = code.slice(open + 1, argsClose);
        attributeEnd = argsClose + 1;
      }
      if (masked.slice(attributeEnd, end).trim() !== '') {
        valid = false;
        break;
      }
      const nameStart = start + (text.length - text.trimStart().length);
      const simple = (shape[1] as string).split('.').pop()?.trim() ?? '';
      list.push({
        name: simple.length > 9 && simple.endsWith('Attribute') ? simple.slice(0, -9) : simple,
        ...(args === undefined ? {} : { args }),
        start: nameStart,
        end: attributeEnd,
        line: lineAt(nameStart),
        listStart: i,
        listEnd: close,
      });
    }

    if (valid && list.length > 0) {
      found.push(...list);
      lastListEnd = close;
      i = close + 1;
    } else {
      i += 1;
    }
  }
  return found;
}

const TYPE_DECL = /\b(class|interface|struct|record)\s+([A-Za-z_]\w*)/g;
const MODIFIERS =
  /^(?:\s|\b(?:public|private|protected|internal|static|abstract|sealed|virtual|override|async|partial|readonly|new|unsafe|extern|required|file|const|volatile|ref)\b)*$/;

/**
 * The attributes that sit directly in front of `offset`.
 *
 * Walks backwards while only whitespace and modifiers separate one attribute
 * list from the next. Anything else ends the run, which is what stops one
 * member's attributes from leaking onto the next.
 */
export function attributesBefore(source: CSharpSource, offset: number): readonly CSharpAttribute[] {
  const run: CSharpAttribute[] = [];
  let boundary = offset;
  for (let index = source.attributes.length - 1; index >= 0; index -= 1) {
    const attribute = source.attributes[index] as CSharpAttribute;
    if (attribute.listEnd >= boundary) continue;
    if (!MODIFIERS.test(source.flat.slice(attribute.listEnd + 1, boundary))) break;
    run.unshift(attribute);
    // Several attributes can share one list; they all end at the same bracket.
    const sharesList = index > 0 && (source.attributes[index - 1] as CSharpAttribute).listStart === attribute.listStart;
    if (!sharesList) boundary = attribute.listStart;
  }
  return run;
}

/** Lex a C# file and index its attributes and type declarations. */
export function readCSharpSource(file: string, contents: string): CSharpSource {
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

  const attributes = readAttributes(code, masked, lineAt);

  const flatChars = masked.split('');
  for (const attribute of attributes) {
    for (let i = attribute.listStart; i <= attribute.listEnd; i += 1) {
      if (flatChars[i] !== '\n' && flatChars[i] !== '\r') flatChars[i] = ' ';
    }
  }
  const flat = flatChars.join('');

  const partial: CSharpSource = { file, code, masked, flat, attributes, types: [], lineAt };

  const namespaces = [...flat.matchAll(/\bnamespace\s+([A-Za-z_][\w.]*)/g)].map((found) => ({
    offset: found.index,
    name: found[1] as string,
  }));

  const types: CSharpTypeDecl[] = [];
  TYPE_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TYPE_DECL.exec(flat)) !== null) {
    const keyword = match[1] as CSharpTypeDecl['keyword'];
    const name = match[2] as string;
    // `record struct Point` is one declaration; `where T : class` declares nothing.
    if (keyword === 'record' && (name === 'struct' || name === 'class')) continue;
    if (name === 'where') continue;
    const prefix = flat.slice(Math.max(0, match.index - 200), match.index);
    if (/[.:]\s*$/.test(prefix)) continue;

    const header = readHeader(flat, match.index + match[0].length);
    const modifiersFrom = Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('{'), prefix.lastIndexOf('}')) + 1;
    const modifiers = prefix.slice(modifiersFrom);
    const declStart = match.index - (prefix.length - modifiersFrom) + (modifiers.length - modifiers.trimStart().length);
    const bodyEnd = header.bodyStart === undefined ? -1 : matchingBracket(flat, header.bodyStart);

    types.push({
      keyword,
      name,
      bases: header.baseTexts.map(simpleTypeName),
      baseTexts: header.baseTexts,
      isAbstract: /\babstract\b/.test(modifiers),
      isStatic: /\bstatic\b/.test(modifiers),
      isPartial: /\bpartial\b/.test(modifiers),
      ...(/^\s*</.test(flat.slice(match.index + match[0].length)) ? { isGeneric: true as const } : {}),
      ...(namespaceAt(namespaces, match.index) === undefined
        ? {}
        : { namespace: namespaceAt(namespaces, match.index) as string }),
      attributes: attributesBefore(partial, MODIFIERS.test(modifiers) ? declStart : match.index),
      start: match.index,
      line: lineAt(match.index),
      ...(header.bodyStart === undefined || bodyEnd === -1 ? {} : { bodyStart: header.bodyStart, bodyEnd }),
    });
  }

  return { ...partial, types };
}

/** The last namespace declared before `offset`. Nested blocks are rare enough to ignore. */
function namespaceAt(
  namespaces: readonly { readonly offset: number; readonly name: string }[],
  offset: number,
): string | undefined {
  let found: string | undefined;
  for (const candidate of namespaces) {
    if (candidate.offset > offset) break;
    found = candidate.name;
  }
  return found;
}

/**
 * Every declaration that is the same type as `decl`: itself, plus the other
 * `partial` declarations of that name in the same namespace.
 *
 * A partial class is one class written in several places. Read one part at a
 * time, an `[Authorize]` on one part is invisible to the actions in another.
 */
export function partsOf<T extends { readonly decl: CSharpTypeDecl }>(self: T, sameName: readonly T[]): readonly T[] {
  if (!self.decl.isPartial) return [self];
  const parts = sameName.filter(
    (other) =>
      other.decl === self.decl ||
      (other.decl.isPartial && other.decl.keyword === self.decl.keyword && other.decl.namespace === self.decl.namespace),
  );
  return parts.some((part) => part.decl === self.decl) ? parts : [self, ...parts];
}

/** `Namespace.Repository<Order>?` → `Repository`. */
export function simpleTypeName(text: string): string {
  const withoutGenerics = text.replace(/<[\s\S]*$/, '').replace(/\([\s\S]*$/, '');
  return (withoutGenerics.split('.').pop() ?? withoutGenerics).replace(/[?\s]/g, '');
}

/** From just past a type's name to its body: the base list and where the braces open. */
function readHeader(flat: string, from: number): { baseTexts: readonly string[]; bodyStart?: number } {
  let depth = 0;
  let colon = -1;
  for (let i = from; i < flat.length; i += 1) {
    const char = flat[i];
    if (char === '(' || char === '<' || char === '[') depth += 1;
    else if (char === ')' || char === '>' || char === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && char === ':' && colon === -1) colon = i;
    else if (depth === 0 && (char === '{' || char === ';')) {
      const list = colon === -1 ? '' : flat.slice(colon + 1, i).replace(/\bwhere\b[\s\S]*$/, '');
      const baseTexts = splitAngleAware(list);
      return char === '{' ? { baseTexts, bodyStart: i } : { baseTexts };
    } else if (depth === 0 && char === '}') break;
  }
  return { baseTexts: [] };
}

function splitAngleAware(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '<' || char === '(') depth += 1;
    else if (char === '>' || char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  parts.push(current);
  return parts.map((part) => part.replace(/\s+/g, ' ').trim()).filter((part) => part !== '');
}

/** The innermost type whose body contains `offset`. */
export function enclosingType(source: CSharpSource, offset: number): CSharpTypeDecl | undefined {
  let best: CSharpTypeDecl | undefined;
  for (const type of source.types) {
    if (type.bodyStart === undefined || type.bodyEnd === undefined) continue;
    if (offset <= type.bodyStart || offset >= type.bodyEnd) continue;
    if (best === undefined || type.bodyStart > (best.bodyStart as number)) best = type;
  }
  return best;
}

/** Split argument text on commas that are not inside a string, bracket or generic. */
export function splitArguments(text: string): readonly string[] {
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

export interface AttributeArguments {
  readonly positional: readonly string[];
  readonly named: ReadonlyMap<string, string>;
}

/** `("x", Name = "y")` → positional `["\"x\""]`, named `{ Name: "\"y\"" }`. */
export function attributeArguments(args: string | undefined): AttributeArguments {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (const part of splitArguments(args ?? '')) {
    const assignment = /^([A-Za-z_]\w*)\s*[=:](?!=)\s*([\s\S]*)$/.exec(part);
    if (assignment === null) positional.push(part);
    else named.set(assignment[1] as string, (assignment[2] as string).trim());
  }
  return { positional, named };
}

/** Collapse whitespace so a multi-line argument list prints on one line. */
export function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** `OrderLine` → `order_line`, `HTTPLog` → `http_log`. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}
