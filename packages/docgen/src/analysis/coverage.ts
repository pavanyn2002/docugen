import type { CardFreshness } from '../infer/freshness.js';
import type { FeatureCard } from '../infer/types.js';
import { logicOf } from '../logic/evidence.js';
import type { RunResult } from '../pipeline.js';
import type { RenderedFile } from '../render/index.js';
import type { ExtractorId, ExtractResult, Gap } from '../types/core.js';
import type { DepsResult, EndpointsResult, SchemaResult } from '../types/entries.js';
import { compareStrings } from '../util/sort.js';

/**
 * How much of a repository was read, and what could not be.
 *
 * These are counts of what docgen looked at. They are not accuracy: a table
 * counted here can still be wrong, and nothing here has been compared with the
 * running application. Measuring accuracy needs reference facts docgen did not
 * produce, which is what `bench/` holds.
 */
export interface ExtractionCoverage {
  readonly note: string;
  readonly files: {
    /** Files in the repository after exclusions. */
    readonly discovered?: number;
    /** Files opened by the static readers. Absent when results came from the cache. */
    readonly read?: number;
    /** Compiled output that was left unread because of its size. */
    readonly tooLarge: number;
  };
  readonly technologies: { readonly read: readonly string[]; readonly notRead: readonly string[] };
  readonly endpoints: {
    readonly documented: number;
    /** Documented endpoints of which only part of the path is known. */
    readonly pathPartlyKnown: number;
    /** Places where a route, a prefix or a router could not be read. One place can stand for many endpoints. */
    readonly unresolvedPlaces: number;
  };
  /** Only frameworks whose dependencies are followed have a status; the rest are `notAssessed`. */
  readonly authentication: {
    readonly guarded: number;
    readonly optional: number;
    readonly noneFound: number;
    readonly unknown: number;
    readonly notAssessed: number;
    readonly dependencies: { readonly resolved: number; readonly unresolved: number };
  };
  readonly database: { readonly tables: number; readonly columns: number; readonly relationships: number; readonly unresolvedPlaces: number };
  readonly dependencyGraph: readonly {
    readonly language: string;
    readonly read: boolean;
    readonly files: number;
    readonly dependencies: number;
    readonly unresolved: number;
  }[];
  /** Endpoints and jobs whose handler code was followed. Absent when `evidence` is turned off. */
  readonly businessLogic?: { readonly entries: number; readonly read: number; readonly unread: number };
  readonly gaps: { readonly total: number; readonly byKind: Readonly<Record<string, number>> };
  readonly diagrams?: { readonly drawn: number; readonly empty: number; readonly withOmissions: number };
  readonly descriptions?: DescriptionCoverage;
}

export interface DescriptionCoverage {
  readonly cards: number;
  /** Statements whose cited code is unchanged since they were written. Not a judgement that they are true. */
  readonly supported: number;
  readonly stale: number;
  readonly contradictory: number;
  /** Statements whose evidence is gone or was never recorded. */
  readonly unverified: number;
  /** Written by a model and not published. */
  readonly rejected: { readonly byCode: number; readonly byReview: number };
  /** Questions a developer has answered. */
  readonly humanConfirmed: number;
}

export const COVERAGE_NOTE = 'Counts of what was read, not a measure of whether it is correct.';

/** Findings about the application or its API document, not about something docgen could not read. */
const COMPARISON = /^(?:duplicate-|endpoint-not-in-spec$|spec-|.*-mismatch$)/;

export async function extractionCoverage(run: RunResult, given: {
  readonly files?: readonly Pick<RenderedFile, 'path' | 'contents'>[];
  readonly cards?: readonly FeatureCard[];
  readonly freshness?: readonly CardFreshness[];
  readonly answered?: number;
} = {}): Promise<ExtractionCoverage> {
  const result = <T extends ExtractResult>(id: ExtractorId): T | undefined => run.results.get(id) as T | undefined;
  const endpoints = result<EndpointsResult>('endpoints');
  const schema = result<SchemaResult>('schema');
  const deps = result<DepsResult>('deps');
  const gaps = [...run.results.values()].flatMap((item) => item.gaps);
  const unresolved = (items: readonly Gap[] | undefined): number =>
    (items ?? []).filter((gap) => !COMPARISON.test(gap.kind) && gap.kind !== 'source-file-too-large').length;
  const access = (status: string): number => endpoints?.entries.filter((entry) => entry.access?.status === status).length ?? 0;
  const dependencies = new Map<string, boolean>();
  for (const entry of endpoints?.entries ?? []) {
    for (const item of entry.access?.dependencies ?? []) {
      dependencies.set(`${item.name} ${item.definition?.file ?? item.source.file}`, item.kind !== 'unresolved');
    }
  }
  const byKind = new Map<string, number>();
  for (const gap of gaps) byKind.set(gap.kind, (byKind.get(gap.kind) ?? 0) + 1);
  const evidence = run.config.evidence.enabled ? (await logicOf(run)).evidence : undefined;
  const diagrams = given.files?.filter((file) => file.path.endsWith('.mmd'));
  const resolvedDependencies = [...dependencies.values()].filter(Boolean).length;

  return {
    note: COVERAGE_NOTE,
    files: { ...run.files, tooLarge: byKind.get('source-file-too-large') ?? 0 },
    technologies: {
      read: [...new Set([...run.results.values()].flatMap((item) => item.detected))].sort(compareStrings),
      notRead: [...new Set(run.stack.unsupported.map((item) => item.name))].sort(compareStrings),
    },
    endpoints: {
      documented: endpoints?.entries.length ?? 0,
      pathPartlyKnown: endpoints?.entries.filter((entry) => entry.finalPathResolved === false).length ?? 0,
      unresolvedPlaces: unresolved(endpoints?.gaps),
    },
    authentication: {
      guarded: access('guarded'),
      optional: access('optional'),
      noneFound: access('none-found'),
      unknown: access('unresolved'),
      notAssessed: endpoints?.entries.filter((entry) => entry.access === undefined).length ?? 0,
      dependencies: { resolved: resolvedDependencies, unresolved: dependencies.size - resolvedDependencies },
    },
    database: {
      tables: schema?.entries.length ?? 0,
      columns: schema?.entries.reduce((total, table) => total + table.fields.length, 0) ?? 0,
      relationships: schema?.relationships?.length ?? 0,
      unresolvedPlaces: unresolved(schema?.gaps),
    },
    dependencyGraph: (deps?.coverage ?? []).map((row) => ({
      language: row.language, read: row.status === 'read', files: row.files, dependencies: row.internal, unresolved: row.unresolved,
    })),
    ...(evidence === undefined ? {} : { businessLogic: {
      entries: new Set([...Object.keys(evidence.entries), ...Object.keys(evidence.unread)]).size,
      read: Object.keys(evidence.entries).filter((entry) => evidence.unread[entry] === undefined).length,
      unread: Object.keys(evidence.unread).length,
    } }),
    gaps: { total: gaps.length, byKind: Object.fromEntries([...byKind].sort(([a], [b]) => compareStrings(a, b))) },
    ...(diagrams === undefined ? {} : { diagrams: diagramCounts(diagrams.map((file) => file.contents)) }),
    ...(given.cards === undefined ? {} : { descriptions: descriptionCoverage(given.cards, given.freshness ?? [], given.answered ?? 0) }),
  };
}

