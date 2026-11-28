import type { GenerationContext } from '../types/core.js';
import { note, renderFrontMatter, section, sourceLink, warning } from '../render/markdown.js';
import type { RenderedFile } from '../render/index.js';
import type { Answer, SurfaceAnswers } from '../questions/store.js';
import { compareStrings } from '../util/sort.js';
import { compareUnits } from './engine.js';
import { inlineText, safeId } from './sanitize.js';
import { GUIDE_PAGES, GUIDE_PAGE_TITLES } from './types.js';
import type { DocUnit, GuideClaim, GuidePageId, GuideUnknown } from './types.js';

/**
 * The guide: the pages a team would otherwise write by hand.
 *
 * Everything here is rendered from stored units, never from a live model call,
 * so `sync` and `check` can reproduce it byte for byte. The trust lane of every
 * line is on the line: a model's sentence is `inferred` and links to the code
 * it was written from, a fact printed from extraction is `verified`, a recorded
 * developer answer is `verified` and names its author, and an open question is
 * `unknown` and shows the command that closes it.
 */

export const GUIDE_DIR = 'guide';

const INFERRED = '`inferred`';
const VERIFIED = '`verified`';
const UNKNOWN = '`unknown`';

export interface GuideRenderArgs {
  readonly units: readonly DocUnit[];
  readonly answers: ReadonlyMap<string, SurfaceAnswers>;
  readonly context: GenerationContext;
  /** Output directory, repo-relative POSIX, e.g. 'docs/generated'. */
  readonly outDir: string;
  /**
   * Unit id to the source files that changed after the unit was written. A
   * description of code that has since moved on is the classic way
   * documentation goes wrong quietly, so it is said on the page.
   */
  readonly stale?: ReadonlyMap<string, readonly string[]>;
  /** Pages another command wrote into the guide folder, to list in the index. */
  readonly extraPages?: readonly { readonly file: string; readonly title: string }[];
}

/** Every guide file for the given units. Empty when there are no units. */
export function renderGuide(args: GuideRenderArgs): readonly RenderedFile[] {
  if (args.units.length === 0) return [];
  const byPage = groupByPage(args.units);

  const files: RenderedFile[] = [
    { path: `${args.outDir}/${GUIDE_DIR}/README.md`, contents: renderIndex(args, byPage) },
  ];
  for (const page of GUIDE_PAGES) {
    const units = byPage.get(page);
    if (units === undefined) continue;
    files.push({ path: `${args.outDir}/${GUIDE_DIR}/${page}.md`, contents: renderPage(args, page, units) });
  }
  return files.sort((a, b) => compareStrings(a.path, b.path));
}

function groupByPage(units: readonly DocUnit[]): ReadonlyMap<GuidePageId, readonly DocUnit[]> {
  const grouped = new Map<GuidePageId, DocUnit[]>();
  for (const unit of [...units].sort(compareUnits)) {
    grouped.set(unit.page, [...(grouped.get(unit.page) ?? []), unit]);
  }
  return grouped;
}

function openQuestions(unit: DocUnit, answers: ReadonlyMap<string, SurfaceAnswers>): readonly GuideUnknown[] {
  const answered = new Set((answers.get(unit.id)?.answers ?? []).map((answer) => answer.questionId));
  return unit.unknowns.filter((unknown) => !answered.has(unknown.id));
}

function renderIndex(args: GuideRenderArgs, byPage: ReadonlyMap<GuidePageId, readonly DocUnit[]>): string {
  const rows = GUIDE_PAGES.filter((page) => byPage.has(page)).map((page) => {
    const units = byPage.get(page) ?? [];
    const statements = units.reduce((sum, unit) => sum + countClaims(unit), 0);
    const open = units.reduce((sum, unit) => sum + openQuestions(unit, args.answers).length, 0);
    const outdated = units.filter((unit) => (args.stale?.get(unit.id) ?? []).length > 0).length;
    const flag = outdated === 0 ? '' : ` — ${outdated} part${outdated === 1 ? '' : 's'} out of date`;
    return `| [${GUIDE_PAGE_TITLES[page]}](${page}.md)${flag} | ${statements} | ${open} |`;
  });
  const missing = GUIDE_PAGES.filter((page) => !byPage.has(page)).map((page) => GUIDE_PAGE_TITLES[page]);

  return [
    renderFrontMatter({
      title: 'Guide',
      confidence: 'inferred',
      context: args.context,
      regenerateWith: 'docgen document',
    }),
    '# Guide\n\n',
    warning([
      ...verificationSummary(args.units, byPage),
      '',
      'The pages beside this folder (`api.md`, `schema.md`, `jobs.md`, `config.md`, `tech-stack.md`)',
      'are read from the code by a parser and are facts. This folder explains them.',
    ]),
    '| Page | Statements | Open questions |\n| --- | --- | --- |\n',
    `${rows.join('\n')}\n\n`,
    (args.extraPages ?? []).length === 0
      ? ''
      : `Also in this folder:\n\n${(args.extraPages ?? [])
          .map((page) => `- [${page.title}](${page.file})`)
          .join('\n')}\n\n`,
    missing.length === 0
      ? ''
      : note([
          `Not written: ${missing.join(', ')}.`,
          'A page is absent when the repository has nothing for it, or when nothing the model',
          'wrote for it survived the checks. Absent is not the same as empty.',
        ]),
    'Answering a question records it as ground truth and replaces the guess: run `docgen ask`.\n',
  ].join('');
}

