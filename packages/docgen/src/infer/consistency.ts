import type { Citation, ReadCitation } from '../logic/citation.js';
import { readCitation } from '../logic/citation.js';
import type { BehaviourEvidence, RunLogic } from '../logic/evidence.js';
import { callArguments, parseExpression } from '../logic/expression.js';
import type { Expression } from '../logic/expression.js';
import { constantValue, rulesOf, statusesIn } from '../logic/rules.js';
import type { UnitKey } from '../logic/project.js';
import { splitKey } from '../logic/record.js';
import { classify, factCheckClaims } from '../narrate/factcheck.js';
import type { EndpointRef, FactCheckResult } from '../narrate/factcheck.js';
import type { EndpointFacts, GuideClaim } from '../narrate/types.js';
import { readRepoText } from '../util/repo-files.js';
import path from 'node:path';

/**
 * Checks what a statement says against the code it cites, without a model.
 *
 * A citation proves that a line exists. "Premium customers have a 90-day
 * window" can cite the line that says 60. These checks compare the parts of a
 * statement that code states exactly: numbers, limits, status codes, quoted
 * text, named symbols, which side of a condition a value belongs to, and
 * whether a flag allows or refuses.
 *
 * `contradicted` means the cited code states something else. `unsupported`
 * means the statement names something the code behind it does not contain.
 * Passing means only that nothing here disagrees.
 */
export type Consistency =
  | { readonly verdict: 'consistent' }
  | { readonly verdict: 'contradicted' | 'unsupported'; readonly reason: string };

export interface CheckedClaim {
  readonly text: string;
  readonly evidence: readonly { readonly file: string; readonly line?: number | undefined }[];
}

/** The code a statement can draw on. */
interface Support {
  readonly cited: readonly ReadCitation[];
  /** Normalised text of the cited statements with the constants they use written out. */
  readonly region: string;
  /** Region plus the functions around it and everything they use. */
  readonly reach: string;
  /** Unmodified text of the cited files, for messages and names. */
  readonly source: string;
  readonly conditions: readonly Decision[];
}

/** A condition in the cited code and what happens when it holds. */
interface Decision {
  readonly condition: Expression;
  /** True when it leads to a refusal; false when it leads to anything else. */
  readonly refuses: boolean;
}

