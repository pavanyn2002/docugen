import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { DocgenError, describeUnknownError } from '../util/errors.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import { CARDS_DIR } from '../config/paths.js';
import { featureCardSchema } from './types.js';
import { CARD_EVIDENCE_FORMAT } from './freshness.js';
import type { CardEvidence } from './freshness.js';
import type { FeatureCard, RejectedClaim } from './types.js';
import { assertGeneratedPath } from '../util/generated.js';

/**
 * Persistence for generated feature cards.
 *
 * Cards are stored as data rather than only as rendered markdown, because the
 * next run needs to compare their input hash to decide whether to pay for
 * regeneration. Keeping them in the repo means CI reuses a developer's work
 * instead of re-running every surface on every build.
 */
export { CARDS_DIR } from '../config/paths.js';

export async function loadCards(root: string): Promise<ReadonlyMap<string, FeatureCard>> {
  const files = (await fg([`${CARDS_DIR}/*.yaml`], { cwd: root, onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);

  const cards = new Map<string, FeatureCard>();

  for (const relative of files) {
    let parsed: unknown;
    try {
      parsed = YAML.parse(await fs.readFile(path.join(root, relative), 'utf8'));
    } catch (cause) {
      throw new DocgenError({
        code: 'card-unparseable',
        message: `${relative} is not valid YAML: ${describeUnknownError(cause)}`,
        remedy: `Delete the file to regenerate it, or fix the syntax. Cards live in ${CARDS_DIR}/.`,
        file: relative,
        cause,
      });
    }

    if (parsed === null || typeof parsed !== 'object') continue;
    const record = parsed as Record<string, unknown>;

    const body = featureCardSchema.safeParse(record['body']);
    // A card whose stored body no longer validates is treated as absent, so it
    // regenerates. Rendering a half-valid card would publish claims that never
    // passed the evidence check.
    if (!body.success) continue;

    const surfaceId = record['surfaceId'];
    const slug = record['slug'];
    if (typeof surfaceId !== 'string' || typeof slug !== 'string') continue;

    cards.set(surfaceId, {
      surfaceId,
      slug,
      title: typeof record['title'] === 'string' ? record['title'] : slug,
      kind: typeof record['kind'] === 'string' ? record['kind'] : 'screen',
      body: body.data,
      producedBy: typeof record['producedBy'] === 'string' ? record['producedBy'] : 'unknown',
      inputHash: typeof record['inputHash'] === 'string' ? record['inputHash'] : '',
      promptVersion: typeof record['promptVersion'] === 'string' ? record['promptVersion'] : '',
      answered: Array.isArray(record['answered'])
        ? record['answered'].filter((value): value is string => typeof value === 'string')
        : [],
      ...rejectedOf(record['rejected']),
      ...evidenceOf(record['evidence']),
    });
  }

  return cards;
}

const rejectedSchema = z.array(z.object({ text: z.string(), stage: z.enum(['consistency', 'verification']), reason: z.string() }));
function rejectedOf(value: unknown): { readonly rejected?: readonly RejectedClaim[] } {
  const parsed = rejectedSchema.safeParse(value);
  return parsed.success && parsed.data.length > 0 ? { rejected: parsed.data } : {};
}

const stringMap = z.record(z.string(), z.string());
const cardEvidenceSchema = z.object({
  format: z.literal(CARD_EVIDENCE_FORMAT),
  engine: z.string(),
  model: z.string().optional(),
  claims: z.record(z.string(), z.object({
    cites: z.array(z.object({ unit: z.string(), region: z.string() })),
    uses: z.array(z.string()).default([]),
  })),
  units: stringMap,
  entries: stringMap.default({}),
  answers: z.string().default(''),
});

/**
 * Evidence that is absent, from another format, or damaged is treated as not
 * recorded, which reports the card as needing verification. It never makes a
 * card look current.
 */
function evidenceOf(value: unknown): { readonly evidence?: CardEvidence } {
  const parsed = cardEvidenceSchema.safeParse(value);
  if (!parsed.success) return {};
  const { model, ...evidence } = parsed.data;
  return { evidence: { ...evidence, ...(model === undefined ? {} : { model }) } };
}

export async function saveCards(root: string, cards: readonly FeatureCard[], options: { readonly replace?: boolean } = {}): Promise<readonly string[]> {
  const written: string[] = [];
  await assertGeneratedPath(root, CARDS_DIR);
  // Guard every destination before writing any card or pruning obsolete caches.
  for (const card of cards) await assertGeneratedPath(root, `${CARDS_DIR}/${card.slug}.yaml`);

  for (const card of cards) {
    const relative = `${CARDS_DIR}/${card.slug}.yaml`;
    const absolute = path.join(root, relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, renderCardFile(card), 'utf8');
    written.push(relative);
  }

  if (options.replace === true) {
    const kept = new Set(cards.map((card) => `${CARDS_DIR}/${card.slug}.yaml`));
    const existing = await fg([`${CARDS_DIR}/*.yaml`], { cwd: root, onlyFiles: true, followSymbolicLinks: false });
    for (const file of existing.map(toPosix)) {
      if (kept.has(file)) continue;
      await assertGeneratedPath(root, file);
      const absolute = path.join(root, file);
      if ((await fs.readFile(absolute, 'utf8')).startsWith('# Generated by docgen.')) await fs.rm(absolute);
    }
  }
  return written.sort(compareStrings);
}

export function renderCardFile(card: FeatureCard): string {
  const header = [
    '# Generated by docgen. This is model-inferred content, not verified fact.',
    '# Every claim here is badged in the rendered documentation. Do not hand-edit:',
    "# to correct something, answer the relevant question with `docgen answer`,",
    '# which records your answer as ground truth instead.',
    '',
  ].join('\n');

  return `${header}${YAML.stringify(
    {
      surfaceId: card.surfaceId,
      slug: card.slug,
      title: card.title,
      kind: card.kind,
      producedBy: card.producedBy,
      promptVersion: card.promptVersion,
      inputHash: card.inputHash,
      answered: [...card.answered].sort(compareStrings),
      body: card.body,
      ...(card.rejected === undefined || card.rejected.length === 0 ? {} : { rejected: card.rejected }),
      ...(card.evidence === undefined ? {} : { evidence: card.evidence }),
    },
    { lineWidth: 100 },
  )}`;
}
