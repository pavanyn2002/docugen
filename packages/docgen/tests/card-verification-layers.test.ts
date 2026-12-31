import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/agents/registry.js';
import type { AgentBackend, AgentRequest } from '../src/agents/types.js';
import { runBootstrapCommand } from '../src/commands/bootstrap.js';
import { loadConfig } from '../src/config/load.js';
import { inferCards } from '../src/infer/cards.js';
import { entriesBySurface, freshnessOfCards } from '../src/infer/freshness.js';
import { loadCards, saveCards } from '../src/infer/store.js';
import type { InferenceResult } from '../src/infer/types.js';
import { logicOf } from '../src/logic/evidence.js';
import { buildPlanContext, endpointFacts } from '../src/narrate/plan.js';
import { runExtraction } from '../src/pipeline.js';
import type { RunResult } from '../src/pipeline.js';
import type { Logger } from '../src/util/logger.js';

/**
 * What reaches a page when the model gets it wrong. The replies are fixed text:
 * these tests show what the checks do, and say nothing about how accurate any
 * real model is.
 */

const quiet = { info() {}, warn() {}, error() {}, debug() {}, heading() {}, output() {} } as unknown as Logger;
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
const FIXTURE = path.join(import.meta.dirname, 'fixtures/refund-fastapi');
let run: RunResult;
beforeAll(async () => { run = await runExtraction({ config: await loadConfig({ root: FIXTURE }), logger: quiet, includeSymbols: true }); }, 30_000);

const at = (text: string, line: number, file = 'app.py') => ({ text, evidence: [{ file, line }] });
const SUMMARY = at('Submits a refund and returns the refunded amount.', 18);
const WINDOW = at('Premium customers have a 60-day refund window.', 16);
const card = (behaviour: readonly unknown[], summary: unknown = SUMMARY) => ({ summary, userVisibleBehaviour: behaviour, states: [], edgeCases: [], unknowns: [] });

type Reply = string | { readonly fail: string };
type Verdicts = Readonly<Record<number, string>>;
/** Replies to the writer with `written`, and to the checker with `verdicts`, or everything supported. */
function backend(written: unknown, verdicts?: Verdicts | ((nonce: string) => Reply)): AgentBackend & { prompts: string[] } {
  const prompts: string[] = [];
  const answer = (reply: Reply) => (typeof reply === 'string' ? { ok: true as const, text: reply } : { ok: false as const, reason: reply.fail });
  return {
    id: 'stub', name: 'Stub', setupHint: '', prompts, isAvailable: async () => true,
    run: async ({ prompt }: AgentRequest) => {
      prompts.push(prompt);
      const nonce = /<<<BEGIN ([0-9a-f-]{36})>>>/.exec(prompt)?.[1];
      if (nonce === undefined || !prompt.includes('"verdicts"')) return answer(typeof written === 'string' || (written as { fail?: string }).fail !== undefined ? written as Reply : JSON.stringify(written));
      if (typeof verdicts === 'function') return answer(verdicts(nonce));
      const count = prompt.slice(prompt.indexOf('## Statements to check')).match(/^\d+\. /gm)?.length ?? 0;
      const list = Array.from({ length: count }, (_, index) => ({ n: index + 1, verdict: verdicts === undefined ? 'supported' : verdicts[index + 1], reason: 'r' })).filter((item) => item.verdict !== undefined);
      return answer(JSON.stringify({ nonce, verdicts: list }));
    },
  } as unknown as AgentBackend & { prompts: string[] };
}

async function describeRefund(fake: AgentBackend, verify = true): Promise<InferenceResult> {
  const plan = buildPlanContext(run);
  const surfaces = plan.surfaces.filter((surface) => surface.endpoints.some((id) => id.includes('refund')));
  expect(surfaces).toHaveLength(1);
  return inferCards({
    root: FIXTURE, surfaces, bundle: plan.bundle, graph: run.graph, answers: new Map(), backend: fake, verify,
    limits: { maxFiles: 12, maxBytesPerFile: 24_000, maxTotalBytes: 120_000 }, timeoutMs: 1000, logger: quiet,
    evidence: { logic: await logicOf(run), entries: entriesBySurface(run, plan.surfaces), endpoints: endpointFacts(plan) },
  });
}
const texts = (result: InferenceResult): string[] => result.cards.flatMap(({ body }) => [body.summary, ...body.userVisibleBehaviour].map((claim) => claim.text));

