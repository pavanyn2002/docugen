import { compareStrings } from '../util/sort.js';
import { digest, entriesReaching, logicOf } from './evidence.js';
import type { BehaviourEvidence } from './evidence.js';
import type { UnitKey } from './project.js';
import type { RunResult } from '../pipeline.js';

/**
 * The committed form of the behavioural evidence (`evidence.json`) and the
 * comparison of a committed one with the current code.
 *
 * Every unit's digest is recorded. The normalised statements are recorded for
 * handlers, what they call directly, and one-line units such as constants, so
 * a difference can be shown as "changed from 500 to 700". Deeper units are
 * reported as changed without the detail.
 */

export const EVIDENCE_FORMAT = 'docugen-evidence/1';
export const EVIDENCE_FILE = 'evidence.json';
export const EVIDENCE_MARKER = 'docugen behaviour evidence: written by `docgen sync`, do not edit';

const MAX_LINE = 240;
/** Above this much text only the handlers' own statements are recorded. */
const TEXT_BUDGET = 2_000_000;

export interface EvidenceRecord {
  readonly $generated: string;
  readonly format: string;
  /** Whose statements are recorded besides the digests. */
  readonly detail: 'handlers-and-helpers' | 'handlers';
  /** Unit to its digest, then its normalised statements when recorded. */
  readonly units: Readonly<Record<UnitKey, readonly [string, ...string[]]>>;
}

export class EvidenceFormatError extends Error {}

function shorten(line: string): string {
  return line.length <= MAX_LINE ? line : `${line.slice(0, MAX_LINE)}… (${digest(line)})`;
}

export function toRecord(evidence: BehaviourEvidence): EvidenceRecord {
  const lines = (depth: number): Record<UnitKey, readonly [string, ...string[]]> => Object.fromEntries(
    Object.entries(evidence.units).map(([key, unit]) => [key, [unit.hash, ...(unit.depth <= depth || unit.logic.length === 1 ? unit.logic.map(shorten) : [])] as const]),
  );
  const full = lines(1);
  const size = Object.values(full).reduce((total, unit) => total + unit.reduce((sum, line) => sum + line.length, 0), 0);
  const detail = size <= TEXT_BUDGET ? 'handlers-and-helpers' : 'handlers';
  return { $generated: EVIDENCE_MARKER, format: EVIDENCE_FORMAT, detail, units: detail === 'handlers' ? lines(0) : full };
}

/** One unit per line, so a pull request diff of the file reads as a list of what changed. */
export function serialiseRecord(record: EvidenceRecord): string {
  const units = Object.entries(record.units);
  return [
    '{',
    `  "$generated": ${JSON.stringify(record.$generated)},`,
    `  "format": ${JSON.stringify(record.format)},`,
    `  "detail": ${JSON.stringify(record.detail)},`,
    units.length === 0 ? '  "units": {}' : '  "units": {',
    ...units.map(([key, unit], index) => `    ${JSON.stringify(key)}: ${JSON.stringify(unit)}${index === units.length - 1 ? '' : ','}`),
    ...(units.length === 0 ? [] : ['  }']),
    '}',
    '',
  ].join('\n');
}

/** `evidence.json` for a run, or undefined when it has no endpoint or job to read. */
export async function evidenceFile(run: RunResult, outDir: string): Promise<{ readonly path: string; readonly contents: string } | undefined> {
  if (!run.config.evidence.enabled) return undefined;
  const { evidence } = await logicOf(run);
  return Object.keys(evidence.units).length === 0 ? undefined : { path: `${outDir}/${EVIDENCE_FILE}`, contents: serialiseRecord(toRecord(evidence)) };
}

