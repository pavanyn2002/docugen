import { describe, expect, it } from 'vitest';
import { clusterModules, moduleGraph } from '../src/render/module-clusters.js';
import type { ClusteredGraph, ClusterLimits, ModuleGraph } from '../src/render/module-clusters.js';
import type { ModuleEntry } from '../src/types/entries.js';

const entry = (module: string, imports: readonly string[], extra: Partial<ModuleEntry> = {}): ModuleEntry => ({
  id: `module:${module}`, source: { file: module }, extractionMethod: 'ast', certainty: 'high', module, imports, externals: [], ...extra,
});

/** Small deterministic generator (mulberry32), so a failing case can be repeated from its seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function randomEntries(seed: number): ModuleEntry[] {
  const next = random(seed);
  const names = ['a', 'b', 'c', 'a_b', 'core', 'src', 'main'];
  const modules = new Set<string>();
  const size = 1 + Math.floor(next() * 150);
  for (let index = 0; index < size; index += 1) {
    const depth = Math.floor(next() * 6);
    const dirs = Array.from({ length: depth }, () => names[Math.floor(next() * names.length)] as string);
    modules.add([...dirs, `f${index}.ts`].join('/'));
  }
  const all = [...modules];
  const pick = (): string => all[Math.floor(next() * all.length)] as string;
  return all.map((module) => {
    const imports = [...new Set(Array.from({ length: Math.floor(next() * 5) }, pick))];
    return entry(module, imports, next() < 0.2 && imports.length > 0 ? { inferredImports: [imports[0] as string] } : {});
  });
}

/** The definition the diagram must meet: every original edge, mapped through the clustering. */
function expectLossless(graph: ModuleGraph, clustered: ClusteredGraph, limits: ClusterLimits): void {
  expect([...clustered.clusterOf.keys()].sort()).toEqual([...graph.modules]);
  expect(clustered.clusters.flatMap((cluster) => cluster.modules).sort()).toEqual([...graph.modules]);
  expect(new Set(clustered.clusters.map((cluster) => cluster.id)).size).toBe(clustered.clusters.length);
  expect(clustered.clusters.length).toBeLessThanOrEqual(Math.max(1, limits.maxClusters));

  const mapped = new Map<string, number>();
  const internal = new Map<string, number>();
  for (const edge of graph.edges) {
    const from = clustered.clusterOf.get(edge.from) as string;
    const to = clustered.clusterOf.get(edge.to) as string;
    if (from === to) internal.set(from, (internal.get(from) ?? 0) + 1);
    else mapped.set(`${from} -> ${to}`, (mapped.get(`${from} -> ${to}`) ?? 0) + 1);
  }
  expect(new Map(clustered.edges.map((edge) => [`${edge.from} -> ${edge.to}`, edge.count]))).toEqual(mapped);
  for (const cluster of clustered.clusters) expect(cluster.internalEdges).toBe(internal.get(cluster.id) ?? 0);
  expect(clustered.edges.some((edge) => edge.from === edge.to)).toBe(false);
  const total = clustered.edges.reduce((sum, edge) => sum + edge.count, 0) + clustered.clusters.reduce((sum, cluster) => sum + cluster.internalEdges, 0);
  expect(total).toBe(graph.edges.length);
}