describe('a statement the code disagrees with', () => {
  const FALSE = [
    at('Premium customers have a 90-day refund window.', 16),
    at('Standard refunds deduct 900 cents.', 9),
    at('Final sale items are eligible for a refund.', 16),
    at('POST /refunds/approve approves a refund.', 18),
    at('Only administrators with the refund permission can submit a refund.', 13),
    at('Each refund is saved to the refunds database table.', 18),
    at('A refund outside the window is answered with 404.', 17),
  ];

  it('is not published even when the checking model supports every statement', async () => {
    const result = await describeRefund(backend(card([WINDOW, ...FALSE])));
    expect(texts(result)).toEqual([SUMMARY.text, WINDOW.text]);
    // Each one is kept on record with what the code states.
    const rejected = result.cards[0]?.rejected ?? [];
    expect(rejected.map((item) => item.text)).toEqual(FALSE.map((claim) => claim.text));
    expect(rejected.every((item) => item.stage === 'consistency' && item.reason.length > 20)).toBe(true);
    expect(rejected[0]?.reason).toContain('60');
  });

  it('is removed without a second pass too, and never sent to it', async () => {
    expect(texts(await describeRefund(backend(card([WINDOW, ...FALSE])), false))).toEqual([SUMMARY.text, WINDOW.text]);
    const fake = backend(card([WINDOW, ...FALSE]));
    await describeRefund(fake);
    expect(fake.prompts[1]).toContain('60-day');
    expect(fake.prompts[1]).not.toContain('90-day');
  });

  it('gives way to a confirmed statement when it is the summary', async () => {
    expect(texts(await describeRefund(backend(card([WINDOW], FALSE[0]))))).toEqual([WINDOW.text]);
  });

  it('leaves no card when nothing else is said', async () => {
    const result = await describeRefund(backend(card([], FALSE[0])));
    expect(result.cards).toEqual([]);
    expect(result.failures[0]?.reason).toMatch(/90.*60 and 30/);
  });

  it('keeps an access claim no guard supports as a question', async () => {
    const result = await describeRefund(backend(card([WINDOW, at('POST /refund requires a signed-in user.', 13)])));
    expect(texts(result)).not.toContain('POST /refund requires a signed-in user.');
    expect(result.cards[0]?.body.unknowns.map((unknown) => unknown.question)).toEqual(['Is POST /refund protected by authentication or authorisation?']);
  });

  it('survives being stored and read again', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-layers-'));
    roots.push(root);
    const { cards } = await describeRefund(backend(card([WINDOW, ...FALSE])));
    await saveCards(root, cards);
    expect([...(await loadCards(root)).values()][0]?.rejected).toEqual(cards[0]?.rejected);
  });
});

describe('a writer that misbehaves', () => {
  it.each([
    ['malformed JSON', '{"summary": {"text": "Submits a ref'],
    ['prose', 'I looked at the code and it handles refunds.'],
    ['nothing', ''],
    ['no citations', JSON.stringify(card([{ text: 'Refunds are quick.', evidence: [] }]))],
    ['a file that does not exist', JSON.stringify(card([at('Refunds are logged.', 3, 'audit_log.py')]))],
    ['a line past the end of the file', JSON.stringify(card([at('Refunds are logged.', 900)]))],
    ['a path outside the repository', JSON.stringify(card([at('Refunds are logged.', 1, '../../etc/passwd')]))],
    ['a timeout', { fail: 'timed out after 1000 ms' }],
    ['a provider failure', { fail: 'exit code 1' }],
  ])('publishes nothing for %s, and says why', async (_, reply) => {
    const result = await describeRefund(backend(reply));
    expect(result.cards).toEqual([]);
    expect(result.failures[0]?.reason.length).toBeGreaterThan(10);
  });
});

describe('a checker that misbehaves', () => {
  const verdict = (nonce: string, ...verdicts: readonly (readonly [number, string])[]): string => JSON.stringify({ nonce, verdicts: verdicts.map(([n, value]) => ({ n, verdict: value, reason: 'r' })) });

  it.each<[string, (nonce: string) => Reply]>([
    ['an empty reply', () => ''],
    ['malformed JSON', (nonce) => `{"nonce": "${nonce}", "verdicts": [{"n": 1, "verdict": "supp`],
    ['a reply without the run code', () => verdict('00000000-0000-0000-0000-000000000000', [1, 'supported'], [2, 'supported'])],
    ['a timeout', () => ({ fail: 'timed out after 1000 ms' })],
    ['a provider failure', () => ({ fail: 'exit code 1' })],
    ['two replies that contradict each other', (nonce) => `${verdict(nonce, [1, 'supported'], [2, 'supported'])}\n${verdict(nonce, [1, 'supported'], [2, 'contradicted'])}`],
  ])('publishes nothing for %s', async (_, reply) => {
    const result = await describeRefund(backend(card([WINDOW]), reply));
    expect(result.cards).toEqual([]);
    expect(result.failures[0]?.reason).toContain('Verification could not run');
  });

  it('publishes only what a partial reply confirms, and records the rest', async () => {
    const result = await describeRefund(backend(card([WINDOW, at('Standard refunds deduct 500 cents.', 9)]), { 1: 'supported', 3: 'contradicted' }));
    expect(texts(result)).toEqual([SUMMARY.text]);
    expect(result.cards[0]?.rejected).toEqual([
      { text: WINDOW.text, stage: 'verification', reason: 'The checker gave no verdict for it, so it was not confirmed.' },
      { text: 'Standard refunds deduct 500 cents.', stage: 'verification', reason: 'Judged contradicted: r' },
    ]);
  });

  it('takes the stricter of two verdicts for one statement', async () => {
    const result = await describeRefund(backend(card([WINDOW]), (nonce) => verdict(nonce, [1, 'supported'], [2, 'supported'], [2, 'unsupported'])));
    expect(texts(result)).toEqual([SUMMARY.text]);
  });
});

