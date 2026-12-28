import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentBackend } from '../src/agents/types.js';
import { runAnswerCommand } from '../src/commands/answer.js';
import { runCheckCommand } from '../src/commands/check.js';
import { runSyncCommand } from '../src/commands/sync.js';
import { loadConfig } from '../src/config/load.js';
import { inferCards } from '../src/infer/cards.js';
import { entriesBySurface } from '../src/infer/freshness.js';
import { loadCards, renderCardFile, saveCards } from '../src/infer/store.js';
import { logicOf } from '../src/logic/evidence.js';
import { buildPlanContext } from '../src/narrate/plan.js';
import { runExtraction } from '../src/pipeline.js';
import { loadAnswers } from '../src/questions/store.js';
import type { Logger } from '../src/util/logger.js';

/**
 * A stored description must not outlive the code it was written from.
 *
 * Before 2.1, a card saying "30 days" stayed published as up to date after the
 * code moved to 14: `check`, `check --strict`, `check --no-cache` and `sync`
 * all passed. No real model runs here; the card's text is a fixed reply.
 */

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

function capture(): { logger: Logger; output: string[]; lines: string[] } {
  const output: string[] = [];
  const lines: string[] = [];
  const line = (message: string): void => { lines.push(message); };
  return { output, lines, logger: { info: line, warn: line, error: line, debug: () => {}, heading: line, output: (text: string) => { output.push(text); } } as unknown as Logger };
}

const REFUND = {
  summary: { text: 'Submits a refund and returns the refunded amount.', evidence: [{ file: 'app.py', line: 18 }] },
  userVisibleBehaviour: [
    { text: 'Standard purchases can be refunded for 30 days.', evidence: [{ file: 'app.py', line: 16 }] },
    { text: 'Standard refunds deduct 500 cents, never going below zero.', evidence: [{ file: 'app.py', line: 9 }] },
  ],
  states: [],
  edgeCases: [{ text: 'A non-positive total is rejected with 422.', evidence: [{ file: 'app.py', line: 14 }] }],
  unknowns: [{ id: 'why-fee', question: 'Why is a fee deducted?', why: 'The code does not say.', options: ['Processing cost', 'Other'] }],
};
const HEALTH = {
  summary: { text: 'Reports that the service is up.', evidence: [{ file: 'app.py', line: 23 }] },
  userVisibleBehaviour: [], states: [], edgeCases: [], unknowns: [],
};

/** Runs what `bootstrap` runs, with a fixed reply per surface. Returns the surfaces written again. */
async function describeSurfaces(root: string): Promise<string[]> {
  const asked: string[] = [];
  const backend: AgentBackend = {
    id: 'stub', name: 'stub', isAvailable: async () => true,
    run: async ({ prompt }: { prompt: string }) => {
      const refund = /surface[^\n]*refund/i.test(prompt) || /POST \/refund/.test(prompt.slice(prompt.indexOf('## Statically established facts'), prompt.indexOf('## Extracted evidence-graph')));
      asked.push(refund ? 'refund' : 'health');
      return { ok: true as const, text: JSON.stringify(!refund ? HEALTH : asks.has(root) ? REFUND : { ...REFUND, unknowns: [] }) };
    },
  } as unknown as AgentBackend;
  const config = await loadConfig({ root });
  const { logger } = capture();
  const run = await runExtraction({ config, logger, includeSymbols: true });
  const plan = buildPlanContext(run);
  const result = await inferCards({
    root, surfaces: plan.surfaces, bundle: plan.bundle, graph: run.graph, answers: await loadAnswers(root), backend,
    limits: { maxFiles: 12, maxBytesPerFile: 24_000, maxTotalBytes: 120_000 }, timeoutMs: 1000, verify: false,
    previous: await loadCards(root), logger,
    evidence: { logic: await logicOf(run), entries: entriesBySurface(run, plan.surfaces) },
  });
  expect(result.failures).toEqual([]);
  await saveCards(root, result.cards, { replace: true });
  return asked;
}

/** Repositories whose refund card raises a question; an open one fails `--strict` by itself. */
const asks = new Set<string>();

