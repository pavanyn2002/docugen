import type { Gap } from '../../types/core.js';
import type { JobEntry } from '../../types/entries.js';

/**
 * Reading the arguments of a Python call without a parser.
 *
 * Job declarations are calls with literal arguments — `crontab(minute=0)`,
 * `add_job(tidy, 'cron', hour=5)`. Everything here either returns a literal it
 * read exactly or returns undefined; nothing is approximated, because a wrong
 * schedule is a false statement about when code runs.
 */

export interface CallArguments {
  readonly positional: readonly string[];
  readonly named: ReadonlyMap<string, string>;
}

/** Offset of the bracket closing the one at `open`, skipping strings. -1 if unbalanced. */
export function matchingClose(text: string, open: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quote !== undefined) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Split on commas that are not inside a string or bracket. */
export function splitTopLevel(text: string, separator = ','): readonly string[] {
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
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

export function parseCallArguments(text: string): CallArguments {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (const part of splitTopLevel(text)) {
    const keyword = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]*)$/.exec(part);
    if (keyword === null) positional.push(part);
    else named.set(keyword[1] as string, (keyword[2] as string).trim());
  }
  return { positional, named };
}

/** The value of a plain (non-f, non-concatenated) string literal. */
export function stringLiteral(expression: string | undefined): string | undefined {
  if (expression === undefined) return undefined;
  const match = /^[rRuU]?(["'])((?:(?!\1)[^\\]|\\.)*)\1$/.exec(expression.trim());
  return match?.[2];
}

function numberLiteral(expression: string | undefined): number | undefined {
  if (expression === undefined || !/^\d+(?:\.\d+)?$/.test(expression.trim())) return undefined;
  return Number(expression.trim());
}

/** A cron field given as a number or a string such as 'mon-fri' or a step expression. */
export function cronField(expression: string | undefined): string | undefined {
  if (expression === undefined) return '*';
  const number = numberLiteral(expression);
  if (number !== undefined) return String(number);
  const text = stringLiteral(expression);
  return text === undefined || /\s/.test(text) || text === '' ? undefined : text;
}

/**
 * Five-field cron from keyword arguments, in the order cron itself uses.
 *
 * `names` maps minute, hour, day-of-month, month, day-of-week to the keyword
 * each library spells differently. Returns undefined when any field is not a
 * literal or when a keyword outside the five (and `ignore`) is present, since
 * that schedule cannot be written as five fields.
 */
export function cronFromKeywords(
  named: ReadonlyMap<string, string>,
  names: readonly [string, string, string, string, string],
  ignore: ReadonlySet<string>,
): string | undefined {
  for (const key of named.keys()) {
    if (!names.includes(key) && !ignore.has(key)) return undefined;
  }
  const fields = names.map((name) => cronField(named.get(name)));
  return fields.some((field) => field === undefined) ? undefined : fields.join(' ');
}

const UNIT_SECONDS: Readonly<Record<string, number>> = Object.freeze({
  weeks: 604800,
  days: 86400,
  hours: 3600,
  minutes: 60,
  seconds: 1,
});
const UNIT_SUFFIX: Readonly<Record<string, string>> = Object.freeze({
  weeks: 'w',
  days: 'd',
  hours: 'h',
  minutes: 'm',
  seconds: 's',
});

/** `minutes=5` → `every 5m`; mixed units are summed to seconds. */
export function intervalFromKeywords(
  named: ReadonlyMap<string, string>,
  ignore: ReadonlySet<string>,
): string | undefined {
  const parts: { unit: string; value: number }[] = [];
  for (const [key, raw] of named) {
    if (ignore.has(key)) continue;
    const value = numberLiteral(raw);
    if (UNIT_SECONDS[key] === undefined || value === undefined) return undefined;
    parts.push({ unit: key, value });
  }
  if (parts.length === 0) return undefined;
  if (parts.length === 1) {
    const only = parts[0] as { unit: string; value: number };
    return `every ${formatNumber(only.value)}${UNIT_SUFFIX[only.unit] as string}`;
  }
  const total = parts.reduce((sum, part) => sum + part.value * (UNIT_SECONDS[part.unit] as number), 0);
  return `every ${formatNumber(total)}s`;
}

/** A bare number of seconds: `30.0` → `every 30s`. */
export function intervalFromSeconds(expression: string | undefined): string | undefined {
  const value = numberLiteral(expression);
  return value === undefined ? undefined : `every ${formatNumber(value)}s`;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(value);
}

/** The text between the parentheses of `name(...)` when the whole expression is that call. */
export function callBody(expression: string, name: RegExp): string | undefined {
  const head = new RegExp(`^(?:[A-Za-z_][\\w.]*\\.)?(?:${name.source})\\s*\\(`).exec(expression.trim());
  if (head === null) return undefined;
  const trimmed = expression.trim();
  const open = head[0].length - 1;
  const close = matchingClose(trimmed, open);
  return close === trimmed.length - 1 ? trimmed.slice(open + 1, close) : undefined;
}

/**
 * The import path a file most likely has: `app/tasks.py` → `app.tasks`.
 *
 * A leading `src/` is dropped, since a src layout puts that directory on the
 * path rather than in it. Beyond that the repository path is only an
 * approximation of the import path, which callers that publish it must say.
 */
export function importPath(file: string): string {
  return modulePath(file.replace(/^src\//, ''));
}

/** `app/tasks.py` → `app.tasks`; `app/__init__.py` → `app`. */
export function modulePath(file: string): string {
  return file
    .replace(/\.py$/, '')
    .replace(/\/__init__$/, '')
    .split('/')
    .join('.');
}

export interface PythonJobsResult {
  readonly entries: readonly JobEntry[];
  readonly gaps: readonly Gap[];
}

export interface PythonJobFile {
  readonly file: string;
  /** Source with comments blanked, so a commented-out task is never read. */
  readonly code: string;
}

/** Every `head(...)` call in `code`, with its parsed arguments. */
export function* findCalls(
  code: string,
  head: RegExp,
): Generator<{ match: RegExpExecArray; args: CallArguments; end: number }> {
  const pattern = new RegExp(head.source, head.flags.includes('g') ? head.flags : `${head.flags}g`);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(code)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = matchingClose(code, open);
    if (close === -1) continue;
    yield { match, args: parseCallArguments(code.slice(open + 1, close)), end: close + 1 };
  }
}

/** The function a decorator ending at `offset` applies to, past any other decorators. */
export function decoratedFunction(code: string, offset: number): string | undefined {
  return /^[^\n]*\n(?:[ \t]*@[^\n]*\n|[ \t]*\n)*[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)/.exec(
    code.slice(offset),
  )?.[1];
}