/** What a statement may repeat besides the code: extracted endpoints with their guards, and answers. */
export function consistencyFacts(
  endpoints: readonly { readonly method: string; readonly path: string; readonly middleware: readonly string[] }[],
  answers: readonly { readonly question: string; readonly answer: string; readonly note?: string }[],
): string {
  return [
    ...endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path} ${endpoint.middleware.join(' ')}`),
    ...answers.map((answer) => `${answer.question} ${answer.answer} ${answer.note ?? ''}`),
  ].join('\n');
}

const CONSISTENT: Consistency = { verdict: 'consistent' };
const MAX_REACH = 400;

export async function checkConsistency(args: {
  readonly logic: RunLogic;
  readonly claim: CheckedClaim;
  /** Facts from elsewhere a statement may repeat: endpoints, guards, developer answers. */
  readonly facts: string;
}): Promise<Consistency> {
  const support = await supportFor(args.logic, args.claim);
  // A citation that cannot be read is the citation check's business.
  if (support === undefined) return CONSISTENT;
  const text = decode(args.claim.text);
  return numbers(text, support, args.facts) ?? sides(text, support) ?? limits(text, support) ?? flags(text, support)
    ?? currency(text, support, args.facts) ?? quotes(text, support, args.facts) ?? symbols(text, support, args.facts)
    ?? roles(text, support, args.facts) ?? storage(text, support) ?? CONSISTENT;
}

/**
 * Check a statement against the extracted endpoints and their guards.
 *
 * "Is protected" with no guard on the route is a question, unless the function
 * the statement cites, or one it calls, turns callers away itself, or decides
 * by the very thing the statement names: `if !body.Staff` makes "refuses
 * non-staff" a rule of the handler and not a claim about a guard. Whether such
 * a statement is right is then for the checking model to say.
 */
export async function checkStated(logic: RunLogic | undefined, claim: GuideClaim, endpoints: EndpointFacts, subject?: EndpointRef): Promise<FactCheckResult> {
  const checked = factCheckClaims([claim], endpoints, subject);
  if (logic === undefined || checked.questions.length === 0) return checked;
  // "`requireManager` answers 403 and does not check the header" names a restriction and a limit of it.
  const partly = checked.questions.some((question) => question.id.startsWith('public-')) && classify(decode(claim.text)) === 'mixed';
  if (!partly && !checked.questions.some((question) => question.id.startsWith('guard-'))) return checked;
  return await decidesAccess(logic, claim) ? factCheckClaims([claim], endpoints, undefined, { access: false }) : checked;
}

const ACCESS_NOUN = /\b(?:admin|staff|owner|moderator|superuser|manager|member|role|permission|token|session|credential|password|secret|api.?key|authori[sz]ation|login)/gi;

async function decidesAccess(logic: RunLogic, claim: CheckedClaim): Promise<boolean> {
  const { project } = logic;
  const plain = (text: string): string => text.toLowerCase().replace(/[^a-z]/g, '');
  const named = [...new Set((decode(claim.text).match(ACCESS_NOUN) ?? []).map(plain))];
  for (const cite of claim.evidence) {
    const found = await readCitation(project, cite);
    if (found === undefined) continue;
    for (const key of [found.unit, ...found.uses]) {
      const text = (await project.unit(key))?.unit.statements.map((statement) => statement.text).join('\n') ?? '';
      if (statusesIn(text).some((status) => status === 401 || status === 403) || /\b40[13]\b|unauthori[sz]ed|unauthenticated|forbidden|access.?denied/i.test(text)) return true;
      if (named.some((noun) => plain(text).includes(noun))) return true;
    }
  }
  return false;
}

export const decode = (text: string): string => text
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#124;/g, '|').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

async function supportFor(logic: RunLogic, claim: CheckedClaim): Promise<Support | undefined> {
  const { project, evidence } = logic;
  const cited: ReadCitation[] = [];
  const conditions: Decision[] = [];
  const files = new Set<string>();
  for (const cite of claim.evidence) {
    const found = await readCitation(project, cite);
    if (found === undefined) continue;
    cited.push(found);
    files.add(cite.file);
    const unit = await project.unit(found.unit);
    const file = unit === undefined ? undefined : await project.file(unit.file);
    if (unit === undefined || file === undefined) continue;
    for (const decision of (await rulesOf(project, file, unit.unit)).decisions) {
      const inRegion = decision.lines.some((line) => cite.line === line) || found.text.includes(decision.text);
      if (inRegion) conditions.push({ condition: decision.condition, refuses: decision.refuses });
    }
  }
  if (cited.length === 0) return undefined;

  const units = reachOf(evidence, cited);
  const reach: string[] = [];
  const direct = new Set(cited.flatMap((cite) => cite.uses));
  const constants: string[] = [];
  for (const key of units) {
    const found = await project.unit(key);
    if (found === undefined) continue;
    files.add(splitKey(key).file);
    reach.push(...found.unit.statements.map((statement) => statement.text));
    if (direct.has(key) && constantValue(found.unit) !== undefined) constants.push(...found.unit.statements.map((statement) => statement.text));
  }
  const region = [...cited.map((cite) => cite.text), ...constants].join('\n');
  const sources: string[] = [];
  for (const file of files) { try { sources.push(await readRepoText(path.join(project.root, file))); } catch { /* gone since it was read */ } }
  return { cited, region, reach: [region, ...reach].join('\n'), source: sources.join('\n'), conditions };
}

function reachOf(evidence: BehaviourEvidence, cited: readonly (Citation & { readonly uses: readonly UnitKey[] })[]): ReadonlySet<UnitKey> {
  const seen = new Set<UnitKey>(cited.flatMap((cite) => [cite.unit, ...cite.uses]));
  let frontier = [...seen];
  for (let depth = 0; depth < 3 && seen.size < MAX_REACH; depth += 1) {
    frontier = frontier.flatMap((key) => (evidence.units[key]?.deps ?? []).filter((dep) => !seen.has(dep) && seen.size < MAX_REACH && seen.add(dep) !== undefined));
  }
  return seen;
}

// ── numbers ──────────────────────────────────────────────────────────────────

/** A count of things listed ("the 3 fields"), which code states by having them. */
const COUNTED = /^ ?(?:\w+ )?(?:fields?|steps?|items?|states?|endpoints?|routes?|parameters?|arguments?|values?|roles?|statuses|options?|tables?|columns?|conditions?|branches|ways?|kinds?|types?|checks?|cases?|parts?|methods?|functions?|properties|keys?|flags?|stages?|results?|entries|outcomes?|requests?|calls?)\b/i;
const TENS: Readonly<Record<string, number>> = { ten: 10, fifteen: 15, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000 };

interface Said { readonly value: number; readonly text: string; readonly at: number; readonly after: string; readonly money: boolean }

/** Numbers a statement asserts, leaving out those inside names, paths and code. */
function numbersSaid(text: string): readonly Said[] {
  const plain = text
    .replace(/`[^`]*`/g, (code) => (/^`-?\d[\d_.,]*`$/.test(code) ? code.replace(/`/g, ' ') : ' '.repeat(code.length)))
    .replace(/["“”][^"“”]*["“”]/g, (quoted) => ' '.repeat(quoted.length))
    .replace(/(?:https?:\/)?\/[\w\-./:{}<>*[\]]+/g, (route) => ' '.repeat(route.length));
  const found: Said[] = [];
  for (const match of plain.matchAll(/(?<![\w.#/-])(\d{1,3}(?:,\d{3})+|\d[\d_]*)(\.\d+)?(?![\w.]*[a-z_]\w*\d)(?=(?:st|nd|rd|th|k|m|s|ms|mb|kb|gb|h|d|x)?\b|%|[^\w])/gi)) {
    const value = Number(`${(match[1] as string).replace(/[,_]/g, '')}${match[2] ?? ''}`);
    if (Number.isFinite(value)) found.push({ value, text: match[0], at: match.index, after: plain.slice(match.index + match[0].length, match.index + match[0].length + 40), money: /[$€£¥]\s?$/.test(plain.slice(0, match.index)) });
  }
  for (const match of plain.matchAll(new RegExp(`\\b(${Object.keys(TENS).join('|')})\\b`, 'gi'))) {
    found.push({ value: TENS[(match[1] as string).toLowerCase()] as number, text: match[0], at: match.index, after: plain.slice(match.index + match[0].length, match.index + match[0].length + 40), money: false });
  }
  return found.sort((a, b) => a.at - b.at);
}

function numbersIn(code: string): ReadonlySet<number> {
  const values = new Set<number>();
  const text = code.replace(/"((?:[^"\\]|\\.)*)"/g, ' $1 ');
  for (const match of text.matchAll(/(?<![\w$])\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?/gi)) values.add(Number(match[0].replaceAll('_', '')));
  // 15 * 60 * 1000
  for (const match of text.matchAll(/(?<![\w$.])\d[\d_]*(?:\.\d+)?(?: ?\* ?\d[\d_]*(?:\.\d+)?)+/g)) values.add(match[0].replaceAll('_', '').split('*').reduce((product, part) => product * Number(part), 1));
  for (const match of text.matchAll(/(?:1|2) << (\d+)/g)) values.add(Number(match[0][0]) * 2 ** Number(match[1]));
  for (const status of statusesIn(code)) values.add(status);
  return values;
}

const TIME: readonly (readonly [RegExp, readonly number[]])[] = [
  [/^(?:\s|-)*(?:milliseconds?|ms)\b/i, [1, 1 / 1000]],
  [/^(?:\s|-)*(?:seconds?|secs?|s)\b/i, [1, 1000, 1 / 60]],
  [/^(?:\s|-)*(?:minutes?|mins?|m)\b/i, [1, 60, 60_000, 1 / 60]],
  [/^(?:\s|-)*(?:hours?|hrs?|h)\b/i, [1, 60, 3600, 3_600_000, 1 / 24]],
  [/^(?:\s|-)*(?:days?|d)\b/i, [1, 24, 1440, 86_400, 86_400_000, 1 / 7]],
  [/^(?:\s|-)*(?:weeks?)\b/i, [1, 7, 168, 10_080, 604_800, 604_800_000]],
  [/^(?:\s|-)*(?:years?)\b/i, [1, 12, 365, 366, 8760, 31_536_000, 31_536_000_000]],
];
const SIZES: readonly (readonly [RegExp, readonly number[]])[] = [
  [/^\s*(?:kb|kib|kilobytes?)\b/i, [1, 1000, 1024]],
  [/^\s*(?:mb|mib|megabytes?)\b/i, [1, 1000, 1024, 1e6, 1024 ** 2]],
  [/^\s*(?:gb|gib|gigabytes?)\b/i, [1, 1000, 1024, 1e9, 1024 ** 3]],
  [/^\s*(?:%|percent)/i, [1, 0.01]],
  [/^\s*(?:dollars?|euros?|pounds?|usd|eur|gbp)\b/i, [1, 100]],
];

/** The numbers in code that a stated number may stand for, given its unit. */
function expressible(said: Said): readonly number[] {
  const factors = said.money ? [1, 100] : [...TIME, ...SIZES].find(([unit]) => unit.test(said.after))?.[1] ?? [1];
  return factors.map((factor) => said.value * factor);
}

const has = (values: ReadonlySet<number>, wanted: readonly number[]): boolean =>
  wanted.some((value) => values.has(value) || [...values].some((candidate) => Math.abs(candidate - value) < 1e-9 * Math.max(1, Math.abs(value))));

function numbers(text: string, support: Support, facts: string): Consistency | undefined {
  const cited = numbersIn(support.region);
  const reach = numbersIn(`${support.reach}\n${facts}`);
  const all = numbersSaid(text);
  const worked = workedOut(text, all, cited, reach, support);
  for (const said of all) {
    if (said.value <= 12 && COUNTED.test(said.after)) continue;
    // A handler that states no status answers 200, and "0" and "1" are often "none" and "one".
    if (said.value === 200 || said.value === 0 || said.value === 1) continue;
    if (has(reach, expressible(said)) || worked.has(said.value)) continue;
    // A range's exclusive end: `days > 30` read as "from day 31".
    if (has(cited, [said.value - 1, said.value + 1]) && /[<>]/.test(support.region) && /\b(?:from|day|starting|until|through|before|after)\s*$/i.test(text.slice(0, said.at))) continue;
    const near = [...cited].filter((value) => value !== 0 && value !== 1 && isStatus(value) === isStatus(said.value));
    return near.length > 0
      ? { verdict: 'contradicted', reason: `It says ${said.text}, but the cited code states ${list(near.map(String))}.` }
      : { verdict: 'unsupported', reason: `It says ${said.text}, which appears neither in the cited code nor in what that code uses.` };
  }
  return undefined;
}

const EXAMPLE = /\b(?:gives?|yields?|equals?|makes?|becomes?|leaves?|results? in|produces?|charges?|costs?|for example|for instance|e\.g\.|such as)\b/i;
const VALUE = /\b(?:accepted|allowed|passes|refused|rejected|fails|boundary|exactly|inclusive|exclusive|still|already)\b/i;

/**
 * Numbers that are not in the code and follow from it: "10 days overdue gives
 * 250" where the rate is 25, "2 is accepted and 3 is refused" where the limit
 * is 3. Only when both sides of the sum are stated, or the limit is stated next
 * to the value beside it, so that a wrong limit is never explained away.
 */
function workedOut(text: string, all: readonly Said[], cited: ReadonlySet<number>, reach: ReadonlySet<number>, support: Support): ReadonlySet<number> {
  const found = new Set<number>();
  const values = [...new Set(all.map((said) => said.value))];
  if (EXAMPLE.test(text)) {
    for (const a of values) {
      for (const b of values) {
        if (a === b) continue;
        for (const known of reach) {
          if (known === 0 || known === 1 || known === a || known === b) continue;
          if (/ \* /.test(support.reach) && a * known === b || / - /.test(support.reach) && a - known === b || / \+ /.test(support.reach) && a + known === b) { found.add(a); found.add(b); }
        }
      }
    }
  }
  if (VALUE.test(text) && /[<>]/.test(support.region)) {
    for (const value of values) {
      if ([value - 1, value + 1].some((limit) => values.includes(limit) && (cited.has(limit) || found.has(limit)))) found.add(value);
    }
  }
  // "41 days also gives 1000": beside a value already worked out.
  if (EXAMPLE.test(text)) for (const value of values) if ([value - 1, value + 1].some((other) => found.has(other)) && values.length >= 3) found.add(value);
  return found;
}

const isStatus = (value: number): boolean => Number.isInteger(value) && value >= 400 && value <= 599 && value !== 500;
const list = (items: readonly string[]): string => items.length <= 1 ? items.join('') : `${items.slice(0, 5).slice(0, -1).join(', ')} and ${items.slice(0, 5).at(-1) as string}`;

// ── which side of a condition ────────────────────────────────────────────────

/** `is_premium` and `user.isPremium` to `premium`: the words of a flag, to find it in prose. */
function flagWords(expression: Expression): { readonly words: string; readonly negated: boolean } | undefined {
  if (expression.kind === 'not') {
    const inner = flagWords(expression.part);
    return inner === undefined ? undefined : { ...inner, negated: !inner.negated };
  }
  if (expression.kind !== 'code' || !/^[$@]?[\w$]+(?:(?:\.|->|\?\.)[\w$]+)*[?]?$/.test(expression.text)) return undefined;
  const last = expression.text.split(/\.|->|\?\./).at(-1) as string;
  const words = last.replace(/[$@?]/g, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase().replace(/^(?:is|has|was|are) /, '').trim();
  return words.length < 4 ? undefined : { words, negated: false };
}

/** How a statement mentions a flag: `yes` ("premium customers"), `no` ("non-premium"), or not at all. */
function mentions(text: string, words: string): 'yes' | 'no' | 'both' | undefined {
  const pattern = words.split(' ').map((word) => word.replace(/[^a-z0-9]/g, '')).join('[\\s_-]+');
  let yes = false;
  let no = false;
  for (const match of text.toLowerCase().matchAll(new RegExp(`\\b${pattern}(?:s|es)?\\b`, 'g'))) {
    const before = text.toLowerCase().slice(Math.max(0, match.index - 28), match.index);
    if (/(?:\bnon[\s-]?|\bnot (?:an? |the )?|\bisn't (?:an? )?|\baren't |\bwithout (?:an? )?|\bno |\bunless (?:\w+ )?(?:is |are )?|\bother than |\bexcept (?:for )?)$/.test(before)) no = true;
    else yes = true;
  }
  return yes && no ? 'both' : yes ? 'yes' : no ? 'no' : undefined;
}

function choicesIn(code: string): readonly { readonly flag: string; readonly yes: number; readonly no: number }[] {
  const found: { flag: string; yes: number; no: number }[] = [];
  const add = (expression: Expression): void => {
    if (expression.kind !== 'choice' || expression.then.kind !== 'number' || expression.otherwise.kind !== 'number') return;
    const flag = flagWords(expression.when);
    if (flag === undefined || expression.then.text === expression.otherwise.text) return;
    const [yes, no] = [Number(expression.then.text), Number(expression.otherwise.text)];
    found.push(flag.negated ? { flag: flag.words, yes: no, no: yes } : { flag: flag.words, yes, no });
  };
  // `A if premium else B` with constants: write their values in first.
  const values = new Map([...code.matchAll(/(?<![\w.])([A-Za-z_]\w*)(?:: \w+)? = (-?\d[\d_.]*)$/gm)].map((match) => [match[1] as string, match[2] as string]));
  for (const line of code.split('\n')) {
    const written = line.replace(/(?<![\w.])(?:\w+\.)*([A-Za-z_]\w*)(?!\w* =)/g, (whole, name: string) => values.get(name) ?? whole);
    for (const candidate of [...written.matchAll(/\(/g)].flatMap((match) => callArguments(written, match.index) ?? [])) add(parseExpression(candidate));
    const assigned = / = (.+)$/.exec(written)?.[1] ?? /^return (.+)$/.exec(written.trim())?.[1];
    if (assigned !== undefined) add(parseExpression(assigned));
  }
  return found;
}

function sides(text: string, support: Support): Consistency | undefined {
  const said = numbersSaid(text);
  for (const { flag, yes, no } of choicesIn(support.region)) {
    const hasYes = said.some((item) => expressible(item).includes(yes));
    const hasNo = said.some((item) => expressible(item).includes(no));
    if (hasYes === hasNo) continue;
    const mention = mentions(text, flag);
    if (mention === 'yes' && hasNo) return { verdict: 'contradicted', reason: `It gives ${no} for “${flag}”, but the cited code uses ${yes} when that holds and ${no} when it does not.` };
    if (mention === 'no' && hasYes) return { verdict: 'contradicted', reason: `It gives ${yes} for not “${flag}”, but the cited code uses ${no} then and ${yes} only when it holds.` };
    if (mention === undefined && hasYes) return { verdict: 'unsupported', reason: `It gives ${yes} without saying that this applies only when “${flag}” holds; otherwise the cited code uses ${no}.` };
  }
  return undefined;
}

// ── limits ───────────────────────────────────────────────────────────────────

type Operator = '<' | '<=' | '>' | '>=';
const OPPOSITE: Readonly<Record<Operator, Operator>> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
const PHRASES: readonly (readonly [RegExp, Operator])[] = [
  [/\b(?:at least|no (?:less|fewer) than|not (?:less|fewer) than|a minimum of|minimum of)\s*$/i, '>='],
  [/\b(?:at most|no more than|not more than|up to(?: and including)?|a maximum of|maximum of|(?:cannot|must not|not) exceed)\s*$/i, '<='],
  [/\b(?:more than|greater than|over|above|exceeds?|exceeding|longer than|larger than|older than)\s*$/i, '>'],
  [/\b(?:less than|fewer than|under|below|smaller than|shorter than)\s*$/i, '<'],
];
const REFUSED = /\b(?:reject\w*|refus\w*|den(?:y|ies|ied)|ineligible|not (?:be )?(?:eligible|allowed|permitted|accepted|possible|refundable)|cannot|can't|fails?|errors?|invalid|block\w*|forbidden|raises?|throws?|disallow\w*|prohibit\w*|not refunded|[45]\d\d)\b/i;
const ALLOWED = /\b(?:eligible|allowed|permitted|accepted|valid|succeeds?|can (?:be|still)|may be|are refunded|is refunded|qualif\w+|approved?|refundable)\b/i;

function polarity(text: string): 'refused' | 'allowed' | undefined {
  const refused = REFUSED.test(text);
  const allowed = ALLOWED.test(text.replace(/\bnot (?:be )?\w+|\bineligible\b|\binvalid\b|\bdisallowed\b|\bcannot be\b|\bcan't be\b/gi, ' '));
  return refused === allowed ? undefined : refused ? 'refused' : 'allowed';
}

function comparisons(expression: Expression): readonly { readonly op: Operator; readonly left: Expression; readonly values: readonly number[] }[] {
  if (expression.kind === 'any' || expression.kind === 'all') return expression.parts.flatMap(comparisons);
  if (expression.kind === 'not') return comparisons(expression.part).map((item) => ({ ...item, op: OPPOSITE[item.op] }));
  if (expression.kind !== 'compare' || !/^[<>]=?$/.test(expression.op)) return [];
  return [{ op: expression.op as Operator, left: expression.left, values: numericLeaves(expression.right) }];
}

function numericLeaves(expression: Expression): readonly number[] {
  if (expression.kind === 'number') return [Number(expression.text)];
  if (expression.kind === 'choice') return [...numericLeaves(expression.then), ...numericLeaves(expression.otherwise)];
  return [];
}

function limits(text: string, support: Support): Consistency | undefined {
  const bySentence = text.split(/(?<=[.!?;])\s+/);
  for (const sentence of bySentence) {
    const says = polarity(sentence);
    if (says === undefined) continue;
    for (const said of numbersSaid(sentence)) {
      const before = sentence.slice(0, said.at).replace(/`/g, ' ');
      const after = /^(?:\s*\w+)?\s+or (more|less|fewer|over|older|longer)\b/i.exec(sentence.slice(said.at + said.text.length))?.[1]?.toLowerCase();
      const stated = after === undefined ? PHRASES.find(([phrase]) => phrase.test(before))?.[1] : after === 'less' || after === 'fewer' ? '<=' : '>=';
      if (stated === undefined) continue;
      const matching = support.conditions.flatMap((decision) => comparisons(decision.condition).filter((item) => item.values.some((value) => expressible(said).includes(value))).map((item) => ({ ...item, refuses: decision.refuses })));
      if (matching.length !== 1) continue;
      const [only] = matching;
      if (only === undefined || !only.refuses) continue;
      const refusedWhen = says === 'refused' ? stated : OPPOSITE[stated];
      if (refusedWhen !== only.op) {
        return { verdict: 'contradicted', reason: `It says the limit is “${after === undefined ? `${before.trim().split(/\s+/).slice(-2).join(' ')} ${said.text}` : `${said.text} or ${after}`}” (${says}), but the cited code refuses when the value ${words(only.op)} ${said.text}.` };
      }
    }
  }
  return undefined;
}

