import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentBackend } from '../agents/types.js';
import type { Surface } from '../surface/types.js';
import type { EvidenceGraph } from '../graph/types.js';
import type { Logger } from '../util/logger.js';
import { compareStrings } from '../util/sort.js';
import { buildSurfaceContext } from './context.js';
import type { ContextLimits } from './context.js';
import type { ExtractionBundleLike } from './facts.js';
import { featureCardSchema } from './types.js';
import { checkConsistency, checkStated, consistencyFacts } from './consistency.js';
import type { EndpointFacts, GuideClaim } from '../narrate/types.js';
import { answersDigest, cardFreshness, claimsOf, codeUsedBy, recordCardEvidence, relocateCitations } from './freshness.js';
import type { RunLogic } from '../logic/evidence.js';
import type { CardFailure, Claim, FeatureCard, InferenceResult, RejectedClaim, Unknown } from './types.js';
import { renderAnswersForPrompt } from '../questions/store.js';
import type { Answer, SurfaceAnswers } from '../questions/store.js';
import { redactSecrets } from '../privacy/redact.js';
import type { EvidenceExcerpt } from './context.js';
import type { FeatureCardBody } from './types.js';
import { toPosix } from '../util/paths.js';
import { VERIFY_PROMPT_VERSION, verifyStatements } from '../narrate/engine.js';

/** Bumped whenever the prompt changes, so old cards are regenerated. */
export const PROMPT_VERSION = 'feature-card.v4';

export interface InferOptions {
  readonly root: string;
  readonly surfaces: readonly Surface[];
  readonly bundle: ExtractionBundleLike;
  readonly graph?: EvidenceGraph;
  readonly answers: ReadonlyMap<string, SurfaceAnswers>;
  readonly backend: AgentBackend;
  readonly limits: ContextLimits;
  readonly timeoutMs: number;
  readonly model?: string;
  /** Cards from a previous run, keyed by surface id, for cache reuse. */
  readonly previous?: ReadonlyMap<string, FeatureCard>;
  /** Re-run every surface even when its inputs are unchanged. */
  readonly force?: boolean;
  readonly logger: Logger;
  /** Stop after this many surfaces. Used by `--limit` to bound a first run. */
  readonly maxSurfaces?: number;
  readonly redactSecrets?: boolean;
  /**
   * Re-check every statement with a second model call, as `document` does.
   * On by default; `bootstrap --no-verify` turns it off.
   */
  readonly verify?: boolean;
  /**
   * The code's logic and each surface's endpoints and jobs. With it, the code
   * behind every statement is recorded on the card, and only surfaces whose
   * code changed are written again. Without it, cards are reused by input hash.
   */
  readonly evidence?: { readonly logic: RunLogic; readonly entries: ReadonlyMap<string, readonly string[]>; readonly endpoints?: EndpointFacts };
}

/**
 * Generate a feature card per surface.
 *
 * Surfaces run one at a time. The backends are interactive coding CLIs that
 * each spawn a process and hold a model session; running many at once is a
 * reliable way to hit rate limits and to make a large repo unusable while it
 * runs.
 */
