import { resolveBackend } from '../agents/registry.js';
import type { AgentBackend } from '../agents/types.js';
import { loadConfig } from '../config/load.js';
import { buildRepoFacts } from '../narrate/audit-facts.js';
import { collectRepoReferences } from '../narrate/audit-mechanical.js';
import { AUDIT_PAGE, findingLane } from '../narrate/audit-render.js';
import {
  auditWithModel,
  discoverDocs,
  loadAuditStore,
  MAX_AUDIT_DOCUMENTS,
  prepareDoc,
  saveAuditStore,
} from '../narrate/audit.js';
import type { PreparedDoc } from '../narrate/audit.js';
import type { AuditedDocument } from '../narrate/audit-types.js';
import { runExtraction } from '../pipeline.js';
import { colors } from '../util/colors.js';
import { DocgenError } from '../util/errors.js';
import type { Logger } from '../util/logger.js';
import { toPosix } from '../util/paths.js';
import { syncGenerated } from '../verify/write.js';
import { assertInferenceAllowed, reportBackends } from './inference-policy.js';

export interface AuditDocsCommandOptions {
  readonly cwd: string;
  readonly configFile?: string;
  /** Globs of documents to audit, replacing the defaults. */
  readonly paths?: readonly string[];
  /** Send at most this many documents to the model; the rest get repository checks only. */
  readonly limit?: number;
  /** Report what would be sent, and its estimated size, without calling a model or writing. */
  readonly dryRun?: boolean;
  /** Proceed even when the estimate exceeds `document.confirmAboveTokens`. */
  readonly yes?: boolean;
  /** Run only the repository checks. No source or documentation leaves the machine. */
  readonly noModel?: boolean;
  /** Test seam: use this backend instead of resolving one from config. */
  readonly backend?: AgentBackend;
  readonly logger: Logger;
}

export interface AuditDocsReport {
  readonly documents: readonly AuditedDocument[];
  readonly modelCalls: number;
  /** Documents whose stored model review was reused unchanged. */
  readonly reused: readonly string[];
  readonly estimatedTokens: number;
  readonly dryRun: boolean;
}

/**
 * `docgen audit-docs` — check the documentation a team already wrote.
 *
 * Two passes. The first needs no model: every script, file path, endpoint and
 * environment variable a document names is looked up in the repository. The
 * second asks a model to read each document against the extracted facts, and
 * keeps only findings that quote a real line and name a real fact. Nothing is
 * ever edited; the result is a review page.
 */
