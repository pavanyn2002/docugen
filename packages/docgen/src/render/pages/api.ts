import type { GenerationContext } from '../../types/core.js';
import type { EndpointEntry, EndpointsResult } from '../../types/entries.js';
import type { StackReport } from '../../detect/stack.js';
import { laneOf, renderGaps, renderInapplicable, renderProvenance, renderUnsupportedForPage } from '../common.js';
import { certaintyBadge, code, note, renderFrontMatter, section, sourceLink, table, warning } from '../markdown.js';
import type { Surface } from '../../surface/types.js';
import { workspaceLabel } from '../../detect/ownership.js';
import { isProtocolEntry, renderGrpcServices, renderRealtime } from './api-protocols.js';
import { shapeLinks } from './api-shapes.js';
import { accessNote, guardLabels, renderAccess } from './api-access.js';

/** api.md — every endpoint the service serves, grouped by resource. */
export function renderApiPage(args: {
  result: EndpointsResult;
  stack: StackReport;
  context: GenerationContext;
  outDir: string;
  surfaces: readonly Surface[];
  surfaceNotes: readonly string[];
}): string {
  const { result, stack, context, outDir } = args;
  const head = renderFrontMatter({ title: 'API', confidence: laneOf(result), context });
  if (!result.applicable) return `${head}# API endpoints\n\n${renderInapplicable(result, stack, outDir)}`;

  let body = `${head}# API endpoints\n\n`;
  body += renderProvenance(result);
  body += renderUnsupportedForPage(stack, 'endpoints', (id) =>
    ['fastify', 'medusa', 'fastapi', 'flask', 'rails', 'laravel', 'spring-boot'].includes(id));

  const specChecked = result.detected.includes('openapi-spec');
  if (specChecked && result.openapi !== undefined) {
    const summary = result.openapi;
    const hiddenFromSpec = result.entries.filter((entry) => entry.specExcluded === true && entry.specStatus !== undefined).length;
    body += section('OpenAPI comparison', table(
      [
        { header: 'Result', render: (row: { label: string; count: number }) => row.label },
        { header: 'Count', render: (row: { label: string; count: number }) => String(row.count) },
      ],
      [
        { label: 'Operations compared in an applicable runtime', count: summary.operationsCompared },
        { label: 'Code endpoints absent from the applicable spec', count: summary.codeEndpointsAbsent },
        // Shown only when present, so pages of repositories without hidden routes do not change.
        ...(hiddenFromSpec > 0
          ? [{ label: 'Code endpoints hidden from the spec on purpose (`_hidden_` below)', count: hiddenFromSpec }]
          : []),
        { label: 'Spec operations without handlers', count: summary.specOperationsWithoutHandlers },
        { label: 'Operations skipped because scope was ambiguous', count: summary.operationsSkippedAmbiguous },
        { label: 'Distinct ambiguous source documents', count: summary.ambiguousDocuments },
      ],
    ));
    if (summary.operationsSkippedAmbiguous > 0) {
      body += warning([
        'The API specification was **partially cross-checked**. Ambiguous operations were left unannotated;',
        'docgen did not compare them globally or assign them to a guessed application.',
      ]);
    } else if (summary.codeEndpointsAbsent > 0 || summary.specOperationsWithoutHandlers > 0) {
      body += warning([
        'The applicable API documents were cross-checked against their runtime applications. The code is what runs;',
        'the specification is not treated as authoritative. See the findings below for disagreements.',
      ]);
    }
  }

  // Middleware every route of an application runs first (app-wide `use()`,
  // global guards) is shown once instead of on every row; directus listed the
  // same fifteen names on all 302 routes, burying the one guard per route
  // that differs. A row still says when shared middleware applies, so no row
  // reads as unprotected because its guards moved up.
  // gRPC methods and realtime connections have their own sections below the HTTP table.
  const httpEntries = result.entries.filter((entry) => !isProtocolEntry(entry));
  const protocolEntries = result.entries.filter(isProtocolEntry);
  const shared = sharedMiddleware(httpEntries);
  // Shapes whose fields were read are listed once below; endpoint rows link to them.
  const shapes = shapeLinks(result, outDir);
  const ownMiddleware = (entry: EndpointEntry): readonly string[] =>
    entry.middleware.slice(shared.get(entry.application ?? '')?.length ?? 0);

  const columns = [
    ...(httpEntries.some((entry) => entry.workspace !== undefined)
      ? [{ header: 'Workspace', render: (entry: EndpointEntry) => code(workspaceLabel(entry.workspace ?? '')) }]
      : []),
    ...(new Set(httpEntries.map((entry) => entry.application).filter(Boolean)).size > 1
      ? [{ header: 'Application', render: (entry: EndpointEntry) => code(applicationLabel(entry)) }]
      : []),
    { header: 'Method', render: (entry: EndpointEntry) => `\`${entry.method}\`` },
    { header: 'Path', render: (entry: EndpointEntry) => code(entry.path) },
    {
      header: 'Middleware',
      render: (entry: EndpointEntry) => {
        const note = accessNote(entry);
        const own = [...guardLabels(entry, ownMiddleware(entry)), ...(note === undefined ? [] : [note])];
        if ((shared.get(entry.application ?? '')?.length ?? 0) === 0) return own.length === 0 ? '—' : own.join(', ');
        return own.length === 0 ? '_shared only_' : ['_shared_', ...own].join(', ');
      },
    },
    {
      header: 'Request',
      render: (entry: EndpointEntry) => shapes.cell(entry.requestShape),
    },
    // Shown only when a reader names response shapes, so other pages do not change.
    ...(httpEntries.some((entry) => entry.responseShape !== undefined)
      ? [{ header: 'Response', render: (entry: EndpointEntry) => shapes.cell(entry.responseShape) }]
      : []),
    ...(specChecked ? [{
      header: 'In spec',
      render: (entry: EndpointEntry) =>
        entry.specStatus === 'match' ? 'yes'
          : entry.specExcluded === true ? '_hidden_'
          : entry.specStatus === undefined ? '—' : '**no**',
    }] : []),
    {
      header: 'Source',
      render: (entry: EndpointEntry) =>
        `${sourceLink(entry.handler ?? entry.source, outDir)}${certaintyBadge(entry.certainty)}${entry.path.includes('${') || entry.finalPathResolved === false ? ' `path unresolved`' : ''}`,
    },
  ];

  const byId = new Map(result.entries.map((entry) => [entry.id, entry]));
  const grouped = new Set<string>();
  const endpointSurfaces = args.surfaces.filter((surface) => surface.endpoints.length > 0);
  if (args.surfaceNotes.length > 0) body += note(args.surfaceNotes);
  if (shared.size > 0) {
    const multiple = new Set(httpEntries.map((entry) => entry.application ?? '')).size > 1;
    body += section('Middleware shared by every route', [
      'Every route of the application runs these first, in this order. Rows marked _shared_ run them, then',
      'the middleware listed on the row.',
      '',
      ...[...shared.entries()].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([application, names]) =>
        `- ${multiple ? `${code(applicationLabel({ application: application === '' ? undefined : application } as EndpointEntry))}: ` : ''}` +
        names.map((name) => `\`${name}\``).join(', ')),
      '',
    ].join('\n'));
  }
  body += renderGatewayPolicies(result, outDir);
  body += renderAccess(result.entries, outDir);
  // A repository that serves only gRPC or realtime endpoints has no HTTP table.
  if (httpEntries.length > 0 || protocolEntries.length === 0) body += section(`Endpoints (${httpEntries.length})`, '');
  for (const surface of endpointSurfaces) {
    const rows = surface.endpoints.map((id) => byId.get(id))
      .filter((entry): entry is EndpointEntry => entry !== undefined && !isProtocolEntry(entry));
    if (rows.length === 0) continue;
    for (const row of rows) grouped.add(row.id);
    body += section(surface.title, table(columns, rows), 3);
  }
  const ungrouped = httpEntries.filter((entry) => !grouped.has(entry.id));
  if (ungrouped.length > 0) body += section('Other', table(columns, ungrouped), 3);
  body += renderGrpcServices(protocolEntries, outDir, applicationLabel, shapes.cell);
  body += renderRealtime(protocolEntries, outDir, applicationLabel);
  body += shapes.section;
  body += renderGaps(result.gaps, outDir);
  return body;
}