function diagramCounts(diagrams: readonly string[]): NonNullable<ExtractionCoverage['diagrams']> {
  const empty = diagrams.filter((text) => {
    const lines = text.split('\n').filter((line) => line.trim() !== '' && !line.trim().startsWith('%%'));
    return lines.length <= 2 || (lines.length <= 3 && /\bempty\b|["'(](?:none|no )/i.test(lines[1] ?? ''));
  }).length;
  return { drawn: diagrams.length - empty, empty, withOmissions: diagrams.filter((text) => /\bnot drawn\b/.test(text)).length };
}

export function descriptionCoverage(cards: readonly FeatureCard[], freshness: readonly CardFreshness[], answered: number): DescriptionCoverage {
  const claims = freshness.flatMap((card) => card.claims);
  const count = (...states: readonly string[]): number => claims.filter((claim) => states.includes(claim.state)).length;
  const rejected = cards.flatMap((card) => card.rejected ?? []);
  return {
    cards: cards.length,
    supported: count('current'),
    stale: count('stale', 'partially-stale'),
    contradictory: count('contradictory'),
    unverified: count('missing-evidence', 'verification-required'),
    rejected: {
      byCode: rejected.filter((claim) => claim.stage === 'consistency').length,
      byReview: rejected.filter((claim) => claim.stage === 'verification').length,
    },
    humanConfirmed: answered,
  };
}

/** The counts a person reads, for `docgen report` and `docgen status`. */
export function coverageLines(coverage: ExtractionCoverage): readonly string[] {
  const { endpoints, authentication: access, database, descriptions } = coverage;
  const assessed = access.guarded + access.optional + access.noneFound + access.unknown;
  const unreadLanguages = coverage.dependencyGraph.filter((row) => !row.read).map((row) => row.language);
  return [
    ...(coverage.files.discovered === undefined ? [] : [`files         ${coverage.files.discovered} found${coverage.files.read === undefined ? '' : `, ${coverage.files.read} read`}${coverage.files.tooLarge === 0 ? '' : `, ${coverage.files.tooLarge} too large to be source`}`]),
    `endpoints     ${endpoints.documented} documented, ${endpoints.pathPartlyKnown} with part of the path unknown, ${endpoints.unresolvedPlaces} place(s) not read`,
    ...(assessed === 0 ? [] : [`access        ${access.guarded} guarded, ${access.optional} optional, ${access.noneFound} none found, ${access.unknown} unknown, ${access.notAssessed} not assessed`]),
    `database      ${database.tables} tables, ${database.columns} columns, ${database.relationships} relationships, ${database.unresolvedPlaces} place(s) not read`,
    ...(coverage.dependencyGraph.length === 0 ? [] : [`dependencies  ${coverage.dependencyGraph.reduce((total, row) => total + row.dependencies, 0)} between modules${unreadLanguages.length === 0 ? '' : `; not read: ${unreadLanguages.join(', ')}`}`]),
    ...(coverage.businessLogic === undefined || coverage.businessLogic.entries === 0 ? [] : [`handler code  ${coverage.businessLogic.read}/${coverage.businessLogic.entries} endpoints and jobs followed`]),
    ...(coverage.diagrams === undefined ? [] : [`diagrams      ${coverage.diagrams.drawn} drawn, ${coverage.diagrams.empty} with nothing to draw, ${coverage.diagrams.withOmissions} leave something out`]),
    ...(descriptions === undefined || descriptions.cards === 0 ? [] : [
      `statements    ${descriptions.supported} with unchanged evidence, ${descriptions.stale} stale, ${descriptions.contradictory} contradicted, ${descriptions.unverified} unverified`,
      `rejected      ${descriptions.rejected.byCode} by the code, ${descriptions.rejected.byReview} by review`,
      `confirmed     ${descriptions.humanConfirmed} answer(s) from developers`,
    ]),
  ];
}
