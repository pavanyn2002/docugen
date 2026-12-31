import type { DepsResult, ModuleCoverage } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';
import { clusterModules, moduleGraph, subgraph } from './module-clusters.js';
import type { ClusteredGraph, ModuleCluster, ModuleGraph } from './module-clusters.js';
import { DIAGRAM_HEADER, label } from './mermaid-text.js';
import { safeNodeId } from './mermaid-validate.js';

/**
 * The module diagrams: one overview, and one detail diagram for each cluster
 * that hides enough dependencies to be worth opening.
 */

/** Diagrams of single clusters, relative to the output directory. */
export const MODULE_DIAGRAM_DIR = 'diagrams/modules';

/** More arrows than this per node is a hairball: opening a cluster stops there. */
const EDGES_PER_NODE = 2.5;
/** Mermaid refuses a diagram with 500 edges, so none is ever written with more than this. */
const MAX_DRAWN_EDGES = 450;
/** A cluster with fewer hidden dependencies than this has nothing to show in a diagram. */
const MIN_DETAIL_EDGES = 5;
const MAX_DETAIL_DIAGRAMS = 12;
const MAX_CYCLES_LISTED = 10;

export interface ModuleDetail {
  readonly cluster: ModuleCluster;
  /** Relative to the output directory. */
  readonly file: string;
  readonly contents: string;
}

export interface ModuleGraphView {
  readonly graph: ModuleGraph;
  /** Absent when every module fits in the overview. */
  readonly clustered?: ClusteredGraph;
  readonly overview: string;
  readonly details: readonly ModuleDetail[];
}

interface DrawnNode { readonly key: string; readonly text: string }
interface DrawnEdge { readonly from: string; readonly to: string; readonly inferred: boolean; readonly count?: number }

export function buildModuleGraphView(deps: DepsResult | undefined, maxNodes: number): ModuleGraphView {
  const graph = moduleGraph(deps?.entries ?? []);
  const cycles = deps?.cycles ?? [];
  const coverage = deps?.coverage ?? [];
  if (graph.modules.length === 0) {
    return { graph, details: [], overview: `${DIAGRAM_HEADER}\ngraph LR\n  empty[${label(emptyReason(coverage))}]\n` };
  }

  const comments = coverage.some((item) => item.status === 'unsupported')
    ? [`Not read: ${unsupportedText(coverage)}.`]
    : [];
  if (graph.modules.length <= maxNodes) {
    const overview = draw({
      nodes: graph.modules.map((module) => ({ key: module, text: moduleName(module) })),
      edges: graph.edges,
      comments,
      notes: graph.edges.length === 0 && graph.modules.length > 1 ? [noEdgesReason(coverage)] : [],
      cycles,
    });
    return { graph, overview, details: [] };
  }

  const clustered = clusterModules(graph, limitsFor(maxNodes, false));
  const inside = clustered.clusters.reduce((total, cluster) => total + cluster.internalEdges, 0);
  const details = detailDiagrams(graph, clustered, cycles, maxNodes);
  const overview = draw({
    nodes: clustered.clusters.map((cluster) => ({ key: cluster.id, text: clusterText(cluster, cycles) })),
    edges: clustered.edges,
    comments: [
      `${graph.modules.length} modules exceeded the ${maxNodes}-node budget;`,
      `collapsed to ${clustered.clusters.length} clusters by directory. A number on an arrow counts the module dependencies it stands for.`,
      `${graph.edges.length} module dependencies: ${graph.edges.length - inside} between clusters, ${inside} inside one (see modules.md).`,
      ...comments,
    ],
    notes: graph.edges.length === 0 ? [noEdgesReason(coverage)] : [],
    cycles,
  });
  return { graph, clustered, overview, details };
}

/** The overview diagram on its own. */
export function renderModules(deps: DepsResult | undefined, maxNodes: number): string {
  return buildModuleGraphView(deps, maxNodes).overview;
}

const limitsFor = (maxNodes: number, splitFiles: boolean): Parameters<typeof clusterModules>[1] => ({
  maxClusters: maxNodes,
  maxEdges: Math.floor(maxNodes * EDGES_PER_NODE),
  splitFiles,
});

