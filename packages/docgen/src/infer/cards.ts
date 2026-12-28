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
import { answersDigest, cardFreshness, recordCardEvidence, relocateCitations } from './freshness.js';
import type { RunLogic } from '../logic/evidence.js';
import type { CardFailure, FeatureCard, InferenceResult } from './types.js';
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
  readonly evidence?: { readonly logic: RunLogic; readonly entries: ReadonlyMap<string, readonly string[]> };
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
  const template = await loadPromptTemplate();
  const cards: FeatureCard[] = [];
  const failures: CardFailure[] = [];
  const reused: string[] = [];

  const targets =
    options.maxSurfaces === undefined ? options.surfaces : options.surfaces.slice(0, options.maxSurfaces);

  for (const [index, surface] of targets.entries()) {
    const surfaceAnswers = options.answers.get(surface.id)?.answers ?? [];
    const context = await buildSurfaceContext({
      root: options.root,
      surface,
      bundle: options.bundle,
      ...(options.graph === undefined ? {} : { graph: options.graph }),
      limits: options.limits,
      redact: options.redactSecrets !== false,
    });

    const inputHash = hashInputs(context.contentHash, surfaceAnswers.map((a) => a.questionId + a.answer));

    // Reuse is the cost control that makes this affordable to run in CI. A
    // surface whose code and answers are unchanged produces the same card, so
    // there is nothing to gain from paying for it again.
    const previous = options.previous?.get(surface.id);
    if (options.force !== true && previous !== undefined && previous.promptVersion === cardPromptVersion(options.verify !== false)) {
      const kept = await reusable(previous, inputHash, surfaceAnswers, options);
      if (kept !== undefined) {
        cards.push({ ...kept, inputHash, answered: surfaceAnswers.map((answer) => answer.questionId) });
        reused.push(surface.id);
        continue;
      }
    }

    options.logger.info(
      `  [${index + 1}/${targets.length}] ${surface.title} ${
        context.omittedFiles.length > 0 ? `(${context.omittedFiles.length} files omitted)` : ''
      }`,
    );

    const rawPrompt = template
      .replace('{{FACTS}}', context.facts)
      .replace('{{GRAPH}}', context.graph)
      .replace('{{ANSWERS}}', renderAnswersForPrompt(surfaceAnswers))
      .replace('{{CODE}}', context.code);
    const promptResult = options.redactSecrets === false
      ? { text: rawPrompt, count: 0, kinds: [] as readonly string[] }
      : redactSecrets(rawPrompt);
    const prompt = promptResult.text;

    options.logger.info(
      `    disclosure: ${context.includedFiles.length} file(s), ${Buffer.byteLength(prompt)} bytes, ` +
        `provider=${options.backend.id}, model=${options.model ?? 'backend-default'}, ` +
        `graph=${context.graphNodeCount} nodes/${context.graphEdgeCount} edges, ` +
        `redactions=${context.redactions + promptResult.count}`,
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

    // The second pass. On mealie, an independent review of 40 published card
    // statements found 5 that overstated the code (a merge the code does not
    // do, a 404 "with no detail" that has one, a field list missing a field it
    // was shown). Cards never had the check the guide's units have.
    let body = parsed.body;
    if (options.verify !== false) {
      const checked = await verifyCard(body, context, options);
      if (!checked.ok) {
        failures.push({ surfaceId: surface.id, slug: surface.slug, title: surface.title, reason: checked.reason });
        continue;
      }
      body = checked.body;
      if (checked.removed > 0) {
        options.logger.info(`    verification: ${checked.removed} statement(s) removed as not supported by the excerpts`);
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

async function evidenceField(body: FeatureCardBody, surfaceId: string, answers: readonly Answer[], options: InferOptions): Promise<Pick<FeatureCard, 'evidence'>> {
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
async function reusable(previous: FeatureCard, inputHash: string, answers: readonly Answer[], options: InferOptions): Promise<FeatureCard | undefined> {
  const sameInput = previous.inputHash === inputHash;
  if (options.evidence === undefined) return sameInput ? previous : undefined;
  if (previous.evidence === undefined) return sameInput ? { ...previous, ...(await evidenceField(previous.body, previous.surfaceId, answers, options)) } : undefined;
  const entries = options.evidence.entries.get(previous.surfaceId) ?? [];
  const { state } = await cardFreshness({ logic: options.evidence.logic, card: previous, entries, answers: [] });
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
): Promise<{ ok: true; body: FeatureCardBody; removed: number } | { ok: false; reason: string }> {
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

  const supported = (n: number): boolean => outcome.verdicts.get(n)?.verdict === 'supported';
  let n = 1;
  const summaryKept = supported(n);
  n += 1;
  const keptLists = lists.map((list) =>
    list.filter(() => {
      const keep = supported(n);
      n += 1;
      return keep;
    }),
  );
  const [behaviour = [], states = [], edgeCases = []] = keptLists;
  const removed = statements.length - (summaryKept ? 1 : 0) - keptLists.reduce((sum, list) => sum + list.length, 0);

  let summary = body.summary;
  let userVisibleBehaviour = behaviour;
  if (!summaryKept) {
    const replacement = behaviour[0] ?? states[0] ?? edgeCases[0];
    if (replacement === undefined) {
      return { ok: false, reason: 'No statement on the card was confirmed by the verification pass.' };
    }
    summary = replacement;
    if (behaviour[0] === replacement) userVisibleBehaviour = behaviour.slice(1);
  }
  return {
    ok: true,
    removed,
    body: {
      ...body,
      summary,
      userVisibleBehaviour,
      states: summaryKept || behaviour.length > 0 ? states : states.filter((state) => state !== summary),
      edgeCases: summaryKept || behaviour.length > 0 || states.length > 0 ? edgeCases : edgeCases.filter((edge) => edge !== summary),
    },
  };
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