const words = (op: Operator): string => ({ '<': 'is less than', '<=': 'is at most', '>': 'is more than', '>=': 'is at least' })[op];

// ── flags ────────────────────────────────────────────────────────────────────

/** Conditions that decide on their own: each part of an `or`, or the whole when it is one flag. */
function deciding(expression: Expression): readonly Expression[] {
  return expression.kind === 'any' ? expression.parts.flatMap(deciding) : [expression];
}

function flags(text: string, support: Support): Consistency | undefined {
  for (const sentence of text.split(/(?<=[.!?;])\s+/)) {
    const says = polarity(sentence);
    if (says === undefined) continue;
    for (const { condition, refuses } of support.conditions) {
      if (!refuses) continue;
      for (const part of deciding(condition)) {
        const flag = flagWords(part);
        if (flag === undefined) continue;
        const mention = mentions(sentence, flag.words);
        if (mention === undefined || mention === 'both') continue;
        // Refused exactly when the flag holds (or, negated, when it does not).
        const holds = mention === 'yes';
        if (holds !== flag.negated && says === 'allowed') return { verdict: 'contradicted', reason: `It says “${flag.words}” is allowed${holds ? '' : ' when it does not hold'}, but the cited code refuses then.` };
      }
    }
  }
  return undefined;
}

