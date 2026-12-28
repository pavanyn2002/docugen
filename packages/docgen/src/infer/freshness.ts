import type { RunResult } from '../pipeline.js';
import type { Surface } from '../surface/types.js';
import type { EndpointsResult, JobsResult } from '../types/entries.js';
import { currentHash, findRegion, readCitation } from '../logic/citation.js';
import type { Citation } from '../logic/citation.js';
import { digest, endpointEntryKey, jobEntryKey, sharedUnits } from '../logic/evidence.js';
import type { BehaviourEvidence, RunLogic } from '../logic/evidence.js';
import { splitKey } from '../logic/record.js';
import type { UnitKey } from '../logic/project.js';
import type { Answer, SurfaceAnswers } from '../questions/store.js';
import { ENGINE_VERSION } from '../util/version.js';
import { compareStrings } from '../util/sort.js';
import type { Claim, FeatureCard, FeatureCardBody } from './types.js';

/**
 * Whether a stored description still describes the code.
 *
 * When a card is written, the code each statement cites is recorded with it as
 * digests. Every later run compares them, without a model: `check` and `sync`
 * can then say which statements were written about code that has since changed.
 * The card itself is never edited by that comparison. Only `bootstrap` writes
 * new statements, and only a developer changes an answer.
 */

export const CARD_EVIDENCE_FORMAT = 'docugen-card-evidence/1';

export interface CardEvidence {
  readonly format: string;
  /** Docugen version that read the evidence. */
  readonly engine: string;
  /** Model asked for, when one was named; `producedBy` holds the backend. */
  readonly model?: string;
  /** What each statement rests on, keyed `summary`, `states.0`, … */
  readonly claims: Readonly<Record<string, ClaimEvidence>>;
  /** Digest of every unit named above. */
  readonly units: Readonly<Record<UnitKey, string>>;
  /** Digest of each endpoint or job on the surface, so code no statement cites is watched too. */
  readonly entries: Readonly<Record<string, string>>;
  /** Digest of the developer answers the card was written with. */
  readonly answers: string;
}

export interface ClaimEvidence {
  readonly cites: readonly Citation[];
  /** Helpers, constants and dependencies the cited statements use. */
  readonly uses: readonly UnitKey[];
}

export type FreshnessState =
  /** The cited code is unchanged. */
  | 'current'
  /** The cited statement, or something it uses, changed. */
  | 'stale'
  /** The cited statement is unchanged, the code around it is not. */
  | 'partially-stale'
  /** The cited code no longer exists. */
  | 'missing-evidence'
  /** Written before evidence was recorded: nothing to compare with. */
  | 'verification-required';

export interface ClaimFreshness {
  readonly claim: string;
  readonly text: string;
  readonly state: FreshnessState;
  /** Units whose change caused the state. */
  readonly changed: readonly UnitKey[];
}

export interface CardFreshness {
  readonly surfaceId: string;
  readonly slug: string;
  readonly title: string;
  readonly state: FreshnessState;
  readonly claims: readonly ClaimFreshness[];
  /** Endpoints or jobs on the surface that changed, appeared or went since the card was written. */
  readonly entries: readonly { readonly entry: string; readonly change: 'changed' | 'added' | 'removed' }[];
  /** Developer answers given before the code they describe changed. Kept, and flagged for review. */
  readonly answersToReview: readonly { readonly questionId: string; readonly answeredBy: string; readonly answeredAt: string; readonly entries: readonly string[] }[];
}

/** Every statement on a card with its stable key. */
export function claimsOf(body: FeatureCardBody): readonly (readonly [string, Claim])[] {
  return [
    ['summary', body.summary] as const,
    ...body.userVisibleBehaviour.map((claim, index) => [`userVisibleBehaviour.${index}`, claim] as const),
    ...body.states.map((claim, index) => [`states.${index}`, claim] as const),
    ...body.edgeCases.map((claim, index) => [`edgeCases.${index}`, claim] as const),
  ];
}

/** Evidence keys (`POST /refund`, `job cron cleanup`) of every surface, by surface id. */
export function entriesBySurface(run: RunResult, surfaces: readonly Pick<Surface, 'id' | 'endpoints' | 'jobs'>[]): ReadonlyMap<string, readonly string[]> {
  const keys = new Map<string, string>();
  for (const entry of (run.results.get('endpoints') as EndpointsResult | undefined)?.entries ?? []) keys.set(entry.id, endpointEntryKey(entry));
  for (const entry of (run.results.get('jobs') as JobsResult | undefined)?.entries ?? []) keys.set(entry.id, jobEntryKey(entry));
  return new Map(surfaces.map((surface) => [
    surface.id,
    [...new Set([...surface.endpoints, ...surface.jobs].flatMap((id) => keys.get(id) ?? []))].sort(compareStrings),
  ]));
}