export function parseRecord(text: string): EvidenceRecord {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { throw new EvidenceFormatError(`not valid JSON: ${(error as Error).message}`); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new EvidenceFormatError('not a JSON object');
  const record = value as Record<string, unknown>;
  if (record['format'] !== EVIDENCE_FORMAT) throw new EvidenceFormatError(`unsupported format ${JSON.stringify(record['format'])}; expected ${EVIDENCE_FORMAT}`);
  const units = record['units'];
  if (units === null || typeof units !== 'object' || Array.isArray(units)) throw new EvidenceFormatError("section 'units' is not an object");
  for (const [key, unit] of Object.entries(units as Record<string, unknown>)) {
    if (!Array.isArray(unit) || unit.length === 0 || unit.some((part) => typeof part !== 'string')) throw new EvidenceFormatError(`unit '${key}' is malformed`);
  }
  return record as unknown as EvidenceRecord;
}

// ── comparison ───────────────────────────────────────────────────────────────

export type EditKind =
  | 'numeric-literal' | 'status-code' | 'comparison' | 'boolean-operator' | 'string-literal' | 'name'
  | 'authentication' | 'condition' | 'return' | 'error' | 'declaration' | 'statement' | 'unknown';

export interface LogicEdit {
  readonly kind: EditKind;
  /** What changed in the text of the code. It makes no claim about the effect. */
  readonly message: string;
  readonly before?: string;
  readonly after?: string;
}

export interface BehaviourChange {
  readonly unit: UnitKey;
  readonly file: string;
  readonly symbol: string;
  /** A route's registration line with no handler written inside it. */
  readonly registration: boolean;
  readonly edits: readonly LogicEdit[];
  /** Endpoints and jobs whose logic includes the unit. */
  readonly entries: readonly string[];
}

export interface EvidenceComparison {
  readonly changes: readonly BehaviourChange[];
  /** Units on one side only: code newly reached by a handler, or no longer reached. */
  readonly added: number;
  readonly removed: number;
}

export function splitKey(key: UnitKey): { readonly file: string; readonly symbol: string } {
  const at = key.indexOf('#');
  return { file: key.slice(0, at), symbol: key.slice(at + 1).replace(/^@/, '') };
}

/** Compare the committed evidence with what the code gives now. */
export function compareEvidence(before: EvidenceRecord, after: BehaviourEvidence): EvidenceComparison {
  const current = toRecord(after);
  const pairs: { readonly key: UnitKey; readonly was: readonly string[]; readonly now: readonly string[] }[] = [];
  const removed = new Map<string, UnitKey[]>();
  for (const key of Object.keys(before.units)) {
    if (Object.hasOwn(current.units, key)) continue;
    const { symbol } = splitKey(key);
    removed.set(symbol, [...(removed.get(symbol) ?? []), key]);
  }
  let added = 0;
  let gone = [...removed.values()].reduce((total, keys) => total + keys.length, 0);
  for (const [key, now] of Object.entries(current.units)) {
    const was = Object.hasOwn(before.units, key) ? before.units[key] : undefined;
    if (was !== undefined) {
      if (was[0] !== now[0]) pairs.push({ key, was, now });
      continue;
    }
    // The same symbol in another file is a move. Moved unchanged, it behaves the same.
    const moved = removed.get(splitKey(key).symbol);
    if (moved?.length === 1) {
      const from = before.units[moved[0] as string] as readonly string[];
      gone -= 1;
      if (from[0] !== now[0]) pairs.push({ key, was: from, now });
    } else added += 1;
  }
  const reached = entriesReaching(after, new Set(pairs.map((pair) => pair.key)));
  return {
    changes: pairs.map(({ key, was, now }) => ({
      unit: key,
      ...splitKey(key),
      registration: key.includes('#@') && was.length === 2 && now.length === 2,
      edits: was.length > 1 && now.length > 1 ? compareLogic(was.slice(1), now.slice(1)) : [{ kind: 'unknown' as const, message: 'Its logic changed (only a digest is recorded for code this far from a handler)' }],
      entries: reached.get(key) ?? [],
    })).sort((a, b) => compareStrings(a.unit, b.unit)),
    added,
    removed: gone,
  };
}

/** Differences between two lists of normalised statements, in order. */
export function compareLogic(before: readonly string[], after: readonly string[]): readonly LogicEdit[] {
  const edits: LogicEdit[] = [];
  for (const hunk of hunks(before, after)) {
    const removed = [...hunk.removed];
    const added = [...hunk.added];
    while (removed.length > 0 && added.length > 0) {
      const was = removed.shift() as string;
      // The most similar statement of the hunk is the one that was edited.
      let best = 0;
      let score = -1;
      for (const [index, candidate] of added.entries()) {
        const similarity = similar(was, candidate);
        if (similarity > score) { score = similarity; best = index; }
      }
      if (score < 0.4) { edits.push(whole('removed', was)); continue; }
      for (const skipped of added.splice(0, best)) edits.push(whole('added', skipped));
      edits.push(...compareStatement(was, added.shift() as string));
    }
    edits.push(...removed.map((line) => whole('removed', line)), ...added.map((line) => whole('added', line)));
  }
  return edits.length > 0 ? edits : [{ kind: 'statement', message: 'A long statement changed' }];
}

interface Hunk { readonly removed: readonly string[]; readonly added: readonly string[] }

function hunks(before: readonly string[], after: readonly string[]): readonly Hunk[] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore -= 1; endAfter -= 1; }
  const a = before.slice(start, endBefore);
  const b = after.slice(start, endAfter);
  if (a.length * b.length > 250_000) return [{ removed: a, added: b }];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j] ? (table[(i + 1) * width + j + 1] as number) + 1 : Math.max(table[(i + 1) * width + j] as number, table[i * width + j + 1] as number);
    }
  }
  const found: Hunk[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const close = (): void => { if (removed.length + added.length > 0) found.push({ removed, added }); removed = []; added = []; };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { close(); i += 1; j += 1; }
    else if (j >= b.length || i < a.length && (table[(i + 1) * width + j] as number) >= (table[i * width + j + 1] as number)) { removed.push(a[i] as string); i += 1; }
    else { added.push(b[j] as string); j += 1; }
  }
  close();
  return found;
}

const TOKEN = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[\p{L}_$@][\p{L}\p{N}_$]*|\d[\w.]*|===|!==|==|!=|<=|>=|=>|->|&&|\|\||\?\?|::|:=|\S/gu;
const tokensOf = (line: string): readonly string[] => line.match(TOKEN) ?? [];

