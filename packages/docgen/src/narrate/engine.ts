import { checkConsistency, checkStated } from '../infer/consistency.js';
import type { RunLogic } from '../logic/evidence.js';
import { normalisedSource } from '../logic/read.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAccess } from '../analysis/access.js';
import type { AgentBackend } from '../agents/types.js';
import { extractJsonObject } from '../infer/cards.js';
import { redactSecrets } from '../privacy/redact.js';
import { renderAnswersForPrompt } from '../questions/store.js';
import type { SurfaceAnswers } from '../questions/store.js';
import type { Logger } from '../util/logger.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import { buildEvidence } from './evidence.js';
import type { BuiltEvidence, EvidenceLimits, EvidenceRange } from './evidence.js';
import { inlineText, safeId } from './sanitize.js';
import { UNIT_LIMITS, unitBodySchema } from './types.js';
import type {
  DocUnit,
  EndpointFacts,
  GuideClaim,
  GuideUnknown,
  RemovedClaim,
  UnitBody,
  UnitFailure,
  UnitSource,
  UnitSpec,
  UnitVerification,
} from './types.js';

/** Bumped whenever a prompt changes, so stored units are regenerated. */
export const UNIT_PROMPT_VERSION = 'doc-unit.v4';
export const VERIFY_PROMPT_VERSION = 'doc-verify.v4';

/** After this many backend failures in a row, the rest of the run is not attempted. */
export const MAX_CONSECUTIVE_BACKEND_FAILURES = 3;

export interface GenerateOptions {
  readonly root: string;
  readonly specs: readonly UnitSpec[];
  readonly endpoints: EndpointFacts;
  /** The code's logic, to check statements against what they cite without a model. */
  readonly logic?: RunLogic;
  readonly answers: ReadonlyMap<string, SurfaceAnswers>;
  readonly backend: AgentBackend;
  readonly limits: EvidenceLimits;
  readonly timeoutMs: number;
  readonly model?: string;
  readonly redactSecrets: boolean;
  /** Run the second, adversarial pass over every claim. */
  readonly verify: boolean;
  readonly previous?: ReadonlyMap<string, DocUnit>;
  readonly force?: boolean;
  readonly logger: Logger;
}

export interface GenerateResult {
  readonly units: readonly DocUnit[];
  readonly failures: readonly UnitFailure[];
  readonly reused: readonly string[];
  /** Model calls actually made, including verification calls. */
  readonly calls: number;
}

export interface PreparedUnit {
  readonly spec: UnitSpec;
  readonly evidence: BuiltEvidence;
  readonly prompt: string;
  readonly inputHash: string;
  readonly redactions: number;
}

/**
 * What a stored unit depends on beyond its prompt.
 *
 * A guard removed in a file the unit was never shown changes what the fact
 * check would have let through, and a different model writes different prose.
 * Neither appears in the prompt, so both are folded into the cache key.
 */
export function cacheSalt(endpoints: EndpointFacts, model: string | undefined): string {
  const facts = endpoints
    .map((endpoint) => `${endpoint.method} ${endpoint.path} ${[...endpoint.middleware].sort(compareStrings).join(',')}${openAccess(endpoint) ?? ''}`)
    .sort(compareStrings)
    .join('\n');
  return createHash('sha256').update(`${model ?? ''}\u0000${facts}`).digest('hex').slice(0, 16);
}

/**
 * Build the exact prompt for a unit without calling anything.
 *
 * Separate from generation so a dry run can report what would be sent, and
 * what it would cost, from the same code that sends it.
 */
