import { openAccess } from '../../analysis/access.js';
import { selectGraphNeighborhood } from '../../infer/graph-context.js';
import type { Surface } from '../../surface/types.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { EvidenceRequest, PlanContext, SectionSpec, UnitSpec } from '../types.js';
import { codeSpan, guideLink, plainText, sectionId, unitSlug } from './shared.js';
import { capEvidence, maxFilesPerUnit } from './synthesis-shared.js';

/**
 * Key flows: what happens, step by step, when a request changes something.
 *
 * Which flows are written is decided from extraction alone — the groups with
 * the most state-changing endpoints — so the choice is reproducible and does
 * not depend on the symbol graph. The graph only widens the evidence shown.
 */

const STATE_CHANGING: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_SECTIONS_PER_FLOW = 3;

const STEP_BY_STEP =
  'The sequence of steps this request goes through, in order, from the handler to every function, ' +
  'query, queue or external call it reaches in the excerpts. One claim per step. Stop where the ' +
  'excerpts stop and record what lies beyond as an unknown.';

export function planFlowUnits(context: PlanContext): readonly UnitSpec[] {
  const maxFlows = context.run.config.document.maxFlows;
  if (maxFlows <= 0) return [];

  const byId = new Map((context.bundle.endpoints?.entries ?? []).map((entry) => [entry.id, entry]));
  const ranked = context.surfaces
    .filter((surface) => surface.kind === 'endpoint-group')
    .map((surface) => {
      const endpoints = surface.endpoints
        .map((id) => byId.get(id))
        .filter((entry): entry is EndpointEntry => entry !== undefined);
      return { surface, endpoints, changing: endpoints.filter((entry) => STATE_CHANGING.has(entry.method)) };
    })
    .filter((candidate) => candidate.changing.length > 0)
    .sort(
      (a, b) =>
        b.changing.length - a.changing.length ||
        b.endpoints.length - a.endpoints.length ||
        compareStrings(a.surface.id, b.surface.id),
    )
    .slice(0, maxFlows);

  return ranked.map((candidate, index) => {
    const chosen = [...candidate.changing]
      .sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.method, b.method) || compareStrings(a.id, b.id))
      .slice(0, MAX_SECTIONS_PER_FLOW);

    const seen = new Set<string>();
    const sections: SectionSpec[] = [];
    for (const entry of chosen) {
      const id = sectionId(entry.method, entry.path);
      if (seen.has(id)) continue;
      seen.add(id);
      sections.push({
        id,
        heading: `${codeSpan(`${entry.method} ${entry.path}`)} step by step`,
        about: STEP_BY_STEP,
        fact: `${codeSpan(`${entry.method} ${entry.path}`)} is declared at ${guideLink(context, entry.source)}.`,
      });
    }

    return {
      id: `flows:${candidate.surface.id}`,
      slug: unitSlug('flows', candidate.surface.slug),
      page: 'flows',
      title: `${plainText(candidate.surface.title)} flow`,
      order: index,
      task:
        `Describe, step by step, what happens when each of the requests below reaches the ` +
        `"${candidate.surface.title}" endpoints. Follow the code from the handler outward and state ` +
        'each step as one claim in execution order. Do not describe a function whose body is not shown.',
      sections,
      facts: flowFacts(candidate.surface, candidate.endpoints),
      evidence: capEvidence(flowEvidence(context, candidate.surface, chosen), maxFilesPerUnit(context)),
    } satisfies UnitSpec;
  });
}

function flowFacts(surface: Surface, endpoints: readonly EndpointEntry[]): string {
  const rows = [...endpoints]
    .sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.method, b.method))
    .map((entry) => {
      const guards = entry.middleware.length === 0 ? openAccess(entry) ?? 'none declared on the route' : entry.middleware.join(', ');
      const where = `${toPosix(entry.source.file)}${entry.source.line === undefined ? '' : `:${entry.source.line}`}`;
      return `- \`${entry.method} ${entry.path}\` — declared at ${where}; guards: ${guards}`;
    });
  return `**Endpoints in "${surface.title}"**\n\n${rows.join('\n')}\n`;
}

function flowEvidence(
  context: PlanContext,
  surface: Surface,
  chosen: readonly EndpointEntry[],
): readonly EvidenceRequest[] {
  const requests: EvidenceRequest[] = [];
  // The handlers first: they are the start of every flow in this unit.
  for (const entry of chosen) {
    const ref = entry.handler ?? entry.source;
    requests.push({ file: toPosix(ref.file) });
  }
  for (const file of [...surface.sourceFiles].map(toPosix).sort(compareStrings)) requests.push({ file });

  const neighborhood = selectGraphNeighborhood({ graph: context.graph, surfaceId: surface.id });
  for (const ref of neighborhood?.evidence ?? []) {
    requests.push({ file: toPosix(ref.file), ...(ref.line === undefined ? {} : { lines: [ref.line] }) });
  }
  return requests;
}
