import { z } from 'zod';
import type { EvidenceGraph } from '../graph/types.js';
import type { RunResult } from '../pipeline.js';
import type { Surface } from '../surface/types.js';
import type { EndpointEntry } from '../types/entries.js';
import type { ExtractionBundleLike } from '../infer/facts.js';

/**
 * The AI documentation lane: prose a company would otherwise write by hand.
 *
 * `extract` states what exists. This lane says what it is for and how it works
 * — an overview, an architecture walkthrough, a description beside every
 * endpoint and table. All of it is written by a model, so all of it obeys the
 * same contract as a feature card: a claim without a citation into the supplied
 * source does not exist, and anything the code cannot answer is a question.
 */

/** The pages of the guide, in reading order. */
export const GUIDE_PAGES = [
  'overview',
  'architecture',
  'api',
  'data-model',
  'jobs',
  'configuration',
  'flows',
  'security',
  'setup',
  'deployment',
] as const;
export type GuidePageId = (typeof GUIDE_PAGES)[number];

export const GUIDE_PAGE_TITLES: Readonly<Record<GuidePageId, string>> = Object.freeze({
  overview: 'Product overview',
  architecture: 'Architecture',
  api: 'API guide',
  'data-model': 'Data model guide',
  jobs: 'Background jobs guide',
  configuration: 'Configuration guide',
  flows: 'Key flows',
  security: 'Security and access',
  setup: 'Local setup',
  deployment: 'Deployment and operations',
});

const evidenceSchema = z
  .object({
    file: z.string().min(1),
    line: z.number().int().positive().optional(),
  })
  .strict();

const claimSchema = z
  .object({
    text: z.string().min(1).max(1500),
    /** Required: an uncited sentence is exactly what this lane must not publish. */
    evidence: z.array(evidenceSchema).min(1),
  })
  .strict();

const unknownSchema = z
  .object({
    id: z.string().min(1).max(80),
    question: z.string().min(1).max(500),
    why: z.string().min(1).max(500),
    options: z.array(z.string().min(1).max(200)).max(6).default([]),
  })
  .strict();

const MAX_CLAIMS_PER_SECTION = 8;

const sectionSchema = z
  .object({
    /** Must be one of the section ids the unit was asked to fill. */
    id: z.string().min(1).max(200),
    claims: z.array(claimSchema).max(MAX_CLAIMS_PER_SECTION).default([]),
  })
  .strict();

/** What the model may return for one unit, and nothing else. */
export const unitBodySchema = z
  .object({
    sections: z.array(sectionSchema).max(60).default([]),
    unknowns: z.array(unknownSchema).max(10).default([]),
  })
  .strict();

export type UnitBody = z.infer<typeof unitBodySchema>;
export type GuideClaim = z.infer<typeof claimSchema>;
export type GuideUnknown = z.infer<typeof unknownSchema>;

/** Upper bounds mirrored by the parser, which trims rather than rejects. */
export const UNIT_LIMITS = Object.freeze({ sections: 60, claimsPerSection: MAX_CLAIMS_PER_SECTION, unknowns: 10 });

/** A file, or the lines of interest in it, to show the model. */
export interface EvidenceRequest {
  /** Repo-relative POSIX path. */
  readonly file: string;
  /** Lines of interest; the excerpt is a window around each. Omit for the whole file. */
  readonly lines?: readonly number[];
}

export interface SectionSpec {
  readonly id: string;
  /** Printed as the heading. Fixed by the planner, never written by the model. */
  readonly heading: string;
  /** What the section should establish, as an instruction to the model. */
  readonly about: string;
  /**
   * A fact line printed under the heading before any inferred text, e.g. the
   * method and path of an endpoint with its source link. Verified, static.
   */
  readonly fact?: string;
}

/** One model call's worth of documentation: what to write and from what. */
export interface UnitSpec {
  /** Stable identity, e.g. `overview`, `api:articles`, `data-model:app/models.py`. */
  readonly id: string;
  /** Filesystem-safe form of `id`, unique across the plan. */
  readonly slug: string;
  readonly page: GuidePageId;
  readonly title: string;
  /** Position within its page. */
  readonly order: number;
  /** Unit-specific instructions. */
  readonly task: string;
  readonly sections: readonly SectionSpec[];
  /** Statically extracted facts the model should treat as the frame. */
  readonly facts: string;
  readonly evidence: readonly EvidenceRequest[];
}

/** Everything a planner may read. No model output is reachable from here. */
export interface PlanContext {
  readonly root: string;
  readonly run: RunResult;
  readonly graph: EvidenceGraph;
  readonly surfaces: readonly Surface[];
  readonly bundle: ExtractionBundleLike;
}

export type UnitPlanner = (context: PlanContext) => Promise<readonly UnitSpec[]>;

export interface RemovedClaim {
  readonly sectionId: string;
  readonly text: string;
  /** `citation`, `fact-check`, or `verification`, with the specific reason. */
  readonly stage: 'citation' | 'fact-check' | 'verification';
  readonly reason: string;
}

export interface UnitVerification {
  /**
   * `checked`: the second pass ran and every surviving claim was judged
   * supported. `skipped`: turned off for this run. `failed`: the pass could not
   * run, so surviving claims carry citations but were not cross-checked.
   */
  readonly status: 'checked' | 'skipped' | 'failed';
  readonly removed: readonly RemovedClaim[];
}

/** A generated unit plus the provenance needed to decide whether to re-run it. */
export interface DocUnit {
  readonly id: string;
  readonly slug: string;
  readonly page: GuidePageId;
  readonly title: string;
  readonly order: number;
  readonly sections: readonly (SectionSpec & { readonly claims: readonly GuideClaim[] })[];
  readonly unknowns: readonly GuideUnknown[];
  readonly producedBy: string;
  readonly promptVersion: string;
  readonly inputHash: string;
  readonly verification: UnitVerification;
  /**
   * The files this unit was written from, with a hash of each as it was then.
   * Lets `sync` and `check` say, without a model, that the code has moved on.
   */
  readonly sources: readonly UnitSource[];
}

export interface UnitSource {
  readonly file: string;
  readonly hash: string;
  /** Digest without formatting and comments, so reformatting a file does not make its sections stale. */
  readonly logic?: string;
}

export interface UnitFailure {
  readonly id: string;
  readonly title: string;
  readonly reason: string;
  /**
   * `backend`: the model could not be reached or was never asked, so nothing is
   * known about this unit and whatever was stored for it still stands.
   * `content`: the model answered and nothing it said survived the checks.
   */
  readonly kind: 'backend' | 'content';
}

/** The endpoint facts the deterministic check compares claims against. */
export type EndpointFacts = readonly Pick<EndpointEntry, 'method' | 'path' | 'middleware' | 'access'>[];
