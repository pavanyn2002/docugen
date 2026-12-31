import { colors } from '../util/colors.js';
import { loadConfig } from '../config/load.js';
import { DocgenError } from '../util/errors.js';
import { runExtraction } from '../pipeline.js';
import { chunkSurfaces } from '../surface/chunk.js';
import { resolveBackend } from '../agents/registry.js';
import { assertInferenceAllowed, assertSomethingWasProduced, reportBackends } from './inference-policy.js';
import { entriesBySurface } from '../infer/freshness.js';
import { logicOf } from '../logic/evidence.js';
import { buildPlanContext, endpointFacts, estimateTokens } from '../narrate/plan.js';
import { inferCards, planCards } from '../infer/cards.js';
import { loadCards, saveCards } from '../infer/store.js';
import { syncGenerated } from '../verify/write.js';
import { loadAnswers } from '../questions/store.js';
import { buildQueue, resolveOwners } from '../questions/queue.js';
import type {
  ConfigResult,
  EndpointsResult,
  JobsResult,
  RoutesResult,
  SchemaResult,
} from '../types/entries.js';
import { toPosix } from '../util/paths.js';
import type { Logger } from '../util/logger.js';

export interface BootstrapCommandOptions {
  readonly cwd: string;
  readonly configFile?: string;
  /** Re-run every surface even when unchanged. */
  readonly force?: boolean;
  /** Bound a first run so a team can see the output before paying for all of it. */
  readonly limit?: number;
  /** Only these surfaces, by slug or id, to rewrite one page without paying for the rest. */
  readonly only?: readonly string[];
  /** Show what would run, and what it would cost, without calling a model. */
  readonly dryRun?: boolean;
  /** Skip the second pass that re-checks every card statement. */
  readonly noVerify?: boolean;
  /** Proceed even when the estimate exceeds `document.confirmAboveTokens`. */
  readonly yes?: boolean;
  readonly logger: Logger;
}

/**
 * `docgen bootstrap` — the Phase 1 inference pass.
 *
 * This is the first command that spends money and the first that can be wrong,
 * so it is deliberately explicit about both: it reports what it will run before
 * running it, reuses unchanged surfaces, and reports every surface it failed to
 * describe rather than quietly producing fewer cards.
 */