export async function prepareUnit(args: {
  root: string;
  spec: UnitSpec;
  answers: ReadonlyMap<string, SurfaceAnswers>;
  limits: EvidenceLimits;
  redactSecrets: boolean;
  verify: boolean;
  /** Extra inputs to the cache key; see `cacheSalt`. */
  salt?: string;
}): Promise<PreparedUnit> {
  const template = await loadPrompt(UNIT_PROMPT_VERSION);
  const evidence = await buildEvidence({
    root: args.root,
    requests: args.spec.evidence,
    limits: args.limits,
    redact: args.redactSecrets,
  });
  const recorded = args.answers.get(args.spec.id)?.answers ?? [];

  // Redaction is applied to each piece of repository text, not to the finished
  // prompt. The template and its block markers are ours; a redactor that took a
  // marker for a token would cut away the prompt's own structure.
  let promptRedactions = 0;
  const clean = (text: string): string => {
    if (!args.redactSecrets) return text;
    const result = redactSecrets(text);
    promptRedactions += result.count;
    return result.text;
  };

  const raw = fill(template, {
    TASK: clean(args.spec.task),
    SECTIONS: args.spec.sections
      .map((section) => `- \`${section.id}\` — ${clean(section.heading)}: ${section.about}`)
      .join('\n'),
    FACTS: asData(clean(args.spec.facts.trim() === '' ? '_None._' : args.spec.facts)),
    ANSWERS: asData(clean(renderAnswersForPrompt(recorded))),
    // Already redacted, file by file, when the excerpts were built.
    EVIDENCE: asData(evidence.text),
    // Marks where repository text begins and ends. Derived from that text, so
    // the prompt stays reproducible and the cache key with it, while nothing
    // written in the repository beforehand can know it.
    DELIM: createHash('sha256').update(`${args.spec.id} ${args.spec.facts} ${evidence.text}`).digest('hex').slice(0, 16),
  });
  const redacted = { text: raw, count: promptRedactions };

  const inputHash = createHash('sha256')
    .update(
      [
        UNIT_PROMPT_VERSION,
        args.verify ? VERIFY_PROMPT_VERSION : 'unverified',
        // Things that change the result without changing the prompt: the facts
        // the fact check compares against, and which model is asked.
        args.salt ?? '',
        redacted.text,
      ].join('\u0000'),
    )
    .digest('hex')
    .slice(0, 32);

  return {
    spec: args.spec,
    evidence,
    prompt: redacted.text,
    inputHash,
    redactions: evidence.redactions + redacted.count,
  };
}

/**
 * Generate every unit, one at a time.
 *
 * Each unit passes through four gates, in order of how cheaply they can say no:
 * the response must parse; every claim must cite lines it was shown; claims
 * must not disagree with extracted facts; and a second model pass must judge
 * each survivor supported by its cited lines. A claim that fails any gate is
 * removed and recorded, never repaired.
 */
