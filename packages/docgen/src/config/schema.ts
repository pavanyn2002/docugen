import { z } from 'zod';
import { DEFAULT_TEST_GLOBS } from './paths.js';
import { EXTRACTOR_IDS } from '../types/core.js';
import { isSafeOutputDirectory, normalizeOutputDirectory } from '../util/generated.js';

/**
 * Directories that are never source code. Excluded before globbing so large
 * repos stay inside the 30s budget. Users add to this via `exclude`; these are
 * always applied and cannot be switched off.
 */
export const ALWAYS_EXCLUDE: readonly string[] = Object.freeze([
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/out/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.svelte-kit/**',
  '**/.turbo/**',
  '**/.cache/**',
  '**/coverage/**',
  '**/__snapshots__/**',
  '**/*.min.js',
  // docgen must never document its own output. Without this a second run reads
  // the first run's files, and any `.env`-shaped or code-shaped content in them
  // feeds back into the results.
  '**/docs/generated/**',
  // Branch-scoped generated tester artifacts, managed by `docgen handoff`.
  '**/docs/handoffs/**',
  // Same reason, for the Phase 1 stores: inferred cards and recorded answers
  // are docgen's own bookkeeping, not source material to be documented.
  '**/docs/.cards/**',
  '**/docs/.answers/**',
  '**/docs/.requirements/**',
  '**/docs/.features/**',
  '**/docs/.plans/**',
  '**/docs/.changes/**',
  '**/docs/.walkthroughs/**',
  '**/docs/.legacy/**',
  '**/docs/.governance/**',
  '**/docs/legacy-archive/**',
  // Local evidence-graph index. It is rebuilt from source and may be large.
  '**/.docgen/cache/**',
  // Claude Code agent worktrees: whole checkouts of this same repository on
  // other branches. Reading them would document each route and table again.
  '**/.claude/worktrees/**',
]);

/** Node-count ceiling above which a diagram aggregates instead of emitting a hairball (SPEC 6.3). */
const DEFAULT_MAX_DIAGRAM_NODES = 40;

const sourceRefPatternHelp =
  'a repo-relative glob, e.g. "src/legacy/**" — absolute paths are rejected because output must be portable';

const globList = z
  .array(
    z
      .string()
      .min(1)
      .refine((p) => !p.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(p), {
        message: `must be ${sourceRefPatternHelp}`,
      }),
  )
  .readonly();

/**
 * Manual surface chunking override. The chunker's heuristics will be wrong on
 * some repos; this is the escape hatch that does not require a code change.
 */
const surfaceOverrideSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(['screen', 'endpoint-group', 'job']),
    title: z.string().min(1).optional(),
    /** Files belonging to this surface. */
    include: globList,
  })
  .strict();

const extractorToggles = z.object(
  Object.fromEntries(EXTRACTOR_IDS.map((id) => [id, z.boolean().default(true)])) as {
    [K in (typeof EXTRACTOR_IDS)[number]]: z.ZodDefault<z.ZodBoolean>;
  },
).strict();

