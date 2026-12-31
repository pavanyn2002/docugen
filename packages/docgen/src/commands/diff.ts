import { loadConfig } from '../config/load.js';
import { behaviourSince, evidenceAtRevision, snapshotAtRevision, snapshotFromFile } from '../drift/compare.js';
import { diffSnapshots, parseFailOn } from '../drift/diff.js';
import type { ChangeImpact } from '../drift/diff.js';
import { renderSemanticChanges } from '../drift/report.js';
import { buildSnapshot } from '../drift/snapshot.js';
import type { Snapshot } from '../drift/snapshot.js';
import type { EvidenceComparison } from '../logic/record.js';
import { runExtraction } from '../pipeline.js';
import { projectRenderResults } from '../render/projection.js';
import { DocgenError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';
import { toPosix } from '../util/paths.js';

export interface DiffCommandOptions {
  readonly cwd: string;
  readonly configFile?: string;
  /** Git revision whose committed snapshot is the "before" side. */
  readonly base?: string;
  /** Snapshot files instead of Git: `from` is before; `to` (default: the current code) is after. */
  readonly from?: string;
  readonly to?: string;
  /** Impacts that make the command fail, e.g. 'breaking,security'. */
  readonly failOn?: string;
  readonly json?: boolean;
  readonly logger: Logger;
}

/**
 * `docgen diff` — what changed in the code's API, schema, configuration, jobs
 * and dependencies, compared semantically rather than as Markdown.
 *
 * The "before" side is the snapshot committed at `--base` (default HEAD) or a
 * file given with `--from`; the "after" side is extracted from the working tree
 * now, or read from `--to`. Static analysis only: nothing in the repository is
 * executed, and nothing leaves the machine.
 */
export async function runDiffCommand(options: DiffCommandOptions): Promise<void> {
  let failOn: readonly ChangeImpact[];
  try {
    failOn = parseFailOn(options.failOn);
  } catch (error) {
    throw new DocgenError({
      code: 'diff-fail-on-invalid',
      message: `Unknown --fail-on value(s): ${(error as Error).message}.`,
      remedy: 'Use a comma list of breaking, security, behaviour, additive, info, or any / none.',
    });
  }
  if (options.to !== undefined && options.from === undefined) {
    throw new DocgenError({ code: 'diff-arguments-invalid', message: '--to needs --from.', remedy: 'Pass both snapshot files, or neither to compare against Git.' });
  }

  const config = options.to === undefined
    ? await loadConfig({
      root: options.cwd,
      ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
    })
    : undefined;

  // Without --from, --to was rejected above, so the config is loaded whenever Git is read.
  const base = options.base ?? 'HEAD';
  let before: Snapshot;
  if (options.from !== undefined) before = await snapshotFromFile(options.from);
  else if (config !== undefined) before = await snapshotAtRevision(config.root, base, toPosix(config.outDir));
  else throw new Error('internal: no baseline source');
  const beforeLabel = options.from ?? base;

  let after: Snapshot;
  let behaviour: EvidenceComparison | undefined;
  if (options.to !== undefined) after = await snapshotFromFile(options.to);
  else if (config !== undefined) {
    const run = await runExtraction({ config, logger: options.logger });
    after = buildSnapshot(projectRenderResults(run.graph, run.results));
    if (options.from === undefined) behaviour = await behaviourSince(run, await evidenceAtRevision(config.root, base, toPosix(config.outDir)));
  } else throw new Error('internal: no comparison source');
  const afterLabel = options.to ?? 'working tree';

  const comparison = diffSnapshots(before, after, behaviour);
  const blocking = comparison.changes.filter((change) => failOn.includes(change.impact));

  if (options.json === true) {
    options.logger.output(JSON.stringify({
      ok: blocking.length === 0,
      before: beforeLabel,
      after: afterLabel,
      failOn,
      counts: comparison.counts,
      incomparable: comparison.incomparable,
      changes: comparison.changes,
    }, null, 2));
  } else {
    options.logger.heading('docgen diff');
    options.logger.info(`  before  ${beforeLabel}`);
    options.logger.info(`  after   ${afterLabel}`);
    for (const line of renderSemanticChanges(comparison)) options.logger.info(line);
  }

  if (blocking.length > 0) {
    throw new DocgenError({
      code: 'semantic-change-blocked',
      message: `${blocking.length} change(s) match --fail-on ${failOn.join(',')}.`,
      remedy: 'Review the changes above. If they are intended, record that in the pull request and rerun without --fail-on, or relax the rule.',
    });
  }
}
