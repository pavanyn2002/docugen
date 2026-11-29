import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PROMPT_VERSION } from '../src/infer/cards.js';
import { UNIT_PROMPT_VERSION, VERIFY_PROMPT_VERSION } from '../src/narrate/engine.js';

const PROMPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts');

describe('active prompt packs', () => {
  it.each([PROMPT_VERSION, UNIT_PROMPT_VERSION])('%s exists and asks for full mounted endpoint paths', (version) => {
    // On mealie, 88 of 179 endpoint mentions in feature cards used the path as
    // written in the router file (`POST /token` for `/api/auth/token`), which
    // reads as a different URL. The facts already list the full path.
    const text = fs.readFileSync(path.join(PROMPTS, `${version}.md`), 'utf8');
    expect(text).toContain('full path exactly as the facts list it');
    expect(text).toContain('{{FACTS}}');
    // The error patterns an independent review of mealie's cards found.
    expect(text).toContain('Quote it exactly');
    expect(text).toContain('Present a partial list as complete');
    // The cross-cutting review of mealie's guide: one example stated as the rule.
    expect(text).toContain('Turn one example into a rule');
  });

  it('the checker rejects paraphrased literals, unseen wire formats and partial lists', () => {
    const text = fs.readFileSync(path.join(PROMPTS, `${VERIFY_PROMPT_VERSION}.md`), 'utf8');
    expect(text).toContain('paraphrases a');
    expect(text).toContain('claims all of them');
    expect(text).toContain('{{NONCE}}');
  });
});
