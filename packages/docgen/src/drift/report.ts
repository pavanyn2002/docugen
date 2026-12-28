import { colors } from '../util/colors.js';
import { CHANGE_IMPACTS } from './diff.js';
import type { ChangeImpact, SnapshotComparison } from './diff.js';

const LABEL: Readonly<Record<ChangeImpact, string>> = {
  breaking: 'breaking',
  security: 'security',
  behaviour: 'behavior',
  additive: 'added   ',
  info: 'info    ',
};

/** Console lines for a comparison, most severe first. */
export function renderSemanticChanges(comparison: SnapshotComparison, options: { readonly limit?: number } = {}): string[] {
  const c = colors();
  const paint: Readonly<Record<ChangeImpact, (text: string) => string>> = {
    breaking: c.red,
    security: c.red,
    behaviour: c.yellow,
    additive: c.green,
    info: c.dim,
  };
  const { counts, changes } = comparison;
  const lines: string[] = [];
  const summary = CHANGE_IMPACTS.map((impact) => `${counts[impact]} ${impact}`).join(', ');
  lines.push('', `Semantic changes (${changes.length}): ${summary}`);
  if (changes.length === 0) {
    lines.push(`  ${c.dim('no change to endpoints, behaviour, shapes, routes, tables, configuration, jobs, packages or coverage; only the rendering differs')}`);
  }
  const limit = options.limit ?? changes.length;
  for (const change of changes.slice(0, limit)) {
    lines.push(`  ${paint[change.impact](LABEL[change.impact])} ${change.message}`);
  }
  if (changes.length > limit) lines.push(`  ${c.dim(`… and ${changes.length - limit} more (use --json for all)`)}`);
  if (comparison.incomparable.length > 0) {
    lines.push(`  ${c.dim(`not compared (extractor enabled on one side only): ${comparison.incomparable.join(', ')}`)}`);
  }
  return lines;
}
