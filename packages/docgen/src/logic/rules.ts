import { STATUS_CODES } from 'node:http';
import type { FileLogic, LogicStatement, LogicUnit } from './read.js';
import { boundaries, callArguments, fullyRead, parseExpression, sayCondition, sayValue } from './expression.js';
import type { Expression, Meaning } from './expression.js';
import { unitKey } from './project.js';
import type { LogicProject, NameContext, UnitKey } from './project.js';

/**
 * The decisions a function makes, in the order it makes them.
 *
 * Read from the code alone, with the line each one is on. A rule says what the
 * operators and values say ("`days` is more than 30: responds with 409") and
 * never why, or what a name stands for in the business. A condition that is
 * more than comparisons and flags is shown as code.
 */

export interface Rule {
  readonly line: number;
  /** Conditions around the outcome, outermost first. Empty for what happens when nothing earlier applied. */
  readonly when: readonly string[];
  readonly outcome: string;
  /** HTTP status of a refusal, when the code states it. */
  readonly status?: number;
  /** `days` equal to 30: a value a strict comparison leaves out. */
  readonly edges: readonly string[];
  /** False when part of the condition is shown as code because it could not be put into words. */
  readonly read: boolean;
}

export interface UnitRules {
  readonly unit: UnitKey;
  readonly file: string;
  readonly symbol: string;
  readonly rules: readonly Rule[];
  /** Outcomes left out because of {@link MAX_RULES}. */
  readonly omitted: number;
  /** Conditions with constants and locals written out, for checking statements against. */
  readonly decisions: readonly UnitDecision[];
}

export interface UnitDecision {
  /** Lines of the condition and of what it leads to. */
  readonly lines: readonly number[];
  /** Normalised text of the condition's statement. */
  readonly text: string;
  readonly condition: Expression;
  /** Its first outcome turns the caller away: a 4xx or 5xx answer, or a raised error. */
  readonly refuses: boolean;
}

const MAX_RULES = 40;

interface TreeNode { readonly at: LogicStatement; readonly children: TreeNode[] }

function treeOf(statements: readonly LogicStatement[]): readonly TreeNode[] {
  const roots: TreeNode[] = [];
  const stack: TreeNode[] = [];
  for (const at of statements) {
    const node: TreeNode = { at, children: [] };
    while (stack.length > 0 && (stack.at(-1) as TreeNode).at.depth >= at.depth) stack.pop();
    (stack.at(-1)?.children ?? roots).push(node);
    stack.push(node);
  }
  return roots;
}

interface Path {
  readonly when: readonly string[];
  readonly edges: readonly string[];
  readonly read: boolean;
}
const START: Path = { when: [], edges: [], read: true };

/** A condition statement: the keyword, the condition, and a statement on the same line if there is one. */
function readBranch(text: string): { readonly keyword: 'if' | 'elif' | 'unless'; readonly condition: string; readonly rest: string } | undefined {
  const match = /^(\}? ?else if|elseif|elsif|elif|if|unless)\b ?(constexpr )?/.exec(text);
  if (match === null) return undefined;
  const word = match[1] as string;
  const keyword = word === 'if' ? 'if' : word === 'unless' ? 'unless' : 'elif';
  let rest = text.slice(match[0].length).replace(/ ?(?:\{|:|then)$/, '');
  if (rest.startsWith('(')) {
    const inner = callArguments(rest, 0);
    if (inner !== undefined) {
      const length = bracketEnd(rest);
      // `if (a) throw x` holds its outcome; `if (a) and b` (Python) does not.
      const after = rest.slice(length + 1).trim();
      if (after === '' || /^(?:return|throw|raise)\b/.test(after)) return { keyword, condition: rest.slice(1, length), rest: after };
    }
  }
  rest = rest.trim();
  return { keyword, condition: rest, rest: '' };
}

function bracketEnd(text: string): number {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      for (index += 1; index < text.length && text[index] !== '"'; index += 1) if (text[index] === '\\') index += 1;
    } else if (char === '(') depth += 1;
    else if (char === ')' && (depth -= 1) === 0) return index;
  }
  return text.length;
}

