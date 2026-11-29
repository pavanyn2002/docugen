import { enclosingType, matchingBracket, simpleTypeName, topLevelRanges } from '../csharp-source.js';
import type { CSharpSource } from '../csharp-source.js';

/**
 * The two shapes a minimal-API reader needs out of a C# file: the functions it
 * declares, and the fluent call chains (`app.MapGroup("/x").MapGet(...)`)
 * written inside them.
 *
 * Neither is parsed as C#. A function is "a name, a parameter list, then a
 * body"; a chain is "an identifier followed by `.Name(...)` links". That is
 * enough because endpoint registration is written in exactly that style, and
 * anything that does not fit is simply not seen.
 */

/** Types an endpoint can be registered on. */
const ROUTER_TYPES: ReadonlySet<string> = new Set([
  'WebApplication',
  'IEndpointRouteBuilder',
  'RouteGroupBuilder',
  'IApplicationBuilder',
]);

export interface CSharpParameter {
  readonly name: string;
  readonly type: string;
  readonly isThis: boolean;
  readonly isRouter: boolean;
  /** Declared with a default value, so a call may leave it out. */
  readonly optional?: boolean;
  /** A `params` array, which takes any number of trailing arguments. */
  readonly variadic?: boolean;
}

export interface CSharpFunction {
  readonly file: string;
  readonly name: string;
  readonly ownerType?: string;
  /** Simple names of the owning type's bases, for spotting Carter modules. */
  readonly ownerBases: readonly string[];
  readonly parameters: readonly CSharpParameter[];
  readonly nameStart: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly line: number;
}

const KEYWORDS: ReadonlySet<string> = new Set([
  'if', 'for', 'foreach', 'while', 'switch', 'catch', 'using', 'lock', 'fixed', 'return', 'new', 'nameof',
  'typeof', 'sizeof', 'default', 'await', 'throw', 'when', 'where', 'base', 'this', 'checked', 'unchecked',
  'else', 'do', 'in', 'is', 'as', 'out', 'ref', 'var', 'get', 'set', 'init', 'add', 'remove', 'yield', 'not',
  'and', 'or', 'stackalloc', 'delegate', 'operator',
]);

const CALL_SHAPE = /\b([A-Za-z_]\w*)\s*(?:<[^<>()]*>)?\s*\(/g;

/** Every method, constructor and local function that has a body. */
export function readFunctions(source: CSharpSource): readonly CSharpFunction[] {
  const { flat } = source;
  const found: CSharpFunction[] = [];

  CALL_SHAPE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CALL_SHAPE.exec(flat)) !== null) {
    const name = match[1] as string;
    if (KEYWORDS.has(name)) continue;

    // A declaration is preceded by its return type; a call is preceded by an
    // operator, a dot, or a keyword such as `return` or `new`.
    const before = flat.slice(Math.max(0, match.index - 80), match.index).trimEnd();
    const previousWord = /([A-Za-z_]\w*)$/.exec(before)?.[1];
    const declared =
      previousWord !== undefined ? !KEYWORDS.has(previousWord) || previousWord === 'void' : /[>\]?)]$/.test(before);
    if (!declared || before.endsWith('.')) continue;

    const open = match.index + match[0].length - 1;
    const close = matchingBracket(flat, open);
    if (close === -1) continue;

    const body = bodyAfter(flat, close + 1);
    if (body === undefined) continue;

    const owner = enclosingType(source, match.index);
    found.push({
      file: source.file,
      name,
      ...(owner === undefined ? {} : { ownerType: owner.name }),
      ownerBases: owner?.bases ?? [],
      parameters: readParameters(flat, open + 1, close),
      nameStart: match.index,
      bodyStart: body.start,
      bodyEnd: body.end,
      line: source.lineAt(match.index),
    });
  }
  return found;
}

