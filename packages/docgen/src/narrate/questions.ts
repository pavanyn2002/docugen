import { NARRATIVE_DIR } from '../config/paths.js';
import { loadCards } from '../infer/store.js';
import type { FeatureCard } from '../infer/types.js';
import { loadUnits } from './store.js';
import type { DocUnit } from './types.js';

/**
 * Guide questions in the shape the question queue already understands.
 *
 * `ask`, `answer` and `triage` are built around feature cards. A guide unit
 * raises the same kind of question, and a developer should not need a second
 * command to answer it, so each unit is presented to that machinery as a card:
 * its id is the surface id, its slug is what `docgen answer` takes.
 */
export function unitAsCard(unit: DocUnit): FeatureCard {
  const first = unit.sections[0]?.claims[0];
  return {
    surfaceId: unit.id,
    slug: unit.slug,
    title: unit.title,
    kind: 'guide',
    body: {
      // Attribution reads the first cited file to find who last touched it.
      summary: first ?? { text: unit.title, evidence: [{ file: `${NARRATIVE_DIR}/${unit.slug}.yaml` }] },
      userVisibleBehaviour: [],
      states: [],
      edgeCases: [],
      unknowns: [...unit.unknowns],
    },
    producedBy: unit.producedBy,
    inputHash: unit.inputHash,
    promptVersion: unit.promptVersion,
    answered: [],
  };
}

/** Every source of open questions: feature cards, then guide units. */
export async function loadQuestionCards(root: string): Promise<ReadonlyMap<string, FeatureCard>> {
  const merged = new Map<string, FeatureCard>(await loadCards(root));
  for (const unit of (await loadUnits(root)).values()) {
    if (!merged.has(unit.id)) merged.set(unit.id, unitAsCard(unit));
  }
  return merged;
}
