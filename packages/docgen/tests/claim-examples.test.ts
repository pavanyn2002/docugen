import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { checkConsistency, checkStated, consistencyFacts } from '../src/infer/consistency.js';
import { logicOf } from '../src/logic/evidence.js';
import type { RunLogic } from '../src/logic/evidence.js';
import { buildPlanContext, endpointFacts } from '../src/narrate/plan.js';
import type { EndpointFacts } from '../src/narrate/types.js';
import { runExtraction } from '../src/pipeline.js';
import type { Logger } from '../src/util/logger.js';

/**
 * True statements the check rejected in a live run of `bench/ai`, all seven of
 * them, next to the false ones they resemble.
 */
const quiet = { info() {}, warn() {}, error() {}, debug() {}, heading() {}, output() {} } as unknown as Logger;
const apps = new Map<string, { logic: RunLogic; endpoints: EndpointFacts }>();
beforeAll(async () => {
  for (const name of ['loans', 'bookings']) {
    const run = await runExtraction({ config: await loadConfig({ root: path.join(import.meta.dirname, '../../../bench/ai/cases', name) }), logger: quiet, includeSymbols: true });
    apps.set(name, { logic: await logicOf(run), endpoints: endpointFacts(buildPlanContext(run)) });
  }
}, 30_000);

async function accepted(app: string, text: string, file: string, line: number): Promise<boolean> {
  const { logic, endpoints } = apps.get(app) as { logic: RunLogic; endpoints: EndpointFacts };
  const claim = { text, evidence: [{ file, line }] };
  const checked = await checkConsistency({ logic, claim, facts: consistencyFacts(endpoints, []) });
  const stated = await checkStated(logic, claim as never, endpoints);
  return checked.verdict === 'consistent' && stated.removed.length === 0;
}

const GO = 'main.go';
describe('worked examples and values beside a limit', () => {
  it.each([
    ['The fine is `daysOverdue` multiplied by 25, so 1 day overdue gives 25 and 10 days overdue gives 250.', 31],
    ['The fine is capped at 1000: 40 days overdue gives exactly 1000, and 41 days overdue also gives 1000.', 32],
    ['The limit check uses `>=` against 3, so an `OpenLoans` value of 2 is accepted and a value of 3 is refused.', 44],
  ])('accepts: %s', async (text, line) => { expect(await accepted('loans', text, GO, line)).toBe(true); });

  it.each([
    ['The fine is 30 a day, so 10 days overdue gives 300.', 31],
    ['10 days overdue gives 275.', 31],
    ['The fine is capped at 1200.', 32],
    ['Up to 5 open loans are accepted.', 44],
    ['An `OpenLoans` value of 4 is accepted.', 44],
  ])('rejects: %s', async (text, line) => { expect(await accepted('loans', text, GO, line)).toBe(false); });
});

describe('rules about people that are not guards', () => {
  it.each([
    ['loans', '`POST /loans` refuses non-staff requests whose `OpenLoans` is 3 or more, and otherwise answers 201 with 21 days, or 90 when `Staff` is true.', GO, 44],
    ['loans', '`POST /loans` uses only `OpenLoans` and `Staff` after decoding.', GO, 44],
    ['bookings', '`DELETE /bookings/:id` responds 403 with `Managers only` unless the `x-role` header is exactly `manager`; `requireManager` does not check the `authorization` header.', 'src/auth.ts', 9],
  ])('%s accepts: %s', async (app, text, file, line) => { expect(await accepted(app, text, file, line)).toBe(true); });

  it.each([
    ['loans', '`POST /loans/renew` requires an administrator.', GO, 62],
    ['loans', '`POST /loans/return` requires authentication.', GO, 75],
    ['bookings', '`DELETE /bookings/:id` needs no authentication.', 'src/app.ts', 39],
  ])('%s rejects: %s', async (app, text, file, line) => { expect(await accepted(app, text, file, line)).toBe(false); });
});