export async function generateUnits(options: GenerateOptions): Promise<GenerateResult> {
  const units: DocUnit[] = [];
  const failures: UnitFailure[] = [];
  const reused: string[] = [];
  let calls = 0;

  // A backend that fails repeatedly is down, out of quota, or misconfigured.
  // Asking it another fifty times helps nobody and, on a metered backend that
  // bills failed requests, costs money.
  let backendFailures = 0;
  let lastBackendFailure = '';

  for (const [index, spec] of options.specs.entries()) {
    if (backendFailures >= MAX_CONSECUTIVE_BACKEND_FAILURES) {
      failures.push({
        id: spec.id,
        title: spec.title,
        kind: 'backend',
        reason: `Not attempted: the backend failed ${backendFailures} times in a row. Last failure: ${lastBackendFailure}`,
      });
      continue;
    }
    const prepared = await prepareUnit({
      root: options.root,
      spec,
      answers: options.answers,
      limits: options.limits,
      redactSecrets: options.redactSecrets,
      verify: options.verify,
      salt: cacheSalt(options.endpoints, options.model),
    });

    const previous = options.previous?.get(spec.id);
    if (
      options.force !== true &&
      previous !== undefined &&
      previous.inputHash === prepared.inputHash &&
      previous.promptVersion === UNIT_PROMPT_VERSION
    ) {
      // Headings, facts and order come from the plan, so a reused unit still
      // reflects a retitled section without paying for the prose again.
      units.push(reframe(previous, spec));
      reused.push(spec.id);
      continue;
    }

    options.logger.info(`  [${index + 1}/${options.specs.length}] ${spec.title}`);
    options.logger.info(
      `    disclosure: ${prepared.evidence.includedFiles.length} file(s), ${Buffer.byteLength(prepared.prompt)} bytes, ` +
        `provider=${options.backend.id}, model=${options.model ?? 'backend-default'}, redactions=${prepared.redactions}`,
    );
    options.logger.info(`    files: ${prepared.evidence.includedFiles.join(', ') || '(none)'}`);

    if (prepared.evidence.includedFiles.length === 0) {
      failures.push({ id: spec.id, title: spec.title, reason: 'No source could be read for this unit.', kind: 'content' });
      continue;
    }

    calls += 1;
    const outcome = await options.backend.run({
      prompt: prepared.prompt,
      cwd: options.root,
      timeoutMs: options.timeoutMs,
      ...(options.model === undefined ? {} : { model: options.model }),
    });
    if (!outcome.ok) {
      failures.push({ id: spec.id, title: spec.title, reason: outcome.reason, kind: 'backend' });
      backendFailures += 1;
      lastBackendFailure = outcome.reason;
      continue;
    }
    backendFailures = 0;

    const parsed = parseUnitBody(outcome.text);
    if (!parsed.ok) {
      failures.push({ id: spec.id, title: spec.title, reason: parsed.reason, kind: 'content' });
      continue;
    }

    const removed: RemovedClaim[] = [];
    const questions: GuideUnknown[] = [...parsed.body.unknowns];
    const bySection = new Map<string, GuideClaim[]>();
    const known = new Set(spec.sections.map((section) => section.id));

    for (const section of parsed.body.sections) {
      if (!known.has(section.id)) {
        for (const claim of section.claims) {
          removed.push({
            sectionId: section.id,
            text: claim.text,
            stage: 'citation',
            reason: `It was filed under '${section.id}', which is not a section of this unit.`,
          });
        }
        continue;
      }

      const cited: GuideClaim[] = [];
      for (const claim of section.claims) {
        const issue = citationIssue(claim, prepared.evidence.ranges);
        if (issue === undefined) cited.push(normaliseClaim(claim));
        else removed.push({ sectionId: section.id, text: claim.text, stage: 'citation', reason: issue });
      }

      const agreeing: GuideClaim[] = [];
      for (const claim of cited) {
        const checked = options.logic === undefined ? undefined : await checkConsistency({ logic: options.logic, claim, facts: spec.facts });
        if (checked === undefined || checked.verdict === 'consistent') agreeing.push(claim);
        else removed.push({ sectionId: section.id, text: claim.text, stage: 'fact-check', reason: checked.reason });
      }
      const kept: GuideClaim[] = [];
      for (const claim of agreeing) {
        const checked = await checkStated(options.logic, claim, options.endpoints, subjectOf(spec, section.id));
        removed.push(...checked.removed.map((item) => ({ sectionId: section.id, ...item })));
        questions.push(...checked.questions);
        kept.push(...checked.kept);
      }
      if (kept.length > 0) bySection.set(section.id, [...(bySection.get(section.id) ?? []), ...kept]);
    }

    let status: UnitVerification['status'] = 'skipped';
    if (options.verify && bySection.size > 0) {
      calls += 1;
      const verdict = await verifyClaims({
        spec,
        bySection,
        evidenceText: prepared.evidence.text,
        backend: options.backend,
        root: options.root,
        timeoutMs: options.timeoutMs,
        redactSecrets: options.redactSecrets,
        ...(options.model === undefined ? {} : { model: options.model }),
      });
      if (verdict.ok) {
        status = 'checked';
        removed.push(...verdict.removed);
        for (const [sectionId, kept] of verdict.kept) {
          if (kept.length === 0) bySection.delete(sectionId);
          else bySection.set(sectionId, [...kept]);
        }
      } else {
        // Fail closed. Verification was asked for and did not happen, so these
        // statements have not passed the check the page would say they passed.
        // Publishing them anyway is how a rejected statement reached a page.
        failures.push({
          id: spec.id,
          title: spec.title,
          kind: 'backend',
          reason: `The statements were written but could not be verified, so none were published: ${verdict.reason}`,
        });
        backendFailures += 1;
        lastBackendFailure = verdict.reason;
        continue;
      }
    } else if (options.verify) {
      status = 'checked';
    }

    const unknowns = dedupeUnknowns(questions).slice(0, UNIT_LIMITS.unknowns);
    if (bySection.size === 0 && unknowns.length === 0) {
      failures.push({
        id: spec.id,
        title: spec.title,
        kind: 'content',
        reason:
          removed.length === 0
            ? 'The model established nothing for this unit from the supplied source.'
            : `All ${removed.length} statement(s) were removed by the citation, fact and verification checks.`,
      });
      continue;
    }

    units.push({
      id: spec.id,
      slug: spec.slug,
      page: spec.page,
      title: spec.title,
      order: spec.order,
      sections: spec.sections
        .filter((section) => bySection.has(section.id))
        .map((section) => ({ ...section, claims: bySection.get(section.id) ?? [] })),
      unknowns,
      producedBy: options.backend.id,
      promptVersion: UNIT_PROMPT_VERSION,
      inputHash: prepared.inputHash,
      verification: { status, removed },
      sources: await hashSources(options.root, prepared.evidence.includedFiles),
    });
  }

  return {
    units: units.sort(compareUnits),
    failures: failures.sort((a, b) => compareStrings(a.id, b.id)),
    reused,
    calls,
  };
}