/**
 * What was actually done to these pages, said once at the top of the index.
 *
 * The second pass is optional. Saying every sentence was re-checked when a run
 * used `--no-verify` would claim a check that never happened.
 */
function verificationSummary(
  units: readonly DocUnit[],
  byPage: ReadonlyMap<GuidePageId, readonly DocUnit[]>,
): readonly string[] {
  const opening = 'These pages were written by a language model reading this repository. Every sentence';
  const unchecked = GUIDE_PAGES.filter((page) =>
    (byPage.get(page) ?? []).some((unit) => unit.verification.status !== 'checked'),
  );

  if (unchecked.length === 0) {
    return [
      opening,
      'marked `inferred` cites the lines it was written from, and was re-checked against them',
      'by a second pass, but nobody has reviewed it. Treat it as a well-sourced draft.',
    ];
  }
  const everyUnit = units.every((unit) => unit.verification.status !== 'checked');
  return [
    opening,
    'marked `inferred` cites the lines it was written from. Nobody has reviewed it.',
    '',
    everyUnit
      ? '**The second pass that re-checks each sentence against its cited lines was not run.**'
      : `**The second pass that re-checks each sentence was not run for all of: ${unchecked
          .map((page) => GUIDE_PAGE_TITLES[page])
          .join(', ')}.**`,
    'Those sentences were checked for valid citations and against extracted facts only.',
  ];
}

function renderPage(args: GuideRenderArgs, page: GuidePageId, units: readonly DocUnit[]): string {
  // Pages live one level below the output directory, so source links need the extra hop.
  const linkBase = `${args.outDir}/${GUIDE_DIR}`;
  const open = units.reduce((sum, unit) => sum + openQuestions(unit, args.answers).length, 0);
  const single = units.length === 1;

  const parts: string[] = [
    renderFrontMatter({
      title: GUIDE_PAGE_TITLES[page],
      confidence: 'inferred',
      context: args.context,
      regenerateWith: 'docgen document',
    }),
    `# ${GUIDE_PAGE_TITLES[page]}\n\n`,
    renderHeader(units, open),
  ];

  for (const unit of units) {
    const level = single ? 2 : 3;
    if (!single) parts.push(`## ${unit.title}\n\n`);

    const changed = args.stale?.get(unit.id) ?? [];
    if (changed.length > 0) {
      parts.push(
        warning([
          `${UNKNOWN} **The code this was written from has changed since.** What follows describes`,
          `an earlier version of: ${changed
            .slice(0, 6)
            .map((file) => `\`${file}\``)
            .join(', ')}${changed.length > 6 ? `, and ${changed.length - 6} more` : ''}.`,
          'Run `docgen document` to rewrite it.',
        ]),
      );
    }

    for (const item of unit.sections) {
      const fact = item.fact === undefined ? '' : `${VERIFIED} ${item.fact}\n\n`;
      const claims = item.claims.map((claim) => `- ${INFERRED} ${renderClaim(claim, linkBase)}`).join('\n');
      parts.push(section(item.heading, `${fact}${claims}`, level));
    }

    const recorded = args.answers.get(unit.id)?.answers ?? [];
    if (recorded.length > 0) {
      parts.push(section(`Confirmed by a developer (${recorded.length})`, renderAnswers(recorded), level));
    }
    const unanswered = openQuestions(unit, args.answers);
    if (unanswered.length > 0) {
      parts.push(section(`Open questions (${unanswered.length})`, renderQuestions(unanswered, unit.slug), level));
    }
  }

  parts.push(renderChecks(units));
  return parts.join('');
}

function renderHeader(units: readonly DocUnit[], open: number): string {
  const lines = [
    'Everything below marked `inferred` was written by a language model reading the code.',
    'Each sentence links to the lines it was written from. It has not been reviewed by a person.',
  ];
  if (units.some((unit) => unit.verification.status !== 'checked')) {
    lines.push(
      '',
      '**The second pass that re-checks each sentence against its cited lines was not run for',
      'everything on this page.** See the note at the end for which parts.',
    );
  }
  if (open > 0) {
    lines.push(
      '',
      `**${open} question${open === 1 ? ' is' : 's are'} still unanswered on this page.** They mark what the code`,
      'could not tell the model, usually intent: why something is done, or whether it is deliberate.',
    );
  }
  const producers = [...new Set(units.map((unit) => `\`${unit.producedBy}\``))].sort(compareStrings).join(', ');
  const prompts = [...new Set(units.map((unit) => `\`${unit.promptVersion}\``))].sort(compareStrings).join(', ');
  return `${warning(lines)}- Written by: ${producers}, prompt ${prompts}\n\n`;
}

