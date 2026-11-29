import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cardPromptVersion, inferCards, PROMPT_VERSION } from '../src/infer/cards.js';
import { VERIFY_PROMPT_VERSION } from '../src/narrate/engine.js';
import { createLogger } from '../src/util/logger.js';
import type { AgentBackend, AgentRequest } from '../src/agents/types.js';
import type { Surface } from '../src/surface/types.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-card-verify-'));
  created.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

const surface: Surface = {
  id: 'api:checkout', slug: 'checkout', title: 'Checkout', kind: 'api-group',
  routes: [], supportingRoutes: [], endpoints: [], jobs: [], sourceFiles: ['src/checkout.ts'],
} as unknown as Surface;

const cite = [{ file: 'src/checkout.ts', line: 1 }];
const CARD = {
  summary: { text: 'Creates a checkout.', evidence: cite },
  userVisibleBehaviour: [
    { text: 'Returns 201 on success.', evidence: cite },
    { text: 'Merges overrides into the saved provider.', evidence: cite },
  ],
  states: [{ text: 'Starts as pending.', evidence: cite }],
  edgeCases: [],
  unknowns: [],
};

/** Answers the card prompt with `card` and the checker prompt with `verdicts` (n -> verdict). */
function backend(card: unknown, verdicts: Record<number, string> | 'garbage'): AgentBackend & { calls: AgentRequest[] } {
  const calls: AgentRequest[] = [];
  return {
    id: 'fake', name: 'Fake', setupHint: '', calls,
    isAvailable: async () => true,
    run: async (request: AgentRequest) => {
      calls.push(request);
      const nonce = /<<<BEGIN ([0-9a-f-]{36})>>>/.exec(request.prompt)?.[1];
      if (nonce === undefined || !/"verdicts"/.test(request.prompt)) return { ok: true, text: JSON.stringify(card) };
      if (verdicts === 'garbage') return { ok: true, text: 'I could not decide.' };
      return {
        ok: true,
        text: JSON.stringify({ nonce, verdicts: Object.entries(verdicts).map(([n, verdict]) => ({ n: Number(n), verdict, reason: 'r' })) }),
      };
    },
  } as unknown as AgentBackend & { calls: AgentRequest[] };
}

const base = async () => ({
  root: await makeRepo({ 'src/checkout.ts': 'export function create() { return 201; }\n' }),
  surfaces: [surface], bundle: {}, answers: new Map(),
  limits: { maxFiles: 5, maxBytesPerFile: 4000, maxTotalBytes: 40_000 },
  timeoutMs: 1000, logger: createLogger({ level: 'silent' }),
});

describe('second-pass verification of feature cards', () => {
  // On mealie an independent review found 5 of 40 published card statements
  // overstated the code; cards never had the guide's second pass.
  it('removes statements the checker does not confirm and records the checker in the cache key', async () => {
    const fake = backend(CARD, { 1: 'supported', 2: 'supported', 3: 'contradicted', 4: 'supported' });
    const result = await inferCards({ ...(await base()), backend: fake });
    expect(fake.calls).toHaveLength(2);
    const card = result.cards[0];
    expect(card?.body.summary.text).toBe('Creates a checkout.');
    expect(card?.body.userVisibleBehaviour.map((claim) => claim.text)).toEqual(['Returns 201 on success.']);
    expect(card?.body.states.map((claim) => claim.text)).toEqual(['Starts as pending.']);
    expect(card?.promptVersion).toBe(`${PROMPT_VERSION}+${VERIFY_PROMPT_VERSION}`);
    expect(cardPromptVersion(false)).toBe(PROMPT_VERSION);
  });

  it('promotes the first confirmed behaviour when the summary is rejected, and drops a card with nothing confirmed', async () => {
    const promoted = await inferCards({ ...(await base()), backend: backend(CARD, { 1: 'unsupported', 2: 'supported', 3: 'unsupported', 4: 'unsupported' }) });
    expect(promoted.cards[0]?.body.summary.text).toBe('Returns 201 on success.');
    expect(promoted.cards[0]?.body.userVisibleBehaviour).toEqual([]);

    const none = await inferCards({ ...(await base()), backend: backend(CARD, { 1: 'unsupported' }) });
    expect(none.cards).toEqual([]);
    expect(none.failures[0]?.reason).toContain('No statement on the card was confirmed');
  });

  it('publishes nothing when the check cannot run, and skips it with verify: false', async () => {
    const broken = await inferCards({ ...(await base()), backend: backend(CARD, 'garbage') });
    expect(broken.cards).toEqual([]);
    expect(broken.failures[0]?.reason).toContain('Verification could not run');

    const fake = backend(CARD, 'garbage');
    const skipped = await inferCards({ ...(await base()), backend: fake, verify: false });
    expect(fake.calls).toHaveLength(1);
    expect(skipped.cards[0]?.body.userVisibleBehaviour).toHaveLength(2);
  });
});