export async function runAuditDocsCommand(options: AuditDocsCommandOptions): Promise<AuditDocsReport> {
  const config = await loadConfig({
    root: options.cwd,
    ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
  });
  const { logger } = options;
  const useModel = options.noModel !== true;

  logger.heading('docgen audit-docs');
  logger.info(`  root      ${config.root}`);

  const run = await runExtraction({ config, logger });
  const { docs, skipped } = await discoverDocs({
    run,
    ...(options.paths === undefined ? {} : { patterns: options.paths }),
  });

  if (docs.length === 0) {
    logger.warn('No hand-written documentation was found to audit (README, CONTRIBUTING, docs/**/*.md).');
    return { documents: [], modelCalls: 0, reused: [], estimatedTokens: 0, dryRun: options.dryRun === true };
  }
  if (skipped > 0) {
    logger.warn(`${skipped} document(s) beyond the first ${MAX_AUDIT_DOCUMENTS} were not audited. Narrow the run with --paths.`);
  }

  const repo = await collectRepoReferences(run);
  const repoFacts = buildRepoFacts(run, repo);
  const stored = new Map((await loadAuditStore(config.root))?.documents.map((document) => [document.file, document]) ?? []);

  const prepared: PreparedDoc[] = [];
  for (const doc of docs) {
    prepared.push(
      await prepareDoc({
        doc,
        repo,
        repoFacts,
        maxChunkBytes: config.document.maxBytesPerFile,
        redact: config.privacy.redactSecrets,
      }),
    );
  }

  // A stored model review is reused while the document, the facts and the
  // prompt are all unchanged — the same rule that makes `document` affordable.
  const isReusable = (item: PreparedDoc): boolean => {
    const previous = stored.get(item.file);
    return previous !== undefined && previous.status === 'audited' && previous.inputHash === item.inputHash;
  };
  const pending = prepared.filter((item) => !isReusable(item));
  const targets = useModel
    ? options.limit === undefined
      ? pending
      : pending.slice(0, Math.max(0, options.limit))
    : [];
  const bytes = targets.reduce((sum, item) => sum + item.promptBytes, 0);
  const tokens = Math.ceil(bytes / 4);
  const mechanicalTotal = prepared.reduce((sum, item) => sum + item.mechanical.length, 0);

  logger.heading('Plan');
  logger.info(`  documents   ${prepared.length} found, ${prepared.length - pending.length} unchanged and reused`);
  logger.info(`  repository  ${mechanicalTotal} reference(s) the repository does not bear out, found without a model`);
  logger.info(`  facts       ${repoFacts.facts.length} extracted fact(s) to check against`);
  if (useModel && !config.privacy.redactSecrets) {
    logger.warn(
      'privacy.redactSecrets is off: documents will be sent exactly as written, including any ' +
        'password, token or connection string they contain. Turn it on, or use --no-model.',
    );
  }
  if (useModel) {
    if (options.limit !== undefined) {
      logger.info(`  ${colors().dim(`--limit ${options.limit}: only the first ${targets.length} document(s) go to the model`)}`);
    }
    logger.info(`  model calls ${targets.reduce((sum, item) => sum + item.prompts.length, 0)} for ${targets.length} document(s)`);
    logger.info(`  estimate    about ${tokens.toLocaleString('en-US')} input tokens (${bytes.toLocaleString('en-US')} bytes of prompt)`);
    for (const item of targets.slice(0, 20)) logger.info(`    sends: ${item.file} (${item.promptBytes.toLocaleString('en-US')} bytes)`);
    if (targets.length > 20) logger.info(`    … and ${targets.length - 20} more`);
  } else {
    logger.info(`  ${colors().dim('--no-model: repository checks only; nothing is sent anywhere')}`);
  }

  if (options.dryRun === true) {
    if (useModel) await reportBackends(logger, config.privacy.allowedAgents, config.privacy.localOnly);
    logger.heading('Dry run');
    logger.info(`  ${colors().dim('no model was called and nothing was written')}`);
    return { documents: [], modelCalls: 0, reused: [], estimatedTokens: tokens, dryRun: true };
  }

  let backend: AgentBackend | undefined;
  if (useModel && targets.length > 0) {
    assertInferenceAllowed(config);
    if (tokens > config.document.confirmAboveTokens && options.yes !== true) {
      throw new DocgenError({
        code: 'audit-cost-unconfirmed',
        message:
          `This audit is estimated at about ${tokens.toLocaleString('en-US')} input tokens, above the ` +
          `${config.document.confirmAboveTokens.toLocaleString('en-US')} limit set by document.confirmAboveTokens.`,
        remedy:
          'Re-run with --yes to proceed, with --limit <n> or --paths <globs> to audit part of it first, ' +
          'or with --no-model for the repository checks alone.',
      });
    }
    backend = options.backend ?? (await resolveBackend(config.infer.agent, config.privacy.allowedAgents));
    logger.heading(`Reviewing with ${backend.name}`);
    logger.warn(
      'Findings from this pass are a model\'s reading and are badged `inferred`. Each one quotes ' +
        'the line and names the fact it conflicts with.',
    );
  }

  const targetFiles = new Set(targets.map((item) => item.file));
  const documents: AuditedDocument[] = [];
  const reused: string[] = [];
  let modelCalls = 0;

  for (const item of prepared) {
    const previous = stored.get(item.file);
    const base = { file: item.file, contentHash: item.contentHash, inputHash: item.inputHash };

    if (isReusable(item) && previous !== undefined) {
      // Mechanical findings are recomputed — they cost nothing and cannot go stale.
      documents.push({
        ...previous,
        ...base,
        findings: [...item.mechanical, ...previous.findings.filter((finding) => finding.origin === 'model')],
      });
      reused.push(item.file);
      continue;
    }

    if (backend === undefined || !targetFiles.has(item.file)) {
      documents.push({ ...base, status: 'mechanical-only', findings: item.mechanical, dropped: 0 });
      continue;
    }

    logger.info(`  ${item.file} (${item.prompts.length} call${item.prompts.length === 1 ? '' : 's'}, provider=${backend.id})`);
    const outcome = await auditWithModel({
      prepared: item,
      repo,
      backend,
      root: config.root,
      timeoutMs: config.infer.timeoutMs,
      ...(config.infer.model === undefined ? {} : { model: config.infer.model }),
    });
    modelCalls += outcome.calls;

    if (!outcome.ok) {
      documents.push({
        ...base,
        status: 'failed',
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        findings: item.mechanical,
        dropped: 0,
      });
      continue;
    }
    documents.push({
      ...base,
      status: 'audited',
      producedBy: backend.id,
      findings: [...item.mechanical, ...outcome.findings],
      dropped: outcome.dropped,
    });
  }

  const storedAt = await saveAuditStore(config.root, documents);
  const sync = await syncGenerated({ config, logger });
  const page = `${toPosix(config.outDir)}/guide/${AUDIT_PAGE}`;

  const findings = documents.reduce((sum, document) => sum + document.findings.length, 0);
  const inLane = (lane: ReturnType<typeof findingLane>): number =>
    documents.reduce((sum, document) => sum + document.findings.filter((finding) => findingLane(finding) === lane).length, 0);
  const dropped = documents.reduce((sum, document) => sum + document.dropped, 0);
  const failed = documents.filter((document) => document.status === 'failed');

  logger.heading('Result');
  logger.info(`  documents  ${documents.length} (${reused.length} reused, ${documents.filter((d) => d.status === 'mechanical-only').length} repository checks only)`);
  logger.info(`  model calls ${modelCalls}`);
  logger.info(
    `  findings   ${findings} (${inLane('verified')} verified on disk, ${inLane('unknown')} not found by search, ${inLane('inferred')} inferred)`,
  );
  if (dropped > 0) {
    logger.info(`  discarded  ${dropped} model finding(s) that misquoted a line, named no real fact, or were refuted by the repository`);
  }
  logger.info(`  stored     ${storedAt}`);
  logger.info(`  page       ${page}${sync.written.includes(page) ? '' : ' (unchanged)'}`);

  if (failed.length > 0) {
    logger.warn(`${failed.length} document(s) could not be reviewed by the model. Their repository checks still ran:`);
    for (const document of failed.slice(0, 10)) logger.warn(`  ${document.file} — ${document.reason ?? 'unknown reason'}`);
    if (failed.length > 10) logger.warn(`  … and ${failed.length - 10} more`);
  }
  logger.info(`\n  ${colors().dim('A document with no findings has not been shown to be correct — only that nothing checkable disagreed.')}`);

  return { documents, modelCalls, reused, estimatedTokens: tokens, dryRun: false };
}