function similar(a: string, b: string): number {
  const left = tokensOf(a);
  const right = new Set(tokensOf(b));
  if (left.length === 0 || right.size === 0) return 0;
  return left.filter((token) => right.has(token)).length / Math.max(left.length, right.size);
}

const COMPARISON = /^(?:===?|!==?|<=?|>=?|in|not|is)$/;
const BOOLEAN = /^(?:and|or|not|&&|\|\||!)$/;
const STATUS_CONTEXT = /(?:HTTPException|status_code|statusCode|\bstatus\b|sendStatus|abort|StatusCode|HttpStatus|ResponseStatus|http_status|c\.JSON|ctx\.JSON|http\.Error)/;
/** Names whose replacement changes who may call something. */
const ACCESS_CONTEXT = /(?:Depends|Security|UseGuards|Roles?|Authorize|PreAuthorize|permission|before_action|middleware|login_required|auth)/i;

function compareStatement(was: string, now: string): readonly LogicEdit[] {
  const before = tokensOf(was.trim());
  const after = tokensOf(now.trim());
  if (before.length === after.length) {
    const differing = before.map((token, index) => [index, token, after[index] as string] as const).filter(([, a, b]) => a !== b);
    if (differing.length > 0 && differing.length <= 3) {
      const edits = differing.map(([index, a, b]) => tokenEdit(a, b, before.slice(Math.max(0, index - 12), index).join(' '), was, now));
      if (edits.every((edit) => edit !== undefined)) return edits;
    }
  }
  if (was.trim() === now.trim()) return [{ kind: 'statement', message: `Moved to another branch: \`${clip(now.trim())}\``, before: was.trim(), after: now.trim() }];
  const kind = statementKind(now);
  return [{ kind, message: `${KIND_LABEL[kind]} changed from \`${clip(was.trim())}\` to \`${clip(now.trim())}\``, before: was.trim(), after: now.trim() }];
}

function tokenEdit(a: string, b: string, preceding: string, was: string, now: string): LogicEdit | undefined {
  const detail = { before: a, after: b };
  const where = ` in \`${clip(now.trim())}\``;
  const number = /^\d/;
  if (number.test(a) && number.test(b)) {
    const status = /^[1-5]\d\d$/.test(a) && /^[1-5]\d\d$/.test(b) && STATUS_CONTEXT.test(preceding);
    return { kind: status ? 'status-code' : 'numeric-literal', message: `${status ? 'Status code' : 'Numeric literal'} changed from ${a} to ${b}${where}`, ...detail };
  }
  if (COMPARISON.test(a) && COMPARISON.test(b)) return { kind: 'comparison', message: `Comparison operator changed from \`${a}\` to \`${b}\`${where}`, ...detail };
  if (BOOLEAN.test(a) && BOOLEAN.test(b)) return { kind: 'boolean-operator', message: `Boolean operator changed from \`${a}\` to \`${b}\`${where}`, ...detail };
  if (/^["'`]/.test(a) && /^["'`]/.test(b)) return { kind: 'string-literal', message: `String literal changed from ${clip(a)} to ${clip(b)}`, ...detail };
  if (/^[\p{L}_$@]/u.test(a) && /^[\p{L}_$@]/u.test(b)) {
    const access = ACCESS_CONTEXT.test(`${preceding} ${a} ${b}`) && (/(?:Depends|Security|UseGuards|Roles?|Authorize|PreAuthorize|before_action|middleware)\W*$/i.test(preceding) || /^\s*@/.test(was));
    return { kind: access ? 'authentication' : 'name', message: `${access ? 'Access-control dependency' : 'Name'} changed from \`${a}\` to \`${b}\`${where}`, ...detail };
  }
  return undefined;
}

const KIND_LABEL: Readonly<Record<EditKind, string>> = {
  'numeric-literal': 'Numeric literal', 'status-code': 'Status code', comparison: 'Comparison operator', 'boolean-operator': 'Boolean operator',
  'string-literal': 'String literal', name: 'Name', authentication: 'Access-control declaration', condition: 'Condition', return: 'Return expression',
  error: 'Error', declaration: 'Declaration', statement: 'Statement', unknown: 'Logic',
};

function statementKind(line: string): EditKind {
  const text = line.trim();
  if (/^(?:if|elif|elsif|else if|else|unless|while|case|when|switch|match|guard)\b/.test(text)) return 'condition';
  if (/^return\b/.test(text)) return 'return';
  if (/^(?:raise|throw|abort|panic)\b/.test(text)) return 'error';
  if (/^(?:@|\[|#\[|(?:async )?def |(?:export |public |private |protected |static |async )*function |func |fun |class )/.test(text)) return 'declaration';
  return 'statement';
}

function whole(change: 'added' | 'removed', line: string): LogicEdit {
  const kind = statementKind(line);
  const text = line.trim();
  return { kind, message: `${KIND_LABEL[kind]} ${change}: \`${clip(text)}\``, ...(change === 'added' ? { after: text } : { before: text }) };
}

function clip(text: string): string {
  const safe = text.replaceAll('`', "'");
  return safe.length <= 160 ? safe : `${safe.slice(0, 157)}…`;
}
