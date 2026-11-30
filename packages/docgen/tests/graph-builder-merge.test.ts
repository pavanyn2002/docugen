import { describe, expect, it } from 'vitest';
import { EvidenceGraphBuilder } from '../src/graph/builder.js';
import type { GraphEdge, GraphNode } from '../src/graph/types.js';
import type { ExtractorId, SourceRef } from '../src/types/core.js';

const node = (evidence: SourceRef[], extractors: ExtractorId[] = ['deps']): GraphNode => ({
  id: 'package:react',
  kind: 'package',
  label: 'react',
  provenance: { origin: 'extracted', evidence, extractors, extractionMethods: ['ast'], certainty: 'high' },
});

describe('merging a node or edge added many times', () => {
  // getsentry/sentry adds `package:react` once per importing module. The merge
  // used to re-sort the whole evidence list on every add (quadratic); it now
  // collects and sorts once. The result must be exactly what it was.
  it('keeps every distinct reference once, sorted, and merges the other provenance fields', () => {
    const builder = new EvidenceGraphBuilder();
    builder.addNode(node([{ file: 'b.ts', line: 2 }, { file: 'a.ts', line: 9 }]));
    builder.addNode(node([{ file: 'a.ts', line: 9 }, { file: 'a.ts', line: 1, column: 4 }], ['routes']));
    builder.addNode(node([{ file: 'c.ts' }, { file: 'b.ts', line: 2 }]));
    const [merged] = builder.build().nodes;
    expect(merged?.provenance.evidence).toEqual([
      { file: 'a.ts', line: 1, column: 4 },
      { file: 'a.ts', line: 9 },
      { file: 'b.ts', line: 2 },
      { file: 'c.ts' },
    ]);
    expect(merged?.provenance.extractors).toEqual(['deps', 'routes']);
  });

  it('does the same for edges, and leaves a single add untouched', () => {
    const builder = new EvidenceGraphBuilder();
    builder.addNode(node([{ file: 'x.ts', line: 1 }]));
    builder.addNode({ ...node([{ file: 'y.ts', line: 1 }]), id: 'module:y', kind: 'module', label: 'y' });
    const edge = (evidence: SourceRef[]): GraphEdge => ({
      id: 'imports:y->react', kind: 'imports', from: 'module:y', to: 'package:react',
      provenance: { origin: 'extracted', evidence, extractionMethods: ['ast'], certainty: 'high' },
    });
    builder.addEdge(edge([{ file: 'y.ts', line: 3 }]));
    builder.addEdge(edge([{ file: 'y.ts', line: 1 }, { file: 'y.ts', line: 3 }]));
    const graph = builder.build();
    expect(graph.edges[0]?.provenance.evidence).toEqual([{ file: 'y.ts', line: 1 }, { file: 'y.ts', line: 3 }]);
    expect(graph.nodes.find((item) => item.id === 'module:y')?.provenance.evidence).toEqual([{ file: 'y.ts', line: 1 }]);
  });

  it('stays fast with ten thousand adds of one node', () => {
    const builder = new EvidenceGraphBuilder();
    const started = performance.now();
    for (let index = 0; index < 10_000; index += 1) builder.addNode(node([{ file: `src/m${index}.ts`, line: 1 }]));
    const evidence = builder.build().nodes[0]?.provenance.evidence ?? [];
    expect(evidence).toHaveLength(10_000);
    // Quadratic merging took several seconds here; linear takes milliseconds.
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('gap order', () => {
  // getsentry/sentry: two "Relation target 'seer.SeerRun' was not found" gaps
  // from two files came out in the order extraction finished, so two runs on
  // the same commit wrote different graphs.
  it('is the same whatever order the gaps were added in', () => {
    const gaps = [
      { extractor: 'schema' as const, kind: 'graph-relation-target-unresolved', message: 'Relation target X was not found.', source: { file: 'b.py', line: 3 } },
      { extractor: 'schema' as const, kind: 'graph-relation-target-unresolved', message: 'Relation target X was not found.', source: { file: 'a.py', line: 9 } },
      { extractor: 'schema' as const, kind: 'graph-relation-target-unresolved', message: 'Relation target X was not found.', source: { file: 'a.py', line: 2 } },
      { extractor: 'schema' as const, kind: 'graph-relation-target-unresolved', message: 'Relation target X was not found.' },
    ];
    const build = (order: typeof gaps) => {
      const builder = new EvidenceGraphBuilder();
      for (const gap of order) builder.addGap(gap);
      return JSON.stringify(builder.build().gaps);
    };
    expect(build(gaps)).toBe(build([...gaps].reverse()));
    expect(JSON.parse(build(gaps)).map((gap: { source?: { file: string; line: number } }) => gap.source === undefined ? '-' : `${gap.source.file}:${gap.source.line}`))
      .toEqual(['-', 'a.py:2', 'a.py:9', 'b.py:3']);
  });
});