/**
 * Gateway and proxy configuration files the endpoints extractor read, and the
 * guards each one put on endpoints. The guards themselves are in each row's
 * Middleware, labelled `(gateway: <kind>)`; this says where they came from.
 */
function renderGatewayPolicies(result: EndpointsResult, outDir: string): string {
  const files = result.gateways ?? [];
  if (files.length === 0) return '';
  type Row = (typeof files)[number];
  return section('Gateway and proxy policies', [
    'Guards applied in front of the code by an API gateway or reverse proxy, read from these files. They run before',
    'the application and are listed first in each endpoint\'s middleware, labelled `(gateway: <kind>)`.',
    '',
    table(
      [
        { header: 'File', render: (row: Row) => sourceLink({ file: row.file }, outDir) },
        { header: 'Gateway', render: (row: Row) => code(row.kind) },
        { header: 'Routes read', render: (row: Row) => String(row.routes) },
        { header: 'Guards applied', render: (row: Row) => (row.guards.length === 0 ? '—' : row.guards.map((guard) => `\`${guard}\``).join(', ')) },
        { header: 'Endpoints guarded', render: (row: Row) => String(row.endpoints) },
      ],
      files,
    ),
  ].join('\n'));
}

/**
 * Per application, the leading middleware every one of its routes runs, when
 * it has more than one route and they share any. Only a common *prefix* is
 * factored out, so order is kept and nothing a route runs is hidden.
 */
function sharedMiddleware(entries: readonly EndpointEntry[]): ReadonlyMap<string, readonly string[]> {
  const byApplication = new Map<string, EndpointEntry[]>();
  for (const entry of entries) {
    const key = entry.application ?? '';
    byApplication.set(key, [...(byApplication.get(key) ?? []), entry]);
  }
  const out = new Map<string, readonly string[]>();
  for (const [application, group] of byApplication) {
    if (group.length < 2) continue;
    let common = [...(group[0]?.middleware ?? [])];
    for (const entry of group.slice(1)) {
      let length = 0;
      while (length < common.length && length < entry.middleware.length && common[length] === entry.middleware[length]) length += 1;
      common = common.slice(0, length);
      if (common.length === 0) break;
    }
    if (common.length > 0) out.set(application, common);
  }
  return out;
}

function applicationLabel(entry: EndpointEntry): string {
  if (entry.application === undefined) return 'unresolved router';
  const [, kind = 'application', ...root] = entry.application.split(':');
  return `${kind} · ${root.join(':')}`;
}
