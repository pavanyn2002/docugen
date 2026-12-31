/**
 * Reads a condition or value from normalised statement text into words.
 *
 * Statement text looks the same in every language docgen reads (one line, one
 * spacing, double-quoted strings), so one small reader covers them. It puts
 * into words only what the operators say: comparisons, `and`/`or`/`not`,
 * conditional values, and lower and upper bounds. Everything else is shown as
 * the code it is.
 */

export type Expression =
  | { readonly kind: 'any' | 'all'; readonly parts: readonly Expression[] }
  | { readonly kind: 'not'; readonly part: Expression }
  | { readonly kind: 'compare'; readonly left: Expression; readonly op: Comparison; readonly right: Expression }
  | { readonly kind: 'choice'; readonly when: Expression; readonly then: Expression; readonly otherwise: Expression }
  | { readonly kind: 'bound'; readonly bound: 'min' | 'max'; readonly limit: Expression; readonly value: Expression }
  | { readonly kind: 'number' | 'string' | 'literal' | 'code'; readonly text: string };

export type Comparison = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not in';

const OPEN = '([{';
const CLOSE = ')]}';
const MAX_TEXT = 600;
const MAX_NESTING = 24;

/** Positions of the text outside every bracket and string. */
function topLevel(text: string): Uint8Array {
  const outside = new Uint8Array(text.length);
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '"' || char === '`' || char === "'") {
      const end = stringEnd(text, index);
      index = end;
      continue;
    }
    if (CLOSE.includes(char)) depth -= 1;
    if (depth === 0) outside[index] = 1;
    if (OPEN.includes(char)) { depth += 1; outside[index] = 0; }
    if (CLOSE.includes(char)) outside[index] = 0;
  }
  return outside;
}

function stringEnd(text: string, start: number): number {
  const quote = text[start] as string;
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === quote) return index;
  }
  return text.length;
}

/** Split at a separator that is outside brackets and strings. */
function split(text: string, separator: RegExp): readonly string[] {
  const outside = topLevel(text);
  const parts: string[] = [];
  let from = 0;
  for (const match of text.matchAll(new RegExp(separator.source, 'g'))) {
    if (outside[match.index] !== 1) continue;
    parts.push(text.slice(from, match.index).trim());
    from = match.index + match[0].length;
  }
  parts.push(text.slice(from).trim());
  return parts;
}

/** The arguments between the brackets that open at `open`, or undefined when they do not close the text. */
export function callArguments(text: string, open: number): readonly string[] | undefined {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '"' || char === '`' || char === "'") { index = stringEnd(text, index); continue; }
    if (OPEN.includes(char)) depth += 1;
    else if (CLOSE.includes(char)) {
      depth -= 1;
      if (depth === 0) {
        const inner = text.slice(open + 1, index).trim();
        return inner === '' ? [] : split(inner, /,/);
      }
    }
  }
  return undefined;
}

function unwrap(text: string): string {
  let current = text.trim();
  while (current.startsWith('(') && closes(current) === current.length - 1) current = current.slice(1, -1).trim();
  return current;
}

function closes(text: string): number {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (char === '"' || char === '`' || char === "'") { index = stringEnd(text, index); continue; }
    if (OPEN.includes(char)) depth += 1;
    else if (CLOSE.includes(char) && (depth -= 1) === 0) return index;
  }
  return -1;
}

const NUMBER = /^-?(?:\d[\d.]*(?:e[+-]?\d+)?)[a-zA-Z]{0,3}$/;
const LITERAL = /^(?:True|False|None|true|false|null|nil|undefined|NULL)$/;