// ── outcomes ─────────────────────────────────────────────────────────────────

const plain = (text: string): string => text.toLowerCase().replace(/[^a-z]/g, '');
const STATUS_BY_NAME: ReadonlyMap<string, number> = new Map([
  ...Object.entries(STATUS_CODES).map(([code, name]) => [plain(name as string), Number(code)] as const),
  ['unprocessablecontent', 422], ['requestentitytoolarge', 413], ['internalerror', 500],
]);

/** Every HTTP status some code states, by number or by name. */
export function statusesIn(code: string): readonly number[] {
  const found: number[] = [];
  for (const match of code.matchAll(/\bHTTP_([1-5]\d\d)_|\bStatus([1-5]\d\d)[A-Z]/g)) found.push(Number(match[1] ?? match[2]));
  for (const match of code.matchAll(/\b(?:HttpStatus|HTTPStatus|HttpStatusCode|http)\.(?:Status)?([A-Z][A-Za-z_]+)|\b(?:new |raise |throw )([A-Z]\w+?)(?:Exception|Error)?\(|\breturn (?:this\.)?([A-Z]\w+)\(|\bhead :(\w+)|\bstatus: :(\w+)/g)) {
    const status = STATUS_BY_NAME.get(plain(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? ''));
    if (status !== undefined) found.push(status);
  }
  return found;
}

/** A condition with every name that has one fixed value replaced by it. */
function writtenOut(expression: Expression, meaning: Meaning, depth = 0): Expression {
  const read = (part: Expression): Expression => writtenOut(part, meaning, depth);
  switch (expression.kind) {
    case 'any': case 'all': return { ...expression, parts: expression.parts.map(read) };
    case 'not': return { ...expression, part: read(expression.part) };
    case 'compare': return { ...expression, right: read(expression.right) };
    case 'choice': return { ...expression, then: read(expression.then), otherwise: read(expression.otherwise) };
    case 'code': {
      const stands = depth < 3 ? meaning(expression.text) : undefined;
      return stands === undefined || stands.kind === 'literal' ? expression : writtenOut(stands, meaning, depth + 1);
    }
    default: return expression;
  }
}

/** The HTTP status a statement states, by number or by a standard constant's name. */
function statusOf(text: string, file: FileLogic): number | undefined {
  const stated = [
    /\bHTTP_([1-5]\d\d)_/, /\bStatus([1-5]\d\d)[A-Z]/,
    /\b(?:status|status_code|statusCode|code)(?::| =) ([1-5]\d\d)\b/,
    /\b(?:HTTPException|HttpException|HttpError|abort|status|sendStatus|StatusCode|Status|AbortWithStatus|AbortWithStatusJSON|JSON|WriteHeader|head|ResponseStatusException|createError|error)\(?\s?([1-5]\d\d)\b/,
    /\bhttp\.Error\(.*, ([1-5]\d\d)\)/,
    /\bjson\(.*, ([1-5]\d\d)\)/,
  ];
  for (const pattern of stated) {
    const found = pattern.exec(text);
    if (found !== null) return Number(found[1]);
  }
  const named = /\b(?:(?:HttpStatus|HTTPStatus|HttpStatusCode)\.|http\.Status)([A-Z][A-Za-z_]+)/.exec(text)
    ?? /\b(?:head|status:|render_error) :([a-z_]+)/.exec(text);
  if (named !== null) return STATUS_BY_NAME.get(plain(named[1] as string));
  // Frameworks that name the status in the type: only when it is theirs.
  const nest = /\bnew ([A-Z]\w+)Exception\(/.exec(text);
  if (nest !== null && file.language === 'typescript') {
    const from = file.bindings?.imports.get(`${nest[1] as string}Exception`);
    if (from?.specifier === '@nestjs/common') return STATUS_BY_NAME.get(plain(nest[1] as string));
  }
  const result = file.language === 'c_sharp' ? /^return (?:this\.)?(BadRequest|NotFound|Unauthorized|Conflict|UnprocessableEntity)\(/.exec(text) : null;
  return result === null ? undefined : STATUS_BY_NAME.get(plain(result[1] as string));
}

const THROWS = /^(?:raise|throw)\b ?(?:new )?(.*)$/;
const REFUSES = /^(?:return |await |yield )*(?:\w+(?:\.\w+|->\w+|::\w+)*(?:\(\))?(?:\.|->|::))?(?:abort|AbortWithStatus|AbortWithStatusJSON|AbortWithError|sendStatus|head|halt|createError)\b/;

const quote = (text: string): string => {
  const flat = text.replace(/`/g, "'");
  return `\`${flat.length > 200 ? `${flat.slice(0, 197)}…` : flat}\``;
};

/** What a refusal says to the caller: its first text argument. */
const messageOf = (text: string): string => {
  const found = /"((?:[^"\\]|\\.)+)"/.exec(text.replace(/\b[\w-]+: (?=")|"[\w-]+": /g, ''));
  return found === null || (found[1] as string).length > 160 ? '' : ` (“${found[1] as string}”)`;
};