export async function inferCards(options: InferOptions): Promise<InferenceResult> {
  const cards: FeatureCard[] = [];
  const failures: CardFailure[] = [];
  const reused: string[] = [];

  const targets = targetsOf(options);
  for (const [index, surface] of targets.entries()) {
    const prepared = await prepareSurface(surface, options);
    if ('kept' in prepared) {
      cards.push(prepared.kept);
      reused.push(surface.id);
      continue;
    }
    const { surfaceAnswers, context, inputHash, prompt, redactions } = prepared;

    options.logger.info(
      `  [${index + 1}/${targets.length}] ${surface.title} ${
        context.omittedFiles.length > 0 ? `(${context.omittedFiles.length} files omitted)` : ''
      }`,
    );

    options.logger.info(
      `    disclosure: ${context.includedFiles.length} file(s), ${Buffer.byteLength(prompt)} bytes, ` +
        `provider=${options.backend.id}, model=${options.model ?? 'backend-default'}, ` +
        `graph=${context.graphNodeCount} nodes/${context.graphEdgeCount} edges, ` +
        `redactions=${redactions}`,
    );
    options.logger.info(`    files: ${context.includedFiles.join(', ') || '(none)'}`);

    const outcome = await options.backend.run({
      prompt,
      cwd: options.root,
      timeoutMs: options.timeoutMs,
      ...(options.model === undefined ? {} : { model: options.model }),
    });

    if (!outcome.ok) {
      failures.push({ surfaceId: surface.id, slug: surface.slug, title: surface.title, reason: outcome.reason });
      continue;
    }

    const parsed = parseCardBody(outcome.text);
    if (!parsed.ok) {
      // Unparseable output is a non-answer. Salvaging prose out of it is
      // exactly the fabrication this design exists to prevent.
      failures.push({
        surfaceId: surface.id,
        slug: surface.slug,
        title: surface.title,
        reason: parsed.reason,
      });
      continue;
    }

    const evidenceIssue = validateCardEvidence(parsed.body, context.includedEvidence);
    if (evidenceIssue !== undefined) {
      failures.push({
        surfaceId: surface.id,
        slug: surface.slug,
        title: surface.title,
        reason: evidenceIssue,
      });
      continue;
    }

    // What the code states exactly is checked first, without a model, so the
    // checker is never asked to overrule arithmetic.
    let body = parsed.body;
    const rejected: RejectedClaim[] = [];
    const factual = await checkFacts(body, surface.id, surfaceAnswers, options);
    if (factual.rejected.length > 0) {
      const kept = keepClaims(body, (claim) => !factual.rejected.some((item) => item.claim === claim));
      rejected.push(...factual.rejected.map(({ claim, reason }) => ({ text: claim.text, stage: 'consistency' as const, reason })));
      options.logger.info(`    consistency: ${factual.rejected.length} statement(s) removed because the code states otherwise`);
      if (kept === undefined) {
        failures.push({ surfaceId: surface.id, slug: surface.slug, title: surface.title, reason: `Every statement disagreed with the code it cites. The first: ${rejected[0]?.reason ?? ''}` });
        continue;
      }
      body = { ...kept, unknowns: mergeUnknowns(kept.unknowns, factual.questions) };
    }

    // The second pass. On mealie, an independent review of 40 published card
    // statements found 5 that overstated the code (a merge the code does not
    // do, a 404 "with no detail" that has one, a field list missing a field it
    // was shown). Cards never had the check the guide's units have.
    if (options.verify !== false) {
      const checked = await verifyCard(body, context, options);
      if (!checked.ok) {
        failures.push({ surfaceId: surface.id, slug: surface.slug, title: surface.title, reason: checked.reason });
        continue;
      }
      body = checked.body;
      rejected.push(...checked.rejected);
      if (checked.rejected.length > 0) {
        options.logger.info(`    verification: ${checked.rejected.length} statement(s) removed as not supported by the excerpts`);
      }
    }

    cards.push({
      surfaceId: surface.id,
      slug: surface.slug,
      title: surface.title,
      kind: surface.kind,
      body,
      producedBy: options.backend.id,
      inputHash,
      promptVersion: cardPromptVersion(options.verify !== false),
      answered: surfaceAnswers.map((answer) => answer.questionId),
      ...(rejected.length === 0 ? {} : { rejected }),
      ...(await evidenceField(body, surface.id, surfaceAnswers, options)),
    });
  }

  return {
    cards: cards.sort((a, b) => compareStrings(a.slug, b.slug)),
    failures: failures.sort((a, b) => compareStrings(a.slug, b.slug)),
    reused,
    backendId: options.backend.id,
  };
}

type PlanOptions = Omit<InferOptions, 'backend' | 'timeoutMs' | 'logger'>;

function targetsOf(options: PlanOptions): readonly Surface[] {
  return options.maxSurfaces === undefined ? options.surfaces : options.surfaces.slice(0, options.maxSurfaces);
}

/** The prompt for each surface that would be sent, in bytes, without calling a model. */
export async function planCards(options: PlanOptions): Promise<readonly { readonly surfaceId: string; readonly bytes: number }[]> {
  const plan: { surfaceId: string; bytes: number }[] = [];
  for (const surface of targetsOf(options)) {
    const prepared = await prepareSurface(surface, options);
    if (!('kept' in prepared)) plan.push({ surfaceId: surface.id, bytes: Buffer.byteLength(prepared.prompt) });
  }
  return plan;
}

