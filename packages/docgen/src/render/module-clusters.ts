import type { ModuleEntry } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';

/**
 * Grouping a module graph that is too large to draw.
 *
 * Every module belongs to exactly one cluster, and every edge of the original
 * graph is counted exactly once: on the edge between two clusters, or inside
 * one. Nothing is dropped here, so the counts of a grouped diagram always add
 * up to the graph it was made from.
 *
 * Clusters follow the directory tree, but not to a fixed depth. A fixed depth
 * put all of `mealie/`, or all of `core/src/main/java/...`, into one box, and
 * every dependency disappeared inside it. The tree is opened where the most
 * dependencies are hidden, for as long as the result stays readable.
 */

export interface ModuleEdge {
  readonly from: string;
  readonly to: string;
  readonly inferred: boolean;
}

export interface ModuleGraph {
  /** Sorted, unique. */
  readonly modules: readonly string[];
  /** Unique by (from, to), never from a module to itself. */
  readonly edges: readonly ModuleEdge[];
  /** Directory each module is grouped under. */
  readonly directoryOf: ReadonlyMap<string, string>;
}

export interface ModuleCluster {
  /** Unique within one clustering: what edges refer to. */
  readonly id: string;
  /**
   * `directory`: everything below `path`. `files`: only the modules directly in
   * `path`, whose subdirectories are clusters of their own. `module`: a single
   * module. `rest`: what is left of `path` when it has more parts than fit.
   */
  readonly kind: 'directory' | 'files' | 'module' | 'rest';
  readonly path: string;
  readonly modules: readonly string[];
  /** Dependencies between two modules of this cluster, which the grouped graph does not show. */
  readonly internalEdges: number;
}

export interface ClusterEdge {
  readonly from: string;
  readonly to: string;
  /** How many module dependencies this edge stands for. */
  readonly count: number;
  /** How many of them were resolved by convention. */
  readonly inferred: number;
}

export interface ClusteredGraph {
  readonly clusters: readonly ModuleCluster[];
  readonly edges: readonly ClusterEdge[];
  readonly clusterOf: ReadonlyMap<string, string>;
}

export interface ClusterLimits {
  readonly maxClusters: number;
  /** Opening a directory stops before the grouped graph has more edges than this. */
  readonly maxEdges: number;
  /** Whether the modules of one directory may become clusters of their own. */
  readonly splitFiles: boolean;
}

/** The graph behind the diagrams: imported modules without an entry of their own are kept as nodes. */
export function moduleGraph(entries: readonly ModuleEntry[]): ModuleGraph {
  const directoryOf = new Map<string, string>();
  const parent = (module: string): string => (module.includes('/') ? module.slice(0, module.lastIndexOf('/')) : '');
  for (const entry of entries) {
    // A Go package is a directory, so it sits in itself, next to its subpackages.
    directoryOf.set(entry.module, entry.unit !== 'package' ? parent(entry.module) : entry.module === '.' ? '' : entry.module);
  }
  const edges = new Map<string, ModuleEdge>();
  for (const entry of entries) {
    const inferred = new Set(entry.inferredImports ?? []);
    for (const to of entry.imports) {
      if (to === entry.module) continue;
      if (!directoryOf.has(to)) directoryOf.set(to, parent(to));
      edges.set(`${entry.module}\0${to}`, { from: entry.module, to, inferred: inferred.has(to) });
    }
  }
  return {
    modules: [...directoryOf.keys()].sort(compareStrings),
    edges: [...edges.values()].sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to)),
    directoryOf,
  };
}

/** The part of a graph between the given modules. */
export function subgraph(graph: ModuleGraph, modules: readonly string[]): ModuleGraph {
  const kept = new Set(modules);
  return {
    modules: graph.modules.filter((module) => kept.has(module)),
    edges: graph.edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to)),
    directoryOf: graph.directoryOf,
  };
}

interface Directory {
  readonly path: string;
  readonly children: Map<string, Directory>;
  readonly direct: string[];
}

type Part = Pick<ModuleCluster, 'kind' | 'path' | 'modules'> & {
  readonly directory?: Directory;
  /** For `rest`: what was opened. A directory and its own files can each leave one, at the same path. */
  readonly restOf?: ModuleCluster['kind'];
};

/** A partly opened directory shows at least this many parts, or it is not worth opening. */
const MIN_PARTS = 5;
/** A cluster hiding less than this share of all dependencies is left closed. */
const WORTH_OPENING = 0.02;
/** A cluster hiding more than this share is opened in part when it cannot be opened in full. */
const MOST_OF_IT = 0.3;

function directoryTree(graph: ModuleGraph): Directory {
  const root: Directory = { path: '', children: new Map(), direct: [] };
  for (const module of graph.modules) {
    let current = root;
    for (const segment of (graph.directoryOf.get(module) ?? '').split('/').filter((part) => part !== '')) {
      let next = current.children.get(segment);
      if (next === undefined) {
        next = { path: current.path === '' ? segment : `${current.path}/${segment}`, children: new Map(), direct: [] };
        current.children.set(segment, next);
      }
      current = next;
    }
    current.direct.push(module);
  }
  return root;
}

function modulesBelow(directory: Directory): string[] {
  const found: string[] = [];
  const queue = [directory];
  for (let next = 0; next < queue.length; next += 1) {
    const current = queue[next] as Directory;
    for (const module of current.direct) found.push(module);
    queue.push(...current.children.values());
  }
  return found.sort(compareStrings);
}

/** A directory as a part, named by where its content really starts: `io/aiven/klaw`, not `io`. */
function directoryPart(directory: Directory): Part {
  let current = directory;
  while (current.direct.length === 0 && current.children.size === 1) current = [...current.children.values()][0] as Directory;
  if (current.children.size === 0) return filesPart(current.path, current.direct, 'directory');
  return { kind: 'directory', path: current.path, modules: modulesBelow(current), directory: current };
}