interface Outcome { readonly text: string; readonly status?: number; readonly ends: boolean; readonly value?: Expression }

function outcomeOf(text: string, file: FileLogic, meaning: Meaning): Outcome | undefined {
  const thrown = THROWS.exec(text);
  const status = statusOf(text, file);
  const refused = status !== undefined && status >= 400;
  if (thrown !== null) {
    if (refused) return { text: `responds with ${status}${messageOf(text)}`, status, ends: true };
    const what = /^[\w.:\\]+/.exec(thrown[1] as string)?.[0];
    return { text: what === undefined ? 'raises the error again' : `raises \`${what}\`${messageOf(text)}`, ends: true };
  }
  if (refused && (/^return\b/.test(text) || REFUSES.test(text) || /^(?:await )?[\w.]+(?:\(.*\))?\.(?:json|JSON|send|Error|WriteHeader|status)\(|^render\b/.test(text))) {
    return { text: `responds with ${status}${messageOf(text)}`, status, ends: /^return\b/.test(text) || REFUSES.test(text) };
  }
  const returned = /^return\b ?(.*)$/.exec(text);
  if (returned === null) return undefined;
  const value = returned[1] as string;
  if (value === '') return { text: 'stops, returning nothing', ends: true };
  const parsed = parseExpression(value);
  return { text: `returns ${sayValue(parsed, meaning)}`, ends: true, value: parsed };
}

/** `order.status = "cancelled"`: a field given a fixed value. */
function assignment(text: string): { readonly target: string; readonly value: Expression } | undefined {
  const match = /^((?:[$@]?[\w$]+)(?:(?:\.|->)[\w$]+)+) = (.+)$/.exec(text);
  if (match === null) return undefined;
  const value = parseExpression(match[2] as string);
  const fixed = value.kind === 'number' || value.kind === 'string' || value.kind === 'literal' || value.kind === 'code' && /^[A-Z]\w*(?:\.|::)\w+$/.test(value.text);
  return fixed ? { target: match[1] as string, value } : undefined;
}

// ── what names stand for ─────────────────────────────────────────────────────

const known = (value: Expression): boolean => value.kind === 'number' || value.kind === 'string' || value.kind === 'literal' ||
  value.kind === 'choice' && known(value.then) && known(value.otherwise) || value.kind === 'bound';

/** The fixed value a constant is declared with, or undefined when it has none or may change. */
export function constantValue(unit: LogicUnit): Expression | undefined {
  if (unit.kind !== 'constant' && unit.kind !== 'field' || unit.statements.length !== 1) return undefined;
  const { text } = unit.statements[0] as LogicStatement;
  const name = unit.name.split('.').at(-1) as string;
  const declared = /^(?:export |default )*(?:const|val|readonly)\b|\b(?:final|const|readonly)\b/.test(text) || /^[A-Z][A-Z0-9_]*$/.test(name);
  if (!declared || /^(?:export )?(?:let|var)\b/.test(text)) return undefined;
  const at = /(?:^|[^=!<>:]) ?=(?![=>]) ?(.+)$/.exec(text);
  if (at === null) return undefined;
  const value = parseExpression((at[1] as string).replace(/ as const$/, ''));
  return known(value) && value.kind !== 'bound' ? value : undefined;
}

async function meaningsIn(project: LogicProject, file: FileLogic, unit: LogicUnit): Promise<Meaning> {
  const meanings = new Map<string, Expression | undefined>();
  const context: NameContext = { file, ...(unit.owner === undefined ? {} : { owner: unit.owner }), texts: unit.statements.map((statement) => statement.text) };
  const local = new Map<string, LogicStatement[]>();
  for (const statement of unit.statements.slice(1)) for (const name of statement.assigns) local.set(name, [...(local.get(name) ?? []), statement]);
  const header = unit.statements[0]?.text ?? '';
  const written = unit.statements.map((statement) => statement.text).join('\n');
  for (const [name, statements] of local) {
    const [only] = statements;
    const escaped = name.replace(/[$^\\.*+?()[\]{}|]/g, '\\$&');
    // A parameter, a name set twice, or one changed in place has no single value.
    const changed = new RegExp(`(?<![\\w$.])${escaped} ?(?:[-+*/%&|^]|\\*\\*|//|<<|>>|\\?\\?|\\|\\|)=|(?<![\\w$.])${escaped}(?:\\+\\+|--)|(?:\\+\\+|--)${escaped}(?![\\w$])`).test(written);
    if (statements.length !== 1 || only === undefined || only.depth !== 1 || changed || new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`).test(header)) {
      meanings.set(name, undefined);
      continue;
    }
    const value = /(?:^|[^=!<>:]) ?:?=(?![=>]) ?(.+)$/.exec(only.text)?.[1];
    const parsed = value === undefined ? undefined : parseExpression(value);
    meanings.set(name, parsed !== undefined && known(parsed) ? parsed : undefined);
  }
  const chains = new Map<string, readonly string[]>();
  for (const statement of unit.statements) for (const chain of statement.refs) if (chain[0] !== '?') chains.set(chain.join('.'), chain);
  for (const [name, chain] of chains) {
    if (meanings.has(chain[0] as string) || meanings.has(name)) continue;
    const refs = await project.resolve(context, chain);
    const target = refs.at(-1);
    // Exactly the unit the whole name stands for, not the class it is on.
    if (target === undefined || target.unit.name.split('.').at(-1) !== chain.at(-1) && refs.length !== 1) continue;
    const value = constantValue(target.unit);
    if (value !== undefined) meanings.set(name, value);
  }
  return (name) => meanings.get(name) ?? meanings.get(name.replaceAll('->', '.').replaceAll('::', '.'));
}

// ── the walk ─────────────────────────────────────────────────────────────────

const CASE = /^(?:case\b ?(.*?)|when\b ?(.*?)|(default|else|case _)) ?(?::|->|=>)?$/;
const LOOP = /^(?:async )?(?:for|foreach|while|until|loop|do)\b/;
const CATCH = /^(?:except|catch|rescue)\b ?(.*?):?$/;
const NESTED_FUNCTION = /^(?:async )?(?:def|function|func|fun|class)\b/;

export async function rulesOf(project: LogicProject, file: FileLogic, unit: LogicUnit): Promise<UnitRules> {
  const meaning = await meaningsIn(project, file, unit);
  const rules: Rule[] = [];
  const decisions: UnitDecision[] = [];

  const add = (at: LogicStatement, path: Path, outcome: Outcome): void => {
    const value = outcome.value;
    // `return a if b else c` is a decision of its own.
    if (value?.kind === 'choice') {
      const yes = narrow(path, value.when, false);
      add(at, yes, { ...outcome, value: value.then, text: `returns ${sayValue(value.then, meaning)}` });
      add(at, narrow(path, value.when, true), { ...outcome, value: value.otherwise, text: `returns ${sayValue(value.otherwise, meaning)}` });
      return;
    }
    const last = rules.at(-1);
    // Go answers, then returns: the `return` adds nothing to the answer.
    if (last !== undefined && last.status !== undefined && outcome.status === undefined && last.when.join() === path.when.join() && !THROWS.test(at.text)) return;
    // `if err != nil { return err }` passes a failure on; it decides nothing.
    if (file.language === 'go' && /^`\w*[eE]rr` is not `nil`$/.test(path.when.at(-1) ?? '') && outcome.status === undefined && /[eE]rr/.test(outcome.text)) return;
    rules.push({ line: at.startLine, when: path.when, outcome: outcome.text, ...(outcome.status === undefined ? {} : { status: outcome.status }), edges: path.edges, read: path.read });
  };
  const narrow = (path: Path, condition: Expression, negated: boolean, prefix = ''): Path => ({
    when: [...path.when, `${prefix}${sayCondition(condition, meaning, negated)}`],
    edges: negated ? path.edges : [...path.edges, ...boundaries(condition, meaning)],
    read: path.read && fullyRead(condition),
  });
  const within = (path: Path, text: string): Path => ({ ...path, when: [...path.when, text] });

  /** @param own false inside a callback, whose `return` is not this function's. */
  const walk = (nodes: readonly TreeNode[], path: Path, own: boolean): void => {
    let chain: Expression[] = [];
    let subject: string | undefined;
    let inSwitch = false;
    let open: Path | undefined;
    for (const { at, children } of nodes) {
      const { text } = at;

      if (inSwitch) {
        const label = CASE.exec(text);
        if (label !== null) {
          open = casePath(path, subject, label);
          walk(children, open, own);
          continue;
        }
        // Java and C#: what a case holds sits beside its label.
        if (open !== undefined && /^switch|^case|^match/.test(nodes[0]?.at.text ?? '')) { visit(at, children, open, own); continue; }
        inSwitch = false;
      }

      const branch = readBranch(text);
      if (branch !== undefined) {
        const condition = parseExpression(branch.condition);
        const otherwise = branch.keyword === 'elif';
        const first = branch.rest !== '' ? branch.rest : children.at(-1)?.at.text ?? '';
        const leads = outcomeOf(first, file, meaning);
        const written = writtenOut(condition, meaning);
        decisions.push({
          lines: [at.startLine, ...children.map((child) => child.at.startLine)],
          text,
          condition: branch.keyword === 'unless' ? { kind: 'not', part: written } : written,
          refuses: leads !== undefined && (leads.status !== undefined && leads.status >= 400 || THROWS.test(first)),
        });
        if (!otherwise) chain = [];
        const inner = narrow(path, condition, branch.keyword === 'unless', otherwise ? 'otherwise, ' : '');
        chain.push(branch.keyword === 'unless' ? { kind: 'not', part: condition } : condition);
        if (branch.rest !== '') { const outcome = outcomeOf(branch.rest, file, meaning); if (outcome !== undefined) add(at, inner, outcome); }
        walk(children, inner, own);
        continue;
      }
      if (/^\}? ?else:?$/.test(text) && chain.length > 0) {
        const [only] = chain;
        walk(children, chain.length === 1 && only !== undefined ? narrow(path, only, true) : within(path, 'none of those holds'), own);
        chain = [];
        continue;
      }
      chain = [];

      const switched = /^(?:switch|match|case|when)\b ?(.*?):?$/.exec(text);
      if (switched !== null) {
        inSwitch = true;
        const written = switched[1] as string;
        // Go and Ruby put the first label on the same line.
        const first = /^(.*?)\{? ?(?:case|when)\b ?(.*?):?$/.exec(written);
        subject = (first === null ? written : first[1] as string).trim().replace(/ ?\{$/, '');
        if (subject.startsWith('(') && bracketEnd(subject) === subject.length - 1) subject = subject.slice(1, -1);
        if (subject === 'true') subject = '';
        if (first !== null) {
          open = casePath(path, subject, ['', first[2] as string] as unknown as RegExpExecArray);
          walk(children, open, own);
        } else {
          open = undefined;
          walkCases(children, path, subject, own);
        }
        continue;
      }
      visit(at, children, path, own);
    }
  };

  const walkCases = (nodes: readonly TreeNode[], path: Path, subject: string, own: boolean): void => {
    let open: Path | undefined;
    for (const { at, children } of nodes) {
      const label = CASE.exec(at.text);
      if (label !== null) {
        open = casePath(path, subject, label);
        walk(children, open, own);
      } else if (open !== undefined) walk([{ at, children }], open, own);
    }
  };

  const casePath = (path: Path, subject: string | undefined, label: RegExpExecArray): Path => {
    const value = (label[1] ?? label[2] ?? '').trim();
    if (value === '' || value === '_') return within(path, 'no case matches');
    if (subject === undefined || subject === '') return narrow(path, parseExpression(value), false);
    const read = /^[\w."'-]+(?:(?:, | \| )[\w."'-]+)*$/.test(value);
    return { ...within(path, `${sayValue(parseExpression(subject), meaning)} is ${read ? value.split(/, | \| /).map((item) => sayValue(parseExpression(item), meaning)).join(' or ') : quote(value)}`), read: path.read && read };
  };

  const visit = (at: LogicStatement, children: readonly TreeNode[], path: Path, own: boolean): void => {
    const { text } = at;
    if (NESTED_FUNCTION.test(text)) return;
    const caught = CATCH.exec(text);
    if (caught !== null) {
      walk(children, within(path, caught[1] === '' ? 'an error is raised' : `${quote((caught[1] as string).replace(/^\((.*)\)$/, '$1').replace(/ as \w+$/, ''))} is raised`), own);
      return;
    }
    if (LOOP.test(text)) {
      walk(children, within(path, `inside ${quote(text.replace(/[:{]$/, '').trim())}`), own);
      return;
    }
    // Ruby: `raise X if condition`
    const modifier = file.language === 'ruby' ? /^(.+) (if|unless) (.+)$/.exec(text) : null;
    if (modifier !== null) {
      const outcome = outcomeOf(modifier[1] as string, file, meaning) ?? (modifier[1] === 'next' && path.when.length > 0 ? { text: 'skips to the next one', ends: true } : undefined);
      if (outcome !== undefined) { add(at, narrow(path, parseExpression(modifier[3] as string), modifier[2] === 'unless'), outcome); return; }
    }
    if (/^(?:try|with|async with|begin|finally|ensure|using|synchronized|lock|do|block)\b/.test(text)) {
      walk(children, path, own);
      return;
    }
    // What follows in the loop applies only to items this did not skip.
    if (/^(?:continue|next)\b/.test(text) && children.length === 0 && path.when.some((condition) => condition.startsWith('inside '))) { add(at, path, { text: 'skips to the next one', ends: true }); return; }
    const outcome = outcomeOf(text, file, meaning);
    if (outcome !== undefined && children.length === 0 && (own || outcome.status !== undefined || THROWS.test(text))) { add(at, path, outcome); return; }
    const set = path.when.length === 0 ? undefined : assignment(text);
    if (set !== undefined) { add(at, path, { text: `sets \`${set.target}\` to ${sayValue(set.value, meaning)}`, ends: false }); return; }
    // An inline route handler is the unit; any other function written inside is a callback.
    if (children.length > 0) walk(children, path, own && /^\(|=>$|\bfunction\b/.test(text) && unit.name.startsWith('@'));
  };

  const [root] = treeOf(unit.statements);
  if (root !== undefined) {
    if (unit.name.startsWith('@')) visit(root.at, root.children, START, true);
    else walk(root.children, START, true);
  }

  // One unconditional `return` is what the function does, not a decision.
  const decides = rules.some((rule) => rule.when.length > 0 || /, never (?:below|above) /.test(rule.outcome));
  const kept = decides ? rules : [];
  return { unit: unitKey(file.file, unit.name), file: file.file, symbol: unit.name.replace(/^@/, ''), rules: kept.slice(0, MAX_RULES), omitted: Math.max(0, kept.length - MAX_RULES), decisions };
}