/** The stored card when it still stands, else what is sent to write a new one. */
async function prepareSurface(surface: Surface, options: PlanOptions) {
  const surfaceAnswers = options.answers.get(surface.id)?.answers ?? [];
  const context = await buildSurfaceContext({
    root: options.root,
    surface,
    bundle: options.bundle,
    ...(options.graph === undefined ? {} : { graph: options.graph }),
    limits: options.limits,
    redact: options.redactSecrets !== false,
    ...(options.evidence === undefined ? {} : { used: await codeUsedBy(options.evidence.logic, options.evidence.entries.get(surface.id) ?? []) }),
  });
  const inputHash = hashInputs(context.contentHash, surfaceAnswers.map((a) => a.questionId + a.answer));

  // Reuse is the cost control that makes this affordable to run in CI. A
  // surface whose code and answers are unchanged produces the same card, so
  // there is nothing to gain from paying for it again.
  const previous = options.previous?.get(surface.id);
  if (options.force !== true && previous !== undefined && previous.promptVersion === cardPromptVersion(options.verify !== false)) {
    const kept = await reusable(previous, inputHash, surfaceAnswers, options);
    if (kept !== undefined) return { kept: { ...kept, inputHash, answered: surfaceAnswers.map((answer) => answer.questionId) } };
  }

  const rawPrompt = (await loadPromptTemplate())
    // Functions, because `$&` or `$$` in the code is special in a replacement string.
    .replace('{{FACTS}}', () => context.facts)
    .replace('{{GRAPH}}', () => context.graph)
    .replace('{{ANSWERS}}', () => renderAnswersForPrompt(surfaceAnswers))
    .replace('{{CODE}}', () => context.code);
  const redacted = options.redactSecrets === false ? { text: rawPrompt, count: 0 } : redactSecrets(rawPrompt);
  return { surfaceAnswers, context, inputHash, prompt: redacted.text, redactions: context.redactions + redacted.count };
}

async function evidenceField(body: FeatureCardBody, surfaceId: string, answers: readonly Answer[], options: PlanOptions): Promise<Pick<FeatureCard, 'evidence'>> {
  if (options.evidence === undefined) return {};
  return {
    evidence: await recordCardEvidence({
      logic: options.evidence.logic,
      body,
      entries: options.evidence.entries.get(surfaceId) ?? [],
      answers,
      ...(options.model === undefined ? {} : { model: options.model }),
    }),
  };
}

/**
 * The stored card when it still stands, or undefined when it has to be written
 * again.
 *
 * Three cases keep it. Its recorded evidence is unchanged, even if other code
 * in the same files is not. Or its inputs are identical and it is older than
 * evidence recording, in which case the evidence is added now: the same input
 * means the same code. An unchanged input is not enough on its own, because a
 * helper the excerpts did not show may have changed.
 */
async function reusable(previous: FeatureCard, inputHash: string, answers: readonly Answer[], options: PlanOptions): Promise<FeatureCard | undefined> {
  const sameInput = previous.inputHash === inputHash;
  if (options.evidence === undefined) return sameInput ? previous : undefined;
  const entries = options.evidence.entries.get(previous.surfaceId) ?? [];
  if (previous.evidence === undefined) {
    if (!sameInput) return undefined;
    const { state } = await cardFreshness({ logic: options.evidence.logic, card: previous, entries, answers });
    return state === 'contradictory' ? undefined : { ...previous, ...(await evidenceField(previous.body, previous.surfaceId, answers, options)) };
  }
  const { state } = await cardFreshness({ logic: options.evidence.logic, card: previous, entries, answers });
  if (state !== 'current') return undefined;
  if (!sameInput && (entries.length === 0 || previous.evidence.answers !== answersDigest(answers))) return undefined;
  // Statements that only moved keep working line links.
  return sameInput ? previous : relocateCitations(options.evidence.logic, previous);
}

/**
 * The prompt identity a card is cached under. A verified card records the
 * checker's prompt too, so turning verification on or off, or changing the
 * checker, regenerates cards rather than reusing ones produced the other way.
 */
export function cardPromptVersion(verify: boolean): string {
  return verify ? `${PROMPT_VERSION}+${VERIFY_PROMPT_VERSION}` : PROMPT_VERSION;
}

/**
 * Keep only the statements the checker judges supported by the same excerpts.
 * A rejected summary is replaced by the first confirmed behaviour statement; a
 * card with nothing confirmed is not published. If the check cannot run, the
 * card is not published either: an unchecked card was meant to be checked.
 */
