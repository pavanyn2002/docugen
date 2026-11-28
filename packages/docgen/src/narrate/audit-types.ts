import type { SourceRef } from '../types/core.js';

/**
 * The existing-documentation audit: what a team already wrote, checked against
 * what the code says today.
 *
 * Hand-written documentation is not wrong when it is written. It becomes wrong
 * later, silently, when a script is renamed or an endpoint removed. The audit
 * reports those places. It never edits the documents, and it never claims a
 * document without findings is correct — only that nothing checkable disagreed.
 */

export const AUDIT_PROMPT_VERSION = 'doc-audit.v1';
export const AUDIT_SCHEMA_VERSION = 3;

/** A statically extracted fact a finding can point at. */
export interface AuditFact {
  /** Short id shown to the model and required back: `E12`, `T3`, `V7`, `P4`, `S2`, `K1`, `J5`. */
  readonly id: string;
  readonly kind: 'endpoint' | 'table' | 'job' | 'env' | 'stack' | 'script' | 'path';
  readonly text: string;
  readonly source?: SourceRef;
}

export type AuditFindingKind = 'contradicted' | 'stale-reference' | 'unverifiable';

export interface AuditFinding {
  /** 1-based line in the audited document. */
  readonly line: number;
  /** Text that appears on that line, verbatim. */
  readonly quote: string;
  readonly kind: AuditFindingKind;
  /**
   * `mechanical`: established by checking the repository — a file that does not
   * exist does not exist. `model`: a model judged the sentence against a fact;
   * that judgement is inferred until someone reads it.
   */
  readonly origin: 'mechanical' | 'model';
  /**
   * For a mechanical finding, how strong the check was. `exact`: the answer is
   * on disk (a link target, a script name). `search`: the thing was looked for
   * and not found, which on a partly extracted repository is weaker than gone.
   */
  readonly certainty?: 'exact' | 'search';
  readonly explanation: string;
  /**
   * Id of the extracted fact a model finding named. Stored so the finding can
   * be re-checked against today's extraction when the page is rendered: a
   * finding whose fact has since changed or gone is no longer published.
   */
  readonly factRef?: string;
  /** The fact it conflicts with, when there is a specific one. */
  readonly factText?: string;
  readonly factSource?: SourceRef;
}

export interface AuditedDocument {
  /** Repo-relative POSIX path of the human-written document. */
  readonly file: string;
  /** Hash of the document's bytes, so a later edit is noticed at render time. */
  readonly contentHash: string;
  /** Hash of everything that was, or would be, sent for it. */
  readonly inputHash: string;
  /**
   * `audited`: the model pass ran. `mechanical-only`: only the repository
   * checks ran. `failed`: the model pass was attempted and did not complete;
   * mechanical findings are still present.
   */
  readonly status: 'audited' | 'mechanical-only' | 'failed';
  readonly reason?: string;
  readonly producedBy?: string;
  readonly findings: readonly AuditFinding[];
  /** Model findings discarded by the deterministic gates, for the run report. */
  readonly dropped: number;
}

/**
 * What is kept on disk between runs.
 *
 * Only what cannot be recomputed for free: which documents were reviewed, the
 * hashes that say whether a review still applies, and the model's gated
 * findings. Repository findings are never stored. They are recomputed from the
 * working tree whenever the page is rendered, so nothing written into this file
 * can make a `verified` line appear.
 */
export interface AuditStore {
  readonly schemaVersion: number;
  readonly promptVersion: string;
  /** Digest of `documents`; a store that does not match it is treated as absent. */
  readonly digest: string;
  readonly documents: readonly AuditedDocument[];
}
