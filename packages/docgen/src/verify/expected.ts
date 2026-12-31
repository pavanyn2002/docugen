import fs from 'node:fs/promises';
import path from 'node:path';
import { computeFindings } from '../analysis/findings.js';
import { renderAll } from '../render/index.js';
import type { RenderedFile } from '../render/index.js';
import { BEHAVIOUR_DIR, renderBehaviourIndex, renderBehaviourPage } from '../infer/behaviour.js';
import { loadCards } from '../infer/store.js';
import { activeCards } from '../infer/active.js';
import { freshnessOfCards, relocateCitations } from '../infer/freshness.js';
import type { CardFreshness } from '../infer/freshness.js';
import { logicOf } from '../logic/evidence.js';
import { evidenceFile } from '../logic/record.js';
import { rulesPage } from '../render/pages/rules.js';
import { loadAnswers } from '../questions/store.js';
import { loadRequirements } from '../requirements/store.js';
import { buildPending } from '../requirements/pending.js';
import { renderRequirementsPage } from '../requirements/render.js';
import { scanTestReferences } from '../trace/scan.js';
import { buildMatrix } from '../trace/matrix.js';
import { renderTestCasesPage, renderTraceabilityPage } from '../trace/render.js';
import type { RunResult } from '../pipeline.js';
import { compareStrings } from '../util/sort.js';
import { scopePageFingerprints } from '../render/markdown.js';
import { toPosix } from '../util/paths.js';
import { computeGovernanceFiles } from '../governance/expected.js';
import { assertGeneratedPath, isGeneratedFile } from '../util/generated.js';
import { computeWalkthroughFiles } from '../walkthrough/render.js';
import { loadUnits } from '../narrate/store.js';
import { buildPlanContext, planUnits } from '../narrate/plan.js';
import { changedSources, reframe, withLiveCitations } from '../narrate/engine.js';
import { GUIDE_DIR, renderGuide } from '../narrate/render.js';
import type { DocUnit } from '../narrate/types.js';
import { loadAuditView } from '../narrate/audit.js';
import { AUDIT_PAGE, renderAuditPage } from '../narrate/audit-render.js';
import type { WalkthroughRecord } from '../walkthrough/schema.js';

/**
 * Every file docgen would write, given the current code and the current stores.
 *
 * Computed without calling a model. That is the property that makes a CI gate
 * possible at all: `check` has to be able to say "the docs are stale" on every
 * pull request, and it cannot do that if saying so costs money or depends on a
 * model returning the same words twice.
 *
 * Inference results are read from `docs/.cards/` rather than regenerated, so a
 * surface whose card is missing simply has no page — `check` reports drift in
 * what exists, never invents what has not been inferred.
 */
export async function computeExpectedFiles(run: RunResult, options: { readonly walkthroughRecords?: readonly WalkthroughRecord[] } = {}): Promise<readonly RenderedFile[]> {
  return (await computeExpected(run, options)).files;
}

/** Stored descriptions whose code has moved on since they were written. */
export interface DescriptionFreshness {
  readonly cards: readonly CardFreshness[];
  /** Guide units, with the source files that changed since. */
  readonly guide: readonly { readonly id: string; readonly title: string; readonly changed: readonly string[] }[];
}