describe('grouping the module graph', () => {
  it('keeps every dependency: the grouped graph is the original one mapped through the clustering', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const graph = moduleGraph(randomEntries(seed));
      for (const splitFiles of [false, true]) {
        for (const maxClusters of [1, 2, 7, 40]) {
          const limits = { maxClusters, maxEdges: Math.floor(maxClusters * 2.5), splitFiles };
          expectLossless(graph, clusterModules(graph, limits), limits);
        }
      }
    }
  });

  it('does not depend on the order modules and imports are given in', () => {
    const entries = randomEntries(42);
    const limits = { maxClusters: 12, maxEdges: 30, splitFiles: false };
    const shuffled = [...entries].reverse().map((item) => ({ ...item, imports: [...item.imports].reverse() }));
    const plain = (graph: ClusteredGraph): unknown => ({ clusters: graph.clusters, edges: graph.edges });
    expect(plain(clusterModules(moduleGraph(shuffled), limits))).toEqual(plain(clusterModules(moduleGraph(entries), limits)));
  });

  it('descends through a chain of single directories to where the code divides', () => {
    const base = 'src/main/java/org/example/shop';
    const parts = ['api', 'service', 'store'];
    const entries = parts.flatMap((part, at) => Array.from({ length: 20 }, (_, index) =>
      entry(`${base}/${part}/C${index}.java`, at + 1 < parts.length ? [`${base}/${parts[at + 1]}/C${index}.java`] : [])));
    const clustered = clusterModules(moduleGraph(entries), { maxClusters: 40, maxEdges: 100, splitFiles: false });
    expect(clustered.clusters.map((cluster) => cluster.path)).toEqual(parts.map((part) => `${base}/${part}`));
    expect(clustered.edges.map((edge) => [edge.from, edge.to, edge.count])).toEqual([
      [`directory:${base}/api`, `directory:${base}/service`, 20],
      [`directory:${base}/service`, `directory:${base}/store`, 20],
    ]);
  });

  it('opens the directory that hides the dependencies and leaves the quiet one closed', () => {
    const entries = [
      ...Array.from({ length: 30 }, (_, index) => entry(`app/d${index % 6}/m${index}.py`, [`app/d${(index + 1) % 6}/m${(index + 1) % 30}.py`])),
      ...Array.from({ length: 30 }, (_, index) => entry(`tools/t${index}/m.py`, ['app/d0/m0.py'])),
    ];
    const clustered = clusterModules(moduleGraph(entries), { maxClusters: 10, maxEdges: 25, splitFiles: false });
    expect(clustered.clusters.map((cluster) => [cluster.path, cluster.modules.length])).toEqual([
      ...Array.from({ length: 6 }, (_, index) => [`app/d${index}`, 5]),
      ['tools', 30],
    ]);
  });

  it('puts what does not fit into one cluster, keeping the parts most dependencies touch', () => {
    const entries = Array.from({ length: 50 }, (_, index) =>
      entry(`pkg/p${String(index).padStart(2, '0')}/a.go`, index > 0 && index < 4 ? ['pkg/p00/a.go'] : []));
    const graph = moduleGraph(entries);
    const limits = { maxClusters: 6, maxEdges: 15, splitFiles: false };
    const clustered = clusterModules(graph, limits);
    expectLossless(graph, clustered, limits);
    expect(clustered.clusters.find((cluster) => cluster.kind === 'rest')).toMatchObject({ path: 'pkg' });
    expect(clustered.clusters.filter((cluster) => cluster.kind !== 'rest').map((cluster) => cluster.path))
      .toEqual(expect.arrayContaining(['pkg/p00/a.go', 'pkg/p01/a.go', 'pkg/p02/a.go', 'pkg/p03/a.go']));
  });

  it('opens in part a directory that holds nearly everything and is too dense to open in full', () => {
    const apps = Array.from({ length: 20 }, (_, index) => `site/app${String(index).padStart(2, '0')}/m.py`);
    const entries = [...apps.map((app) => entry(app, apps.filter((other) => other !== app))), entry('tools/run.py', []), entry('contrib/x.py', [])];
    const graph = moduleGraph(entries);
    const limits = { maxClusters: 40, maxEdges: 100, splitFiles: false };
    const clustered = clusterModules(graph, limits);
    expectLossless(graph, clustered, limits);
    expect(clustered.edges.length).toBeGreaterThan(50);
    expect(clustered.edges.length).toBeLessThanOrEqual(100);
    expect(clustered.clusters.find((cluster) => cluster.kind === 'rest')).toMatchObject({ path: 'site' });
  });

  it('tells a package directory from its subpackages', () => {
    const unit = { language: 'go' as const, unit: 'package' as const };
    const entries = [
      entry('.', ['models'], unit), entry('models', ['models/db'], unit), entry('models/db', [], unit), entry('models/user', ['models/db'], unit),
    ];
    const clustered = clusterModules(moduleGraph(entries), { maxClusters: 40, maxEdges: 100, splitFiles: false });
    expect(clustered.edges.map((edge) => `${edge.from} > ${edge.to}`)).toEqual([
      'module:. > module:models', 'module:models > module:models/db', 'module:models/user > module:models/db',
    ]);
  });
});