/** One digest per entry over the units that serve it and what they call directly. */
export function entryDigests(evidence: BehaviourEvidence, keys: readonly string[]): Readonly<Record<string, string>> {
  const shared = sharedUnits(evidence);
  const digests: Record<string, string> = {};
  for (const key of keys) {
    const roots = evidence.entries[key];
    if (roots === undefined) continue;
    const units = new Set(roots);
    for (const root of roots) for (const dep of evidence.units[root]?.deps ?? []) if (!shared.has(dep)) units.add(dep);
    digests[key] = digest([...units].sort(compareStrings).map((unit) => `${unit}=${evidence.units[unit]?.hash ?? ''}`).join('\n'));
  }
  return digests;
}

export function answersDigest(answers: readonly Answer[]): string {
  return digest(answers.map((answer) => `${answer.questionId}=${answer.answer}`).sort(compareStrings).join('\n'));
}

export async function recordCardEvidence(args: {
  readonly logic: RunLogic;
  readonly body: FeatureCardBody;
  readonly entries: readonly string[];
  readonly answers: readonly Answer[];
  readonly model?: string;
}): Promise<CardEvidence> {
  const { project, evidence } = args.logic;
  const shared = sharedUnits(evidence);
  const units: Record<UnitKey, string> = {};
  const claims: Record<string, ClaimEvidence> = {};
  for (const [key, claim] of claimsOf(args.body)) {
    const cites: Citation[] = [];
    const uses = new Set<UnitKey>();
    for (const cited of claim.evidence) {
      const found = await readCitation(project, cited);
      if (found === undefined) continue;
      cites.push({ unit: found.unit, region: found.region });
      units[found.unit] = found.unitHash;
      // What the statement uses directly always counts. Further away, helpers
      // that most of the repository shares do not.
      let frontier = found.uses;
      for (let depth = 0; depth < 3 && frontier.length > 0; depth += 1) {
        const next: UnitKey[] = [];
        for (const unit of frontier) {
          if (uses.has(unit) || depth > 0 && shared.has(unit)) continue;
          uses.add(unit);
          next.push(...(evidence.units[unit]?.deps ?? []));
        }
        frontier = next;
      }
    }
    for (const unit of uses) {
      const hash = await currentHash(project, unit);
      if (hash === undefined) uses.delete(unit);
      else units[unit] = hash;
    }
    claims[key] = { cites, uses: [...uses].sort(compareStrings) };
  }
  return {
    format: CARD_EVIDENCE_FORMAT,
    engine: ENGINE_VERSION,
    ...(args.model === undefined ? {} : { model: args.model }),
    claims,
    units: Object.fromEntries(Object.entries(units).sort(([a], [b]) => compareStrings(a, b))),
    entries: entryDigests(evidence, args.entries),
    answers: answersDigest(args.answers),
  };
}

export async function cardFreshness(args: {
  readonly logic: RunLogic;
  readonly card: FeatureCard;
  readonly entries: readonly string[];
  readonly answers: readonly Answer[];
}): Promise<CardFreshness> {
  const { card, logic } = args;
  const now = entryDigests(logic.evidence, args.entries);
  const base = { surfaceId: card.surfaceId, slug: card.slug, title: card.title };
  const answersToReview = args.answers.flatMap((answer) => {
    if (answer.evidence === undefined) return [];
    const changed = Object.entries(answer.evidence.entries).filter(([key, hash]) => now[key] !== hash).map(([key]) => key);
    return changed.length === 0 ? [] : [{ questionId: answer.questionId, answeredBy: answer.answeredBy, answeredAt: answer.answeredAt, entries: changed }];
  });

  if (card.evidence === undefined) {
    return {
      ...base,
      state: 'verification-required',
      claims: claimsOf(card.body).map(([claim, { text }]) => ({ claim, text, state: 'verification-required' as const, changed: [] })),
      entries: [],
      answersToReview,
    };
  }

  const recorded = card.evidence;
  const hashes = new Map<UnitKey, string | undefined>();
  for (const unit of Object.keys(recorded.units)) hashes.set(unit, await currentHash(logic.project, unit));
  const changedUnit = (unit: UnitKey): boolean => hashes.get(unit) !== recorded.units[unit];

  const claims: ClaimFreshness[] = [];
  for (const [key, claim] of claimsOf(card.body)) {
    const evidence = recorded.claims[key];
    if (evidence === undefined || evidence.cites.length === 0) {
      claims.push({ claim: key, text: claim.text, state: 'missing-evidence', changed: [] });
      continue;
    }
    const gone = evidence.cites.filter((cite) => hashes.get(cite.unit) === undefined).map((cite) => cite.unit);
    const rewritten: UnitKey[] = [];
    const around: UnitKey[] = [];
    for (const [index, cite] of evidence.cites.entries()) {
      if (gone.includes(cite.unit) || !changedUnit(cite.unit)) continue;
      const line = await findRegion(logic.project, cite, claim.evidence[index]?.line);
      (line === undefined ? rewritten : around).push(cite.unit);
    }
    const helpers = evidence.uses.filter(changedUnit);
    const state: FreshnessState = gone.length > 0 ? 'missing-evidence'
      : rewritten.length > 0 || helpers.length > 0 ? 'stale'
        : around.length > 0 ? 'partially-stale' : 'current';
    claims.push({ claim: key, text: claim.text, state, changed: [...new Set([...gone, ...rewritten, ...helpers, ...(state === 'partially-stale' ? around : [])])].sort(compareStrings) });
  }

  const entries = [...new Set([...Object.keys(recorded.entries), ...Object.keys(now)])].sort(compareStrings).flatMap((entry): CardFreshness['entries'] => {
    if (now[entry] === undefined) return [{ entry, change: 'removed' }];
    if (recorded.entries[entry] === undefined) return [{ entry, change: 'added' }];
    return recorded.entries[entry] === now[entry] ? [] : [{ entry, change: 'changed' }];
  });
  return { ...base, state: overall(claims, entries.length > 0), claims, entries, answersToReview };
}