export const docgenConfigSchema = z
  .object({
    /** Where generated markdown and diagrams are written, relative to the repo root. */
    outDir: z.string().min(1).refine(isSafeOutputDirectory, { message: 'must be a repository-relative output directory outside the repository root and protected stores' }).transform(normalizeOutputDirectory).default('docs/generated'),

    /** Source globs to scan. Defaults to the whole repo minus ALWAYS_EXCLUDE. */
    include: globList.default(['**/*']),

    /** Additional exclusions — vendored code, generated clients, legacy dirs. */
    exclude: globList.default([]),

    extractors: extractorToggles.prefault({}),

    diagrams: z
      .object({
        maxNodes: z.number().int().positive().default(DEFAULT_MAX_DIAGRAM_NODES),
      })
      .strict()
      .prefault({}),

    surfaces: z
      .object({
        overrides: z.array(surfaceOverrideSchema).readonly().default([]),
        /**
         * Mount prefixes stripped before endpoints are grouped by resource.
         * `api` and `v1`-style version segments are always stripped; this is
         * for repos that mount everything under something else, e.g.
         * '/service/internal', where every endpoint would otherwise collapse
         * into one surface named after the mount point.
         */
        apiBasePaths: z.array(z.string().min(1)).readonly().default([]),
      })
      .strict()
      .prefault({}),

    openapi: z
      .object({
        /**
         * 'cross-check' (default): endpoints come from the AST; a declared spec
         * is compared and disagreements are reported as gaps. 'ignore': the
         * spec is not read at all.
         *
         * There is deliberately no 'trust-spec' mode. A stale annotation
         * emitted as verified fact is precisely the failure this tool exists to
         * prevent (SPEC section 3).
         */
        mode: z.enum(['cross-check', 'ignore']).default('cross-check'),
        /** Explicit spec path when it is not in a conventional location. */
        path: z.string().min(1).optional(),
      })
      .strict()
      .prefault({}),

    /**
     * API gateways and reverse proxies in front of the code. Docgen reads Kong,
     * Kubernetes Ingress / Gateway API, Traefik, nginx, Envoy, Istio and AWS API
     * Gateway configuration committed in the repository and adds the guards it
     * applies to the endpoints behind it. This section maps what it cannot
     * prove on its own, and declares guards for gateways it cannot read.
     */
    gateways: z
      .object({
        /**
         * Which application a gateway forwards to. `upstream` is the name the
         * gateway uses (a Kubernetes Service, Kong service, nginx upstream or
         * host); `file` maps every route of one gateway configuration file.
         * `application` is a workspace directory (`.` for the repository root)
         * or an application id as written in snapshot.json. `stripPrefix` is a
         * public path prefix removed before the request reaches the application.
         */
        services: z
          .array(
            z
              .object({
                upstream: z.string().min(1).optional(),
                file: z.string().min(1).optional(),
                application: z.string().min(1),
                stripPrefix: z.string().min(1).optional(),
              })
              .strict()
              .refine((service) => service.upstream !== undefined || service.file !== undefined, {
                message: 'needs `upstream` or `file`',
              }),
          )
          .readonly()
          .default([]),
        /**
         * Guards applied by a gateway docgen cannot read. `paths` are public
         * path globs (`/api/**`); `methods` defaults to every method.
         * Without `application`, the guard applies to every application.
         */
        guards: z
          .array(
            z
              .object({
                name: z.string().min(1),
                paths: z.array(z.string().min(1)).min(1).readonly(),
                methods: z.array(z.string().min(1)).min(1).readonly().default(['*']),
                application: z.string().min(1).optional(),
                stripPrefix: z.string().min(1).optional(),
              })
              .strict(),
          )
          .readonly()
          .default([]),
      })
      .strict()
      .prefault({}),

    /**
     * Behavioural evidence: a digest of the logic behind each endpoint and job,
     * committed as `evidence.json`, so `check` reports a changed threshold or
     * status code even when no route or column changed. Static, no model.
     */
    evidence: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .prefault({}),

    /** Append `docs/generated/** linguist-generated=true` to .gitattributes (SPEC 6.2). */
    gitattributes: z.boolean().default(true),

    /**
     * Skip files the repo's own `.gitignore` excludes.
     *
     * On by default because an untracked file is not part of the commit:
     * reading one makes output depend on the state of a working directory
     * rather than on the source, which breaks determinism and makes `check`
     * fail in CI. Turn it off only to document generated code that is
     * deliberately ignored but still needs to appear.
     */
    respectGitignore: z.boolean().default(true),

    /**
     * Where to look for tests citing a requirement id.
     *
     * Overridable because "what counts as a test" varies enormously across
     * stacks, and a test directory this misses is reported as a requirement
     * nothing covers — a false alarm that makes the whole matrix untrustworthy.
     */
    trace: z
      .object({
        include: globList.default([...DEFAULT_TEST_GLOBS]),
      })
      .strict()
      .prefault({}),

    /** Deterministic CI policies. All are opt-in so fleet rollout can be staged safely. */
    governance: z
      .object({
        policies: z
          .object({
            changedFeaturesRequirePlan: z.boolean().default(false),
            changesRequireHandoff: z.boolean().default(false),
            criticalFeaturesRequireVerification: z.boolean().default(false),
            requirementsRequireTests: z.boolean().default(false),
          })
          .strict()
          .prefault({}),
        /** Minimum feature criticality governed by the verification policy. */
        criticalityAtLeast: z.enum(['high', 'critical']).default('critical'),
      })
      .strict()
      .prefault({}),

    privacy: z
      .object({
        /** Disable every model-backed operation; static indexing and governance still work. */
        localOnly: z.boolean().default(false),
        /** Remove common credential forms before source or answers enter a prompt. */
        redactSecrets: z.boolean().default(true),
        /** Backends allowed to receive repository context. */
        allowedAgents: z.array(z.enum(['claude', 'codex', 'cursor', 'api'])).min(1).readonly().default(['claude', 'codex', 'cursor', 'api']),
        /** When present, inference must select one of these exact model ids. */
        allowedModels: z.array(z.string().min(1)).min(1).readonly().optional(),
      })
      .strict()
      .prefault({}),

    /**
     * Phase 1 inference. Every setting here costs money when `docgen bootstrap`
     * runs, so the defaults are conservative and the backend is whatever CLI
     * the developer already has signed in.
     */
    infer: z
      .object({
        /**
         * 'auto' picks the first available coding CLI. An explicitly named
         * backend that is unavailable is an error rather than a silent
         * downgrade — switching models changes both output and cost.
         */
        agent: z.enum(['auto', 'claude', 'codex', 'cursor', 'api']).default('auto'),
        /** Model override. Omit to use whatever the backend defaults to. */
        model: z.string().min(1).optional(),
        /** Source files sent per surface. */
        maxFilesPerSurface: z.number().int().positive().max(100).default(12),
        maxBytesPerFile: z.number().int().positive().default(24_000),
        maxBytesPerSurface: z.number().int().positive().default(120_000),
        /** A large surface on a slow backend legitimately takes minutes. */
        timeoutMs: z.number().int().positive().default(180_000),
      })
      .strict()
      .prefault({}),

    /**
     * The AI documentation mode (`docgen document`). It reuses the backend,
     * model and timeout from `infer`; these settings bound what it sends and
     * how much it may spend without being asked.
     */
    document: z
      .object({
        /** Re-check every generated statement with a second model pass. */
        verify: z.boolean().default(true),
        maxFilesPerUnit: z.number().int().positive().max(100).default(14),
        maxBytesPerFile: z.number().int().positive().default(20_000),
        maxBytesPerUnit: z.number().int().positive().default(110_000),
        /** Endpoint groups, in size order, that get a step-by-step flow. */
        maxFlows: z.number().int().nonnegative().max(30).default(5),
        /**
         * A run estimated above this many input tokens stops and asks for
         * `--yes`, so a large repository cannot be billed by accident.
         */
        confirmAboveTokens: z.number().int().positive().default(400_000),
      })
      .strict()
      .prefault({}),
  })
  .strict();

/** User-facing config shape: every field optional. */
export type DocgenUserConfig = z.input<typeof docgenConfigSchema>;

/** Fully-defaulted config used internally. */
export type DocgenConfig = z.output<typeof docgenConfigSchema>;

/** Resolved config plus the runtime context it was resolved in. */
export interface ResolvedConfig extends DocgenConfig {
  /** Absolute path to the target repo root. */
  readonly root: string;
  /** Absolute path of the config file that was loaded, if any. */
  readonly configFile?: string;
  /** ALWAYS_EXCLUDE, the user's `exclude`, and the repo's `.gitignore`. */
  readonly effectiveExclude: readonly string[];
  /**
   * `.gitignore` re-inclusion rules that could not be applied. Surfaced by the
   * run report so an over-broad exclusion is visible rather than silent.
   */
  readonly gitignoreNegations: readonly string[];
}
