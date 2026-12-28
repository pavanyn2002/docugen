import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { checkConsistency, consistencyFacts } from '../src/infer/consistency.js';
import { logicOf } from '../src/logic/evidence.js';
import type { RunLogic } from '../src/logic/evidence.js';
import { runExtraction } from '../src/pipeline.js';
import type { Logger } from '../src/util/logger.js';

/**
 * Statements checked against the lines they cite, without a model.
 *
 * Every statement below cites a real line, so the citation check passes all of
 * them. The rejected ones are what an audit of 2.0 found published, plus one of
 * each kind of mistake; the accepted ones are correct sentences that share the
 * same numbers and words, so that the check cannot pass by rejecting everything.
 */

const quiet = { info() {}, warn() {}, error() {}, debug() {}, heading() {}, output() {} } as unknown as Logger;
const FACTS = consistencyFacts(
  [{ method: 'POST', path: '/refund', middleware: ['get_member'] }, { method: 'GET', path: '/audit', middleware: ['get_admin'] }],
  [{ question: 'Why is a fee deducted?', answer: 'It covers a 3% card charge' }],
);

const logics = new Map<string, RunLogic>();
beforeAll(async () => {
  for (const name of ['refund-fastapi', 'refund-fastapi-split']) {
    const run = await runExtraction({ config: await loadConfig({ root: path.join(import.meta.dirname, 'fixtures', name) }), logger: quiet, includeSymbols: true });
    logics.set(name, await logicOf(run));
  }
}, 30_000);

const verdict = async (fixture: string, text: string, file: string, line: number) =>
  checkConsistency({ logic: logics.get(fixture) as RunLogic, claim: { text, evidence: [{ file, line }] }, facts: FACTS });

/** The same rule in one file and spread over modules: [single file line], [split file, line]. */
const LINES = {
  input: [['app.py', 14], ['app.py', 12]],
  window: [['app.py', 16], ['app.py', 14]],
  refuse: [['app.py', 17], ['app.py', 15]],
  fee: [['app.py', 9], ['pricing.py', 7]],
  premium: [['app.py', 7], ['pricing.py', 5]],
  answer: [['app.py', 18], ['app.py', 16]],
} as const;
const FIXTURES = ['refund-fastapi', 'refund-fastapi-split'] as const;

const FALSE_STATEMENTS: readonly (readonly [string, keyof typeof LINES, 'contradicted' | 'unsupported' | 'any'])[] = [
  // The two the audit found published.
  ['Premium customers have a 90-day refund window.', 'window', 'contradicted'],
  ['Standard refunds deduct 900 cents.', 'fee', 'contradicted'],
  // Numbers.
  ['Standard purchases can be refunded for 14 days.', 'window', 'contradicted'],
  ['Requests after ninety days are refused.', 'window', 'contradicted'],
  ['A non-positive total is rejected with 400.', 'input', 'contradicted'],
  ['An ineligible refund is answered with 403.', 'refuse', 'contradicted'],
  // The right number on the wrong side.
  ['Premium customers have a 30-day refund window.', 'window', 'contradicted'],
  ['Non-premium customers have 60 days to ask for a refund.', 'window', 'contradicted'],
  ['Refunds are accepted for 60 days.', 'window', 'unsupported'],
  // Reversed conditions.
  ['Final sale items are eligible for a refund.', 'window', 'contradicted'],
  ['Premium refunds asked for less than 60 days after purchase are rejected.', 'window', 'contradicted'],
  ['Only moderators may ask for a refund.', 'window', 'unsupported'],
  // Text, names, and work the code does not do.
  ['Ineligible refunds fail with "Refund period expired".', 'refuse', 'unsupported'],
  ['The total is compared as `total_cents <= 25`.', 'input', 'unsupported'],
  ['The amount is computed by `calculate_refund_total`.', 'answer', 'unsupported'],
  ['Each refund is stored as a row in the refunds database table.', 'answer', 'unsupported'],
  ['A standard refund costs €5.', 'fee', 'unsupported'],
];

const TRUE_STATEMENTS: readonly (readonly [string, keyof typeof LINES])[] = [
  ['Premium customers have a 60-day refund window.', 'window'],
  ['Non-premium customers have 30 days to ask for a refund.', 'window'],
  ['Premium purchases can be refunded for 60 days, all others for 30.', 'window'],
  ['Final sale items are not eligible for a refund.', 'window'],
  ['A refund asked for more than 60 days after a premium purchase is refused with 409.', 'window'],
  ['Final sale purchases and requests past the window are refused with 409 "Not eligible".', 'refuse'],
  ['Standard refunds deduct 500 cents, never going below zero.', 'fee'],
  ['Premium customers are refunded in full.', 'premium'],
  ['A total of zero or less is rejected with 422.', 'input'],
  ['The response carries the amount in `refund_cents`.', 'answer'],
  ['A standard refund is the total minus 500 cents.', 'answer'],
  ['POST /refund answers 200 with the refunded amount.', 'answer'],
  ['The deduction covers a 3% card charge.', 'fee'],
  // One-character code and quotes must not shift the pairs after them.
  ['Requests to `/` are not served here; the total uses `-` before `500`.', 'fee'],
  ['The keys are "a" to "z", and "Not eligible" is the message for `days` past the window.', 'refuse'],
];

describe.each(FIXTURES)('statements about %s', (fixture) => {
  const index = FIXTURES.indexOf(fixture);
  it.each(FALSE_STATEMENTS)('rejects: %s', async (text, at, expected) => {
    const [file, line] = LINES[at][index] as readonly [string, number];
    const result = await verdict(fixture, text, file, line);
    expect(result, JSON.stringify(result)).not.toEqual({ verdict: 'consistent' });
    if (expected !== 'any') expect(result.verdict, JSON.stringify(result)).toBe(expected);
  });
  it.each(TRUE_STATEMENTS)('accepts: %s', async (text, at) => {
    const [file, line] = LINES[at][index] as readonly [string, number];
    expect(await verdict(fixture, text, file, line)).toEqual({ verdict: 'consistent' });
  });
});

it('says what the code states instead', async () => {
  const result = await verdict('refund-fastapi', 'Premium customers have a 90-day refund window.', 'app.py', 16);
  expect(result).toMatchObject({ verdict: 'contradicted', reason: expect.stringMatching(/90.*60 and 30/) });
});
