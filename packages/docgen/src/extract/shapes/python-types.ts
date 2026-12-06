/**
 * Python type annotations as text: what a field's annotation says about
 * absence, null and lists, and which class it names.
 *
 *   Optional[X], Union[X, None], X | None   nullable
 *   list[X], List[X], Sequence[X], set[X], tuple[X, ...], frozenset[X]   list
 *   Annotated[X, ...]                        X
 *   "X"                                      X (a forward reference)
 */

export interface PyTypeFacts {
  readonly nullable: boolean;
  readonly list: boolean;
  /** The single class the type names after unwrapping, when it names one (`Item`, `schemas.Item`). */
  readonly named?: string;
}

const LIST_TYPES = new Set(['list', 'List', 'Sequence', 'MutableSequence', 'set', 'Set', 'frozenset', 'FrozenSet', 'tuple', 'Tuple', 'Iterable', 'Collection']);
const PRIMITIVES = new Set(['str', 'int', 'float', 'bool', 'bytes', 'dict', 'Dict', 'Any', 'object', 'None', 'datetime', 'date', 'time',
  'timedelta', 'UUID', 'UUID4', 'Decimal', 'EmailStr', 'HttpUrl', 'AnyUrl', 'Json', 'SecretStr', 'Path', 'Mapping', 'Literal', 'UploadFile']);

/** Split `a, b[c, d], e` at top-level commas. */
export function splitTopLevel(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] as string;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '(' || char === '{') depth += 1;
    else if (char === ']' || char === ')' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      out.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = value.slice(start).trim();
  if (last !== '') out.push(last);
  return out;
}

/** Split `X | None | Y` at top-level pipes. */
function splitUnion(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === '[' || char === '(') depth += 1;
    else if (char === ']' || char === ')') depth -= 1;
    else if (char === '|' && depth === 0) {
      parts.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(value.slice(start).trim());
  return parts;
}

/** `Name[args]` → name and the top-level arguments; undefined when the value is not subscripted. */
function subscript(value: string): { name: string; args: string[] } | undefined {
  const match = /^([\w.]+)\s*\[(.*)\]$/s.exec(value);
  if (match === null) return undefined;
  return { name: (match[1] as string).split('.').pop() as string, args: splitTopLevel(match[2] as string) };
}

const unquote = (value: string): string => value.trim().replace(/^(['"])(.*)\1$/s, '$2').trim();

export function pyTypeFacts(annotation: string): PyTypeFacts {
  let value = unquote(annotation);
  let nullable = false;
  let list = false;
  for (let guard = 0; guard < 8; guard += 1) {
    const union = splitUnion(value);
    if (union.length > 1) {
      const rest = union.filter((part) => part !== 'None');
      if (rest.length < union.length) nullable = true;
      if (rest.length !== 1) return { nullable, list };
      value = unquote(rest[0] as string);
      continue;
    }
    const sub = subscript(value);
    if (sub === undefined) break;
    if (sub.name === 'Optional' && sub.args.length === 1) { nullable = true; value = unquote(sub.args[0] as string); continue; }
    if (sub.name === 'Union') {
      const rest = sub.args.filter((part) => part !== 'None');
      if (rest.length < sub.args.length) nullable = true;
      if (rest.length !== 1) return { nullable, list };
      value = unquote(rest[0] as string);
      continue;
    }
    if (sub.name === 'Annotated' && sub.args[0] !== undefined) { value = unquote(sub.args[0]); continue; }
    if (LIST_TYPES.has(sub.name) && !list && sub.args[0] !== undefined) { list = true; value = unquote(sub.args[0]); continue; }
    return { nullable, list };
  }
  const named = /^[A-Za-z_][\w.]*$/.test(value) && !PRIMITIVES.has(value.split('.').pop() as string) ? value : undefined;
  return { nullable, list, ...(named === undefined ? {} : { named }) };
}

/** A Python string literal's value, or undefined when the text is not a plain literal. */
export function pyString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const match = /^[rRuUbB]?(['"])(.*)\1$/s.exec(value.trim());
  return match === null ? undefined : (match[2] as string);
}

/** `snake_case` → `camelCase`, as pydantic's `to_camel` and humps' `camelize` write it. */
export function camelize(name: string): string {
  const lead = /^_*/.exec(name)?.[0] ?? '';
  return lead + name.slice(lead.length).replace(/_+([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase());
}

export function pascalize(name: string): string {
  const camel = camelize(name);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}