export function compareUnits(a: Pick<DocUnit, 'page' | 'order' | 'id'>, b: Pick<DocUnit, 'page' | 'order' | 'id'>): number {
  return compareStrings(a.page, b.page) || a.order - b.order || compareStrings(a.id, b.id);
}

/** Content hash of a source file, with line endings normalised so a checkout setting cannot change it. */
export async function hashSource(root: string, file: string): Promise<string | undefined> {
  const text = await readSource(root, file);
  return text === undefined ? undefined : shortHash(text);
}

async function readSource(root: string, file: string): Promise<string | undefined> {
  try {
    const contents = await fs.readFile(path.join(root, file), 'utf8');
    // A byte-order mark is an editor setting too, not a change to the code.
    return (contents.charCodeAt(0) === 0xfeff ? contents.slice(1) : contents).replace(/\r\n/g, '\n');
  } catch {
    return undefined;
  }
}

const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

async function hashLogic(file: string, text: string): Promise<string | undefined> {
  const normalised = await normalisedSource(file, text);
  return normalised === undefined ? undefined : shortHash(normalised);
}

async function hashSources(root: string, files: readonly string[]): Promise<readonly UnitSource[]> {
  const sources: UnitSource[] = [];
  for (const file of [...files].sort(compareStrings)) {
    const text = await readSource(root, file);
    if (text === undefined) continue;
    const logic = await hashLogic(file, text);
    sources.push({ file, hash: shortHash(text), ...(logic === undefined ? {} : { logic }) });
  }
  return sources;
}

/** The files a unit was written from that have since changed or gone. */
export async function changedSources(root: string, unit: Pick<DocUnit, 'sources'>): Promise<readonly string[]> {
  const changed: string[] = [];
  for (const source of unit.sources) {
    const text = await readSource(root, source.file);
    if (text !== undefined && shortHash(text) === source.hash) continue;
    // Reformatted, or only its comments changed: it still says the same.
    if (text !== undefined && source.logic !== undefined && await hashLogic(source.file, text) === source.logic) continue;
    changed.push(source.file);
  }
  return changed;
}

/**
 * The endpoint a section is about, read from its planner-written heading.
 *
 * Inside the section for `DELETE /users/:id`, "this endpoint requires
 * authentication" names no endpoint, so the fact check needs to be told which
 * one is meant. Headings are fixed by the plan, never by the model.
 */
function subjectOf(spec: UnitSpec, sectionId: string): { method: string; path: string } | undefined {
  const heading = spec.sections.find((section) => section.id === sectionId)?.heading ?? '';
  // The heading is a code span whose fence may be longer than one backtick,
  // padded with a space, when the path itself contains a backtick.
  const match = /^(`+) ?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|SEARCH|ALL) (\/\S*?) ?\1(?!`)/.exec(heading);
  return match === null ? undefined : { method: match[2] as string, path: match[3] as string };
}