async function documented(question = false): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fresh-'));
  roots.push(root);
  if (question) asks.add(root);
  await fs.cp(path.join(import.meta.dirname, 'fixtures/refund-fastapi'), root, { recursive: true });
  expect((await describeSurfaces(root)).sort()).toEqual(['health', 'refund']);
  await sync(root);
  return root;
}
const sync = async (root: string): Promise<{ lines: string[] }> => {
  const captured = capture();
  await runSyncCommand({ cwd: root, logger: captured.logger });
  return captured;
};
async function edit(root: string, from: string, to: string, file = 'app.py'): Promise<void> {
  const text = await fs.readFile(path.join(root, file), 'utf8');
  expect(text).toContain(from);
  await fs.writeFile(path.join(root, file), text.replace(from, to));
}
interface Report {
  ok: boolean; error?: string;
  behaviour: { outdated: number; cards: { surface: string; state: string; claims: { claim: string; text: string; state: string; changed: string[] }[]; entries: unknown[]; answersToReview: { questionId: string }[]; regenerate: string }[] };
}
async function check(root: string, strict = false, cache = true): Promise<Report> {
  const { logger, output } = capture();
  let error: string | undefined;
  try { await runCheckCommand({ cwd: root, json: true, strict, cache, logger }); } catch (thrown) { error = (thrown as { code?: string }).code ?? String(thrown); }
  return { ...(JSON.parse(output.join('\n')) as Report), ...(error === undefined ? {} : { error }) };
}
/** Answers the one open question, so `--strict` fails only for what is under test. */
async function answerFee(root: string, answer = 'Processing cost'): Promise<void> {
  await runAnswerCommand({ cwd: root, surface: (await refundCard(root)).slug, questionId: 'why-fee', answer, logger: capture().logger });
}
async function refundCard(root: string) {
  const card = [...(await loadCards(root)).values()].find((candidate) => candidate.body.summary.text === REFUND.summary.text);
  if (card === undefined) throw new Error('no refund card');
  return card;
}
const page = async (root: string): Promise<string> => fs.readFile(path.join(root, `docs/generated/behaviour/${(await refundCard(root)).slug}.md`), 'utf8');