function filesPart(path: string, modules: readonly string[], kind: 'files' | 'directory'): Part {
  const only = modules.length === 1 ? modules[0] : undefined;
  return only === undefined ? { kind, path, modules } : { kind: 'module', path: only, modules };
}

function partsOf(part: Part, splitFiles: boolean): readonly Part[] {
  if (part.directory !== undefined) {
    const children = [...part.directory.children.values()].map(directoryPart);
    return part.directory.direct.length === 0
      ? children
      : [filesPart(part.directory.path, part.directory.direct, 'files'), ...children];
  }
  if (part.kind === 'module' || part.kind === 'rest' || !splitFiles) return [];
  return part.modules.map((module) => ({ kind: 'module', path: module, modules: [module] }));
}

const partId = (part: Part): string => `${part.kind}${part.restOf === undefined ? '' : `-${part.restOf}`}:${part.path}`;

/** Keep the parts most dependencies touch, and put the others together. */
function withinBudget(parent: Part, parts: readonly Part[], slots: number, graph: ModuleGraph): readonly Part[] {
  if (parts.length <= slots) return parts;
  const owner = new Map<string, Part>();
  for (const part of parts) for (const module of part.modules) owner.set(module, part);
  const weight = new Map<Part, number>();
  for (const edge of graph.edges) {
    for (const part of new Set([owner.get(edge.from), owner.get(edge.to)])) {
      if (part !== undefined) weight.set(part, (weight.get(part) ?? 0) + 1);
    }
  }
  const ranked = [...parts].sort((a, b) =>
    (weight.get(b) ?? 0) - (weight.get(a) ?? 0) || b.modules.length - a.modules.length || compareStrings(partId(a), partId(b)));
  const kept = ranked.slice(0, slots - 1);
  const rest = ranked.slice(slots - 1).flatMap((part) => part.modules).sort(compareStrings);
  return [...kept, { kind: 'rest', path: parent.path, modules: rest, restOf: parent.kind }];
}

interface Counts {
  readonly internal: ReadonlyMap<string, number>;
  readonly between: ReadonlyMap<string, ClusterEdge>;
  readonly clusterOf: ReadonlyMap<string, string>;
}

function count(graph: ModuleGraph, parts: readonly Part[]): Counts {
  const clusterOf = new Map<string, string>();
  for (const part of parts) for (const module of part.modules) clusterOf.set(module, partId(part));
  const internal = new Map<string, number>();
  const between = new Map<string, ClusterEdge>();
  for (const edge of graph.edges) {
    const from = clusterOf.get(edge.from) as string;
    const to = clusterOf.get(edge.to) as string;
    if (from === to) {
      internal.set(from, (internal.get(from) ?? 0) + 1);
      continue;
    }
    const key = `${from}\0${to}`;
    const known = between.get(key);
    between.set(key, { from, to, count: (known?.count ?? 0) + 1, inferred: (known?.inferred ?? 0) + (edge.inferred ? 1 : 0) });
  }
  return { internal, between, clusterOf };
}

export function clusterModules(graph: ModuleGraph, limits: ClusterLimits): ClusteredGraph {
  let parts: readonly Part[] = graph.modules.length === 0 ? [] : [directoryPart(directoryTree(graph))];
  let counts = count(graph, parts);
  const closed = new Set<string>();

  // Each round opens one cluster or closes it for good, so the loop ends.
  for (;;) {
    const only = parts.length === 1;
    const hidden = (part: Part): number => counts.internal.get(partId(part)) ?? 0;
    const next = parts
      .filter((part) => !closed.has(partId(part)))
      // One cluster holding everything is always opened, even when nothing depends on anything.
      .filter((part) => only || hidden(part) > Math.max(1, graph.edges.length * WORTH_OPENING))
      .map((part) => ({ part, hidden: hidden(part), id: partId(part) }))
      .sort((a, b) => b.hidden - a.hidden || compareStrings(a.id, b.id))[0]?.part;
    if (next === undefined) break;

    const slots = limits.maxClusters - (parts.length - 1);
    const pieces = partsOf(next, limits.splitFiles || only);
    if (pieces.length < 2 || slots < 2 || (!only && pieces.length > slots && slots < MIN_PARTS)) {
      closed.add(partId(next));
      continue;
    }
    const others = parts.filter((part) => part !== next);
    // When opening everything draws too many arrows, a cluster that hides a
    // large share of the graph still shows its busiest parts: one box holding
    // all of it would say nothing. Any other cluster is better left closed.
    const swallows = only || hidden(next) > graph.edges.length * MOST_OF_IT;
    let opened: readonly Part[] | undefined;
    let openedCounts = counts;
    for (let shown = Math.min(slots, pieces.length); opened === undefined && shown >= 2; shown -= 1) {
      const candidate = [...others, ...withinBudget(next, pieces, shown, graph)];
      openedCounts = count(graph, candidate);
      if (openedCounts.between.size <= limits.maxEdges || (only && shown <= MIN_PARTS)) opened = candidate;
      else if (!swallows || shown <= MIN_PARTS) break;
    }
    if (opened === undefined) {
      closed.add(partId(next));
      continue;
    }
    parts = opened;
    counts = openedCounts;
  }

  return {
    clusters: parts
      .map((part) => ({
        id: partId(part), kind: part.kind, path: part.path, modules: part.modules,
        internalEdges: counts.internal.get(partId(part)) ?? 0,
      }))
      .sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.id, b.id)),
    edges: [...counts.between.values()].sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to)),
    clusterOf: counts.clusterOf,
  };
}
