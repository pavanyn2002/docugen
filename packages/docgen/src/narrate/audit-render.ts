import type { GenerationContext } from '../types/core.js';
import { note, renderFrontMatter, section, sourceLink, warning } from '../render/markdown.js';
import { compareStrings } from '../util/sort.js';
import { sortFindings } from './audit.js';
import type { AuditView } from './audit.js';
import type { AuditFinding, AuditedDocument } from './audit-types.js';
import { inlineText } from './sanitize.js';

/**
 * The existing-documentation review page.
 *
 * Rendered from the stored audit, never from a live model call, so `sync` and
 * `check` reproduce it byte for byte. Each finding carries the trust lane it
 * has earned, and no more:
 *
 *   - `verified`: an exact check. The link target is not on disk; no
 *     package.json or Makefile defines the script.
 *   - `unknown`: a search that came up empty. An endpoint was not among those
 *     extracted, or a variable name appears nowhere else. Extraction is not
 *     exhaustive, so this says "not found", never "does not exist".
 *   - `inferred`: a model's reading of a sentence against an extracted fact.
 *
 * Every string that came from a model, from a document, or from the repository
 * is flattened and escaped before it is placed beside a badge. Text that could
 * carry a line break could end its own bullet and start one with a badge of
 * its choosing.
 */

/** File name within the guide folder. */
export const AUDIT_PAGE = 'existing-docs-review.md';

type Lane = 'verified' | 'unknown' | 'inferred';

/** The lane a finding has earned. Anything not provably exact is not `verified`. */
export function findingLane(finding: Pick<AuditFinding, 'origin' | 'certainty'>): Lane {
  if (finding.origin === 'model') return 'inferred';
  return finding.certainty === 'exact' ? 'verified' : 'unknown';
}

function findingLabel(finding: AuditFinding): string {
  const lane = findingLane(finding);
  if (lane === 'verified') return 'Refers to something that is not in this repository';
  if (lane === 'unknown') return 'Could not be found';
  if (finding.kind === 'contradicted') return 'Contradicted by the code';
  if (finding.kind === 'stale-reference') return 'Refers to something that no longer exists';
  return 'Could not be confirmed';
}

