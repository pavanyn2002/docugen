import { colors } from '../util/colors.js';
import { loadConfig } from '../config/load.js';
import { runExtraction } from '../pipeline.js';
import { resolveBackend } from '../agents/registry.js';
import { syncGenerated } from '../verify/write.js';
import { loadAnswers } from '../questions/store.js';
import { DocgenError } from '../util/errors.js';
import { toPosix } from '../util/paths.js';
import type { Logger } from '../util/logger.js';
import { cacheSalt, generateUnits, prepareUnit, UNIT_PROMPT_VERSION } from '../narrate/engine.js';
import { buildPlanContext, endpointFacts, estimateTokens, planUnits } from '../narrate/plan.js';
import { loadUnits, saveUnits } from '../narrate/store.js';
import { GUIDE_PAGE_TITLES } from '../narrate/types.js';
import { logicOf } from '../logic/evidence.js';
import type { DocUnit, GuidePageId, UnitSpec } from '../narrate/types.js';
import { GUIDE_DIR } from '../narrate/render.js';
import { assertInferenceAllowed, assertSomethingWasProduced, reportBackends } from './inference-policy.js';

export interface DocumentCommandOptions {
  readonly cwd: string;
  readonly configFile?: string;
  /** Restrict the run to these guide pages. */
  readonly pages?: readonly GuidePageId[];
  /** Regenerate every unit, even unchanged ones. */
  readonly force?: boolean;
  /** Generate at most this many units, so a first run can be inspected cheaply. */
  readonly limit?: number;
  /** Report the plan and its estimated cost without calling a model. */
  readonly dryRun?: boolean;
  /** Skip the second verification pass. Halves the cost; statements are then only citation-checked. */
  readonly noVerify?: boolean;
  /** Proceed even when the estimate exceeds `document.confirmAboveTokens`. */
  readonly yes?: boolean;
  readonly logger: Logger;
}

/**
 * `docgen document` — the AI documentation mode.
 *
 * Writes the guide: what the product is, how it is put together, and a
 * description beside every endpoint, table, job and setting. It is the second
 * command that spends money, so like `bootstrap` it states what it will send
 * and roughly what that costs before sending anything, reuses every unit whose
 * inputs are unchanged, and reports each unit it could not write.
 */