// ── text, names, storage ─────────────────────────────────────────────────────

function currency(text: string, support: Support, facts: string): Consistency | undefined {
  const named = /[$€£¥]\s?\d|\b(?:dollars?|euros?|usd|eur|gbp)\b/i.exec(text);
  if (named === null) return undefined;
  return /\b(?:dollars?|euros?|usd|eur|gbp|currency)\b|[€£¥]/i.test(`${support.source}\n${facts}`) ? undefined
    : { verdict: 'unsupported', reason: `It names a currency (“${named[0].trim()}”), and the code does not.` };
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').toLowerCase();

function quotes(text: string, support: Support, facts: string): Consistency | undefined {
  const within = squash(`${support.source}\n${facts}`);
  // Code spans are checked by name. A blanked span also keeps quotes in pairs.
  for (const match of text.replace(/`[^`]*`/g, '``').matchAll(/"([^"]*)"|“([^”]*)”/g)) {
    const quoted = squash((match[1] ?? match[2] ?? '').replace(/[.,;:!?…]+$/, ''));
    if (quoted.includes('``') || quoted.includes('[redacted:') || quoted.length > 160) continue;
    // A message built from parts is compared part by part.
    const parts = quoted.split(/\{[^}]*\}|<[^>]*>|\.\.\.|…/).map((part) => part.trim()).filter((part) => part.length > 2);
    const missing = parts.find((part) => !within.includes(part));
    if (missing !== undefined) return { verdict: 'unsupported', reason: `It quotes “${missing}”, which does not appear in the code it cites.` };
  }
  return undefined;
}

function symbols(text: string, support: Support, facts: string): Consistency | undefined {
  const within = `${support.source}\n${support.reach}\n${facts}`;
  const lower = within.toLowerCase();
  let known: ReadonlySet<number> | undefined;
  // Every span is matched, whatever its length, so that opening and closing marks stay paired.
  for (const [, code = ''] of text.matchAll(/`([^`]*)`/g)) {
    if (code.includes('…') || code.includes('[REDACTED:') || /^\/|:\/\//.test(code)) continue;
    for (const name of code.match(/[A-Za-z_$][\w$]*/g) ?? []) {
      if (name.length < 3 || lower.includes(name.toLowerCase()) || /^(?:true|false|null|none|nil|undefined|get|post|put|patch|delete|head|options|not|and|the|json|http|https)$/i.test(name)) continue;
      return { verdict: 'unsupported', reason: `It names \`${name}\`, which does not appear in the code it cites or in what that code uses.` };
    }
    if (/^-?[\d_.,]+$/.test(code)) continue;
    for (const [number] of code.matchAll(/(?<![\w.])\d{2,}(?![\w.])/g)) {
      known ??= numbersIn(within);
      if (!known.has(Number(number)) && !within.includes(number)) return { verdict: 'unsupported', reason: `It writes \`${number}\` in code, which does not appear in the code it cites or in what that code uses.` };
    }
  }
  return undefined;
}

/** Who a statement says may act, when nothing in the code names such a role. */
function roles(text: string, support: Support, facts: string): Consistency | undefined {
  if (!/\b(?:only|must|requires?|required|needs?|restricted|limited|reserved)\b/i.test(text)) return undefined;
  const within = `${support.source}\n${support.reach}\n${facts}`.toLowerCase();
  for (const [word, role = ''] of text.matchAll(/\b(admin|superuser|super user|moderator|staff|owner|supervisor|auditor)\w*\b/gi)) {
    if (!within.replace(/[_ -]/g, '').includes(role.toLowerCase().replace(' ', ''))) return { verdict: 'unsupported', reason: `It limits something to “${word}”, and the code it cites names no such role.` };
  }
  return undefined;
}

const WRITES = /\b(?:delet(?:es?|ed|ing)|remov(?:es?|ed|ing)|insert(?:s|ed|ing)?|stor(?:es?|ed|ing)|sav(?:es?|ed|ing)|persist(?:s|ed|ing)?|writes?|writing|written|updat(?:es?|ed|ing)|creat(?:es?|ed|ing)|record(?:s|ed|ing)?)\b[^.]*\b(?:database|db|tables?|rows?|records? (?:in|from|to))\b/i;
const WRITE_CODE = /\b(?:\w*(?:save|insert|update|delete|destroy|create|add|commit|execute|exec|query|remove|persist|upsert|merge|flush|write|store|put|push|append|set)\w*)[!?]?\s?\(|\b(?:insert into|update \w+ set|delete from)\b|\.(?:save|destroy|update|create|delete)[!]?\b/i;

function storage(text: string, support: Support): Consistency | undefined {
  if (!WRITES.test(text) || /\b(?:not|never|no|without)\b/i.test(text) || WRITE_CODE.test(support.reach)) return undefined;
  return { verdict: 'unsupported', reason: 'It says something is written to a database, and nothing the cited code calls does that.' };
}
