import { openAccess } from '../../analysis/access.js';
import { renderFacts } from '../../infer/facts.js';
import type { Surface } from '../../surface/types.js';
import type { EndpointEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import type { PlanContext, SectionSpec, UnitSpec } from '../types.js';
import { planConfigurationUnits, planDataModelUnits, planJobUnits } from './items-data.js';
import { EvidenceSet, RelatedSources, surfaceNeighbourhood } from './items-evidence.js';
import { batches, codeSpan, guideLink, plainText, sectionId, unitSlug } from './shared.js';

/**
 * The per-item planner: a description beside every endpoint, table, job and
 * setting the static lane found.
 *
 * Which units exist, and every id in them, is a function of the extraction
 * alone. `sync` and `check` re-plan without symbols and must arrive at the same
 * ids, or a stored unit would be orphaned by the very command that renders it.
 * The symbol graph only widens the source shown to the model.
 */

/** The schema allows more, but a prompt asking for sixty endpoints gets sixty shallow answers. */
const ENDPOINTS_PER_UNIT = 30;
const MAX_FILES = 10;

export async function planItemUnits(context: PlanContext): Promise<readonly UnitSpec[]> {
  const related = new RelatedSources(context.graph);
  return [
    ...(await planApiUnits(context)),
    ...(await planDataModelUnits(context, related)),
    ...(await planJobUnits(context)),
    ...(await planConfigurationUnits(context)),
  ];
}

async function planApiUnits(context: PlanContext): Promise<readonly UnitSpec[]> {
  const byId = new Map((context.bundle.endpoints?.entries ?? []).map((entry) => [entry.id, entry]));
  const groups = context.surfaces.filter((surface) => surface.kind === 'endpoint-group');

  const units: UnitSpec[] = [];
  let order = 0;
  for (const surface of groups) {
    const endpoints = surface.endpoints
      .map((id) => byId.get(id))
      .filter((entry): entry is EndpointEntry => entry !== undefined)
      .sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.method, b.method) || compareStrings(a.id, b.id));
    if (endpoints.length === 0) continue;

    // One section per method and path, however many times it is declared. Two
    // declarations of `GET /users` are one endpoint to a reader; giving them two
    // sections with the same heading, told apart only by position, let a stored
    // description move from one to the other when a third was added.
    const declared = new Map<string, EndpointEntry[]>();
    for (const endpoint of endpoints) {
      const key = `${endpoint.method} ${endpoint.path}`;
      declared.set(key, [...(declared.get(key) ?? []), endpoint]);
    }
    const subjects = [...declared.values()];
    const neighbourhood = surfaceNeighbourhood(context.graph, surface.id);
    const parts = batches(subjects, ENDPOINTS_PER_UNIT);

    for (const [index, part] of parts.entries()) {
      const members = part.flat();
      const evidence = new EvidenceSet(MAX_FILES);
      // Handlers first: they are what every section is about.
      for (const endpoint of members) evidence.addAll([endpoint.handler, endpoint.source]);
      for (const endpoint of members) evidence.add(endpoint.requestShape?.source);
      const handlerFiles = new Set(members.flatMap((endpoint) => [endpoint.source.file, endpoint.handler?.file]));
      for (const file of [...surface.sourceFiles].sort(compareStrings)) {
        // A group split in parts shares its files; only this part's are shown whole.
        if (parts.length === 1 || handlerFiles.has(file)) evidence.add({ file });
      }
      evidence.addAll(neighbourhood);
      const requests = await evidence.requests(context.root);
      if (requests.length === 0) continue;

      units.push({
        id: `api:${surface.id}${index === 0 ? '' : `#${index + 1}`}`,
        slug: unitSlug('api', surface.slug, index === 0 ? '' : String(index + 1)),
        page: 'api',
        title: `${plainText(surface.title)}${index === 0 ? '' : ` (part ${index + 1})`}`,
        order: order++,
        task:
          `Describe each HTTP endpoint of the "${surface.title}" group: what it does and how. The facts ` +
          'block and the fact line under each heading were read from the code by a parser and are verified; ' +
          'do not restate or contradict them, and do not call a route protected unless its guard is listed ' +
          'there or visible in an excerpt. The headings are fixed. Leave a section out when the excerpts ' +
          'show nothing for it.',
        sections: part.map((declarations) => endpointSection(context, declarations)),
        facts: apiFacts(context, surface, members),
        evidence: requests,
      });
    }
  }
  return units;
}

function noGuard(endpoint: EndpointEntry): string {
  const open = openAccess(endpoint);
  return open === undefined ? 'No guard is declared on the route itself.' : `No guard is established for the route: ${plainText(open)}.`;
}

function guardList(endpoint: EndpointEntry): string {
  return endpoint.middleware.map((name) => codeSpan(name)).join(', ');
}

/** A section for one method and path, covering every place it is declared. */
function endpointSection(context: PlanContext, declarations: readonly EndpointEntry[]): SectionSpec {
  const first = declarations[0] as EndpointEntry;
  const sites = declarations.map((endpoint) => guideLink(context, endpoint.source));
  const guardKey = (endpoint: EndpointEntry): string => JSON.stringify([...endpoint.middleware].sort(compareStrings));
  const sameGuards = declarations.every((endpoint) => guardKey(endpoint) === guardKey(first));

  const guards = sameGuards
    ? first.middleware.length === 0
      ? noGuard(first)
      : `Guards declared on the route: ${guardList(first)}.`
    : `Its declarations differ in their guards: ${declarations
        .map((endpoint, index) => `${sites[index]} declares ${endpoint.middleware.length === 0 ? plainText(openAccess(endpoint) ?? 'none') : guardList(endpoint)}`)
        .join('; ')}.`;

  const shape = declarations.find((endpoint) => endpoint.requestShape !== undefined)?.requestShape;
  const fact = [
    declarations.length === 1
      ? `Declared at ${sites[0]}.`
      : `Declared ${declarations.length} times, at ${sites.join(' and ')}. Which declaration serves a request depends on registration order.`,
    guards,
    shape === undefined ? '' : `Request shape: ${codeSpan(shape.name)} (${plainText(shape.kind)}).`,
    first.params.length === 0 ? '' : `Path parameters: ${first.params.map((name) => codeSpan(name)).join(', ')}.`,
    declarations.some((endpoint) => endpoint.finalPathResolved === false)
      ? 'Its mount prefix could not be established, so the full URL may differ.'
      : '',
  ]
    .filter((part) => part !== '')
    .join(' ');

  return {
    id: sectionId(first.method, first.path),
    heading: codeSpan(`${first.method} ${first.path}`),
    about:
      'What this endpoint does and how: what it reads from the request, what it validates, what it reads or ' +
      'writes, what it calls, what it returns, and how it fails — only as far as the excerpts show.',
    fact,
  };
}

/** The surface's verified facts, narrowed to the endpoints of this part. */
function apiFacts(context: PlanContext, surface: Surface, part: readonly EndpointEntry[]): string {
  return renderFacts({ ...surface, endpoints: part.map((endpoint) => endpoint.id) }, context.bundle);
}