describe('a card published before these checks existed', () => {
  it('is reported as contradictory although its code never changed, and is not reused', async () => {
    const plan = buildPlanContext(run);
    const [stored] = (await describeRefund(backend(card([WINDOW])))).cards;
    if (stored === undefined) throw new Error('no card');
    const { evidence: _, ...rest } = stored;
    const old = { ...rest, body: { ...stored.body, userVisibleBehaviour: [at('Premium customers have a 90-day refund window.', 16)] } } as typeof stored;
    const args = { run, logic: await logicOf(run), surfaces: plan.surfaces, answers: new Map() };
    const [freshness] = [...(await freshnessOfCards({ ...args, cards: [old] })).values()];
    expect(freshness?.state).toBe('contradictory');
    expect(freshness?.claims.find((claim) => claim.state === 'contradictory')?.reason).toMatch(/90.*60 and 30/);
  });
});

describe('bootstrap --only', () => {
  it('describes one surface and leaves the other card alone; an unknown name stops the run', { timeout: 30_000 }, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-layers-'));
    roots.push(root);
    await fs.cp(FIXTURE, root, { recursive: true });
    const fake = backend({ ...card([]), summary: at('Answers requests.', 1) });
    vi.spyOn(registry, 'resolveBackend').mockResolvedValue(fake);
    await runBootstrapCommand({ cwd: root, noVerify: true, logger: quiet });
    expect(fake.prompts).toHaveLength(2);
    const slugs = [...(await loadCards(root)).values()].map((stored) => stored.slug);
    await runBootstrapCommand({ cwd: root, noVerify: true, force: true, only: [slugs[0] as string], logger: quiet });
    expect(fake.prompts).toHaveLength(3);
    expect([...(await loadCards(root)).values()].map((stored) => stored.slug)).toEqual(slugs);
    await expect(runBootstrapCommand({ cwd: root, only: ['nowhere'], logger: quiet })).rejects.toMatchObject({ code: 'unknown-surface' });
  });
});

describe('what the writer is shown', () => {
  const SPLIT = path.join(import.meta.dirname, 'fixtures/refund-fastapi-split');
  it('includes the constants and helpers an endpoint uses from other modules, and nothing unrelated', async () => {
    const split = await runExtraction({ config: await loadConfig({ root: SPLIT }), logger: quiet, includeSymbols: true });
    const plan = buildPlanContext(split);
    const surfaces = plan.surfaces.filter((surface) => surface.slug === 'api-refund');
    const fake = backend(card([at('Premium customers have a 60-day refund window.', 14), at('A caller without a token is answered with 401 "Sign in".', 6, 'auth.py')], at('Submits a refund.', 16)));
    const options = {
      root: SPLIT, surfaces, bundle: plan.bundle, graph: split.graph, answers: new Map(), backend: fake, verify: false, timeoutMs: 1000, logger: quiet,
      limits: { maxFiles: 12, maxBytesPerFile: 24_000, maxTotalBytes: 120_000 },
    };
    const result = await inferCards({ ...options, evidence: { logic: await logicOf(split), entries: entriesBySurface(split, plan.surfaces), endpoints: endpointFacts(plan) } });
    const [prompt = ''] = fake.prompts;
    for (const shown of ['STANDARD_WINDOW_DAYS = 30', 'PREMIUM_WINDOW_DAYS = 60', 'STANDARD_FEE_CENTS = 500', 'raise HTTPException(401, "Sign in")']) expect(prompt).toContain(shown);
    expect(prompt).not.toContain('UNRELATED_LIMIT');
    expect(texts(result)).toHaveLength(3);

    // The cache key does not depend on it, so an upgrade does not make every card a paid one.
    const [before] = (await inferCards({ ...options, backend: backend(card([], at('Submits a refund.', 16))) })).cards;
    expect(result.cards[0]?.inputHash).toBe(before?.inputHash);
  });
});
