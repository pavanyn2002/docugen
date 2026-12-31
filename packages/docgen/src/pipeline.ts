import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import fg from 'fast-glob';
import { EXTRACTOR_IDS } from './types/core.js';
import type { ExtractResult, ExtractorId, Gap, GenerationContext } from './types/core.js';
import type { ResolvedConfig } from './config/schema.js';
import { getExtractors, getUnimplementedIds } from './extract/registry.js';
import { scopeExtractResult, type Extractor, type ExtractorContext } from './extract/types.js';
import { withGapContext } from './extract/gap-context.js';
import { ExtractCache } from './extract/cache/index.js';
import { detectStack } from './detect/stack.js';
import type { StackReport } from './detect/stack.js';
import { buildInventory } from './detect/inventory.js';
import type { Inventory } from './detect/inventory.js';
import { resolveCommitInfo } from './util/git.js';
import { ENGINE_VERSION } from './util/version.js';
import type { Logger } from './util/logger.js';
import { buildEvidenceGraph } from './graph/from-extraction.js';
import type { EvidenceGraph } from './graph/types.js';
import { applySymbolLanguageAdapters } from './graph/language-adapters.js';
import type { SymbolLanguageAdapterReport } from './graph/language-adapters.js';
import { loadFeatureRecords } from './features/store.js';
import { mapFeaturesIntoGraph } from './features/graph.js';
import { loadPlanRecords } from './plans/store.js';
import { mapPlansIntoGraph } from './plans/graph.js';
import { loadChangeRecords } from './changes/store.js';
import { mapChangesIntoGraph } from './changes/graph.js';
import { serialiseEvidenceGraph } from './graph/serialize.js';
import { mapSurfacesIntoGraph } from './graph/surfaces.js';
import { loadRequirements } from './requirements/store.js';
import { mapRequirementsIntoGraph } from './requirements/graph.js';
import { scanTestReferences } from './trace/scan.js';
import { globsOfLink, RepoFiles, withRepoFiles } from './util/repo-files.js';
import { withDeepFiles } from './util/ts-ast.js';

export interface RunResult {
  readonly context: GenerationContext;
  readonly config: ResolvedConfig;
  /**
   * Every technology found in the repo, including ones docgen cannot parse.
   * Without this, a repo built on an unsupported stack produces empty output
   * that is indistinguishable from a repo with nothing to document.
   */
  readonly stack: StackReport;
  /**
   * Languages, versions, tooling and infrastructure read from manifests and
   * build files. Optional so a run assembled by hand still renders.
   */
  readonly inventory?: Inventory;
  /** How many files there are, and how many the readers opened (unknown when results came from the cache). */
  readonly files?: { readonly discovered: number; readonly read?: number };
  /** Results keyed by extractor id, for extractors that ran. */
  readonly results: ReadonlyMap<ExtractorId, ExtractResult>;
  /** Portable graph projection of the static facts. Not yet used by renderers. */
  readonly graph: EvidenceGraph;
  /** Symbol parsers that contributed to this run, empty when symbol indexing is disabled. */
  readonly symbolAdapters: readonly SymbolLanguageAdapterReport[];
  /** Enabled in config but not yet implemented in this build. */
  readonly unimplemented: readonly ExtractorId[];
  /** Turned off by the user in config or via `--only`. */
  readonly disabled: readonly ExtractorId[];
  readonly totalDurationMs: number;
  /**
   * Compute something from the repository's files, reading them through this
   * run's file view, or give back the stored value when neither a file it read
   * nor `basis` has changed. Absent on a run assembled by hand.
   */
  readonly derive?: <T>(name: string, basis: unknown, compute: () => Promise<T>) => Promise<T>;
}

export interface RunOptions {
  readonly config: ResolvedConfig;
  readonly logger: Logger;
  /** Restrict the run to these extractors (`--only`). Undefined means "all enabled". */
  readonly only?: readonly ExtractorId[];
  /**
   * Add symbol definitions and call edges to the evidence graph.
   *
   * Off by default so documentation commands keep their existing performance;
   * the dedicated graph index enables it explicitly.
   */
  readonly includeSymbols?: boolean;
  /** Rebuild only these repo-relative graph partitions. */
  readonly partitionFiles?: ReadonlySet<string>;
  /** Previously validated, unaffected evidence carried into a scoped run. */
  readonly seedGraph?: EvidenceGraph;
  /**
   * The incremental extract cache (extract/cache/): `read-write` reuses and
   * stores results, `read` only reuses them (dry runs write nothing), `off`
   * (the default for programmatic callers) recomputes everything. Scoped runs
   * (`partitionFiles`) never use it.
   */
  readonly cache?: ExtractCacheMode;
}