async function verifyCard(
  body: FeatureCardBody,
  context: { readonly facts: string; readonly code: string },
  options: InferOptions,
): Promise<{ ok: true; body: FeatureCardBody; rejected: readonly RejectedClaim[] } | { ok: false; reason: string }> {
  const lists = [body.userVisibleBehaviour, body.states, body.edgeCases];
  const statements = [body.summary, ...lists.flat()];
  const outcome = await verifyStatements({
    facts: context.facts,
    statements,
    evidenceText: context.code,
    backend: options.backend,
    root: options.root,
    timeoutMs: options.timeoutMs,
    ...(options.model === undefined ? {} : { model: options.model }),
    redactSecrets: options.redactSecrets !== false,
  });
  if (!outcome.ok) return { ok: false, reason: `Verification could not run: ${outcome.reason}` };

  const verdictOf = new Map(statements.map((claim, index) => [claim, outcome.verdicts.get(index + 1)]));
  const kept = keepClaims(body, (claim) => verdictOf.get(claim)?.verdict === 'supported');
  if (kept === undefined) return { ok: false, reason: 'No statement on the card was confirmed by the verification pass.' };
  return {
    ok: true,
    body: kept,
    rejected: statements.flatMap((claim) => {
      const verdict = verdictOf.get(claim);
      if (verdict?.verdict === 'supported') return [];
      return [{ text: claim.text, stage: 'verification' as const, reason: verdict === undefined ? 'The checker gave no verdict for it, so it was not confirmed.' : `Judged ${verdict.verdict}: ${verdict.reason}` }];
    }),
  };
}

/**
 * A card with only the statements that passed. A rejected summary is replaced
 * by the first one that did; undefined when none did.
 */
function keepClaims(body: FeatureCardBody, passes: (claim: Claim) => boolean): FeatureCardBody | undefined {
  const userVisibleBehaviour = body.userVisibleBehaviour.filter(passes);
  const states = body.states.filter(passes);
  const edgeCases = body.edgeCases.filter(passes);
  if (passes(body.summary)) return { ...body, userVisibleBehaviour, states, edgeCases };
  const summary = userVisibleBehaviour[0] ?? states[0] ?? edgeCases[0];
  if (summary === undefined) return undefined;
  const others = (claims: readonly Claim[]): Claim[] => claims.filter((claim) => claim !== summary);
  return { ...body, summary, userVisibleBehaviour: others(userVisibleBehaviour), states: others(states), edgeCases: others(edgeCases) };
}

/** Statements that disagree with the extracted endpoints or with the code they cite. */
async function checkFacts(body: FeatureCardBody, surfaceId: string, answers: readonly Answer[], options: InferOptions): Promise<{ readonly rejected: readonly { readonly claim: Claim; readonly reason: string }[]; readonly questions: readonly Unknown[] }> {
  if (options.evidence === undefined) return { rejected: [], questions: [] };
  const endpoints = options.evidence.endpoints ?? [];
  const facts = consistencyFacts(endpoints, answers);
  // "Requires a signed-in user" is about this surface. It can be checked when
  // the surface is one endpoint, or when none of its endpoints has a guard.
  const own = (options.evidence.entries.get(surfaceId) ?? []).flatMap((entry) => endpoints.filter((endpoint) => `${endpoint.method} ${endpoint.path}` === entry));
  const subject = own.length === 1 || own.every((endpoint) => endpoint.middleware.length === 0) ? own[0] : undefined;
  const rejected: { claim: Claim; reason: string }[] = [];
  const questions: Unknown[] = [];
  for (const [, claim] of claimsOf(body)) {
    const stated = await checkStated(options.evidence.logic, claim as GuideClaim, endpoints, subject);
    const [removed] = stated.removed;
    if (removed !== undefined) {
      rejected.push({ claim, reason: removed.reason });
      questions.push(...stated.questions);
      continue;
    }
    const checked = await checkConsistency({ logic: options.evidence.logic, claim, facts });
    if (checked.verdict !== 'consistent') rejected.push({ claim, reason: checked.reason });
  }
  return { rejected, questions };
}

function mergeUnknowns(own: readonly Unknown[], raised: readonly Unknown[]): Unknown[] {
  return [...own, ...raised.filter((item) => !own.some((known) => known.id === item.id))].slice(0, Math.max(own.length, 8));
}