// Each case runs the whole pipeline several times.
describe('stored descriptions and changed code', { timeout: 30_000 }, () => {
  it('marks the 30-day statement stale when the code says 14, until it is written again', async () => {
    const root = await documented();
    expect(await check(root, true)).toMatchObject({ ok: true, behaviour: { outdated: 0, cards: [] } });
    await edit(root, '30)', '14)');

    // The generated files are out of date first; then only the description is.
    expect((await check(root)).error).toBe('documentation-drift');
    const cardBefore = renderCardFile(await refundCard(root));
    const synced = await sync(root);
    expect(synced.lines.join('\n')).toContain('Standard purchases can be refunded for 30 days.');
    expect(synced.lines.join('\n')).not.toContain('already up to date');

    const report = await check(root);
    expect(report.ok).toBe(true);
    expect(report.behaviour.outdated).toBe(1);
    const [card] = report.behaviour.cards;
    expect(card?.state).toBe('partially-stale');
    expect(card?.regenerate).toBe('docgen bootstrap');
    const states = Object.fromEntries((card?.claims ?? []).map((claim) => [claim.text, claim.state]));
    expect(states['Standard purchases can be refunded for 30 days.']).toBe('stale');
    // Its own condition stands; the function around it changed.
    expect(states['A non-positive total is rejected with 422.']).toBe('partially-stale');
    // The fee is computed elsewhere and did not change.
    expect(states['Standard refunds deduct 500 cents, never going below zero.']).toBeUndefined();

    for (const cache of [true, false]) expect(await check(root, true, cache)).toMatchObject({ ok: false, error: 'stale-behaviour-documentation' });
    const again = await sync(root);
    expect(again.lines.join('\n')).toContain('some descriptions may no longer match the code');

    const text = await page(root);
    expect(text).toContain('**The code changed after this page was written.**');
    expect(text).toMatch(/`stale` Standard purchases can be refunded for 30 days/);
    // Nothing was confirmed or rewritten along the way.
    expect(renderCardFile(await refundCard(root))).toBe(cardBefore);

    // Only the affected surface is described again.
    expect(await describeSurfaces(root)).toEqual(['refund']);
    await sync(root);
    expect(await check(root)).toMatchObject({ ok: true, behaviour: { outdated: 0 } });
    expect(await page(root)).not.toContain('`stale`');
  });

  it('is current again when the change is undone', async () => {
    const root = await documented();
    const before = await page(root);
    await edit(root, '30)', '14)');
    await sync(root);
    await edit(root, '14)', '30)');
    await sync(root);
    expect(await check(root)).toMatchObject({ ok: true, behaviour: { outdated: 0 } });
    expect(await page(root)).toBe(before);
  });

  it('follows a statement to the helper it depends on', async () => {
    const root = await documented();
    await edit(root, '- 500', '- 700');
    await sync(root);
    const claims = (await check(root)).behaviour.cards[0]?.claims ?? [];
    expect(claims.map((claim) => [claim.claim, claim.state])).toEqual([['summary', 'stale'], ['userVisibleBehaviour.1', 'stale']]);
    expect(claims[0]?.changed).toEqual(['app.py#refund']);
  });

  it('keeps statements current, and their links right, when code only moves', async () => {
    const root = await documented();
    await edit(root, 'app = FastAPI()\n', 'app = FastAPI()\n\n# Refund rules live here.\n# Nothing below changed.\n');
    await sync(root);
    expect((await check(root)).behaviour.outdated).toBe(0);
    expect(await page(root)).toContain('app.py#L19');
    // The input text differs, so this used to pay for every surface again.
    expect(await describeSurfaces(root)).toEqual([]);
    expect((await refundCard(root)).body.userVisibleBehaviour[0]?.evidence).toEqual([{ file: 'app.py', line: 19 }]);
  });

  it('leaves other surfaces alone', async () => {
    const root = await documented();
    await edit(root, '"ok"', '"up"');
    await sync(root);
    const { cards } = (await check(root)).behaviour;
    expect(cards).toHaveLength(1);
    expect(cards[0]?.claims.map((claim) => claim.text)).toEqual([HEALTH.summary.text]);
    expect(cards[0]?.state).toBe('stale');
  });

  it('reports a statement whose code is gone', async () => {
    const root = await documented();
    await edit(root, 'def refund(total_cents: int, premium: bool) -> int:\n    if premium:\n        return total_cents\n    return max(0, total_cents - 500)\n', '');
    await edit(root, 'refund(total_cents, premium)', 'total_cents');
    await sync(root);
    const claims = (await check(root)).behaviour.cards[0]?.claims ?? [];
    expect(claims.find((claim) => claim.claim === 'userVisibleBehaviour.1')?.state).toBe('missing-evidence');
  });

  it('keeps a developer answer when the code changes, and asks for it to be confirmed', async () => {
    const root = await documented(true);
    await answerFee(root);
    await describeSurfaces(root);
    await sync(root);
    await edit(root, '- 500', '- 700');
    await sync(root);

    const { cards } = (await check(root)).behaviour;
    expect(cards[0]?.answersToReview.map((answer) => answer.questionId)).toEqual(['why-fee']);
    const text = await page(root);
    expect(text).toContain('Processing cost');
    expect(text).toContain('changed after it was answered');

    await answerFee(root, 'Restocking');
    const answers = [...(await loadAnswers(root)).values()][0]?.answers ?? [];
    expect(answers[0]).toMatchObject({ answer: 'Restocking', history: [{ answer: 'Processing cost' }] });
    expect((await check(root)).behaviour.cards.flatMap((card) => card.answersToReview)).toEqual([]);
    expect(await page(root)).toContain('Earlier answer by');
  });

  describe('cards written before evidence was recorded', () => {
    async function legacy(): Promise<string> {
      const root = await documented();
      for (const file of await fs.readdir(path.join(root, 'docs/.cards'))) {
        const target = path.join(root, 'docs/.cards', file);
        const text = await fs.readFile(target, 'utf8');
        await fs.writeFile(target, text.slice(0, text.indexOf('\nevidence:\n') + 1));
      }
      await sync(root);
      return root;
    }

    it('are never presented as current, and are brought up to date without a model when their code is unchanged', async () => {
      const root = await legacy();
      expect((await check(root)).behaviour.cards.map((card) => card.state)).toEqual(['verification-required', 'verification-required']);
      expect((await check(root, true)).ok).toBe(false);
      expect(await page(root)).toContain('This page may be out of date');

      const body = (await refundCard(root)).body;
      expect(await describeSurfaces(root)).toEqual([]);
      expect((await refundCard(root)).body).toEqual(body);
      await sync(root);
      expect((await check(root)).behaviour.outdated).toBe(0);
    });

    it('are written again when the code did change', async () => {
      const root = await legacy();
      await edit(root, '30)', '14)');
      expect(await describeSurfaces(root)).toContain('refund');
    });
  });

  it('treats damaged evidence as not recorded', async () => {
    const root = await documented();
    const target = path.join(root, `docs/.cards/${(await refundCard(root)).slug}.yaml`);
    await fs.writeFile(target, (await fs.readFile(target, 'utf8')).replace('docugen-card-evidence/1', 'docugen-card-evidence/9'));
    await sync(root);
    expect((await check(root)).behaviour.cards.map((card) => card.state)).toEqual(['verification-required']);
  });
});