export async function runBootstrapCommand(options: BootstrapCommandOptions): Promise<void> {
  const config = await loadConfig({
    root: options.cwd,
    ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
  });

  options.logger.heading('docgen bootstrap');
  options.logger.info(`  root      ${config.root}`);

  // Static lane first. Inference is grounded in these facts, and the surface
  // list is what gets chunked into cards.
  const run = await runExtraction({ config, logger: options.logger, includeSymbols: true });
  const bundle = {
    routes: run.results.get('routes') as RoutesResult | undefined,
    endpoints: run.results.get('endpoints') as EndpointsResult | undefined,
    schema: run.results.get('schema') as SchemaResult | undefined,
    jobs: run.results.get('jobs') as JobsResult | undefined,
    config: run.results.get('config') as ConfigResult | undefined,
  };

  const surfaceSet = chunkSurfaces({
    routes: bundle.routes?.entries ?? [],
    endpoints: bundle.endpoints?.entries ?? [],
    jobs: bundle.jobs?.entries ?? [],
    overrides: config.surfaces.overrides.map((override) => ({
      id: override.id,
      kind: override.kind,
      include: override.include,
      ...(override.title === undefined ? {} : { title: override.title }),
    })),
    apiBasePaths: config.surfaces.apiBasePaths,
  });

  if (surfaceSet.surfaces.length === 0) {
    options.logger.warn(
      'No surfaces were found, so there is nothing to describe. Run `docgen extract` first ' +
        'and check that it finds routes, endpoints, or jobs.',
    );
    return;
  }

  const selected = options.only === undefined ? surfaceSet.surfaces : surfaceSet.surfaces.filter((surface) => options.only?.includes(surface.slug) === true || options.only?.includes(surface.id) === true);
  const unknown = (options.only ?? []).filter((name) => !surfaceSet.surfaces.some((surface) => surface.slug === name || surface.id === name));
  if (unknown.length > 0) {
    throw new DocgenError({
      code: 'unknown-surface',
      message: `No surface is called ${unknown.map((name) => `'${name}'`).join(', ')}.`,
      remedy: `Known surfaces: ${surfaceSet.surfaces.slice(0, 30).map((surface) => surface.slug).join(', ')}${surfaceSet.surfaces.length > 30 ? ', …' : ''}.`,
    });
  }

  const previous = await loadCards(config.root);
  const answers = await loadAnswers(config.root);

  const targetCount =
    options.limit === undefined
      ? selected.length
      : Math.min(options.limit, selected.length);

  options.logger.heading('Surfaces');
  options.logger.info(`  found     ${surfaceSet.surfaces.length}`);
  if (options.only !== undefined) options.logger.info(`  selected  ${selected.length}`);
  options.logger.info(`  cached    ${previous.size}`);
  options.logger.info(`  answers   ${[...answers.values()].reduce((n, s) => n + s.answers.length, 0)} on record`);
  if (options.limit !== undefined) {
    options.logger.info(`  ${colors().dim(`--limit ${options.limit}: only the first ${targetCount} will run`)}`);
  }

  const verify = options.noVerify !== true;
  const work = {
    root: config.root,
    surfaces: selected,
    bundle,
    graph: run.graph,
    answers,
    limits: {
      maxFiles: config.infer.maxFilesPerSurface,
      maxBytesPerFile: config.infer.maxBytesPerFile,
      maxTotalBytes: config.infer.maxBytesPerSurface,
    },
    ...(config.infer.model === undefined ? {} : { model: config.infer.model }),
    redactSecrets: config.privacy.redactSecrets,
    previous,
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.limit === undefined ? {} : { maxSurfaces: options.limit }),
    verify,
    evidence: { logic: await logicOf(run), entries: entriesBySurface(run, surfaceSet.surfaces), endpoints: endpointFacts(buildPlanContext(run)) },
  };
  const plan = await planCards(work);
  const bytes = plan.reduce((sum, item) => sum + item.bytes, 0);
  // The verification pass re-sends the same excerpts with the statements to check.
  const tokens = estimateTokens(verify ? bytes * 2 : bytes);
  options.logger.info(`  to write  ${plan.length} (${targetCount - plan.length} unchanged and reused)`);
  options.logger.info(`  model calls ${plan.length * (verify ? 2 : 1)} (${verify ? 'write + verify' : 'write only, verification off'})`);
  options.logger.info(`  estimate  about ${tokens.toLocaleString('en-US')} input tokens (${bytes.toLocaleString('en-US')} bytes of prompt)`);

  if (options.dryRun === true) {
    await reportBackends(options.logger, config.privacy.allowedAgents, config.privacy.localOnly);
    options.logger.heading('Dry run');
    options.logger.info(`  ${colors().dim('no model was called and nothing was written')}`);
    return;
  }

  assertInferenceAllowed(config);

  if (tokens > config.document.confirmAboveTokens && options.yes !== true) {
    throw new DocgenError({
      code: 'bootstrap-cost-unconfirmed',
      message:
        `This run is estimated at about ${tokens.toLocaleString('en-US')} input tokens, above the ` +
        `${config.document.confirmAboveTokens.toLocaleString('en-US')} limit set by document.confirmAboveTokens.`,
      remedy:
        'Re-run with --yes to proceed, with --limit <n> or --only <surfaces> to describe part of it first, ' +
        'or with --no-verify to halve the cost at the price of the second check.',
    });
  }

  const backend = await resolveBackend(config.infer.agent, config.privacy.allowedAgents);
  options.logger.heading(`Inferring with ${backend.name}`);
  options.logger.warn(
    'Everything produced below is model-inferred and unverified. It is badged as such in the ' +
      'output, and stays that way until a developer answers the questions it raises.',
  );

  const result = await inferCards({
    ...work,
    backend,
    timeoutMs: config.infer.timeoutMs,
    logger: options.logger,
  });

  // A bounded run replaces only its targets. Untargeted live cards survive,
  // while failed targets and deleted surfaces must not be resurrected from disk.
  const liveIds = new Set(surfaceSet.surfaces.map((surface) => surface.id));
  const targetIds = new Set(selected.slice(0, targetCount).map((surface) => surface.id));
  const cards = [
    ...[...previous.values()].filter((card) => liveIds.has(card.surfaceId) && !targetIds.has(card.surfaceId)),
    ...result.cards,
  ];
  const written = await saveCards(config.root, cards, { replace: true });
  const sync = await syncGenerated({ config, logger: options.logger });
  const pages = sync.written.filter((file) => file.startsWith(`${toPosix(config.outDir)}/`));

  const filesBySurface = new Map(surfaceSet.surfaces.map((s) => [s.id, s.sourceFiles]));
  const owners = await resolveOwners({ root: config.root, cards, filesBySurface });
  const queue = buildQueue({ cards, answers, ownersBySurface: owners });

  options.logger.heading('Result');
  options.logger.info(`  cards     ${cards.length} (${result.reused.length} reused unchanged)`);
  options.logger.info(`  written   ${written.length} card(s) under docs/.cards/`);
  options.logger.info(`  pages     ${pages.length} under ${toPosix(config.outDir)}/`);
  options.logger.info(`  questions ${queue.questions.length} open`);

  if (result.failures.length > 0) {
    // A surface docgen could not describe is reported, never silently dropped.
    options.logger.warn(
      `${result.failures.length} surface(s) could not be described. No card was written for these — ` +
        'they are absent from the documentation, not empty in it:',
    );
    for (const failure of result.failures.slice(0, 10)) {
      options.logger.warn(`  ${failure.title} — ${failure.reason}`);
    }
    if (result.failures.length > 10) {
      options.logger.warn(`  … and ${result.failures.length - 10} more`);
    }
  }

  if (queue.questions.length > 0) {
    options.logger.info(
      `\n  ${colors().dim('Next: run `docgen ask` to work through the open questions.')}`,
    );
  }

  // Reused cards were not attempted, so they do not count as this run's output.
  assertSomethingWasProduced({
    produced: result.cards.length - result.reused.length,
    failures: result.failures,
    noun: 'surface',
  });
}
