import type { Gap, GenerationContext } from '../../types/core.js';
import type { DepsResult, ModuleCoverage } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { cell, note, renderFrontMatter, section, sourceLink, table } from '../markdown.js';
import type { ClusterEdge, ModuleCluster } from '../module-clusters.js';
import { clusterName, cyclesInside } from '../module-graph.js';
import type { ModuleGraphView } from '../module-graph.js';

export const MODULES_PAGE = 'modules.md';

const MAX_DEPENDENCIES = 25;
const MAX_GAPS = 50;

/**
 * modules.md: what the grouped module diagram stands for.
 *
 * Written only when the graph is too large to draw module by module. Every
 * table is bounded, and says how much it leaves out.
 */
export function renderModulesPage(args: {
  readonly deps: DepsResult;
  readonly view: ModuleGraphView & { readonly clustered: NonNullable<ModuleGraphView['clustered']> };
  readonly context: GenerationContext;
  readonly outDir: string;
}): string {
  const { deps, view, context, outDir } = args;
  const { clusters, edges } = view.clustered;
  const inside = clusters.reduce((total, cluster) => total + cluster.internalEdges, 0);
  const total = view.graph.edges.length;
  const inferred = view.graph.edges.filter((edge) => edge.inferred).length;

  let body = renderFrontMatter({ title: 'Module dependencies', confidence: 'verified', context });
  body += '# Module dependencies\n\n';
  body +=
    `${view.graph.modules.length} modules and ${total} dependencies between them are too many for one readable diagram, ` +
    `so [the diagram](diagrams/modules.mmd) groups them by directory into ${clusters.length} clusters. ` +
    `${total - inside} dependencies cross from one cluster to another and are all counted on its arrows. ` +
    `${inside} stay inside a cluster.\n\n`;
  body += note([
    'A dependency is an import or a project reference written in the source. It does not show that one',
    'service calls another at run time.',
    ...(inferred === 0 ? [] : [`${inferred} of the dependencies were resolved through a language or framework convention and are less certain.`]),
  ]);

  body += section('What was read', table(
    [
      { header: 'Language', render: (row: ModuleCoverage) => cell(row.language) },
      { header: 'Files', render: (row: ModuleCoverage) => String(row.files) },
      { header: 'Modules', render: (row: ModuleCoverage) => (row.status === 'read' ? String(row.modules) : '**not read**') },
      { header: 'Dependencies', render: (row: ModuleCoverage) => (row.status === 'read' ? String(row.internal) : '—') },
      { header: 'External imports', render: (row: ModuleCoverage) => (row.status === 'read' ? String(row.external) : '—') },
      { header: 'Unresolved', render: (row: ModuleCoverage) => (row.status === 'read' ? String(row.unresolved) : '—') },
      { header: 'Note', render: (row: ModuleCoverage) => cell(row.note) },
    ],
    deps.coverage ?? [],
  ));

  const detailOf = new Map(view.details.map((detail) => [detail.cluster.id, detail.file]));
  const sum = (id: string, end: 'from' | 'to'): number =>
    edges.reduce((count, edge) => count + (edge[end] === id ? edge.count : 0), 0);
  const withoutDetail = clusters.filter((cluster) => cluster.internalEdges > 0 && !detailOf.has(cluster.id));
  body += section('Clusters', `${table(
    [
      { header: 'Cluster', render: (row: ModuleCluster) => `\`${clusterName(row)}\`` },
      { header: 'Modules', render: (row: ModuleCluster) => String(row.modules.length) },
      { header: 'Depends on others', render: (row: ModuleCluster) => String(sum(row.id, 'from')) },
      { header: 'Others depend on it', render: (row: ModuleCluster) => String(sum(row.id, 'to')) },
      { header: 'Inside', render: (row: ModuleCluster) => String(row.internalEdges) },
      { header: 'Import cycles inside', render: (row: ModuleCluster) => String(cyclesInside(row, deps.cycles)) },
      {
        header: 'Detail',
        render: (row: ModuleCluster) => {
          const file = detailOf.get(row.id);
          return file === undefined ? '—' : `[diagram](${file})`;
        },
      },
    ],
    clusters,
  )}${withoutDetail.length === 0
    ? ''
    : `\n${withoutDetail.length} cluster(s) with ${withoutDetail.reduce((count, cluster) => count + cluster.internalEdges, 0)} ` +
      'dependencies inside have no diagram of their own.\n'}`);

  const nameOf = new Map(clusters.map((cluster) => [cluster.id, clusterName(cluster)]));
  const strongest = [...edges].sort((a, b) => b.count - a.count || compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  body += section('Strongest dependencies between clusters', `${table(
    [
      { header: 'From', render: (row: ClusterEdge) => `\`${nameOf.get(row.from)}\`` },
      { header: 'To', render: (row: ClusterEdge) => `\`${nameOf.get(row.to)}\`` },
      { header: 'Dependencies', render: (row: ClusterEdge) => String(row.count) },
    ],
    strongest.slice(0, MAX_DEPENDENCIES),
  )}${omitted(strongest.length - MAX_DEPENDENCIES, 'pairs of clusters are in the diagram only')}`);

  if (deps.gaps.length > 0) {
    body += section(`Not determined (${deps.gaps.length})`, `${table(
      [
        { header: 'Kind', render: (gap: Gap) => `\`${gap.kind}\`` },
        { header: 'Detail', render: (gap: Gap) => cell(gap.message) },
        { header: 'Source', render: (gap: Gap) => sourceLink(gap.source, outDir) },
      ],
      deps.gaps.slice(0, MAX_GAPS),
    )}${omitted(deps.gaps.length - MAX_GAPS, 'are listed by `docgen extract --json`')}`);
  }
  return body;
}

const omitted = (count: number, text: string): string => (count <= 0 ? '' : `\n${count} more ${text}.\n`);