/** `Shop.Api/Shop.Api.csproj` says its name twice; the directory says it once. */
const moduleName = (module: string): string => module.replace(/(^|\/)([^/]+)\/\2\.(?:cs|fs|vb)proj$/, '$1$2');

/** How a cluster is named, wherever it appears. */
export function clusterName(cluster: ModuleCluster, relativeTo = ''): string {
  const path = relativeTo !== '' && cluster.path.startsWith(`${relativeTo}/`) ? cluster.path.slice(relativeTo.length + 1) : cluster.path;
  if (cluster.kind === 'module') return moduleName(path);
  const base = path === '' ? 'repository root' : path;
  if (cluster.kind === 'files') return `${base} (own files)`;
  return cluster.kind === 'rest' ? `${base} (everything else)` : base;
}

export function cyclesInside(cluster: ModuleCluster, cycles: readonly (readonly string[])[]): number {
  const modules = new Set(cluster.modules);
  return cycles.filter((cycle) => cycle.every((module) => modules.has(module))).length;
}

function clusterText(cluster: ModuleCluster, cycles: readonly (readonly string[])[], relativeTo = ''): string {
  const name = clusterName(cluster, relativeTo);
  if (cluster.kind === 'module') return name;
  const inside = cyclesInside(cluster, cycles);
  return `${name}: ${cluster.modules.length} modules${inside === 0 ? '' : `, ${inside} import cycle${inside === 1 ? '' : 's'} inside`}`;
}

export function unsupportedText(coverage: readonly ModuleCoverage[]): string {
  return coverage
    .filter((item) => item.status === 'unsupported')
    .map((item) => `${item.language} (${item.files} file${item.files === 1 ? '' : 's'})`)
    .join(', ');
}

/** Three different facts look the same as an empty diagram, so it says which one holds. */
function emptyReason(coverage: readonly ModuleCoverage[]): string {
  const unsupported = unsupportedText(coverage);
  if (unsupported !== '') return `No modules were extracted: docgen does not read imports in ${unsupported}`;
  const read = coverage.filter((item) => item.files > 0);
  if (read.length > 0) {
    return `No modules were extracted: ${read.map((item) => `${item.files} ${item.language} file(s) found, none in a module`).join('; ')}`;
  }
  return 'No modules were extracted: no source file in a language docgen reads imports in';
}

function noEdgesReason(coverage: readonly ModuleCoverage[]): string {
  const sum = (key: 'external' | 'unresolved'): number => coverage.reduce((total, item) => total + item[key], 0);
  if (sum('unresolved') > 0) {
    return `No dependency was resolved: ${sum('unresolved')} import(s) point inside the repository and match no scanned file`;
  }
  return sum('external') > 0
    ? `No dependency between these modules was found: all ${sum('external')} import(s) name something outside the repository`
    : 'No dependency between these modules was found';
}

function detailDiagrams(
  graph: ModuleGraph,
  clustered: ClusteredGraph,
  cycles: readonly (readonly string[])[],
  maxNodes: number,
): readonly ModuleDetail[] {
  const used = new Set<string>();
  return clustered.clusters
    .filter((cluster) => cluster.internalEdges >= MIN_DETAIL_EDGES)
    .sort((a, b) => b.internalEdges - a.internalEdges || compareStrings(a.id, b.id))
    .slice(0, MAX_DETAIL_DIAGRAMS)
    .sort((a, b) => compareStrings(a.id, b.id))
    .map((cluster) => {
      const inner = subgraph(graph, cluster.modules);
      const detail = clusterModules(inner, limitsFor(maxNodes, true));
      const own = cycles.filter((cycle) => cycle.every((module) => detail.clusterOf.has(module)));
      const base = cluster.path;
      const hidden = detail.clusters.reduce((total, item) => total + item.internalEdges, 0);
      const crossing = clustered.edges.reduce(
        (total, edge) => ({
          out: total.out + (edge.from === cluster.id ? edge.count : 0),
          in: total.in + (edge.to === cluster.id ? edge.count : 0),
        }),
        { in: 0, out: 0 },
      );
      return {
        cluster,
        file: `${MODULE_DIAGRAM_DIR}/${uniqueFileName(cluster, used)}.mmd`,
        contents: draw({
          nodes: detail.clusters.map((item) => ({ key: item.id, text: clusterText(item, own, base) })),
          edges: detail.edges,
          comments: [
            `Inside ${commentText(clusterName(cluster))}: ${cluster.modules.length} modules, ${cluster.internalEdges} dependencies between them.`,
            ...(hidden === 0 ? [] : [`${hidden} of these are inside one of the groups below and are not drawn.`]),
            `Not drawn: ${crossing.out} dependencies on modules outside, ${crossing.in} from outside. See ../modules.mmd.`,
          ],
          notes: [],
          cycles: own,
        }),
      };
    });
}