export function renderAuditPage(args: {
  view: AuditView;
  context: GenerationContext;
  /** Directory the page is written into, repo-relative POSIX, e.g. 'docs/generated/guide'. */
  pageDir: string;
}): string {
  const { view, pageDir } = args;
  const documents = [...view.documents].sort((a, b) => compareStrings(a.file, b.file));
  const withFindings = documents.filter((document) => document.findings.length > 0);
  const all = documents.flatMap((document) => document.findings);
  const count = (lane: Lane): number => all.filter((finding) => findingLane(finding) === lane).length;
  const failed = documents.filter((document) => document.status === 'failed');
  const mechanicalOnly = documents.filter((document) => document.status === 'mechanical-only');

  const parts: string[] = [
    renderFrontMatter({
      title: 'Existing documentation review',
      confidence: 'inferred',
      context: args.context,
      regenerateWith: 'docgen audit-docs',
    }),
    '# Existing documentation review\n\n',
    warning([
      'This page lists places where documentation someone wrote by hand disagrees with what',
      'the code says today. It does not edit those documents, and it is not a verdict on them.',
      '',
      '**A document with no findings has not been shown to be correct.** Only scripts, file',
      'paths, endpoints, environment variables, tables, jobs and detected technology can be',
      'checked. Explanations, reasons and process are outside what code can confirm or deny.',
    ]),
    note([
      '`verified` findings are exact: a relative link or `./path` that is not on disk, or a',
      'script that no package.json or Makefile defines.',
      '`unknown` findings are searches that came up empty: an endpoint that is not among those',
      'extracted from the code, or a variable name that appears nowhere else in the repository.',
      'Extraction does not read everything, so treat these as "check this", not "this is wrong".',
      '`inferred` findings are a model\'s reading of a sentence against an extracted fact. Each',
      'quotes the line and names the fact, so it can be checked in one click.',
    ]),
    `- Documents reviewed: ${documents.length}\n`,
    `- Documents with findings: ${withFindings.length}\n`,
    `- Findings: ${all.length} (${count('verified')} verified, ${count('unknown')} not found by search, ${count('inferred')} inferred)\n\n`,
  ];

  if (view.changedSince.length > 0) {
    parts.push(
      section(
        `Changed since they were reviewed (${view.changedSince.length})`,
        `${note([
          'These documents were edited after the review. Their findings are withheld, because the',
          'line numbers would now point at different text. Run `docgen audit-docs` to review them again.',
        ])}${view.changedSince.map((file) => `- ${fileLink(file, undefined, pageDir)}`).join('\n')}`,
      ),
    );
  }

  if (failed.length > 0 || mechanicalOnly.length > 0) {
    const lines = [
      ...failed.map(
        (document) =>
          `- ${fileLink(document.file, undefined, pageDir)} — the model review did not complete` +
          `${document.reason === undefined ? '' : `: ${inlineText(document.reason, 300)}`}`,
      ),
      ...mechanicalOnly.map(
        (document) => `- ${fileLink(document.file, undefined, pageDir)} — repository checks only; no model review was run`,
      ),
    ].sort(compareStrings);
    parts.push(
      section(
        'Reviewed only in part',
        `${note([
          'For these documents only the repository checks ran. A sentence that contradicts the code',
          'without naming a script, path, endpoint or variable would not have been caught.',
        ])}${lines.join('\n')}`,
      ),
    );
  }

  if (withFindings.length === 0) {
    parts.push(section('Findings', '_None. Nothing checkable in the reviewed documents disagreed with the code._\n'));
  }
  for (const document of withFindings) {
    parts.push(section(`${safeName(document.file)} (${document.findings.length})`, renderFindings(document, pageDir)));
  }

  return parts.join('');
}

function renderFindings(document: AuditedDocument, pageDir: string): string {
  return sortFindings(document.findings)
    .map((finding) => {
      const where = fileLink(document.file, finding.line, pageDir);
      const fact =
        finding.factText === undefined
          ? ''
          : `\n  Conflicts with: ${inlineText(finding.factText, 600)}` +
            `${finding.factSource === undefined ? '' : ` — ${fileLink(finding.factSource.file, finding.factSource.line, pageDir)}`}\n`;
      return (
        `- \`${findingLane(finding)}\` **${findingLabel(finding)}** — ${where}\n\n` +
        `  > ${escapeQuote(finding.quote)}\n\n` +
        `  ${inlineText(finding.explanation, 600)}\n${fact}`
      );
    })
    .join('\n');
}

/** A link to a file whose name cannot break out of the link or the line. */
function fileLink(file: string, line: number | undefined, pageDir: string): string {
  // Markdown link syntax has no escape for a newline or a closing bracket in
  // the target; a name containing one is shown as text instead of linked.
  if (/[\r\n()[\]<>`|]/.test(file)) return `\`${safeName(file)}${line === undefined ? '' : `:${line}`}\``;
  return sourceLink({ file, ...(line === undefined ? {} : { line }) }, pageDir);
}

/** Replace every control character and Unicode line separator with a space. */
function withoutControls(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }
  return out;
}

/** A file name reduced to characters that are inert in a heading or a code span. */
function safeName(file: string): string {
  return withoutControls(file).replace(/[`<>|[\]]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * A quoted document line, kept inside its blockquote.
 *
 * Flattened and HTML-escaped; a badge-shaped span is defused, since only the
 * renderer prints badges and a document could contain the text of one.
 */
function escapeQuote(quote: string): string {
  // The shared sanitiser, not a private copy: it is the one place that knows
  // every way text can pass itself off as a badge. Backticks are then removed
  // outright. A quote is shown as quoted prose, and without code spans there is
  // no span that could read as one.
  return inlineText(quote, 400).replace(/`/g, "'");
}