export function parseExpression(source: string, nesting = 0): Expression {
  const text = unwrap(source);
  const code: Expression = { kind: 'code', text };
  if (text.length > MAX_TEXT || nesting > MAX_NESTING) return code;
  if (NUMBER.test(text)) return { kind: 'number', text };
  if (LITERAL.test(text)) return { kind: 'literal', text };
  if (text.startsWith('"') && stringEnd(text, 0) === text.length - 1) return { kind: 'string', text };
  const read = (part: string): Expression => parseExpression(part, nesting + 1);

  // A lambda, comprehension or assignment inside is not a plain condition.
  if (/^(?:lambda|async|function|new)\b/.test(text) || split(text, /=>|\bfor\b|:=/).length > 1 || !text.includes('$') && split(text, /->/).length > 1) return code;

  // Python: value if condition else other. Others: condition? value: other.
  const python = split(text, / if /);
  if (python.length === 2) {
    const rest = split(python[1] as string, / else /);
    if (rest.length === 2) return { kind: 'choice', when: read(rest[0] as string), then: read(python[0] as string), otherwise: read(rest[1] as string) };
  }
  const question = split(text, /\? (?=\S)/);
  if (question.length > 1) {
    const [condition = '', ...rest] = question;
    // Nested on the right only: a? b: c? d: e
    const branches = split(rest.join('? '), /: /);
    if (rest.length === 1 && branches.length === 2) return { kind: 'choice', when: read(condition), then: read(branches[0] as string), otherwise: read(branches[1] as string) };
    if (branches.length === rest.length + 1) {
      const tail = rest.join('? ');
      const at = tail.indexOf(branches[1] as string, (branches[0] as string).length);
      return { kind: 'choice', when: read(condition), then: read(branches[0] as string), otherwise: read(tail.slice(at)) };
    }
    return code;
  }

  const any = split(text, / \|\| | or /);
  if (any.length > 1) return { kind: 'any', parts: any.map(read) };
  const all = split(text, / && | and /);
  if (all.length > 1) return { kind: 'all', parts: all.map(read) };
  const negated = /^(?:not |!)(?!=)/.exec(text);
  if (negated !== null) return { kind: 'not', part: read(text.slice(negated[0].length)) };

  const compared = split(text, / (?:===|!==|==|!=|<=|>=|<|>|is not|is|not in|in) /);
  if (compared.length === 2) {
    const [left = '', right = ''] = compared;
    const written = text.slice(left.length === 0 ? 0 : text.indexOf(left) + left.length, text.lastIndexOf(right)).trim();
    const op = ({ '===': '==', '!==': '!=', is: '==', 'is not': '!=' } as Record<string, string>)[written] ?? written;
    if (/^(?:==|!=|<=?|>=?|in|not in)$/.test(op) && left !== '' && right !== '') return { kind: 'compare', left: read(left), op: op as Comparison, right: read(right) };
  }

  const bound = /^(?:Math\.|math\.)?(max|min)\(/.exec(text);
  if (bound !== null && closes(text) === text.length - 1) {
    const values = callArguments(text, bound[0].length - 1);
    if (values?.length === 2) {
      const [a, b] = values.map(read) as [Expression, Expression];
      const [limit, value] = a.kind === 'number' ? [a, b] : [b, a];
      if (limit.kind === 'number' && value.kind !== 'number') return { kind: 'bound', bound: bound[1] as 'min' | 'max', limit, value };
    }
  }
  return code;
}

/** What a name in an expression stands for, when the code says: a constant's value, a local's definition. */
export type Meaning = (name: string) => Expression | undefined;

const NAME = /^[$@]?[\p{L}_][\p{L}\p{N}_$]*(?:(?:\.|->|::|\?\.)[\p{L}_$][\p{L}\p{N}_$]*)*[?!]?$/u;
const tick = (text: string): string => {
  const flat = text.replace(/`/g, "'");
  return `\`${flat.length > 160 ? `${flat.slice(0, 157)}…` : flat}\``;
};

/** The value in words: a number bare, a name with what it stands for. */
export function sayValue(value: Expression, meaning: Meaning, depth = 0): string {
  switch (value.kind) {
    case 'number': return value.text;
    case 'string': return value.text;
    case 'literal': return tick(value.text);
    case 'choice': return `${sayValue(value.then, meaning, depth)} when ${sayCondition(value.when, meaning, false, depth)}, otherwise ${sayValue(value.otherwise, meaning, depth)}`;
    case 'bound': return `${sayValue(value.value, meaning, depth)}, never ${value.bound === 'max' ? 'below' : 'above'} ${sayValue(value.limit, meaning, depth)}`;
    case 'code': {
      if (depth < 2 && NAME.test(value.text)) {
        const stands = meaning(value.text);
        if (stands !== undefined) return `${tick(value.text)} (${sayValue(stands, meaning, depth + 1)})`;
      }
      const inside = depth > 0 ? '' : constantsIn(value.text, meaning);
      return `${tick(value.text)}${inside}`;
    }
    default: return sayCondition(value, meaning, false, depth);
  }
}

/** `total - FEE` with FEE = 500: the constants inside an expression, with their values. */
function constantsIn(text: string, meaning: Meaning): string {
  const found: string[] = [];
  const outside = text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (const [name] of outside.matchAll(/(?<![\w$.])[$@]?[\p{L}_][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)*/gu)) {
    const stands = meaning(name);
    if (stands !== undefined && stands.kind !== 'bound' && !found.some((item) => item.startsWith(`${tick(name)} `))) found.push(`${tick(name)} is ${sayValue(stands, meaning, 1)}`);
  }
  return found.length === 0 ? '' : ` (${found.slice(0, 4).join('; ')})`;
}

const COMPARED: Readonly<Record<Comparison, readonly [string, string]>> = {
  '==': ['is', 'is not'],
  '!=': ['is not', 'is'],
  '<': ['is less than', 'is at least'],
  '<=': ['is at most', 'is more than'],
  '>': ['is more than', 'is at most'],
  '>=': ['is at least', 'is less than'],
  in: ['is in', 'is not in'],
  'not in': ['is not in', 'is in'],
};

/** A condition in words. `negated` states its opposite. */
export function sayCondition(condition: Expression, meaning: Meaning, negated = false, depth = 0): string {
  switch (condition.kind) {
    case 'any':
    case 'all': {
      const either = (condition.kind === 'any') !== negated;
      const parts = condition.parts.map((part) => {
        const said = sayCondition(part, meaning, negated, depth);
        return part.kind === 'any' || part.kind === 'all' ? `(${said})` : said;
      });
      return parts.join(either ? ', or ' : ' and ');
    }
    case 'not': return sayCondition(condition.part, meaning, !negated, depth);
    case 'compare': {
      const words = COMPARED[condition.op][negated ? 1 : 0];
      const side = (value: Expression): string => value.kind === 'choice' ? `(${sayValue(value, meaning, depth)})` : sayValue(value, meaning, depth);
      return `${side(condition.left)} ${words} ${side(condition.right)}`;
    }
    case 'literal': return `${tick(condition.text)}${negated ? ' does not hold' : ''}`;
    default: return `${sayValue(condition, meaning, depth)} ${negated ? 'does not hold' : 'holds'}`;
  }
}

/**
 * The values at the edge of each threshold, for a reader who needs to know
 * whether the limit itself is included. Strict comparisons with a known
 * number only, since "at most 30" already says it.
 */
export function boundaries(condition: Expression, meaning: Meaning): readonly string[] {
  if (condition.kind === 'any' || condition.kind === 'all') return condition.parts.flatMap((part) => boundaries(part, meaning));
  if (condition.kind !== 'compare' || condition.op !== '<' && condition.op !== '>') return [];
  const limits = numbersOf(condition.right, meaning, 0);
  return limits.length === 0 || condition.left.kind !== 'code' ? [] : [`${tick(condition.left.text)} equal to ${limits.join(' or ')}`];
}

function numbersOf(value: Expression, meaning: Meaning, depth: number): readonly string[] {
  if (value.kind === 'number') return [value.text];
  if (value.kind === 'choice') {
    const [a, b] = [numbersOf(value.then, meaning, depth), numbersOf(value.otherwise, meaning, depth)];
    return a.length === 0 || b.length === 0 ? [] : [...a, ...b];
  }
  const stands = value.kind === 'code' && depth < 3 ? meaning(value.text) : undefined;
  return stands === undefined ? [] : numbersOf(stands, meaning, depth + 1);
}

/** Whether every part was read, rather than shown as code. */
export function fullyRead(expression: Expression): boolean {
  switch (expression.kind) {
    case 'any': case 'all': return expression.parts.every(fullyRead);
    case 'not': return fullyRead(expression.part);
    case 'compare': return fullyRead(expression.left) && fullyRead(expression.right);
    case 'choice': return fullyRead(expression.when) && fullyRead(expression.then) && fullyRead(expression.otherwise);
    case 'bound': return fullyRead(expression.value);
    case 'code': return NAME.test(expression.text) || !/=>|:=|\bfor\b|\blambda\b/.test(expression.text);
    default: return true;
  }
}