/** The `{ ... }` or `=> ...;` that follows a parameter list, skipping generic constraints. */
function bodyAfter(flat: string, from: number): { start: number; end: number } | undefined {
  let i = from;
  const skipSpace = (): void => {
    while (i < flat.length && /\s/.test(flat[i] as string)) i += 1;
  };
  skipSpace();
  // `: base(...)` / `: this(...)` on a constructor, then `where T : ...` constraints.
  const initializer = /^:\s*(?:base|this)\s*\(/.exec(flat.slice(i, i + 40));
  if (initializer !== null) {
    const close = matchingBracket(flat, i + initializer[0].length - 1);
    if (close === -1) return undefined;
    i = close + 1;
    skipSpace();
  }
  while (flat.startsWith('where', i) && /\s/.test(flat[i + 5] ?? '')) {
    const next = /[{;]|=>/.exec(flat.slice(i));
    if (next === null) return undefined;
    i += next.index;
  }
  if (flat[i] === '{') {
    const end = matchingBracket(flat, i);
    return end === -1 ? undefined : { start: i, end };
  }
  if (flat.startsWith('=>', i)) {
    let depth = 0;
    for (let k = i + 2; k < flat.length; k += 1) {
      const char = flat[k];
      if (char === '(' || char === '{' || char === '[') depth += 1;
      else if (char === ')' || char === '}' || char === ']') depth -= 1;
      else if (char === ';' && depth === 0) return { start: i, end: k };
      if (depth < 0) return undefined;
    }
  }
  return undefined;
}

function readParameters(flat: string, from: number, to: number): readonly CSharpParameter[] {
  const parameters: CSharpParameter[] = [];
  for (const [start, end] of topLevelRanges(flat, from, to)) {
    const raw = flat.slice(start, end);
    const text = raw.replace(/=[\s\S]*$/, '').trim();
    const shape = /^((?:(?:this|ref|out|in|params|scoped)\s+)*)([\s\S]+?)\s+([A-Za-z_@]\w*)$/.exec(text);
    if (shape === null) continue;
    const type = simpleTypeName(shape[2] as string);
    parameters.push({
      name: shape[3] as string,
      type,
      isThis: /\bthis\b/.test(shape[1] as string),
      isRouter: ROUTER_TYPES.has(type),
      ...(/=/.test(raw) ? { optional: true } : {}),
      ...(/\bparams\b/.test(shape[1] as string) ? { variadic: true } : {}),
    });
  }
  return parameters;
}

export interface ChainCall {
  readonly name: string;
  /** Generic arguments as written: `ValidationFilter` in `AddEndpointFilter<ValidationFilter>()`. */
  readonly generic?: string;
  /** Offsets of the argument text, between the parentheses. Undefined for a property access. */
  readonly argsStart?: number;
  readonly argsEnd?: number;
  readonly start: number;
  readonly line: number;
}

export interface Chain {
  readonly rootName: string;
  readonly rootStart: number;
  readonly calls: readonly ChainCall[];
  readonly end: number;
  /** `x` in `var x = <chain>` or `x = <chain>`. */
  readonly assignedTo?: string;
}

const IDENTIFIER_CHAR = /[A-Za-z0-9_@]/;

/**
 * Walk backwards from the dot in front of a call to the identifier the whole
 * chain hangs off. Returns undefined when the chain starts with something that
 * is not a plain name (an indexer, a parenthesised expression).
 */
export function chainRootBefore(masked: string, dot: number): number | undefined {
  let i = dot - 1;
  for (;;) {
    while (i >= 0 && /\s/.test(masked[i] as string)) i -= 1;
    if (masked[i] === '!' || masked[i] === '?') i -= 1;
    while (i >= 0 && /\s/.test(masked[i] as string)) i -= 1;
    if (masked[i] === ')') {
      i = matchingOpen(masked, i, '(', ')') - 1;
      if (i < -1) return undefined;
      while (i >= 0 && /\s/.test(masked[i] as string)) i -= 1;
      if (masked[i] === '>') {
        i = matchingOpen(masked, i, '<', '>') - 1;
        if (i < -1) return undefined;
        while (i >= 0 && /\s/.test(masked[i] as string)) i -= 1;
      }
    }
    if (i < 0 || !IDENTIFIER_CHAR.test(masked[i] as string)) return undefined;
    while (i >= 0 && IDENTIFIER_CHAR.test(masked[i] as string)) i -= 1;
    const identifierStart = i + 1;
    while (i >= 0 && /\s/.test(masked[i] as string)) i -= 1;
    if (masked[i] === '.') {
      i -= 1;
      continue;
    }
    return identifierStart;
  }
}

function matchingOpen(masked: string, close: number, opener: string, closer: string): number {
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    if (masked[i] === closer) depth += 1;
    else if (masked[i] === opener) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Read the chain that starts with the identifier at `rootStart`. */
export function readChainAt(source: CSharpSource, rootStart: number): Chain | undefined {
  const { masked } = source;
  const root = /^@?[A-Za-z_]\w*/.exec(masked.slice(rootStart, rootStart + 200))?.[0];
  if (root === undefined) return undefined;

  const calls: ChainCall[] = [];
  let i = rootStart + root.length;

  // The root itself may be a call: `MapTodos(app)`.
  const rootCall = readCallSuffix(masked, i);
  if (rootCall !== undefined) {
    calls.push({ name: root, ...rootCall.call, start: rootStart, line: source.lineAt(rootStart) });
    i = rootCall.end;
  }

  for (;;) {
    let k = i;
    while (k < masked.length && /\s/.test(masked[k] as string)) k += 1;
    if (masked[k] === '!') k += 1;
    if (masked[k] === '?' && masked[k + 1] === '.') k += 1;
    if (masked[k] !== '.') break;
    k += 1;
    while (k < masked.length && /\s/.test(masked[k] as string)) k += 1;
    const name = /^[A-Za-z_]\w*/.exec(masked.slice(k, k + 200))?.[0];
    if (name === undefined) break;
    const start = k;
    k += name.length;
    const suffix = readCallSuffix(masked, k);
    calls.push({ name, ...(suffix?.call ?? {}), start, line: source.lineAt(start) });
    i = suffix?.end ?? k;
  }

  const before = source.flat.slice(Math.max(0, rootStart - 120), rootStart);
  const assignedTo = /(?:^|[;{}(\s])([A-Za-z_]\w*)\s*=\s*(?:await\s+)?$/.exec(before)?.[1];
  return {
    rootName: root.replace(/^@/, ''),
    rootStart,
    calls,
    end: i,
    ...(assignedTo === undefined ? {} : { assignedTo }),
  };
}

function readCallSuffix(
  masked: string,
  from: number,
): { call: Pick<ChainCall, 'generic' | 'argsStart' | 'argsEnd'>; end: number } | undefined {
  let k = from;
  while (k < masked.length && /[ \t]/.test(masked[k] as string)) k += 1;
  let generic: string | undefined;
  if (masked[k] === '<') {
    const close = matchingBracket(masked, k);
    // `a < b` is a comparison; a generic argument list is short and bracket-free.
    if (close !== -1 && close - k < 200 && /^[\w\s.,<>?[\]]*$/.test(masked.slice(k + 1, close))) {
      generic = masked.slice(k + 1, close).replace(/\s+/g, ' ').trim();
      k = close + 1;
      while (k < masked.length && /[ \t]/.test(masked[k] as string)) k += 1;
    }
  }
  if (masked[k] !== '(') return undefined;
  const close = matchingBracket(masked, k);
  if (close === -1) return undefined;
  return {
    call: { ...(generic === undefined ? {} : { generic }), argsStart: k + 1, argsEnd: close },
    end: close + 1,
  };
}

/** The innermost function whose body contains `offset`. */
export function enclosingFunction(
  functions: readonly CSharpFunction[],
  offset: number,
): CSharpFunction | undefined {
  let best: CSharpFunction | undefined;
  for (const candidate of functions) {
    if (offset <= candidate.bodyStart || offset >= candidate.bodyEnd) continue;
    if (best === undefined || candidate.bodyStart > best.bodyStart) best = candidate;
  }
  return best;
}

/**
 * One branch of an `if / else if / else` chain. At most one branch of a chain
 * runs each time the code around it does, so registrations in two different
 * branches never both happen. bitwarden's util/Server/Startup.cs maps
 * `GET /alive` in the first and in the last branch of one chain.
 */
export interface ExclusiveBranch {
  /** Offset of the chain's first `if`: identifies the chain within its file. */
  readonly chain: number;
  readonly branch: number;
  readonly start: number;
  readonly end: number;
}

const IF_HEAD = /(?<![\w@.])if\s*\(/g;
const LOOP_HEAD = /(?<![\w@.])(?:for|foreach|while)\s*\(|(?<![\w@.])do\s*\{/g;

/** The branches of every `if` chain in a masked file that has at least an `else`. */
export function readExclusiveBranches(masked: string): readonly ExclusiveBranch[] {
  // A chain inside a loop can take a different branch on each iteration, so its
  // branches are not exclusive over the whole run; such chains are left out.
  const loops: { start: number; end: number }[] = [];
  LOOP_HEAD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOOP_HEAD.exec(masked)) !== null) {
    const span = statementSpan(masked, match.index);
    // A loop whose body cannot be delimited covers the rest of the file, conservatively.
    loops.push({ start: match.index, end: span?.end ?? masked.length });
  }

  const branches: ExclusiveBranch[] = [];
  IF_HEAD.lastIndex = 0;
  while ((match = IF_HEAD.exec(masked)) !== null) {
    const head = match.index;
    // `else if` continues the chain read from its first `if`.
    if (/\belse\s*$/.test(masked.slice(Math.max(0, head - 40), head))) continue;
    if (loops.some((loop) => head > loop.start && head < loop.end)) continue;
    const chain = readIfChain(masked, head);
    if (chain !== undefined && chain.length >= 2) branches.push(...chain);
  }
  return branches;
}

function readIfChain(masked: string, head: number): ExclusiveBranch[] | undefined {
  const chain: ExclusiveBranch[] = [];
  let cursor = head;
  for (;;) {
    const condition = /^if\s*\(/.exec(masked.slice(cursor, cursor + 20));
    let bodyFrom = cursor;
    if (condition !== null) {
      const close = matchingBracket(masked, cursor + condition[0].length - 1);
      if (close === -1) return undefined;
      bodyFrom = close + 1;
    }
    const body = statementSpan(masked, bodyFrom);
    if (body === undefined) return undefined;
    chain.push({ chain: head, branch: chain.length, start: body.start, end: body.end });
    if (condition === null) return chain;
    const otherwise = /^\s*else\b\s*/.exec(masked.slice(body.end, body.end + 200));
    if (otherwise === null) return chain;
    cursor = body.end + otherwise[0].length;
  }
}

/**
 * The span of the one statement that starts at `from` (after whitespace): a
 * block, a control statement with its body, or a simple statement through its
 * `;`. Undefined for anything this cannot delimit.
 */
function statementSpan(masked: string, from: number): { start: number; end: number } | undefined {
  let start = from;
  while (start < masked.length && /\s/.test(masked[start] as string)) start += 1;
  if (masked[start] === '{') {
    const close = matchingBracket(masked, start);
    return close === -1 ? undefined : { start, end: close + 1 };
  }
  const head = masked.slice(start, start + 20);
  const control = /^(if|for|foreach|while|lock|using|fixed)\s*\(/.exec(head);
  if (control !== null) {
    const close = matchingBracket(masked, start + control[0].length - 1);
    if (close === -1) return undefined;
    const body = statementSpan(masked, close + 1);
    if (body === undefined) return undefined;
    if (control[1] === 'if') {
      const otherwise = /^\s*else\b/.exec(masked.slice(body.end, body.end + 200));
      if (otherwise !== null) {
        const alternative = statementSpan(masked, body.end + otherwise[0].length);
        return alternative === undefined ? undefined : { start, end: alternative.end };
      }
    }
    return { start, end: body.end };
  }
  if (/^do\b/.test(head)) {
    const body = statementSpan(masked, start + 2);
    const tail = body === undefined ? null : /^\s*while\s*\(/.exec(masked.slice(body.end, body.end + 200));
    if (body === undefined || tail === null) return undefined;
    const close = matchingBracket(masked, body.end + tail[0].length - 1);
    const semicolon = close === -1 ? null : /^\s*;/.exec(masked.slice(close + 1));
    return semicolon === null ? undefined : { start, end: close + 1 + semicolon[0].length };
  }
  if (/^(?:else|switch|try|catch|finally|case|default)\b/.test(head)) return undefined;
  let depth = 0;
  for (let index = start; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (char === ';' && depth === 0) return { start, end: index + 1 };
  }
  return undefined;
}
