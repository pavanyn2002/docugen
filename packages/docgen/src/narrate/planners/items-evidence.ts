import fs from 'node:fs/promises';
import path from 'node:path';
import { selectGraphNeighborhood } from '../../infer/graph-context.js';
import type { EvidenceGraph } from '../../graph/types.js';
import type { SourceRef } from '../../types/core.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { isReadableEvidence } from '../evidence.js';
import type { EvidenceRequest } from '../types.js';

/**
 * Evidence selection for the per-item planners.
 *
 * This is the only part of item planning that may look at the symbol graph or
 * the filesystem. It decides what a model is shown, never which units or
 * sections exist, so a plan made without symbols has the same identity and
 * simply shows less.
 */

/** Collects line windows per file, in first-added order, up to a file limit. */
export class EvidenceSet {
  readonly #files = new Map<string, Set<number> | undefined>();

  constructor(private readonly maxFiles: number) {}

  /** Add the lines around a reference. A reference with no line requests the whole file. */
  add(ref: SourceRef | undefined): void {
    if (ref === undefined) return;
    const file = normalise(ref.file);
    if (!isReadableEvidence(file)) return;
    if (!this.#files.has(file)) {
      if (this.#files.size >= this.maxFiles) return;
      this.#files.set(file, ref.line === undefined ? undefined : new Set([ref.line]));
      return;
    }
    const lines = this.#files.get(file);
    if (lines === undefined) return;
    if (ref.line === undefined) this.#files.set(file, undefined);
    else lines.add(ref.line);
  }

  addAll(refs: readonly (SourceRef | undefined)[]): void {
    for (const ref of refs) this.add(ref);
  }

  /** Requests for the files that actually exist under `root`. */
  async requests(root: string): Promise<readonly EvidenceRequest[]> {
    const requests: EvidenceRequest[] = [];
    for (const [file, lines] of this.#files) {
      if (!(await isFile(root, file))) continue;
      requests.push(lines === undefined ? { file } : { file, lines: [...lines].sort((a, b) => a - b) });
    }
    return requests;
  }
}

function normalise(file: string): string {
  return path.posix.normalize(toPosix(file)).replace(/^\.\//, '');
}

async function isFile(root: string, relative: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relative);
  const relation = path.relative(resolvedRoot, target);
  if (relation === '' || relation.startsWith('..') || path.isAbsolute(relation)) return false;
  try {
    return (await fs.stat(target)).isFile();
  } catch {
    return false;
  }
}

/** Source references in a surface's extracted graph neighbourhood, handler-adjacent first. */
export function surfaceNeighbourhood(graph: EvidenceGraph, surfaceId: string): readonly SourceRef[] {
  try {
    return selectGraphNeighborhood({ graph, surfaceId })?.evidence ?? [];
  } catch {
    // An unqueryable graph costs evidence breadth, not the plan.
    return [];
  }
}

/**
 * Looks up the code that touches an extracted entity.
 *
 * Built once per plan: finding the readers and writers of every table by
 * scanning the edge list each time would be quadratic on a large repository.
 */
export class RelatedSources {
  readonly #nodesAt = new Map<string, string[]>();
  readonly #adjacent = new Map<string, SourceRef[]>();

  constructor(graph: EvidenceGraph) {
    const extracted = new Set<string>();
    for (const node of graph.nodes) {
      if (node.provenance.origin !== 'extracted') continue;
      extracted.add(node.id);
      for (const ref of node.provenance.evidence) {
        const key = refKey(ref);
        this.#nodesAt.set(key, [...(this.#nodesAt.get(key) ?? []), node.id]);
      }
    }
    for (const edge of graph.edges) {
      if (edge.provenance.origin !== 'extracted') continue;
      if (!extracted.has(edge.from) || !extracted.has(edge.to)) continue;
      for (const id of [edge.from, edge.to]) {
        const bucket = this.#adjacent.get(id) ?? [];
        bucket.push(...edge.provenance.evidence);
        this.#adjacent.set(id, bucket);
      }
    }
  }

  /** Up to `limit` references, one per file, to code related to the entity declared at `ref`. */
  touching(ref: SourceRef, limit: number): readonly SourceRef[] {
    const own = normalise(ref.file);
    const byFile = new Map<string, SourceRef>();
    for (const nodeId of this.#nodesAt.get(refKey(ref)) ?? []) {
      for (const related of this.#adjacent.get(nodeId) ?? []) {
        const file = normalise(related.file);
        if (file === own) continue;
        const existing = byFile.get(file);
        if (existing === undefined || (related.line ?? 0) < (existing.line ?? Number.MAX_SAFE_INTEGER)) {
          byFile.set(file, { ...related, file });
        }
      }
    }
    return [...byFile.values()].sort((a, b) => compareStrings(a.file, b.file)).slice(0, limit);
  }
}

function refKey(ref: SourceRef): string {
  return `${normalise(ref.file)}\u0000${ref.line ?? ''}`;
}
