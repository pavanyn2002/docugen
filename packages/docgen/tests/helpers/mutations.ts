import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCheckCommand } from '../../src/commands/check.js';
import { runDiffCommand } from '../../src/commands/diff.js';
import { runSyncCommand } from '../../src/commands/sync.js';
import { loadConfig } from '../../src/config/load.js';
import type { ChangeImpact } from '../../src/drift/diff.js';
import { cardPromptVersion } from '../../src/infer/cards.js';
import { entriesBySurface, recordCardEvidence } from '../../src/infer/freshness.js';
import { loadCards, renderCardFile, saveCards } from '../../src/infer/store.js';
import { logicOf } from '../../src/logic/evidence.js';
import { buildPlanContext } from '../../src/narrate/plan.js';
import { runExtraction } from '../../src/pipeline.js';
import type { Logger } from '../../src/util/logger.js';

/**
 * Mutation suite: change one thing in a small application and see whether
 * docugen says so, says nothing when nothing changed, and is quiet again once
 * the change is undone or the documentation is regenerated.
 *
 * `reports: 'nothing'` cases are as important as the others. A case marked
 * `overReported` is an equivalent rewrite docugen does report; it stays in the
 * table and in the counts as a false positive, so it cannot be forgotten.
 */
export interface Mutation {
  readonly name: string;
  /** `[file, from, to]`; `from` must occur exactly once. `from: null` writes a new file. */
  readonly edit: readonly (readonly [file: string, from: string | null, to: string])[];
  /** Impacts `docgen diff` must report, at least one of them. */
  readonly reports: 'nothing' | readonly ChangeImpact[];
  /** Statements that must be marked as no longer trustworthy; all others must stay current or be marked for review. */
  readonly outdates?: readonly string[];
  readonly overReported?: true;
}

export interface Statement { readonly surface: string; readonly text: string; readonly file: string; readonly line: number }

interface Outcome { readonly app: string; readonly name: string; readonly changed: boolean; readonly reported: boolean }
const outcomes: Outcome[] = [];

