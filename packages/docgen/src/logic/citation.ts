import path from 'node:path';
import { readRepoText } from '../util/repo-files.js';
import { dependenciesOf, digest, logicLines, regionAt, unitAt, unitHash } from './evidence.js';
import { unitKey } from './project.js';
import type { LogicProject, UnitKey } from './project.js';
import type { LogicStatement, LogicUnit } from './read.js';

/**
 * What a `file:line` citation stands on: the statement on that line, what is
 * nested under it, the conditions around it, and the local values it reads.
 *
 * Recorded as digests, so a later run can tell "the cited code is the same but
 * moved" from "the cited code says something else now".
 */
export interface Citation {
  /** The function, class or constant the line is in; `file#` when the file's logic is not read. */
  readonly unit: UnitKey;
  /** Digest of the cited statement in its context. */
  readonly region: string;
}

const BRANCH = /^(?:else|elif|elsif|except|catch|finally|case|default|rescue|ensure|when)\b/;
const OPENS_CHAIN = /^(?:if|try|switch|match|unless|for|while|begin|select)\b/;

/** Indices of the statements a cited line depends on, inside its unit. */
export function regionIndices(unit: LogicUnit, line: number): readonly number[] {
  const at = regionAt(unit, line);
  if (at === undefined) return [];
  const { statements } = unit;
  const included = new Set<number>();
  for (let index = at.start; index < at.end; index += 1) included.add(index);

  // Enclosing conditions. An `else` also depends on the conditions before it.
  let depth = (statements[at.start] as LogicStatement).depth;
  for (let index = at.start; index > 0;) {
    const statement = statements[index] as LogicStatement;
    if (BRANCH.test(statement.text)) {
      for (let before = index - 1; before > 0; before -= 1) {
        const earlier = statements[before] as LogicStatement;
        if (earlier.depth > statement.depth) continue;
        if (earlier.depth < statement.depth) break;
        included.add(before);
        if (OPENS_CHAIN.test(earlier.text)) break;
      }
    }
    let parent = index - 1;
    while (parent > 0 && (statements[parent] as LogicStatement).depth >= depth) parent -= 1;
    if (parent <= 0) break;
    depth = (statements[parent] as LogicStatement).depth;
    // A line on a class or function header is the header alone.
    included.add(parent);
    index = parent;
  }

  // Locals read: `if days > window` depends on `window = 60 if premium else 30`.
  const wanted = new Set<string>();
  const want = (index: number): void => { for (const chain of (statements[index] as LogicStatement).refs) wanted.add(chain[0] as string); };
  for (const index of included) want(index);
  for (let changed = true; changed;) {
    changed = false;
    for (let index = 1; index < at.start; index += 1) {
      const statement = statements[index] as LogicStatement;
      if (included.has(index) || !statement.assigns.some((name) => wanted.has(name))) continue;
      included.add(index);
      want(index);
      changed = true;
    }
  }
  return [...included].sort((a, b) => a - b);
}

function textAt(unit: LogicUnit, indices: readonly number[]): string {
  const chosen = indices.map((index) => unit.statements[index] as LogicStatement);
  const base = Math.min(...chosen.map((statement) => statement.depth));
  return logicLines(chosen.map((statement) => ({ depth: statement.depth - base, text: statement.text }))).join('\n');
}

export interface ReadCitation extends Citation {
  /** Digest of the whole unit. */
  readonly unitHash: string;
  /** Normalised text of the region, for checks on what a claim says. */
  readonly text: string;
  /** Other units the cited statement itself uses. */
  readonly uses: readonly UnitKey[];
}

/** Resolve a citation against the current code, or undefined when it points at nothing. */
export async function readCitation(project: LogicProject, evidence: { readonly file: string; readonly line?: number | undefined }): Promise<ReadCitation | undefined> {
  const file = await project.file(evidence.file);
  const unit = file === undefined || evidence.line === undefined ? undefined : unitAt(file, evidence.line);
  if (file !== undefined && unit !== undefined && evidence.line !== undefined) {
    const indices = regionIndices(unit, evidence.line);
    if (indices.length > 0) {
      const text = textAt(unit, indices);
      const uses = await dependenciesOf(project, file, unit, indices.map((index) => unit.statements[index] as LogicStatement), unit.statements.map((statement) => statement.text));
      return {
        unit: unitKey(file.file, unit.name),
        unitHash: unitHash(unit.statements),
        region: digest(text),
        text,
        uses: uses.map((use) => unitKey(use.file, use.unit.name)),
      };
    }
  }
  // Templates, schemas, SQL, YAML, or a line between definitions: the line's
  // own text, with the whole file as its surroundings.
  const lines = await readLines(project.root, evidence.file);
  if (lines === undefined) return undefined;
  const line = evidence.line === undefined ? undefined : lines[evidence.line - 1];
  if (evidence.line !== undefined && line === undefined) return undefined;
  const text = squash(line ?? lines.join('\n'));
  return { unit: unitKey(evidence.file, ''), unitHash: digest(lines.map(squash).filter((item) => item !== '').join('\n')), region: digest(text), text, uses: [] };
}

/** Whether a unit still contains a region, and on which line it now starts. */
export async function findRegion(project: LogicProject, citation: Citation, hint: number | undefined): Promise<number | undefined> {
  const at = citation.unit.indexOf('#');
  const file = citation.unit.slice(0, at);
  const name = citation.unit.slice(at + 1);
  if (name === '') {
    const lines = await readLines(project.root, file);
    if (lines === undefined) return undefined;
    if (hint !== undefined && lines[hint - 1] !== undefined && digest(squash(lines[hint - 1] as string)) === citation.region) return hint;
    const found = lines.findIndex((line) => digest(squash(line)) === citation.region);
    return found === -1 ? undefined : found + 1;
  }
  const unit = (await project.unit(citation.unit))?.unit;
  if (unit === undefined) return undefined;
  const matches: number[] = [];
  for (const statement of unit.statements) {
    if (digest(textAt(unit, regionIndices(unit, statement.startLine))) === citation.region) matches.push(statement.startLine);
  }
  if (matches.length === 0) {
    // A line inside a statement that starts earlier (a wrapped call).
    for (let line = unit.startLine; line <= unit.endLine; line += 1) {
      const indices = regionIndices(unit, line);
      if (indices.length > 0 && digest(textAt(unit, indices)) === citation.region) return line;
    }
    return undefined;
  }
  return hint !== undefined && matches.includes(hint) ? hint : matches[0];
}

/** Digest of a unit as it is now, or undefined when it is gone. */
export async function currentHash(project: LogicProject, key: UnitKey): Promise<string | undefined> {
  const at = key.indexOf('#');
  if (at === key.length - 1) {
    const lines = await readLines(project.root, key.slice(0, at));
    return lines === undefined ? undefined : digest(lines.map(squash).filter((item) => item !== '').join('\n'));
  }
  const found = await project.unit(key);
  return found === undefined ? undefined : unitHash(found.unit.statements);
}

const squash = (line: string): string => line.replace(/\s+/g, ' ').trim();

async function readLines(root: string, file: string): Promise<readonly string[] | undefined> {
  const target = path.resolve(root, file);
  const relation = path.relative(path.resolve(root), target);
  if (relation.startsWith('..') || path.isAbsolute(relation)) return undefined;
  try { return (await readRepoText(target)).replace(/^\uFEFF/, '').split(/\r?\n/); } catch { return undefined; }
}