export type ExtractCacheMode = 'off' | 'read' | 'read-write';

/**
 * Run the static lane.
 *
 * No network, no LLM, no writes — this function only reads the repo and
 * returns structured results. Rendering is a separate step so the same run can
 * be serialised to JSON, diffed, or re-rendered without re-parsing.
 */
export async function runExtraction(options: RunOptions): Promise<RunResult> {
  const startedAt = Date.now();
  // One directory walk and one text cache for the whole run (util/repo-files.ts).
  const walked = new RepoFiles({ root: options.config.root, exclude: options.config.effectiveExclude });
  await walked.prepare();
  const oversized = await oversizedScripts(options.config.root, walked.universe() ?? []);
  const outside = walked.linksOutside();
  const unread = [...oversized.map(oversizedGap), ...outside.map(outsideGap)];
  const config: ResolvedConfig = unread.length === 0 ? options.config
    : { ...options.config, effectiveExclude: [...options.config.effectiveExclude, ...oversized.map((item) => fg.escapePath(item.file)), ...outside.flatMap(globsOfLink)] };
  const files = unread.length === 0 ? walked : new RepoFiles({ root: config.root, exclude: config.effectiveExclude });
  return withRepoFiles(files, async () => {
    await files.prepare();
    const result = await runInScope({ ...options, config }, startedAt, files, unread);
    const stats = files.stats();
    options.logger.debug(
      `file view: ${stats.reads} reads (${stats.textHits} from memory), ` +
        `${stats.globs} globs (${stats.emulatedGlobs} from the shared walk, ${stats.memoGlobs} repeated), ${stats.keptChars} chars kept`,
    );
    return result;
  });
}

/** No one writes a script this long: it is a compiler's or a bundler's output, committed. */
const MAX_SCRIPT_BYTES = 5_000_000;

interface Oversized { readonly file: string; readonly bytes: number }

async function oversizedScripts(root: string, files: readonly string[]): Promise<readonly Oversized[]> {
  const scripts = files.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const sizes = await Promise.all(scripts.map(async (file) => ({ file, bytes: await stat(path.join(root, file)).then((item) => item.size, () => 0) })));
  return sizes.filter((item) => item.bytes > MAX_SCRIPT_BYTES);
}

/** A gap about the repository as a whole, reported once by the first extractor that runs. */
type UnreadGap = Omit<Gap, 'extractor'>;

function outsideGap(link: string): UnreadGap {
  return {
    kind: 'link-outside-repository',
    message: `${link} is a link that leads outside the repository, so nothing behind it was read.`,
    source: { file: link },
  };
}

function deepGap(file: string): UnreadGap {
  return {
    kind: 'source-file-too-deep',
    message: `${path.posix.basename(file)} nests code too deeply to be read safely, as generated files can, so nothing in it is listed.`,
    source: { file },
  };
}

function oversizedGap({ file, bytes }: Oversized): UnreadGap {
  return {
    kind: 'source-file-too-large',
    message: `${path.posix.basename(file)} is ${(bytes / 1_000_000).toFixed(1)} MB, which is compiled or bundled output rather than source, so it was not read.`,
    source: { file },
  };
}