export async function runDocumentCommand(options: DocumentCommandOptions): Promise<void> {
  const config = await loadConfig({
    root: options.cwd,
    ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
  });
  const { logger } = options;
  const verify = config.document.verify && options.noVerify !== true;

  logger.heading('docgen document');
  logger.info(`  root      ${config.root}`);

  // Static lane first: the guide explains facts, so the facts come first.
  const run = await runExtraction({ config, logger, includeSymbols: true });
  const context = buildPlanContext(run);
  const allSpecs = await planUnits(context);
  const specs = options.pages === undefined ? allSpecs : allSpecs.filter((spec) => options.pages?.includes(spec.page));

  if (specs.length === 0) {
    logger.warn(
      options.pages === undefined
        ? 'Nothing was found to document. Run `docgen extract` and check that it finds endpoints, tables, or jobs.'
        : `Nothing was found for the requested page(s): ${options.pages.join(', ')}.`,
    );
    return;
  }

  const previous = await loadUnits(config.root);
  const answers = await loadAnswers(config.root);
  const limits = {
    maxFiles: config.document.maxFilesPerUnit,
    maxBytesPerFile: config.document.maxBytesPerFile,
    maxTotalBytes: config.document.maxBytesPerUnit,
  };

  const salt = cacheSalt(endpointFacts(context), config.infer.model);
  // Prepared once here so the estimate describes exactly what would be sent.
  const pending: { spec: UnitSpec; bytes: number }[] = [];
  let cached = 0;
  for (const spec of specs) {
    const prepared = await prepareUnit({
      root: config.root,
      spec,
      answers,
      limits,
      redactSecrets: config.privacy.redactSecrets,
      verify,
      salt,
    });
    const stored = previous.get(spec.id);
    const reusable =
      options.force !== true &&
      stored !== undefined &&
      stored.inputHash === prepared.inputHash &&
      stored.promptVersion === UNIT_PROMPT_VERSION;
    if (reusable) cached += 1;
    else pending.push({ spec, bytes: Buffer.byteLength(prepared.prompt) });
  }

  const targets = options.limit === undefined ? pending : pending.slice(0, Math.max(0, options.limit));
  const bytes = targets.reduce((sum, item) => sum + item.bytes, 0);
  // The verification pass re-sends the same excerpts with the claims in place of the instructions.
  const tokens = estimateTokens(verify ? bytes * 2 : bytes);

  logger.heading('Plan');
  for (const [page, count] of countByPage(specs)) {
    logger.info(`  ${GUIDE_PAGE_TITLES[page].padEnd(28)} ${count} unit(s)`);
  }
  logger.info(`  units       ${specs.length} planned, ${cached} unchanged and reused, ${pending.length} to write`);
  if (options.limit !== undefined) {
    logger.info(`  ${colors().dim(`--limit ${options.limit}: only the first ${targets.length} will be written`)}`);
  }
  logger.info(`  model calls ${targets.length * (verify ? 2 : 1)} (${verify ? 'write + verify' : 'write only, verification off'})`);
  logger.info(`  estimate    about ${tokens.toLocaleString('en-US')} input tokens (${bytes.toLocaleString('en-US')} bytes of prompt)`);

  if (options.dryRun === true) {
    await reportBackends(logger, config.privacy.allowedAgents, config.privacy.localOnly);
    logger.heading('Dry run');
    logger.info(`  ${colors().dim('no model was called and nothing was written')}`);
    return;
  }

  assertInferenceAllowed(config);

  if (tokens > config.document.confirmAboveTokens && options.yes !== true) {
    throw new DocgenError({
      code: 'document-cost-unconfirmed',
      message:
        `This run is estimated at about ${tokens.toLocaleString('en-US')} input tokens, above the ` +
        `${config.document.confirmAboveTokens.toLocaleString('en-US')} limit set by document.confirmAboveTokens.`,
      remedy:
        'Re-run with --yes to proceed, with --limit <n> or --only <pages> to write part of it first, ' +
        'or with --no-verify to halve the cost at the price of the second check.',
    });
  }

  const liveIds = new Set(allSpecs.map((spec) => spec.id));
  const targetIds = new Set(targets.map((item) => item.spec.id));

  let written: readonly DocUnit[] = [];
  let failures: Awaited<ReturnType<typeof generateUnits>>['failures'] = [];
  let calls = 0;

  if (targets.length > 0) {
    const backend = await resolveBackend(config.infer.agent, config.privacy.allowedAgents);
    logger.heading(`Writing with ${backend.name}`);
    logger.warn(
      'Everything produced below is model-written and unreviewed. It is badged as such in the ' +
        'guide, and each statement links to the lines it was written from.',
    );
    const result = await generateUnits({
      root: config.root,
      specs: targets.map((item) => item.spec),
      endpoints: endpointFacts(context),
      logic: await logicOf(run),
      answers,
      backend,
      limits,
      timeoutMs: config.infer.timeoutMs,
      ...(config.infer.model === undefined ? {} : { model: config.infer.model }),
      redactSecrets: config.privacy.redactSecrets,
      verify,
      previous,
      force: true,
      logger,
    });
    written = result.units;
    failures = result.failures;
    calls = result.calls;
  }

  // A stored unit survives when it is still planned and this run did not target
  // it: another page under --only, a reused unit, or one beyond --limit. A unit
  // whose subject is gone, or whose regeneration failed, is not resurrected.
  // Nor is one discarded because the backend was unreachable: nothing was
  // learned about it, and the staleness marker already says if it is behind.
  // The same holds when a rewrite produced nothing publishable: the earlier
  // statements still cite real lines, and recorded answers live on them.
  const unreached = new Set(failures.map((failure) => failure.id));
  const kept = [...previous.values()].filter(
    (unit) => liveIds.has(unit.id) && (!targetIds.has(unit.id) || unreached.has(unit.id)),
  );
  const units = [...kept, ...written];

  const saved = await saveUnits(config.root, units, { replace: true });
  const sync = await syncGenerated({ config, logger });
  const outDir = toPosix(config.outDir);
  const pages = sync.written.filter((file) => file.startsWith(`${outDir}/${GUIDE_DIR}/`));

  const statements = units.reduce((sum, unit) => sum + unit.sections.reduce((n, item) => n + item.claims.length, 0), 0);
  const removed = written.reduce((sum, unit) => sum + unit.verification.removed.length, 0);
  const questions = units.reduce((sum, unit) => {
    const answered = new Set((answers.get(unit.id)?.answers ?? []).map((answer) => answer.questionId));
    return sum + unit.unknowns.filter((unknown) => !answered.has(unknown.id)).length;
  }, 0);

  logger.heading('Result');
  logger.info(`  units      ${units.length} (${written.length} written, ${kept.length} kept)`);
  logger.info(`  model calls ${calls}`);
  logger.info(`  statements ${statements} published, ${removed} removed by the checks in this run`);
  logger.info(`  stored     ${saved.length} file(s) under docs/.narrative/`);
  logger.info(`  pages      ${pages.length} changed under ${outDir}/${GUIDE_DIR}/`);
  logger.info(`  questions  ${questions} open`);

  if (failures.length > 0) {
    logger.warn(
      `${failures.length} unit(s) could not be written. Nothing was published for these — ` +
        'they are absent from the guide, not empty in it:',
    );
    for (const failure of failures.slice(0, 10)) logger.warn(`  ${failure.title} — ${failure.reason}`);
    if (failures.length > 10) logger.warn(`  … and ${failures.length - 10} more`);
  }

  logger.info(`\n  ${colors().dim(`Open ${outDir}/${GUIDE_DIR}/README.md. Run \`docgen ask\` for the open questions.`)}`);

  assertSomethingWasProduced({ produced: written.length, failures, noun: 'unit' });
}

function countByPage(specs: readonly UnitSpec[]): readonly (readonly [GuidePageId, number])[] {
  const counts = new Map<GuidePageId, number>();
  for (const spec of specs) counts.set(spec.page, (counts.get(spec.page) ?? 0) + 1);
  return [...counts.entries()];
}