/**
 * Remove statements whose citations no longer point at anything.
 *
 * A link to a deleted file, or to a line past the end of one, cannot be
 * followed, and a statement a reader cannot check is the thing this lane does
 * not publish. Run when the guide is rendered, with no model.
 */
export async function withLiveCitations(root: string, unit: DocUnit): Promise<DocUnit> {
  const lineCounts = new Map<string, number | undefined>();
  const lineCount = async (file: string): Promise<number | undefined> => {
    if (lineCounts.has(file)) return lineCounts.get(file);
    let count: number | undefined;
    try {
      const target = path.resolve(root, file);
      const relation = path.relative(path.resolve(root), target);
      if (!relation.startsWith('..') && !path.isAbsolute(relation)) {
        count = countLines(await fs.readFile(target, 'utf8'));
      }
    } catch {
      count = undefined;
    }
    lineCounts.set(file, count);
    return count;
  };

  const sections: DocUnit['sections'][number][] = [];
  for (const section of unit.sections) {
    const claims: GuideClaim[] = [];
    for (const claim of section.claims) {
      let live = claim.evidence.length > 0;
      for (const evidence of claim.evidence) {
        const count = await lineCount(evidence.file);
        if (count === undefined || evidence.line === undefined || evidence.line > count) live = false;
      }
      if (live) claims.push(claim);
    }
    if (claims.length > 0) sections.push({ ...section, claims });
  }
  return { ...unit, sections };
}

/** Apply the current plan's headings, facts and order to a stored unit. */
export function reframe(unit: DocUnit, spec: UnitSpec): DocUnit {
  const specs = new Map(spec.sections.map((section) => [section.id, section]));
  return {
    ...unit,
    slug: spec.slug,
    page: spec.page,
    title: spec.title,
    order: spec.order,
    sections: unit.sections
      // Same id is not enough: the statements were written for a particular
      // subject, named by the heading. If the plan now gives that id to a
      // different heading, they describe something else and are dropped
      // rather than printed under the new subject's verified fact line.
      .filter((section) => specs.get(section.id)?.heading === section.heading)
      .map((section) => ({ ...(specs.get(section.id) ?? section), claims: section.claims })),
  };
}

/**
 * The JSON object in a reply that has the given key.
 *
 * A reply may open with prose, and prose may contain braces: "I checked
 * DELETE /users/{id}." Taking the first brace would parse `{id}`, fail, and
 * discard a perfectly good answer after it.
 */
export function extractJsonWithKey(text: string, key: string): unknown {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    const candidate = extractJsonObject(text.slice(start));
    if (candidate === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && key in parsed) return parsed;
    } catch {
      // Not JSON from this brace; try the next one.
    }
  }
  return undefined;
}

type ParseOutcome = { readonly ok: true; readonly body: UnitBody } | { readonly ok: false; readonly reason: string };

