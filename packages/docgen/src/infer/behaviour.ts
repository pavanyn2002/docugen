import type { GenerationContext } from '../types/core.js';
import { note, renderFrontMatter, section, sourceLink, warning } from '../render/markdown.js';
import { compareStrings } from '../util/sort.js';
import type { Answer, SurfaceAnswers } from '../questions/store.js';
import { claimsOf, describeState } from './freshness.js';
import type { CardFreshness, FreshnessState } from './freshness.js';
import { splitKey } from '../logic/record.js';
import type { Claim, FeatureCard, Unknown } from './types.js';

/**
 * Behaviour pages: what each surface actually does.
 *
 * This is the page QA reads, and it is the one place in docgen where unverified
 * content is published. So the trust lane of every line is visible on the line
 * itself, never inferred from where it sits on the page:
 *
 *   - a model's claim is `inferred`, and carries a link to the code it cites
 *   - a developer's recorded answer is `verified`, and names who said it
 *   - anything still open is `unknown`, and shows the command that closes it
 *
 * The three are never blended into a paragraph. A reader who skims must still
 * come away knowing which sentences were checked by a human.
 */

export const BEHAVIOUR_DIR = 'behaviour';

/** Badges. Terse enough to sit inline without drowning the sentence. */
const INFERRED = '`inferred`';
const VERIFIED = '`verified`';
const UNKNOWN = '`unknown`';
const STALE = '`stale`';
const REVIEW = '`needs review`';

/** Marks a statement whose code moved on. Nothing for one that still stands. */
function freshnessBadge(state: FreshnessState | undefined): string {
  if (state === 'contradictory') return '`contradicted` ';
  if (state === 'stale' || state === 'missing-evidence') return `${STALE} `;
  return state === 'partially-stale' ? `${REVIEW} ` : '';
}

export interface BehaviourPageArgs {
  readonly card: FeatureCard;
  readonly answers: SurfaceAnswers | undefined;
  /** Whether the code has changed since the card was written; absent when it was not compared. */
  readonly freshness?: CardFreshness | undefined;
  readonly context: GenerationContext;
  /** Output directory, repo-relative POSIX, e.g. 'docs/generated'. */
  readonly outDir: string;
}

export function renderBehaviourPage(args: BehaviourPageArgs): string {
  const { card, answers, context } = args;
  // Pages live one level deeper than the rest, so source links need the extra hop.
  const outDir = `${args.outDir}/${BEHAVIOUR_DIR}`;
  const recorded = answers?.answers ?? [];
  const answeredIds = new Set(recorded.map((answer) => answer.questionId));
  const open = card.body.unknowns.filter((unknown) => !answeredIds.has(unknown.id));

  const states = new Map(args.freshness?.claims.map((claim) => [claim.claim, claim.state]));
  const badges = new Map(claimsOf(card.body).map(([key, claim]) => [claim, freshnessBadge(states.get(key))]));

  const parts: string[] = [
    renderFrontMatter({
      title: card.title,
      // The page as a whole is inferred even when some answers are verified:
      // claiming otherwise at file level would overstate the weaker content.
      confidence: 'inferred',
      context,
      regenerateWith: 'docgen bootstrap',
    }),
    `# ${card.title}\n\n`,
    renderHeader(card, recorded.length, open.length),
    renderFreshness(args.freshness),
    section('Summary', `${INFERRED} ${badges.get(card.body.summary) ?? ''}${renderClaimBody(card.body.summary, outDir)}`),
  ];

  if (recorded.length > 0) {
    parts.push(section(`Confirmed by a developer (${recorded.length})`, renderAnswers(recorded, args.freshness)));
  }

  parts.push(
    renderClaimSection('What a user can observe', card.body.userVisibleBehaviour, outDir, badges),
    renderClaimSection('States', card.body.states, outDir, badges),
    renderClaimSection('Edge cases', card.body.edgeCases, outDir, badges),
    renderOpenQuestions(open, card.slug),
  );

  return parts.join('');
}

