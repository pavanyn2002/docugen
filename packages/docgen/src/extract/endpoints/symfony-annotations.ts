/**
 * Doctrine-style annotations in doc comments, as Symfony applications wrote
 * routes before PHP 8 attributes: `@Route("/blog/{slug}", name="blog_post",
 * methods={"GET"})`, `@IsGranted("ROLE_ADMIN")`, `@Security("is_granted('X')")`,
 * `@Method({"GET", "POST"})`.
 *
 * Only literal values are read: strings, numbers, booleans, `{...}` lists and
 * maps, and `Class::CONSTANT` kept as written.
 */

export type AnnotationValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'number'; readonly value: string }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'constant'; readonly value: string }
  | { readonly kind: 'list'; readonly items: readonly AnnotationArgument[] }
  | { readonly kind: 'annotation'; readonly annotation: Annotation };

export interface AnnotationArgument {
  readonly key?: string;
  readonly value: AnnotationValue;
}

export interface Annotation {
  /** As written: `Route`, `ORM\Column`, `Symfony\Component\Routing\Annotation\Route`. */
  readonly name: string;
  readonly args: readonly AnnotationArgument[];
  /** Line offset within the comment, 0 for the first line. */
  readonly lineOffset: number;
}

/** Annotations in a doc comment. An annotation that does not parse is returned with `args` undefined. */
export function parseAnnotations(comment: string): readonly (Annotation | { readonly name: string; readonly lineOffset: number; readonly args?: undefined })[] {
  // Strip the comment markers and leading asterisks, keeping offsets per line.
  const text = comment
    .replace(/^\/\*\*/, '   ')
    .replace(/\*\/$/, '  ')
    .split('\n')
    .map((line) => line.replace(/^(\s*)\*/, '$1 '))
    .join('\n');
  const found: (Annotation | { name: string; lineOffset: number })[] = [];
  const start = /(?:^|[\s(,{=])@([A-Za-z_\\][\w\\]*)/g;
  let match: RegExpExecArray | null;
  while ((match = start.exec(text)) !== null) {
    const name = match[1] as string;
    const at = match.index + match[0].length;
    const lineOffset = text.slice(0, at).split('\n').length - 1;
    // Nested annotations are parsed as part of their parent.
    if (insideParentheses(text, match.index)) continue;
    if (text[at] !== '(') {
      found.push({ name, args: [], lineOffset });
      continue;
    }
    const parser = new Parser(text, at + 1);
    const args = parser.arguments(')');
    if (args === undefined) found.push({ name, lineOffset });
    else found.push({ name, args, lineOffset });
    start.lastIndex = Math.max(start.lastIndex, parser.position);
  }
  return found;
}

function insideParentheses(text: string, offset: number): boolean {
  let depth = 0;
  let quote = false;
  for (let index = 0; index < offset; index += 1) {
    const char = text[index];
    if (char === '"') quote = !quote;
    else if (!quote && (char === '(' || char === '{')) depth += 1;
    else if (!quote && (char === ')' || char === '}')) depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

class Parser {
  constructor(
    private readonly text: string,
    public position: number,
  ) {}

  private skip(): void {
    while (this.position < this.text.length && /\s/.test(this.text[this.position] as string)) this.position += 1;
  }

  arguments(close: ')' | '}'): AnnotationArgument[] | undefined {
    const args: AnnotationArgument[] = [];
    for (;;) {
      this.skip();
      if (this.text[this.position] === close) {
        this.position += 1;
        return args;
      }
      const argument = this.argument();
      if (argument === undefined) return undefined;
      args.push(argument);
      this.skip();
      if (this.text[this.position] === ',') {
        this.position += 1;
        continue;
      }
      if (this.text[this.position] === close) {
        this.position += 1;
        return args;
      }
      return undefined;
    }
  }

  private argument(): AnnotationArgument | undefined {
    const save = this.position;
    const key = /^(?:"([^"]*)"|([A-Za-z_][\w]*))\s*[=:]/.exec(this.text.slice(this.position, this.position + 200));
    if (key !== null) {
      this.position += key[0].length;
      const value = this.value();
      return value === undefined ? undefined : { key: (key[1] ?? key[2]) as string, value };
    }
    this.position = save;
    const value = this.value();
    return value === undefined ? undefined : { value };
  }

  private value(): AnnotationValue | undefined {
    this.skip();
    const char = this.text[this.position];
    if (char === '"') {
      let value = '';
      let index = this.position + 1;
      while (index < this.text.length) {
        if (this.text[index] === '"' && this.text[index + 1] === '"') {
          value += '"';
          index += 2;
          continue;
        }
        if (this.text[index] === '"') break;
        value += this.text[index] as string;
        index += 1;
      }
      if (index >= this.text.length) return undefined;
      this.position = index + 1;
      return { kind: 'string', value };
    }
    if (char === '{') {
      this.position += 1;
      const items = this.arguments('}');
      return items === undefined ? undefined : { kind: 'list', items };
    }
    if (char === '@') {
      const nested = /^@([A-Za-z_\\][\w\\]*)\(/.exec(this.text.slice(this.position, this.position + 200));
      if (nested === null) return undefined;
      this.position += nested[0].length;
      const args = this.arguments(')');
      return args === undefined ? undefined : { kind: 'annotation', annotation: { name: nested[1] as string, args, lineOffset: 0 } };
    }
    const token = /^(?:-?\d+(?:\.\d+)?|true|false|[A-Za-z_\\][\w\\]*::[A-Za-z_]\w*)/i.exec(this.text.slice(this.position, this.position + 200));
    if (token === null) return undefined;
    this.position += token[0].length;
    const written = token[0];
    if (/^(true|false)$/i.test(written)) return { kind: 'bool', value: written.toLowerCase() === 'true' };
    if (written.includes('::')) return { kind: 'constant', value: written };
    return { kind: 'number', value: written };
  }
}

/** The argument for a parameter given first positionally or by `key`. */
export function annotationArgument(args: readonly AnnotationArgument[], key: string, positional?: number): AnnotationValue | undefined {
  const named = args.find((arg) => arg.key === key);
  if (named !== undefined) return named.value;
  if (positional === undefined) return undefined;
  return args.filter((arg) => arg.key === undefined)[positional]?.value;
}

export function annotationString(value: AnnotationValue | undefined): string | undefined {
  return value?.kind === 'string' || value?.kind === 'number' ? value.value : undefined;
}

export function annotationStrings(value: AnnotationValue | undefined): readonly string[] | undefined {
  const single = annotationString(value);
  if (single !== undefined) return [single];
  if (value?.kind !== 'list') return undefined;
  const result: string[] = [];
  for (const item of value.items) {
    const text = annotationString(item.value);
    if (text === undefined) return undefined;
    result.push(text);
  }
  return result;
}

export function annotationMap(value: AnnotationValue | undefined): ReadonlyMap<string, string> | undefined {
  if (value?.kind !== 'list') return undefined;
  const map = new Map<string, string>();
  for (const item of value.items) {
    const text = annotationString(item.value);
    if (item.key === undefined || text === undefined) return undefined;
    map.set(item.key, text);
  }
  return map;
}