function renderClaim(claim: GuideClaim, linkBase: string): string {
  const citations = claim.evidence
    .map((evidence) =>
      sourceLink({ file: evidence.file, ...(evidence.line === undefined ? {} : { line: evidence.line }) }, linkBase),
    )
    .join(', ');
  // Sanitised again here: a stored unit may have been edited since it was written.
  return `${inlineText(claim.text)}\n\n  <sub>${citations}</sub>\n`;
}

function renderAnswers(answers: readonly Answer[]): string {
  return [...answers]
    .sort((a, b) => compareStrings(a.questionId, b.questionId))
    .map((answer) => {
      const attribution = `<sub>— ${inlineText(answer.answeredBy, 200)}${
        answer.answeredAt.length > 0 ? `, ${answer.answeredAt.slice(0, 10)}` : ''
      }</sub>`;
      const detail = answer.note === undefined ? '' : `\n\n  ${inlineText(answer.note, 2000)}\n`;
      return `- ${VERIFIED} **${inlineText(answer.question || answer.questionId, 500)}**\n\n  ${inlineText(answer.answer, 4000)}\n${detail}\n  ${attribution}\n`;
    })
    .join('\n');
}

function renderQuestions(unknowns: readonly GuideUnknown[], slug: string): string {
  return unknowns
    .map((unknown) => {
      const options =
        unknown.options.length === 0
          ? ''
          : `\n${unknown.options.map((option, index) => `  ${index + 1}. ${inlineText(option, 200)}`).join('\n')}\n`;
      const command =
        unknown.options.length === 0
          ? `docgen answer ${slug} ${safeId(unknown.id)} "your answer"`
          : `docgen answer ${slug} ${safeId(unknown.id)} <number>`;
      return `- ${UNKNOWN} **${inlineText(unknown.question, 500)}**\n\n  ${inlineText(unknown.why, 500)}\n${options}\n  \`\`\`sh\n  ${command}\n  \`\`\`\n`;
    })
    .join('\n');
}

/** What the checks did to this page. Stated, so a short page is not mistaken for a thin codebase. */
function renderChecks(units: readonly DocUnit[]): string {
  const removed = units.reduce((sum, unit) => sum + unit.verification.removed.length, 0);
  const kept = units.reduce((sum, unit) => sum + countClaims(unit), 0);
  const unchecked = units.filter((unit) => unit.verification.status !== 'checked');

  const lines = [
    `${kept} statement${kept === 1 ? '' : 's'} on this page passed the citation and fact checks` +
      `${unchecked.length === 0 ? ' and the second-pass verification' : ''}.`,
  ];
  if (removed > 0) {
    lines.push(
      `${removed} more ${removed === 1 ? 'was' : 'were'} written by the model and removed because the cited ` +
        'lines did not support them, or they disagreed with extracted facts.',
    );
  }
  if (unchecked.length > 0) {
    lines.push(
      `The second-pass verification did not run for: ${unchecked
        .map((unit) => unit.title)
        .sort(compareStrings)
        .join(', ')}. Those statements carry citations but were not cross-checked.`,
    );
  }
  return section('How this page was checked', note(lines));
}

function countClaims(unit: DocUnit): number {
  return unit.sections.reduce((sum, item) => sum + item.claims.length, 0);
}