/** Locate, trim and validate the JSON object in a model response. */
export function parseUnitBody(text: string): ParseOutcome {
  const raw = extractJsonWithKey(text, 'sections') ?? extractJsonWithKey(text, 'unknowns');
  if (raw === undefined) return { ok: false, reason: 'The model returned no JSON object with the expected fields.' };

  const result = unitBodySchema.safeParse(trimOverlong(raw));
  if (!result.success) {
    return {
      ok: false,
      reason: `The model's JSON did not match the required shape: ${result.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(root)'} — ${issue.message}`)
        .join('; ')}`,
    };
  }
  return { ok: true, body: sanitiseBody(result.data) };
}

/**
 * Reduce everything the model wrote to single lines of plain prose.
 *
 * Done once here, before anything is checked or stored, so the checks and the
 * page see the same text. See sanitize.ts for why a line break is dangerous.
 */
function sanitiseBody(body: UnitBody): UnitBody {
  const seen = new Set<string>();
  return {
    sections: body.sections.map((section) => ({
      id: section.id,
      claims: section.claims
        .map((claim) => ({ text: inlineText(withoutVerdictShape(claim.text)), evidence: claim.evidence }))
        .filter((claim) => claim.text.length > 0),
    })),
    unknowns: body.unknowns
      .map((unknown) => ({
        id: safeId(unknown.id),
        question: inlineText(unknown.question, 500),
        why: inlineText(unknown.why, 500),
        options: unknown.options.map((option) => inlineText(option, 200)).filter((option) => option.length > 0),
      }))
      .filter((unknown) => {
        if (unknown.question.length === 0 || seen.has(unknown.id)) return false;
        seen.add(unknown.id);
        return true;
      }),
  };
}

/**
 * Keep the first N entries of a list the model over-filled.
 *
 * Every kept entry is still validated in full, so this admits nothing the
 * schema would refuse; it only stops one long list discarding a whole unit.
 */
function trimOverlong(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const body: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (Array.isArray(body['unknowns'])) body['unknowns'] = body['unknowns'].slice(0, UNIT_LIMITS.unknowns);
  if (Array.isArray(body['sections'])) {
    body['sections'] = body['sections'].slice(0, UNIT_LIMITS.sections).map((section: unknown) => {
      if (section === null || typeof section !== 'object' || Array.isArray(section)) return section;
      const copy: Record<string, unknown> = { ...(section as Record<string, unknown>) };
      if (Array.isArray(copy['claims'])) copy['claims'] = copy['claims'].slice(0, UNIT_LIMITS.claimsPerSection);
      return copy;
    });
  }
  return body;
}

/** Why a claim's citations are unacceptable, or undefined when all are valid. */
export function citationIssue(claim: GuideClaim, ranges: readonly EvidenceRange[]): string | undefined {
  for (const evidence of claim.evidence) {
    const file = normalisePath(evidence.file);
    if (file === undefined) return `It cites an invalid or non-relative path: '${evidence.file}'.`;
    const fileRanges = ranges.filter((range) => range.file === file);
    if (fileRanges.length === 0) return `It cites '${evidence.file}', which was not in the supplied source.`;
    if (evidence.line === undefined) return `It cites '${evidence.file}' without a line number.`;
    const line = evidence.line;
    if (!fileRanges.some((range) => line >= range.startLine && line <= range.endLine)) {
      return `It cites '${evidence.file}:${line}', a line that was not in the supplied source.`;
    }
  }
  return undefined;
}

function normaliseClaim(claim: GuideClaim): GuideClaim {
  return {
    text: claim.text.trim(),
    evidence: claim.evidence.map((item) => ({
      file: normalisePath(item.file) ?? item.file,
      ...(item.line === undefined ? {} : { line: item.line }),
    })),
  };
}

function normalisePath(value: string): string | undefined {
  const normalised = path.posix.normalize(toPosix(value).replace(/^\.\//, ''));
  if (path.posix.isAbsolute(normalised) || normalised === '..' || normalised.startsWith('../')) return undefined;
  return normalised;
}

function dedupeUnknowns(unknowns: readonly GuideUnknown[]): readonly GuideUnknown[] {
  const seen = new Set<string>();
  return unknowns.filter((unknown) => {
    if (seen.has(unknown.id)) return false;
    seen.add(unknown.id);
    return true;
  });
}

type Verdict =
  | {
      readonly ok: true;
      readonly kept: ReadonlyMap<string, readonly GuideClaim[]>;
      readonly removed: readonly RemovedClaim[];
    }
  | { readonly ok: false; readonly reason: string };

/**
 * The second pass: a fresh model call that only judges.
 *
 * It sees the claims and the same excerpts, and returns a verdict per claim.
 * Anything not explicitly `supported` is removed — including a claim the
 * checker simply forgot to rule on, because an unjudged claim has not passed.
 */
async function verifyClaims(args: {
  spec: UnitSpec;
  bySection: ReadonlyMap<string, readonly GuideClaim[]>;
  evidenceText: string;
  backend: AgentBackend;
  root: string;
  timeoutMs: number;
  model?: string;
  redactSecrets: boolean;
}): Promise<Verdict> {
  const numbered: { n: number; sectionId: string; claim: GuideClaim }[] = [];
  for (const [sectionId, claims] of args.bySection) {
    for (const claim of claims) numbered.push({ n: numbered.length + 1, sectionId, claim });
  }
  const outcome = await verifyStatements({
    facts: args.spec.facts,
    statements: numbered.map((item) => item.claim),
    evidenceText: args.evidenceText,
    backend: args.backend,
    root: args.root,
    timeoutMs: args.timeoutMs,
    ...(args.model === undefined ? {} : { model: args.model }),
    redactSecrets: args.redactSecrets,
  });
  if (!outcome.ok) return outcome;
  const verdicts = outcome.verdicts;

  const kept = new Map<string, GuideClaim[]>();
  const removed: RemovedClaim[] = [];
  for (const sectionId of args.bySection.keys()) kept.set(sectionId, []);

  for (const item of numbered) {
    const verdict = verdicts.get(item.n);
    if (verdict?.verdict === 'supported') {
      kept.get(item.sectionId)?.push(item.claim);
      continue;
    }
    removed.push({
      sectionId: item.sectionId,
      text: item.claim.text,
      stage: 'verification',
      reason:
        verdict === undefined
          ? 'The checker gave no verdict for it, so it was not confirmed.'
          : `Judged ${verdict.verdict}: ${verdict.reason}`,
    });
  }
  return { ok: true, kept, removed };
}

/**
 * The second-pass checker for any list of cited statements: the guide's units
 * and `bootstrap`'s feature cards alike. Statement n (1-based) gets the verdict
 * keyed n; a statement with no verdict has not been confirmed.
 */
export async function verifyStatements(args: {
  facts: string;
  statements: readonly { readonly text: string; readonly evidence: readonly { readonly file: string; readonly line?: number | undefined }[] }[];
  evidenceText: string;
  backend: AgentBackend;
  root: string;
  timeoutMs: number;
  model?: string;
  redactSecrets: boolean;
}): Promise<
  | { readonly ok: true; readonly verdicts: ReadonlyMap<number, { verdict: string; reason: string }> }
  | { readonly ok: false; readonly reason: string }
> {
  const numbered = args.statements.map((claim, index) => ({ n: index + 1, claim }));

  // Chosen now, so nothing written earlier can contain it: not the repository,
  // not the statements. Only a reply carrying it is the checker's own answer.
  const nonce = randomUUID();
  // The pieces are redacted, never the assembled prompt: a redactor that took
  // the run code for a token would leave the checker unable to return it.
  const clean = (text: string): string => (args.redactSecrets ? redactSecrets(text).text : text);
  const template = await loadPrompt(VERIFY_PROMPT_VERSION);
  const raw = fill(template, {
    NONCE: nonce,
    FACTS: asData(clean(args.facts.trim() === '' ? '_None._' : args.facts)),
    CLAIMS: numbered
      .map(
        (item) =>
          `${item.n}. ${asData(clean(item.claim.text))}\n   cites: ${item.claim.evidence
            .map((evidence) => `${evidence.file}:${evidence.line ?? '?'}`)
            .join(', ')}`,
      )
      .join('\n'),
    EVIDENCE: asData(args.evidenceText),
  });
  const prompt = raw;

  const outcome = await args.backend.run({
    prompt,
    cwd: args.root,
    timeoutMs: args.timeoutMs,
    ...(args.model === undefined ? {} : { model: args.model }),
  });
  if (!outcome.ok) return { ok: false, reason: outcome.reason };

  const verdicts = parseVerdicts(outcome.text, nonce);
  if (verdicts === undefined) return { ok: false, reason: 'The checker returned no readable verdicts.' };
  return { ok: true, verdicts };
}

/**
 * The checker's verdicts, or undefined when the reply cannot be trusted.
 *
 * A reply is read only from JSON objects that carry this call's nonce. The
 * statements being judged are quoted in the prompt and may be quoted back, and
 * a statement can be written to look like a verdict object; without the nonce,
 * "the first object with a `verdicts` key" could be one the writer supplied.
 * If the reply holds more than one object with the nonce and they disagree on
 * any statement, it is ambiguous, and an ambiguous reply is not a verdict.
 */
export function parseVerdicts(
  text: string,
  nonce: string,
): ReadonlyMap<number, { verdict: string; reason: string }> | undefined {
  const replies = topLevelJsonObjects(text).filter(
    (candidate) => candidate['nonce'] === nonce && Array.isArray(candidate['verdicts']),
  );
  if (replies.length === 0) return undefined;

  const merged = new Map<number, { verdict: string; reason: string }>();
  for (const reply of replies) {
    const own = new Map<number, { verdict: string; reason: string }>();
    for (const entry of reply['verdicts'] as readonly unknown[]) {
      if (entry === null || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const n = record['n'];
      const verdict = record['verdict'];
      if (typeof n !== 'number' || !Number.isInteger(n) || typeof verdict !== 'string') continue;
      if (verdict !== 'supported' && verdict !== 'unsupported' && verdict !== 'contradicted') continue;
      // Two verdicts for one statement inside one reply: the stricter stands.
      const previous = own.get(n);
      if (previous === undefined || (previous.verdict === 'supported' && verdict !== 'supported')) {
        own.set(n, { verdict, reason: typeof record['reason'] === 'string' ? inlineText(record['reason'], 400) : '' });
      }
    }
    for (const [n, verdict] of own) {
      const existing = merged.get(n);
      if (existing !== undefined && existing.verdict !== verdict.verdict) return undefined;
      merged.set(n, verdict);
    }
  }
  return merged;
}

/** Every JSON object that starts at the top level of a reply, in order. */
function topLevelJsonObjects(text: string): readonly Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf('{', from);
    if (start === -1) break;
    const candidate = extractJsonObject(text.slice(start));
    let parsed: unknown;
    if (candidate !== undefined) {
      try {
        parsed = JSON.parse(candidate);
      } catch {
        parsed = undefined;
      }
    }
    if (candidate !== undefined && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      found.push(parsed as Record<string, unknown>);
      // Skip past it: objects nested inside are not replies of their own.
      from = start + candidate.length;
    } else {
      from = start + 1;
    }
  }
  return found;
}

/**
 * Repository or model text, made unable to end the block it is quoted in.
 *
 * Prompts wrap untrusted material between `<<<BEGIN x>>>` and `<<<END x>>>`
 * lines. Text containing such a line could close the block early and continue
 * as if it were instructions, so the marker shape is broken wherever it occurs.
 */
function asData(text: string): string {
  return text.replace(/<<<\s*(BEGIN|END)\b/gi, '<< <$1');
}

/**
 * Remove what would make a statement look like a checker's reply.
 *
 * Statements are prose. One that carries `{"verdicts": [...]}` is either an
 * accident or an attempt to answer the question it is about to be asked.
 */
function withoutVerdictShape(text: string): string {
  return text.replace(/["'`]\s*(verdicts?|nonce)\s*["'`]\s*:/gi, '$1 -');
}

function countLines(contents: string): number {
  if (contents === '') return 0;
  const lines = contents.split('\n').length;
  // A final newline ends the last line; it does not start another.
  return contents.endsWith('\n') ? lines - 1 : lines;
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  // Function replacement: `$&` and friends in source code must stay literal.
  return template.replace(/\{\{([A-Z]+)\}\}/g, (match, key: string) => values[key] ?? match);
}

const promptCache = new Map<string, string>();

async function loadPrompt(version: string): Promise<string> {
  const cached = promptCache.get(version);
  if (cached !== undefined) return cached;

  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.resolve(here, '..', '..', 'prompts', `${version}.md`),
    path.resolve(here, '..', '..', '..', 'prompts', `${version}.md`),
  ]) {
    try {
      const contents = await fs.readFile(candidate, 'utf8');
      promptCache.set(version, contents);
      return contents;
    } catch {
      // Try the next location.
    }
  }
  throw new Error(`Could not locate prompt pack ${version}.md`);
}