/** {@link computeExpectedFiles}, with how fresh each stored description is. */
export async function computeExpected(run: RunResult, options: { readonly walkthroughRecords?: readonly WalkthroughRecord[] } = {}): Promise<{ readonly files: readonly RenderedFile[]; readonly freshness: DescriptionFreshness }> {
  const root = run.config.root;
  const outDir = toPosix(run.config.outDir);

  const cards = activeCards([...(await loadCards(root)).values()], run.graph).slice().sort((a, b) => compareStrings(a.slug, b.slug));
  const answers = await loadAnswers(root);
  const requirements = await loadRequirements(root);
  const walkthroughFiles = await computeWalkthroughFiles(run, options.walkthroughRecords);

  const findings = await computeFindings(run);
  const files: RenderedFile[] = [
    ...renderAll(run, findings, {
      behaviour: cards.length > 0,
      requirements: requirements.size > 0,
      walkthroughs: walkthroughFiles.length > 0,
    }),
  ];
  files.push(...(await computeGovernanceFiles(run)));
  files.push(...walkthroughFiles);
  const evidence = await evidenceFile(run, outDir);
  if (evidence !== undefined) files.push(evidence);
  const rules = await rulesPage(run, outDir);
  if (rules !== undefined) files.push(rules);

  const freshness = cards.length === 0 ? new Map<string, CardFreshness>()
    : await freshnessOfCards({ run, logic: await logicOf(run), surfaces: buildPlanContext(run).surfaces, cards, answers });

  for (const card of cards) {
    files.push({
      path: `${outDir}/${BEHAVIOUR_DIR}/${card.slug}.md`,
      contents: renderBehaviourPage({
        card: await relocateCitations(await logicOf(run), card),
        freshness: freshness.get(card.surfaceId),
        answers: answers.get(card.surfaceId),
        context: run.context,
        outDir,
      }),
    });
  }

  if (cards.length > 0) {
    files.push({
      path: `${outDir}/${BEHAVIOUR_DIR}.md`,
      contents: renderBehaviourIndex({ cards, answers, freshness, context: run.context, outDir }),
    });
  }

  // The guide is re-rendered from stored units, never regenerated. A unit is
  // published only while the thing it describes is still planned, and with the
  // plan's current headings and fact lines, so a renamed endpoint cannot leave
  // a page describing one that no longer exists.
  const guideUnits: DocUnit[] = [];
  const staleUnits = new Map<string, readonly string[]>();
  const storedUnits = await loadUnits(root);
  if (storedUnits.size > 0) {
    const planned = new Map((await planUnits(buildPlanContext(run))).map((spec) => [spec.id, spec]));
    const liveUnits: DocUnit[] = [];
    for (const unit of storedUnits.values()) {
      const spec = planned.get(unit.id);
      if (spec === undefined) continue;
      const current = await withLiveCitations(root, reframe(unit, spec));
      if (current.sections.length > 0 || current.unknowns.length > 0) liveUnits.push(current);
    }
    guideUnits.push(...liveUnits);
    for (const unit of liveUnits) {
      const changed = await changedSources(root, unit);
      if (changed.length > 0) staleUnits.set(unit.id, changed);
    }
  }

  // The review of hand-written documentation, re-rendered from its stored
  // result and reconciled with the documents as they are on disk now.
  const auditView = await loadAuditView(root, run);
  const hasAudit = auditView !== undefined && (auditView.documents.length > 0 || auditView.changedSince.length > 0);
  files.push(
    ...renderGuide({
      units: guideUnits,
      answers,
      context: run.context,
      outDir,
      stale: staleUnits,
      ...(hasAudit ? { extraPages: [{ file: AUDIT_PAGE, title: 'Review of existing documentation' }] } : {}),
    }),
  );
  if (auditView !== undefined && hasAudit) {
    const pageDir = `${outDir}/${GUIDE_DIR}`;
    files.push({
      path: `${pageDir}/${AUDIT_PAGE}`,
      contents: renderAuditPage({ view: auditView, context: run.context, pageDir }),
    });
  }

  if (requirements.size > 0) {
    files.push({
      path: `${outDir}/requirements.md`,
      contents: renderRequirementsPage({
        requirements,
        context: run.context,
        pendingCount: buildPending({ cards, answers, requirements }).length,
      }),
    });

    // Traceability only exists once something has been triaged. Emitting an
    // empty matrix beforehand would read as "nothing is traced" rather than
    // "nothing has been decided yet", which are very different problems.
    const references = await scanTestReferences({
      root,
      globs: run.config.trace.include,
      exclude: run.config.effectiveExclude,
    });
    const matrix = buildMatrix({ requirements, cards, references, answers });

    files.push(
      {
        path: `${outDir}/test-cases.md`,
        contents: renderTestCasesPage({ matrix, context: run.context, outDir }),
      },
      {
        path: `${outDir}/traceability.md`,
        contents: renderTraceabilityPage({ matrix, context: run.context, outDir }),
      },
    );
  }

  // Every producer above stamps the same front matter; scope its fingerprint
  // to each page here, once, so `check` and `sync` agree with `extract`.
  return {
    files: scopePageFingerprints(files).sort((a, b) => compareStrings(a.path, b.path)),
    freshness: {
      cards: [...freshness.values()].sort((a, b) => compareStrings(a.slug, b.slug)),
      guide: guideUnits.filter((unit) => staleUnits.has(unit.id))
        .map((unit) => ({ id: unit.id, title: unit.title, changed: staleUnits.get(unit.id) ?? [] }))
        .sort((a, b) => compareStrings(a.id, b.id)),
    },
  };
}

