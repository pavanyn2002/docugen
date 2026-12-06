import { colors } from '../util/colors.js';
import { loadConfig } from '../config/load.js';
import { runExtraction } from '../pipeline.js';
import { computeExpectedFiles, findDrift } from '../verify/expected.js';
import { loadCards } from '../infer/store.js';
import { activeCards } from '../infer/active.js';
import { loadAnswers } from '../questions/store.js';
import { loadRequirements } from '../requirements/store.js';
import { buildQueue } from '../questions/queue.js';
import { buildPending } from '../requirements/pending.js';
import { DocgenError } from '../util/errors.js';
import { toPosix } from '../util/paths.js';
import type { Logger } from '../util/logger.js';
import { loadFeatureRecords } from '../features/store.js';
import { evaluateGovernance } from '../governance/evaluate.js';
import { parsePolicyDate } from './policy.js';
import { semanticDrift } from '../drift/compare.js';
import type { SemanticDrift } from '../drift/compare.js';
import { renderSemanticChanges } from '../drift/report.js';

export interface CheckCommandOptions {
  readonly cwd: string;
  readonly configFile?: string;
  /** Also fail when questions are unanswered or answers untriaged. */
  readonly strict?: boolean;
  readonly base?: string;
  readonly asOf?: string;
  readonly json?: boolean;
  /** Reuse unchanged extractor results (`.docgen/cache/extract`). The CLI turns it on unless `--no-cache`. */
  readonly cache?: boolean;
  readonly logger: Logger;
}

/**
 * `docgen check` — the CI gate.
 *
 * Fails when the committed documentation no longer matches the code. This is
 * what keeps the whole thing from rotting: documentation that is allowed to
 * drift silently becomes documentation nobody trusts, and documentation nobody
 * trusts is the problem this tool exists to solve.
 *
 * It never calls a model. A gate that costs money per pull request would be
 * turned off within a month, and one whose result depends on a model returning
 * the same words twice would be flaky. Inferred content is read from the
 * committed cards, so what is checked is whether the *rendering* is current.
 */
export async function runCheckCommand(options: CheckCommandOptions): Promise<void> {
  const config = await loadConfig({
    root: options.cwd,
    ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
  });

  const run = await runExtraction({
    config,
    logger: options.logger,
    cache: options.cache === true ? 'read-write' : 'off',
    includeSymbols: (await loadFeatureRecords(config.root)).length > 0,
  });
  const expected = await computeExpectedFiles(run);
  const drift = await findDrift(config.root, toPosix(config.outDir), expected);
  // What changed, not only which file: compared only when pages are stale, so
  // a clean check does no extra work.
  const semantic = drift.length === 0 ? undefined : await semanticDrift(config.root, toPosix(config.outDir), expected);

  const cards = activeCards([...(await loadCards(config.root)).values()], run.graph);
  const answers = await loadAnswers(config.root);
  const requirements = await loadRequirements(config.root);
  const openQuestions = buildQueue({ cards, answers }).questions.length;
  const untriaged = buildPending({ cards, answers, requirements }).length;
  const governance = await evaluateGovernance({
    config,
    graph: run.graph,
    ...(options.base === undefined ? {} : { base: options.base }),
    now: parsePolicyDate(options.asOf),
  });

  if (options.json === true) {
    options.logger.output(
      JSON.stringify(
        {
          ok: drift.length === 0 && governance.ok && !(options.strict === true && (openQuestions > 0 || untriaged > 0)),
          drift,
          ...(semantic === undefined ? {} : { semantic: semanticJson(semantic) }),
          openQuestions,
          untriagedAnswers: untriaged,
          checkedFiles: expected.length,
          governance,
        },
        null,
        2,
      ),
    );
  } else {
    report(drift, expected.length, openQuestions, untriaged, governance, options);
    if (semantic !== undefined) reportSemantic(semantic, options);
  }

  if (drift.length > 0) {
    throw new DocgenError({
      code: 'documentation-drift',
      message: `The committed documentation is out of date: ${drift.length} file(s) would change.`,
      remedy:
        'Run `docgen sync` and commit the result. If a page changed because a card was ' +
        'hand-edited, that edit is lost by design — record the correction with `docgen answer`.',
    });
  }

  if (options.strict === true && (openQuestions > 0 || untriaged > 0)) {
    throw new DocgenError({
      code: 'unresolved-questions',
      message:
        `--strict: ${openQuestions} question(s) unanswered and ${untriaged} answer(s) untriaged.`,
      remedy:
        'Run `docgen ask --mine` to answer, then `docgen triage` to classify. Drop --strict ' +
        'if this gate should only check that the generated files are current.',
    });
  }

  if (!governance.ok) {
    throw new DocgenError({
      code: 'governance-policy-failed',
      message: `${governance.violations.length} governance policy violation(s) block this change.`,
      remedy: 'Fix the policy failures shown above, or record an owned, time-bounded exception with `docgen policy exception add`.',
    });
  }
}

function report(
  drift: readonly { file: string; kind: string }[],
  checked: number,
  openQuestions: number,
  untriaged: number,
  governance: Awaited<ReturnType<typeof evaluateGovernance>>,
  options: CheckCommandOptions,
): void {
  options.logger.heading('docgen check');
  options.logger.info(`  checked   ${checked} generated file(s)`);
  options.logger.info(`  questions ${openQuestions} unanswered`);
  options.logger.info(`  untriaged ${untriaged} answer(s)`);
  options.logger.info(`  policies  ${governance.violations.length} violation(s), ${governance.suppressed.length} suppressed`);

  for (const violation of governance.violations.slice(0, 20)) {
    options.logger.info(`    ${colors().red('fail')} ${violation.policy}/${violation.subject}: ${violation.message}`);
  }

  if (drift.length === 0) {
    options.logger.info(`\n  ${colors().green('up to date')}`);
    return;
  }

  options.logger.heading(`Out of date (${drift.length})`);
  for (const item of drift.slice(0, 40)) {
    const label =
      item.kind === 'missing'
        ? colors().dim('missing ')
        : item.kind === 'orphaned'
          ? colors().dim('orphaned')
          : colors().dim('changed ');
    options.logger.info(`  ${label} ${item.file}`);
  }
  if (drift.length > 40) options.logger.info(`  ${colors().dim(`… and ${drift.length - 40} more`)}`);

  options.logger.info(
    `\n  ${colors().dim(
      'orphaned means a page documents something that no longer exists — worse than a stale ' +
        'page, because nothing about it looks wrong.',
    )}`,
  );
}

function semanticJson(semantic: SemanticDrift): unknown {
  return semantic.status === 'compared'
    ? { status: semantic.status, file: semantic.file, counts: semantic.comparison.counts, incomparable: semantic.comparison.incomparable, changes: semantic.comparison.changes }
    : semantic;
}

function reportSemantic(semantic: SemanticDrift, options: CheckCommandOptions): void {
  if (semantic.status !== 'compared') {
    options.logger.info(`\n  ${colors().dim(`semantic changes unavailable: ${semantic.file} ${semantic.status === 'missing' ? 'is missing' : 'is invalid'} (${semantic.reason})`)}`);
    return;
  }
  for (const line of renderSemanticChanges(semantic.comparison, { limit: 40 })) options.logger.info(line);
}