function overall(claims: readonly ClaimFreshness[], entriesChanged: boolean): FreshnessState {
  if (claims.every((claim) => claim.state === 'current')) return entriesChanged ? 'partially-stale' : 'current';
  if (claims.every((claim) => claim.state === 'missing-evidence')) return 'missing-evidence';
  return claims.every((claim) => claim.state === 'stale' || claim.state === 'missing-evidence') ? 'stale' : 'partially-stale';
}

/** Lines the cited code is on now, for links: a moved statement keeps a working citation. */
export async function relocateCitations(logic: RunLogic, card: FeatureCard): Promise<FeatureCard> {
  const recorded = card.evidence;
  if (recorded === undefined) return card;
  const moved = new Map<Claim, Claim>();
  for (const [key, claim] of claimsOf(card.body)) {
    const cites = recorded.claims[key]?.cites;
    if (cites?.length !== claim.evidence.length) continue;
    const evidence: Claim['evidence'][number][] = [];
    for (const [index, cited] of claim.evidence.entries()) {
      const cite = cites[index] as Citation;
      const same = splitKey(cite.unit).file === cited.file && cited.line !== undefined;
      const now = same ? await readCitation(logic.project, cited) : undefined;
      // Still the recorded statement where the card says it is: nothing to do.
      const line = !same || now?.region === cite.region && now.unit === cite.unit ? cited.line : await findRegion(logic.project, cite, cited.line) ?? cited.line;
      evidence.push({ file: cited.file, ...(line === undefined ? {} : { line }) });
    }
    moved.set(claim, { ...claim, evidence: evidence as Claim['evidence'] });
  }
  const at = (claim: Claim): Claim => moved.get(claim) ?? claim;
  const { body } = card;
  return { ...card, body: { ...body, summary: at(body.summary), userVisibleBehaviour: body.userVisibleBehaviour.map(at), states: body.states.map(at), edgeCases: body.edgeCases.map(at) } };
}

/** One sentence a reader can act on. */
export function describeState(state: FreshnessState): string {
  switch (state) {
    case 'current': return 'the code it cites is unchanged';
    case 'stale': return 'the code it cites has changed';
    case 'partially-stale': return 'code near what it cites has changed';
    case 'missing-evidence': return 'the code it cites no longer exists';
    case 'verification-required': return 'it was written before evidence was recorded, so changes since cannot be ruled out';
  }
}

/** Freshness of every card, by surface id. Reads code only; never a model. */
export async function freshnessOfCards(args: {
  readonly run: RunResult;
  readonly logic: RunLogic;
  readonly surfaces: readonly Surface[];
  readonly cards: readonly FeatureCard[];
  readonly answers: ReadonlyMap<string, SurfaceAnswers>;
}): Promise<ReadonlyMap<string, CardFreshness>> {
  const entries = entriesBySurface(args.run, args.surfaces);
  const result = new Map<string, CardFreshness>();
  for (const card of args.cards) {
    result.set(card.surfaceId, await cardFreshness({
      logic: args.logic,
      card,
      entries: entries.get(card.surfaceId) ?? [],
      answers: args.answers.get(card.surfaceId)?.answers ?? [],
    }));
  }
  return result;
}