/**
 * `moved`: the page says the same, and only the line numbers in its source
 * links differ because code above them was edited. `sync` refreshes it; it does
 * not make the documentation out of date.
 */
export type DriftKind = 'missing' | 'changed' | 'orphaned' | 'moved';

export interface Drift {
  readonly file: string;
  readonly kind: DriftKind;
}

/**
 * Compare what should be on disk against what is.
 *
 * `orphaned` is reported separately from the rest because it means something
 * different: not that a page is out of date, but that it documents something
 * which no longer exists. Left in place it is worse than a stale page, because
 * nothing about it looks wrong.
 */
export async function findDrift(
  root: string,
  outDir: string,
  expected: readonly RenderedFile[],
): Promise<readonly Drift[]> {
  const drift: Drift[] = [];
  const expectedPaths = new Set(expected.map((file) => file.path));
  await assertGeneratedPath(root, outDir);

  for (const file of expected) {
    await assertGeneratedPath(root, file.path);
    let actual: string;
    try {
      actual = await fs.readFile(path.join(root, file.path), 'utf8');
    } catch {
      drift.push({ file: file.path, kind: 'missing' });
      continue;
    }
    if (normalise(actual) !== normalise(file.contents)) {
      drift.push({ file: file.path, kind: withoutLines(actual) === withoutLines(file.contents) ? 'moved' : 'changed' });
    }
  }

  for (const found of await listGenerated(root, toPosix(outDir))) {
    if (!expectedPaths.has(found)) drift.push({ file: found, kind: 'orphaned' });
  }

  return drift.sort((a, b) => compareStrings(a.file, b.file) || compareStrings(a.kind, b.kind));
}

/** A page without the line numbers of its source references, and without the fingerprint that covers them. */
function withoutLines(contents: string): string {
  return normalise(contents)
    .replace(/^evidence_fingerprint: .*$/m, '')
    .replace(/#L\d+\)/g, '#L)')
    .replace(/:\d+(?=\]\([^)\s]*#L\))/g, ':')
    .replace(/\[L\d+\](?=\([^)\s]*#L\))/g, '[L]')
    // Written out in a sentence: "it answers 403 (auth.py:12)".
    .replace(/(\.(?:py|[cm]?[jt]sx?|java|kts?|go|rb|php|cs|prisma|sql|graphqls?|proto|ya?ml)):\d+\b/g, '$1:');
}

/** Only explicitly marked generated files are eligible for orphan deletion. */
async function listGenerated(root: string, outDir: string): Promise<readonly string[]> {
  const found: string[] = [];
  await assertGeneratedPath(root, outDir);

  async function walk(relative: string): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(path.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const next = `${relative}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(next);
      else if (entry.isFile() && /\.(md|mmd|json)$/.test(entry.name) && isGeneratedFile(next, await fs.readFile(path.join(root, next), 'utf8'))) found.push(next);
    }
  }

  await walk(outDir);
  return found.sort(compareStrings);
}

function normalise(contents: string): string {
  return contents.replace(/\r\n/g, '\n');
}
