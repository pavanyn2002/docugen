import type { RunResult } from '../pipeline.js';
import { chunkSurfaces } from '../surface/chunk.js';
import type {
  ConfigResult,
  EndpointsResult,
  JobsResult,
  RoutesResult,
  SchemaResult,
} from '../types/entries.js';
import { compareStrings } from '../util/sort.js';
import { compareUnits } from './engine.js';
import { planItemUnits } from './planners/items.js';
import { planSynthesisUnits } from './planners/synthesis.js';
import { GUIDE_PAGES } from './types.js';
import type { EndpointFacts, GuidePageId, PlanContext, UnitSpec } from './types.js';

/**
 * Decide what the guide will contain, without calling a model.
 *
 * The plan is a pure function of the extraction: the same repository yields
 * the same units with the same ids, which is what lets a stored unit be reused
 * and a recorded answer stay attached to its question across runs.
 */

export function buildPlanContext(run: RunResult): PlanContext {
  const bundle = {
    routes: run.results.get('routes') as RoutesResult | undefined,
    endpoints: run.results.get('endpoints') as EndpointsResult | undefined,
    schema: run.results.get('schema') as SchemaResult | undefined,
    jobs: run.results.get('jobs') as JobsResult | undefined,
    config: run.results.get('config') as ConfigResult | undefined,
  };
  const surfaces = chunkSurfaces({
    routes: bundle.routes?.entries ?? [],
    endpoints: bundle.endpoints?.entries ?? [],
    jobs: bundle.jobs?.entries ?? [],
    overrides: run.config.surfaces.overrides.map((override) => ({
      id: override.id,
      kind: override.kind,
      include: override.include,
      ...(override.title === undefined ? {} : { title: override.title }),
    })),
    apiBasePaths: run.config.surfaces.apiBasePaths,
  }).surfaces;

  return { root: run.config.root, run, graph: run.graph, surfaces, bundle };
}

export interface PlanOptions {
  /** Restrict the plan to these pages (`--only`). */
  readonly pages?: readonly GuidePageId[];
}

export async function planUnits(context: PlanContext, options: PlanOptions = {}): Promise<readonly UnitSpec[]> {
  const specs = [...(await planItemUnits(context)), ...(await planSynthesisUnits(context))];
  const wanted = options.pages === undefined ? undefined : new Set<GuidePageId>(options.pages);

  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  const unique: UnitSpec[] = [];
  for (const spec of [...specs].sort(compareUnits)) {
    if (wanted !== undefined && !wanted.has(spec.page)) continue;
    // A planner that emits an empty unit has nothing to ask the model.
    if (spec.sections.length === 0 || spec.evidence.length === 0) continue;
    if (seenIds.has(spec.id) || seenSlugs.has(spec.slug)) continue;
    seenIds.add(spec.id);
    seenSlugs.add(spec.slug);
    unique.push(spec);
  }
  return unique;
}

export function endpointFacts(context: PlanContext): EndpointFacts {
  return (context.bundle.endpoints?.entries ?? []).map((entry) => ({
    method: entry.method,
    path: entry.path,
    middleware: entry.middleware,
    ...(entry.access === undefined ? {} : { access: entry.access }),
  }));
}

export function parsePageList(value: string): readonly GuidePageId[] {
  const known = new Set<string>(GUIDE_PAGES);
  const requested = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const unknown = requested.filter((item) => !known.has(item));
  if (unknown.length > 0) {
    throw new Error(`Unknown guide page(s): ${unknown.join(', ')}. Valid pages are: ${GUIDE_PAGES.join(', ')}.`);
  }
  return [...new Set(requested)].sort(compareStrings) as GuidePageId[];
}

/** Rough prompt size in tokens. Four bytes per token is the usual planning figure. */
export function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}