/** Reject citations to source that was not present in the transmitted prompt. */
export function validateCardEvidence(
  body: FeatureCardBody,
  excerpts: readonly EvidenceExcerpt[],
): string | undefined {
  const claims = [body.summary, ...body.userVisibleBehaviour, ...body.states, ...body.edgeCases];
  for (const claim of claims) {
    for (const evidence of claim.evidence) {
      const file = normaliseCitationPath(evidence.file);
      if (file === undefined) {
        return `The model cited an invalid or non-relative source path: '${evidence.file}'.`;
      }
      const fileRanges = excerpts.filter((excerpt) => excerpt.file === file);
      if (fileRanges.length === 0) {
        return `The model cited '${evidence.file}', but that file was not included in its context.`;
      }
      if (evidence.line === undefined) {
        return `The model cited '${evidence.file}' without a line number; exact source evidence is required.`;
      }
      if (
        !fileRanges.some(
          (excerpt) => evidence.line! >= excerpt.startLine && evidence.line! <= excerpt.endLine,
        )
      ) {
        return `The model cited '${evidence.file}:${evidence.line}', but that line was not included in its context.`;
      }
    }
  }
  return undefined;
}

function normaliseCitationPath(value: string): string | undefined {
  const normalised = path.posix.normalize(toPosix(value).replace(/^\.\//, ''));
  if (path.posix.isAbsolute(normalised) || normalised === '..' || normalised.startsWith('../')) {
    return undefined;
  }
  return normalised;
}

type ParseOutcome =
  | { readonly ok: true; readonly body: ReturnType<typeof featureCardSchema.parse> }
  | { readonly ok: false; readonly reason: string };

/**
 * Extract and validate the JSON object from a model response.
 *
 * CLI backends wrap output in prose or a code fence however they like, so the
 * object is located rather than assumed. Validation is strict: unknown keys and
 * evidence-free claims are rejected, because a claim with no citation is the
 * thing this whole design is built to keep out.
 */
export function parseCardBody(text: string): ParseOutcome {
  const json = extractJsonObject(text);
  if (json === undefined) {
    return { ok: false, reason: 'The model returned no JSON object.' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, reason: 'The model returned malformed JSON.' };
  }

  const result = featureCardSchema.safeParse(trimOverlongLists(raw));
  if (!result.success) {
    return {
      ok: false,
      reason: `The model's JSON did not match the required shape: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} — ${issue.message}`).join('; ')}`,
    };
  }

  return { ok: true, body: result.data };
}

/** The most entries each list of a card may hold; mirrors featureCardSchema. */
const LIST_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  userVisibleBehaviour: 12,
  states: 12,
  edgeCases: 12,
  unknowns: 10,
});

/**
 * Keep the first N entries of a list the model over-filled.
 *
 * A surface with many handlers legitimately raises more than ten questions.
 * Rejecting the whole card for that discarded every valid claim on exactly the
 * busiest surfaces — the ones most worth documenting. Each kept entry is still
 * validated in full, so trimming admits nothing the schema would refuse; the
 * prompt asks for the most important entries first, so the tail is what goes.
 */
function trimOverlongLists(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const trimmed: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const [key, limit] of Object.entries(LIST_LIMITS)) {
    const value = trimmed[key];
    if (Array.isArray(value) && value.length > limit) trimmed[key] = value.slice(0, limit);
  }
  return trimmed;
}

/** The outermost balanced `{...}`, ignoring braces inside strings. */
export function extractJsonObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start === -1) return undefined;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const character = text[index] as string;

    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (character === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }

  return undefined;
}

function hashInputs(contentHash: string, answerKeys: readonly string[]): string {
  return createHash('sha256')
    .update(PROMPT_VERSION)
    .update(' ')
    .update(contentHash)
    .update(' ')
    .update([...answerKeys].sort(compareStrings).join('|'))
    .digest('hex')
    .slice(0, 32);
}

/** Prompts ship as plain files so they can be reviewed and versioned. */
async function loadPromptTemplate(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', 'prompts', `${PROMPT_VERSION}.md`),
    path.resolve(here, '..', '..', '..', 'prompts', `${PROMPT_VERSION}.md`),
  ];

  for (const candidate of candidates) {
    try {
      return await fs.readFile(candidate, 'utf8');
    } catch {
      // Try the next location.
    }
  }
  throw new Error(`Could not locate prompt pack ${PROMPT_VERSION}.md`);
}