export function mutationSuite(app: string, source: string | Readonly<Record<string, string>>, statements: readonly Statement[], mutations: readonly Mutation[]): void {
  describe(`mutations of ${app}`, { timeout: 30_000 }, () => {
    let base: string;
    beforeAll(async () => { base = await prepare(source, statements); }, 60_000);
    afterAll(async () => {
      await fs.rm(base, { recursive: true, force: true });
      const target = process.env['DOCGEN_MUTATION_REPORT'];
      if (target !== undefined) await fs.appendFile(target, outcomes.map((item) => `${JSON.stringify(item)}\n`).join(''));
    });

    it.each(mutations.map((mutation) => [mutation.name, mutation] as const))('%s', async (name, mutation) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-mutant-'));
      try {
        await fs.cp(base, root, { recursive: true });
        const before = new Map<string, string | undefined>();
        for (const [file, from, to] of mutation.edit) {
          const target = path.join(root, file);
          const text = from === null ? '' : await fs.readFile(target, 'utf8');
          before.set(file, before.has(file) ? before.get(file) : from === null ? undefined : text);
          if (from !== null) expect(text.split(from).length - 1, `${file} contains ${JSON.stringify(from)}`).toBe(1);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, from === null ? to : text.replace(from, () => to));
        }

        const changed = mutation.reports !== 'nothing';
        const changes = await diff(root);
        outcomes.push({ app, name, changed, reported: changes.length > 0 });
        if (mutation.reports !== 'nothing') {
          expect(changes.map((change) => change.impact), JSON.stringify(changes, null, 1)).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^(?:${mutation.reports.join('|')})$`))]));
        } else if (mutation.overReported === true) expect(changes.length).toBeGreaterThan(0);
        else expect(changes).toEqual([]);

        // Descriptions: exactly those the change can have made wrong.
        const checked = await check(root);
        const outdated = checked.behaviour.cards.flatMap((card) => card.claims).filter((claim) => ['stale', 'missing-evidence', 'contradictory'].includes(claim.state)).map((claim) => claim.text).sort();
        if (mutation.overReported !== true) expect(outdated).toEqual([...(mutation.outdates ?? [])].sort());
        if (changed) expect(checked.ok).toBe(false);
        else if (mutation.overReported !== true) expect(checked, JSON.stringify(checked).slice(0, 1500)).toMatchObject({ ok: true, behaviour: { outdated: 0 } });

        // Regenerating brings the generated files up to date and rewrites no statement.
        const cards = await cardText(root);
        await runSyncCommand({ cwd: root, logger: capture().logger });
        expect((await check(root)).ok || (mutation.outdates ?? []).length > 0 || mutation.overReported === true || (await check(root)).behaviour.outdated > 0).toBe(true);
        expect((await check(root, false)).ok).toBe(true);
        expect(await cardText(root)).toBe(cards);

        // And undoing the change leaves nothing behind.
        for (const [file, text] of before) {
          if (text === undefined) await fs.rm(path.join(root, file));
          else await fs.writeFile(path.join(root, file), text);
        }
        await runSyncCommand({ cwd: root, logger: capture().logger });
        expect(await check(root)).toMatchObject({ ok: true, behaviour: { outdated: 0 } });
        expect(await diff(root)).toEqual([]);
      } finally { await fs.rm(root, { recursive: true, force: true }); }
    });
  });
}

async function prepare(source: string | Readonly<Record<string, string>>, statements: readonly Statement[]): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-mutation-base-'));
  if (typeof source === 'string') await fs.cp(source, root, { recursive: true, filter: (file) => path.basename(file) !== 'expected.json' });
  else {
    for (const [file, text] of Object.entries(source)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), text);
    }
  }
  const run = await runExtraction({ config: await loadConfig({ root }), logger: capture().logger, includeSymbols: true });
  const plan = buildPlanContext(run);
  const logic = await logicOf(run);
  const entries = entriesBySurface(run, plan.surfaces);
  const cards = [];
  for (const surface of plan.surfaces) {
    const own = statements.filter((statement) => statement.surface === surface.slug).map(({ text, file, line }) => ({ text, evidence: [{ file, line }] as [{ file: string; line: number }] }));
    const [summary, ...userVisibleBehaviour] = own;
    if (summary === undefined) continue;
    const body = { summary, userVisibleBehaviour, states: [], edgeCases: [], unknowns: [] };
    cards.push({
      surfaceId: surface.id, slug: surface.slug, title: surface.title, kind: surface.kind, body, producedBy: 'fixed-text', inputHash: 'x', promptVersion: cardPromptVersion(false), answered: [],
      evidence: await recordCardEvidence({ logic, body, entries: entries.get(surface.id) ?? [], answers: [] }),
    });
  }
  expect(cards.flatMap((card) => [card.body.summary, ...card.body.userVisibleBehaviour])).toHaveLength(statements.length);
  await saveCards(root, cards);
  await runSyncCommand({ cwd: root, logger: capture().logger });
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: root, stdio: 'ignore' }); };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  expect(await check(root)).toMatchObject({ ok: true, behaviour: { outdated: 0 } });
  return root;
}

function capture(): { logger: Logger; output: string[] } {
  const output: string[] = [];
  const none = (): void => {};
  return { output, logger: { info: none, warn: none, error: none, debug: none, heading: none, output: (text: string) => { output.push(text); } } as unknown as Logger };
}

async function diff(root: string): Promise<readonly { impact: ChangeImpact; message: string }[]> {
  const { logger, output } = capture();
  await runDiffCommand({ cwd: root, json: true, logger });
  return (JSON.parse(output.join('\n')) as { changes: { impact: ChangeImpact; message: string }[] }).changes;
}

async function check(root: string, strict = true): Promise<{ ok: boolean; behaviour: { outdated: number; cards: { claims: { text: string; state: string }[] }[] } }> {
  const { logger, output } = capture();
  try { await runCheckCommand({ cwd: root, json: true, strict, logger }); } catch { /* the report says why */ }
  return JSON.parse(output.join('\n')) as Awaited<ReturnType<typeof check>>;
}

const cardText = async (root: string): Promise<string> => [...(await loadCards(root)).values()].map(renderCardFile).join('\n');