/** What changed since the page's statements were written, and how to bring them up to date. */
function renderFreshness(freshness: CardFreshness | undefined): string {
  if (freshness === undefined || freshness.state === 'current') return '';
  if (freshness.state === 'verification-required') {
    return warning([
      `${UNKNOWN} **This page may be out of date.** It was written before docugen recorded which code each`,
      'statement rests on, so a change since then cannot be ruled out. Run `docgen bootstrap`: a page whose',
      'code is unchanged is brought up to date without calling a model.',
    ]);
  }
  const wrong = freshness.claims.filter((claim) => claim.state === 'contradictory');
  if (wrong.length > 0) {
    return warning([
      `\`contradicted\` **${wrong.length} of ${freshness.claims.length} statement(s) on this page disagree with the code they cite:**`,
      ...wrong.map((claim) => `- “${claim.text}” ${claim.reason ?? ''}`),
      'Run `docgen bootstrap` to rewrite this surface.',
    ]);
  }
  const affected = freshness.claims.filter((claim) => claim.state !== 'current');
  const units = [...new Set(affected.flatMap((claim) => claim.changed))].sort(compareStrings);
  const lines = [`${STALE} **The code changed after this page was written.**`];
  if (affected.length > 0) {
    lines.push(`${affected.length} of ${freshness.claims.length} statement(s) are marked below, because this changed: ${units.slice(0, 6).map((unit) => {
      const { file, symbol } = splitKey(unit);
      return symbol === '' ? `\`${file}\`` : `\`${symbol}\` in \`${file}\``;
    }).join(', ')}${units.length > 6 ? `, and ${units.length - 6} more` : ''}.`);
  }
  const { entries } = freshness;
  if (entries.length > 0) lines.push(`Changed on this surface: ${entries.slice(0, 8).map(({ entry, change }) => `\`${entry}\` (${change})`).join(', ')}${entries.length > 8 ? `, and ${entries.length - 8} more` : ''}.`);
  const wrongNow = affected.filter((claim) => claim.reason !== undefined);
  lines.push(...wrongNow.map((claim) => `- “${claim.text}” ${claim.reason as string}`));
  lines.push(`Docugen does not know whether the change made ${wrongNow.length === 0 ? 'them' : 'the others'} wrong. Run \`docgen bootstrap\` to rewrite the affected surfaces.`);
  return warning(lines);
}

function renderHeader(card: FeatureCard, answered: number, open: number): string {
  const lines = [
    'Everything below marked `inferred` was written by a language model reading the code.',
    'It has not been checked by anyone. Treat it as a starting point for a conversation,',
    'not as a specification.',
  ];

  if (open > 0) {
    lines.push(
      '',
      `**${open} question${open === 1 ? '' : 's'} on this surface ${
        open === 1 ? 'is' : 'are'
      } still unanswered.** Until they are, this page describes what the code`,
      'appears to do — not what it is supposed to do.',
    );
  }

  const meta = [
    `- Surface: \`${card.surfaceId}\` (${card.kind})`,
    `- Inferred by: \`${card.producedBy}\`, prompt \`${card.promptVersion}\``,
    `- Answered questions: ${answered} · open: ${open}`,
    '',
  ].join('\n');

  return `${warning(lines)}${meta}\n`;
}

/**
 * One claim, with its citations.
 *
 * The evidence links are not decoration: an inferred claim is only useful if
 * the reader can check it in one click, and a claim whose links do not support
 * it is how a wrong claim gets caught.
 */
function renderClaimBody(claim: Claim, outDir: string): string {
  const citations = claim.evidence
    .map((evidence) =>
      sourceLink(
        { file: evidence.file, ...(evidence.line === undefined ? {} : { line: evidence.line }) },
        outDir,
      ),
    )
    .join(', ');

  return `${claim.text}\n\n  <sub>${citations}</sub>\n`;
}

function renderClaimSection(title: string, claims: readonly Claim[], outDir: string, badges: ReadonlyMap<Claim, string>): string {
  if (claims.length === 0) {
    // An empty section is stated rather than omitted: "the model found none" and
    // "nobody looked" are different, and only one of them is true here.
    return section(title, `_The model identified none for this surface._\n`);
  }

  return section(
    title,
    claims.map((claim) => `- ${INFERRED} ${badges.get(claim) ?? ''}${renderClaimBody(claim, outDir)}`).join('\n'),
  );
}