function uniqueFileName(cluster: ModuleCluster, used: Set<string>): string {
  const suffix = cluster.kind === 'files' ? '-files' : cluster.kind === 'rest' ? '-rest' : '';
  const slug = cluster.path.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(-80).replace(/^-/, '');
  const base = `${slug === '' ? 'root' : slug}${suffix}`;
  let name = base;
  // Compared without case: two names that differ only in case are one file on Windows and macOS.
  for (let next = 2; used.has(name.toLowerCase()); next += 1) name = `${base}-${next}`;
  used.add(name.toLowerCase());
  return name;
}

/** A path inside a `%%` comment must stay on its line. */
const commentText = (value: string): string => value.replace(/[\r\n]+/g, ' ');

function draw(args: {
  readonly nodes: readonly DrawnNode[];
  readonly edges: readonly DrawnEdge[] | ClusteredGraph['edges'];
  readonly comments: readonly string[];
  readonly notes: readonly string[];
  readonly cycles: readonly (readonly string[])[];
}): string {
  const lines = [DIAGRAM_HEADER, 'graph LR', ...args.comments.map((comment) => `  %% ${comment}`)];

  // `a/b` and `a_b` are different modules with the same identifier-safe form.
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const node of args.nodes) {
    const base = safeNodeId('m', node.key.replace(/^(?:directory|module):/, ''));
    let id = base;
    for (let next = 2; used.has(id); next += 1) id = `${base}_${next}`;
    used.add(id);
    ids.set(node.key, id);
    lines.push(`  ${id}[${label(node.text)}]`);
  }

  const byWeight = [...args.edges].sort((a, b) =>
    (b.count ?? 1) - (a.count ?? 1) || compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  const drawn = byWeight.slice(0, MAX_DRAWN_EDGES);
  const omitted = byWeight.slice(MAX_DRAWN_EDGES);
  lines.push(...drawn.map((edge) => {
    const isInferred = typeof edge.inferred === 'number' ? edge.inferred === edge.count : edge.inferred;
    const arrow = isInferred ? '-.->' : '-->';
    return `  ${ids.get(edge.from)} ${arrow} ${edge.count === undefined || edge.count === 1 ? '' : `|${label(String(edge.count))}| `}${ids.get(edge.to)}`;
  }).sort());

  const notes = [...args.notes];
  if (omitted.length > 0) {
    notes.push(
      `${omitted.length} further arrows, standing for ${omitted.reduce((total, edge) => total + (edge.count ?? 1), 0)} dependencies, are not drawn`,
    );
  }
  notes.forEach((text, index) => lines.push(`  note_${index + 1}[${label(text)}]`));

  // A cycle is the one thing in this graph worth highlighting on sight.
  if (args.cycles.length > 0) {
    lines.push(`  %% ${args.cycles.length} import cycle(s) detected:`);
    for (const cycle of args.cycles.slice(0, MAX_CYCLES_LISTED)) {
      lines.push(`  %%   ${commentText([...cycle, cycle[0]].join(' -> '))}`);
    }
    if (args.cycles.length > MAX_CYCLES_LISTED) lines.push(`  %%   and ${args.cycles.length - MAX_CYCLES_LISTED} more`);
  }
  if (args.edges.some((edge) => (typeof edge.inferred === 'number' ? edge.inferred > 0 : edge.inferred))) {
    lines.push('  %% A dotted arrow was resolved by convention only, not by a declaration.');
  }
  return `${lines.join('\n')}\n`;
}