async function runInScope(options: RunOptions, startedAt: number, files: RepoFiles, unreadGaps: readonly UnreadGap[]): Promise<RunResult> {
  const { config, logger } = options;

  const requested: readonly ExtractorId[] =
    options.only !== undefined && options.only.length > 0 ? options.only : EXTRACTOR_IDS;

  const disabled = requested.filter((id) => config.extractors[id] !== true);
  const enabled = requested.filter((id) => config.extractors[id] === true);

  logger.progress?.('detecting the stack');
  const stack = await detectStack({ root: config.root, exclude: config.effectiveExclude });
  for (const tech of stack.unsupported) {
    logger.debug(`detected but unsupported: ${tech.name} (${tech.evidence.file})`);
  }

  const inventory = await buildInventory({
    root: config.root,
    include: config.include,
    exclude: config.effectiveExclude,
    stack,
  });

  const extractorContext: ExtractorContext = {
    root: config.root,
    config,
    logger,
    workspaces: stack.workspaces,
    ...(options.partitionFiles === undefined ? {} : { partitionFiles: options.partitionFiles }),
  };
  const results = new Map<ExtractorId, ExtractResult>();

  const cacheMode = options.cache ?? 'off';
  const cache =
    cacheMode === 'off' || options.partitionFiles !== undefined
      ? undefined
      : new ExtractCache({
          config,
          workspaces: stack.workspaces,
          files,
          runStartedAt: startedAt,
          readOnly: cacheMode === 'read',
        });

  for (const extractor of getExtractors()) {
    if (!enabled.includes(extractor.id)) continue;
    logger.debug(`running extractor: ${extractor.id}`);
    logger.progress?.(`reading ${extractor.id}`);
    const extractorStarted = Date.now();
    const extracted = await withGapContext(config.root, await runExtractor(extractor, extractorContext, cache, logger));
    // Reported once, by the first extractor that runs.
    const unread = results.size === 0 ? unreadGaps.map((gap) => ({ ...gap, extractor: extractor.id })) : [];
    const result = scopeExtractResult(unread.length === 0 ? extracted : { ...extracted, gaps: [...extracted.gaps, ...unread] }, options.partitionFiles);
    results.set(extractor.id, result);
    logger.progress?.(
      `${extractor.id}: ${result.entries.length} entries, ${result.gaps.length} gaps, ` +
        `${((Date.now() - extractorStarted) / 1000).toFixed(1)}s`,
    );
  }

  logger.progress?.('building the evidence graph');
  const commit = await resolveCommitInfo(config.root);
  const baseGraph = buildEvidenceGraph(results, options.seedGraph);
  const symbolRun =
    options.includeSymbols === true
      ? await applySymbolLanguageAdapters({
          graph: baseGraph,
          root: config.root,
          exclude: config.effectiveExclude,
          ...(options.partitionFiles === undefined ? {} : { partitionFiles: options.partitionFiles }),
        })
      : { graph: baseGraph, adapters: [] };
  const symbolGraph = mapSurfacesIntoGraph(symbolRun.graph, config);
  const [featureRecords, planRecords, changeRecords, requirements, testReferences] = await Promise.all([
    loadFeatureRecords(config.root),
    loadPlanRecords(config.root),
    loadChangeRecords(config.root),
    loadRequirements(config.root),
    scanTestReferences({ root: config.root, globs: config.trace.include, exclude: config.effectiveExclude }),
  ]);
  const featureGraph =
    featureRecords.length === 0
      ? symbolGraph
      : mapFeaturesIntoGraph(symbolGraph, featureRecords).graph;
  const requirementGraph = mapRequirementsIntoGraph({
    graph: featureGraph,
    requirements,
    testReferences,
  });
  const planGraph = planRecords.length === 0 ? requirementGraph : mapPlansIntoGraph(requirementGraph, planRecords);
  const graph = changeRecords.length === 0 ? planGraph : mapChangesIntoGraph(planGraph, changeRecords);
  const evidenceFingerprint = createHash('sha256')
    .update(serialiseEvidenceGraph(graph))
    .digest('hex');

  return {
    context: {
      engineVersion: ENGINE_VERSION,
      evidenceFingerprint,
      ...(commit === undefined ? {} : { sourceCommit: commit.sha, generatedAt: commit.committedAt }),
    },
    config,
    stack,
    inventory,
    ...(files.universe() === undefined ? {} : { files: { discovered: (files.universe() as readonly string[]).length, ...(cache === undefined ? { read: files.readCount() } : {}) } }),
    results,
    graph,
    symbolAdapters: symbolRun.adapters,
    unimplemented: getUnimplementedIds(enabled),
    disabled,
    totalDurationMs: Date.now() - startedAt,
    derive: (name, basis, compute) => withRepoFiles(files, () => reuse(name, basis, compute, cache, logger)),
  };
}

/** Run one extractor, or reuse its cached result when nothing it read has changed. */
function runExtractor(extractor: Extractor, context: ExtractorContext, cache: ExtractCache | undefined, logger: Logger): Promise<ExtractResult> {
  return reuse(extractor.id, undefined, async () => {
    const { result, deep } = await withDeepFiles(() => extractor.run(context));
    return deep.length === 0 ? result : { ...result, gaps: [...result.gaps, ...deep.map((file) => ({ ...deepGap(file), extractor: extractor.id }))] };
  }, cache, logger);
}

async function reuse<T>(name: string, basis: unknown, compute: () => Promise<T>, cache: ExtractCache | undefined, logger: Logger): Promise<T> {
  if (cache === undefined) return compute();
  const lookup = await cache.lookup<T>(name, basis);
  if (lookup.hit) {
    logger.debug(`${name}: reused from the extract cache`);
    return lookup.result;
  }
  const computed = await cache.compute(name, compute, basis);
  logger.debug(`${name}: extract cache miss (${lookup.reason}); ${computed.stored}`);
  return computed.result;
}