/** Recorded answers — the only `verified` content on the page. */
function renderAnswers(answers: readonly Answer[], freshness: CardFreshness | undefined): string {
  const outdated = new Map(freshness?.answersToReview.map((answer) => [answer.questionId, answer.entries]));
  const sorted = [...answers].sort((a, b) => compareStrings(a.questionId, b.questionId));

  return `${note([
    'These were answered by a developer and are recorded in `docs/.answers/`.',
    'They override anything inferred above, and they survive regeneration.',
  ])}${sorted
    .map((answer) => {
      const attribution = `<sub>— ${answer.answeredBy}${
        answer.answeredAt.length > 0 ? `, ${answer.answeredAt.slice(0, 10)}` : ''
      }</sub>`;
      const detail = answer.note === undefined ? '' : `\n\n  ${answer.note}\n`;
      const changed = outdated.get(answer.questionId);
      const review = changed === undefined ? '' : `\n  ${REVIEW} The code behind this changed after it was answered (${changed.slice(0, 4).map((entry) => `\`${entry}\``).join(', ')}). The answer is kept as given; confirm or replace it with \`docgen answer\`.\n`;
      const earlier = (answer.history ?? []).map((previous) => `\n  <sub>Earlier answer by ${previous.answeredBy}${previous.answeredAt === '' ? '' : `, ${previous.answeredAt.slice(0, 10)}`}: ${previous.answer}</sub>\n`).join('');
      return `- ${VERIFIED} **${answer.question || answer.questionId}**\n\n  ${answer.answer}\n${detail}${review}\n  ${attribution}\n${earlier}`;
    })
    .join('\n')}`;
}

/**
 * The open queue, rendered so answering is the path of least resistance.
 *
 * Each question carries the exact command that closes it, because the gap
 * between "I know the answer" and "the answer is recorded" is where every
 * documentation effort dies.
 */
function renderOpenQuestions(unknowns: readonly Unknown[], slug: string): string {
  if (unknowns.length === 0) {
    return section(
      'Open questions',
      '_None. Every question raised for this surface has been answered._\n',
    );
  }

  const body = unknowns
    .map((unknown) => {
      const options =
        unknown.options.length === 0
          ? ''
          : `\n${unknown.options
              .map((option, index) => `  ${index + 1}. ${option}`)
              .join('\n')}\n`;

      const command =
        unknown.options.length === 0
          ? `docgen answer ${slug} ${unknown.id} "your answer"`
          : `docgen answer ${slug} ${unknown.id} <number>`;

      return (
        `### ${UNKNOWN} ${unknown.question}\n\n` +
        `${unknown.why}\n${options}\n` +
        `\`\`\`sh\n${command}\n\`\`\`\n`
      );
    })
    .join('\n');

  return section(
    `Open questions (${unknowns.length})`,
    `${note([
      'These are things the model could not determine from the code. They are recorded as',
      'questions rather than guessed at. Answering one records it as ground truth and',
      'promotes it from a question to a verified statement.',
    ])}${body}`,
  );
}

export interface BehaviourIndexArgs {
  readonly cards: readonly FeatureCard[];
  readonly answers: ReadonlyMap<string, SurfaceAnswers>;
  /** By surface id; surfaces whose description is out of date are named on the index. */
  readonly freshness?: ReadonlyMap<string, CardFreshness>;
  readonly context: GenerationContext;
  readonly outDir: string;
}

export function renderBehaviourIndex(args: BehaviourIndexArgs): string {
  const rows = [...args.cards].sort((a, b) => compareStrings(a.slug, b.slug));

  const outdated = rows.filter((card) => (args.freshness?.get(card.surfaceId)?.state ?? 'current') !== 'current');
  const totals = rows.reduce(
    (accumulator, card) => {
      const answered = new Set((args.answers.get(card.surfaceId)?.answers ?? []).map((a) => a.questionId));
      const open = card.body.unknowns.filter((unknown) => !answered.has(unknown.id)).length;
      return {
        answered: accumulator.answered + answered.size,
        open: accumulator.open + open,
      };
    },
    { answered: 0, open: 0 },
  );

  const table =
    rows.length === 0
      ? '_No surfaces have been described yet. Run `docgen bootstrap`._\n'
      : [
          '| Surface | Kind | Answered | Open questions |',
          '| --- | --- | --- | --- |',
          ...rows.map((card) => {
            const answered = new Set(
              (args.answers.get(card.surfaceId)?.answers ?? []).map((a) => a.questionId),
            );
            const open = card.body.unknowns.filter((unknown) => !answered.has(unknown.id)).length;
            return `| [${card.title}](${BEHAVIOUR_DIR}/${card.slug}.md) | ${card.kind} | ${answered.size} | ${open} |`;
          }),
          '',
        ].join('\n');

  return [
    renderFrontMatter({
      title: 'Behaviour',
      confidence: 'inferred',
      context: args.context,
      regenerateWith: 'docgen bootstrap',
    }),
    '# Behaviour\n\n',
    warning([
      'These pages are model-inferred and unverified, except where a line carries a verified badge.',
      'Do not treat them as a specification until the open questions below are answered.',
    ]),
    outdated.length === 0 ? '' : warning([
      `**${outdated.length} of ${rows.length} page(s) may no longer match the code:**`,
      ...outdated.map((card) => `- [${card.title}](${BEHAVIOUR_DIR}/${card.slug}.md): ${describeState(args.freshness?.get(card.surfaceId)?.state ?? 'current')}`),
    ]),
    `${totals.open} open question${totals.open === 1 ? '' : 's'} across ${rows.length} surface${
      rows.length === 1 ? '' : 's'
    }; ${totals.answered} answered.\n\n`,
    table,
    '\n',
    note([
      'Run `docgen ask --mine` to see the questions on code you last touched,',
      'and `docgen answer <surface> <question-id> <answer>` to record one.',
    ]),
  ].join('');
}
