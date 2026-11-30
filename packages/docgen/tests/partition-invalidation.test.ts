import { describe, expect, it } from 'vitest';
import { EvidenceGraphBuilder } from '../src/graph/builder.js';
import { GLOBAL_GRAPH_PARTITION, mergeGraphPartitions, partitionEvidenceGraph, planGraphPartitionRebuild } from '../src/graph/partitions.js';
import type { EvidenceGraph } from '../src/graph/types.js';

const PROFILE = { engineVersion: 't', includeSymbols: false, configSha256: 'a'.repeat(64), symbolAdaptersSha256: 'b'.repeat(64) } as const;

/** The algorithm this replaces, kept as the reference: every (source file, target file) pair of every edge. */
function referenceClosure(changed: ReadonlySet<string>, graph: EvidenceGraph): Set<string> {
  const filesByNode = new Map<string, Set<string>>();
  for (const node of graph.nodes) {
    const files = new Set(node.provenance.evidence.map((ref) => ref.file));
    if (node.kind === 'file') files.add(node.label);
    filesByNode.set(node.id, files);
  }
  const dependants = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    for (const target of filesByNode.get(edge.to) ?? []) {
      for (const source of filesByNode.get(edge.from) ?? []) {
        if (source === target) continue;
        const set = dependants.get(target) ?? new Set<string>();
        set.add(source);
        dependants.set(target, set);
      }
    }
  }
  const affected = new Set(changed);
  const queue = [...changed];
  while (queue.length > 0) {
    const target = queue.shift() as string;
    for (const dependant of dependants.get(target) ?? []) {
      if (!affected.has(dependant)) { affected.add(dependant); queue.push(dependant); }
    }
  }
  affected.add(GLOBAL_GRAPH_PARTITION);
  return affected;
}

/** A deterministic pseudo-random graph: nodes with evidence in several files, edges between them. */
function randomGraph(seed: number): { graph: EvidenceGraph; files: string[] } {
  let state = seed;
  const next = (n: number): number => { state = (state * 1103515245 + 12345) % 2 ** 31; return state % n; };
  const files = Array.from({ length: 12 }, (_, index) => `src/f${index}.ts`);
  const builder = new EvidenceGraphBuilder();
  const ids: string[] = [];
  for (let index = 0; index < 30; index += 1) {
    const id = `module:n${index}`;
    ids.push(id);
    const evidence = Array.from({ length: 1 + next(3) }, () => ({ file: files[next(files.length)] as string, line: 1 + next(50) }));
    builder.addNode({ id, kind: 'module', label: id, provenance: { origin: 'extracted', evidence, extractionMethods: ['ast'], certainty: 'high' } });
  }
  for (let index = 0; index < 40; index += 1) {
    const from = ids[next(ids.length)] as string;
    const to = ids[next(ids.length)] as string;
    if (from === to) continue;
    builder.addEdge({ id: `imports:${index}`, kind: 'imports', from, to, provenance: { origin: 'extracted', evidence: [{ file: files[next(files.length)] as string }], extractionMethods: ['ast'], certainty: 'high' } });
  }
  return { graph: builder.build(), files };
}

describe('partition invalidation', () => {
  it('invalidates exactly what the all-pairs algorithm did, on 50 random graphs', () => {
    let largest = 0;
    for (let seed = 1; seed <= 50; seed += 1) {
      const { graph, files } = randomGraph(seed);
      const fingerprints = { schemaVersion: 1 as const, files: files.map((file) => ({ file, bytes: 0, sha256: '0'.repeat(64) })) };
      const manifest = partitionEvidenceGraph(graph, fingerprints, PROFILE);
      const changedFile = files[seed % files.length] as string;
      const plan = planGraphPartitionRebuild({
        previous: manifest,
        changes: { added: [], changed: [changedFile], deleted: [], unchanged: files.filter((file) => file !== changedFile) },
        profile: PROFILE,
      });
      expect(plan.mode).toBe('incremental');
      const expected = [...referenceClosure(new Set([changedFile]), mergeGraphPartitions(manifest))].sort();
      expect(plan.invalidated, `seed ${seed}`).toEqual(expected);
      largest = Math.max(largest, expected.length);
    }
    // The graphs are not trivial: some changes spread to many other files.
    expect(largest).toBeGreaterThan(3);
  });
});
