import type { ResolvedConfig } from '../config/schema.js';
import { probeBackends } from '../agents/registry.js';
import { colors } from '../util/colors.js';
import { DocgenError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';

/**
 * The repository's privacy policy, applied before any source leaves the machine.
 *
 * Shared by every command that calls a model, so a new one cannot forget a rule
 * the others enforce.
 */
export function assertInferenceAllowed(config: ResolvedConfig): void {
  if (config.privacy.localOnly) {
    throw new DocgenError({
      code: 'inference-disabled-local-only',
      message: 'Repository privacy policy is local-only, so no source may be sent to a model backend.',
      remedy: 'Use static `docgen extract`, `index`, `sync`, and `check`; change privacy.localOnly only after an explicit data-governance decision.',
    });
  }
  if (config.privacy.allowedModels === undefined) return;

  if (config.infer.model === undefined) {
    throw new DocgenError({
      code: 'model-must-be-explicit',
      message: 'Repository privacy policy defines allowedModels, but infer.model is not explicit.',
      remedy: `Set infer.model to one of: ${config.privacy.allowedModels.join(', ')}.`,
    });
  }
  if (!config.privacy.allowedModels.includes(config.infer.model)) {
    throw new DocgenError({
      code: 'model-not-allowed',
      message: `Model '${config.infer.model}' is not allowed by repository privacy policy.`,
      remedy: `Use one of: ${config.privacy.allowedModels.join(', ')}.`,
    });
  }
}

/**
 * Fail the command when it attempted work and none of that work succeeded.
 *
 * `produced` counts what this run newly wrote. Items reused from the cache were
 * not attempted, so they are not counted: a run whose only attempted item
 * failed has failed, however complete the cached rest is.
 *
 * A partial failure is reported and the run still succeeds, because what was
 * written is real. But a run where nothing it tried worked (signed out, out of
 * quota, an untrusted directory, or output the checks rejected) must not exit
 * 0, or a CI job passes with no documentation. Call it after the failures have
 * been listed and after what was produced has been saved.
 */
export function assertSomethingWasProduced(args: {
  readonly produced: number;
  readonly failures: readonly { readonly reason: string }[];
  readonly noun: string;
}): void {
  const first = args.failures[0];
  if (args.produced > 0 || first === undefined) return;
  throw new DocgenError({
    code: 'inference-failed',
    message: `Every ${args.noun} this run attempted failed, so nothing new was written. First failure listed: ${first.reason}`,
    remedy:
      'Fix the cause listed above, then run the command again. It is usually the backend (sign-in, quota, ' +
      'trust, a timeout), or output the statement checks rejected.',
  });
}

export async function reportBackends(logger: Logger, allowed: readonly string[], localOnly: boolean): Promise<void> {
  logger.heading('Available backends');
  for (const backend of await probeBackends()) {
    const permitted = !localOnly && allowed.includes(backend.id);
    const mark = backend.available && permitted ? colors().green(' ok') : colors().dim('  -');
    logger.info(`  ${mark} ${backend.name}`);
    if (!permitted) logger.info(`       ${colors().dim(localOnly ? 'blocked by local-only privacy policy' : 'blocked by provider allowlist')}`);
    else if (!backend.available) logger.info(`       ${colors().dim(backend.setupHint)}`);
  }
}
