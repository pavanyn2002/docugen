import path from 'node:path';
import { isReadableEvidence, readSafeSource } from '../privacy/redact-files.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import type { EvidenceRequest } from './types.js';

/**
 * Turn evidence requests into the exact numbered text a model is shown.
 *
 * The ranges returned here are the only lines a claim may cite. That is what
 * makes a citation checkable: it either points into text the model was given,
 * or the claim is discarded.
 */

export interface EvidenceRange {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface EvidenceLimits {
  readonly maxFiles: number;
  readonly maxBytesPerFile: number;
  readonly maxTotalBytes: number;
}

export interface BuiltEvidence {
  /** Markdown: one fenced, line-numbered block per file. */
  readonly text: string;
  readonly ranges: readonly EvidenceRange[];
  readonly includedFiles: readonly string[];
  readonly omittedFiles: readonly string[];
  readonly redactions: number;
}

/** Lines of context shown either side of a line of interest. */
const WINDOW = 25;

export { isReadableEvidence } from '../privacy/redact-files.js';

export async function buildEvidence(args: {
  root: string;
  requests: readonly EvidenceRequest[];
  limits: EvidenceLimits;
  redact: boolean;
}): Promise<BuiltEvidence> {
  const merged = mergeRequests(args.requests);
  const chunks: string[] = [];
  const ranges: EvidenceRange[] = [];
  const included: string[] = [];
  const omitted: string[] = [];
  let totalBytes = 0;
  let redactions = 0;

  for (const [file, lines] of merged) {
    if (included.length >= args.limits.maxFiles || !isReadableEvidence(file)) {
      omitted.push(file);
      continue;
    }
    // Gate, read and redact the whole file before any of it is excerpted, so a
    // window that starts halfway through a multi-line secret is already clean.
    const source = await readSafeSource(args.root, file, args.redact);
    if (source === undefined) {
      omitted.push(file);
      continue;
    }

    const excerpt = renderExcerpt(source.text, lines, args.limits.maxBytesPerFile);
    if (excerpt.ranges.length === 0) {
      omitted.push(file);
      continue;
    }
    const redacted = { text: excerpt.text, count: source.redactions };
    const bytes = Buffer.byteLength(redacted.text);
    if (totalBytes + bytes > args.limits.maxTotalBytes) {
      omitted.push(file);
      continue;
    }

    totalBytes += bytes;
    redactions += redacted.count;
    included.push(file);
    ranges.push(...excerpt.ranges.map((range) => ({ file, ...range })));
    chunks.push(`### ${file}\n\n\`\`\`text\n${redacted.text}\n\`\`\`\n`);
  }

  const note =
    omitted.length === 0
      ? ''
      : `> Note: ${omitted.length} relevant file(s) were not included ` +
        `(${omitted.slice(0, 5).join(', ')}${omitted.length > 5 ? ', …' : ''}). ` +
        'Do not describe what would be in them; record it as an unknown instead.\n\n';

  return {
    text: chunks.length === 0 ? '_No source could be read for this unit._' : `${note}${chunks.join('\n')}`,
    ranges,
    includedFiles: included,
    omittedFiles: omitted,
    redactions,
  };
}

/** One entry per file, in first-requested order; a whole-file request wins over line windows. */
function mergeRequests(requests: readonly EvidenceRequest[]): ReadonlyMap<string, readonly number[] | undefined> {
  const merged = new Map<string, Set<number> | undefined>();
  for (const request of requests) {
    const file = path.posix.normalize(toPosix(request.file)).replace(/^\.\//, '');
    if (!merged.has(file)) {
      merged.set(file, request.lines === undefined ? undefined : new Set(request.lines));
      continue;
    }
    const existing = merged.get(file);
    if (existing === undefined) continue;
    if (request.lines === undefined) merged.set(file, undefined);
    else for (const line of request.lines) existing.add(line);
  }
  return new Map(
    [...merged.entries()].map(([file, lines]) => [
      file,
      lines === undefined ? undefined : [...lines].sort((a, b) => a - b),
    ]),
  );
}


function renderExcerpt(
  contents: string,
  lines: readonly number[] | undefined,
  maxBytes: number,
): { readonly text: string; readonly ranges: readonly { startLine: number; endLine: number }[] } {
  const source = contents.replace(/\r\n/g, '\n').split('\n');
  const windows = lines === undefined || lines.length === 0
    ? [{ startLine: 1, endLine: source.length }]
    : mergeWindows(
        lines.map((line) => ({
          startLine: Math.max(1, line - WINDOW),
          endLine: Math.min(source.length, line + WINDOW),
        })),
      );

  const rendered: string[] = [];
  const ranges: { startLine: number; endLine: number }[] = [];
  let bytes = 0;
  let truncated = false;

  for (const window of windows) {
    let start: number | undefined;
    let end: number | undefined;
    for (let line = window.startLine; line <= window.endLine; line += 1) {
      const value = `${line.toString().padStart(6, ' ')} | ${source[line - 1] ?? ''}`;
      const addition = Buffer.byteLength(value) + 1;
      if (bytes + addition > maxBytes) {
        truncated = true;
        break;
      }
      rendered.push(value);
      bytes += addition;
      start ??= line;
      end = line;
    }
    if (start !== undefined && end !== undefined) ranges.push({ startLine: start, endLine: end });
    if (truncated) break;
    rendered.push('     … |');
  }
  if (rendered.at(-1) === '     … |') rendered.pop();

  return {
    text: `${rendered.join('\n')}${truncated ? '\n… [excerpt truncated by docgen]' : ''}`,
    ranges,
  };
}

function mergeWindows(
  windows: readonly { startLine: number; endLine: number }[],
): readonly { startLine: number; endLine: number }[] {
  const merged: { startLine: number; endLine: number }[] = [];
  for (const window of [...windows].sort((a, b) => a.startLine - b.startLine)) {
    const previous = merged.at(-1);
    if (previous !== undefined && window.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, window.endLine);
    } else {
      merged.push({ ...window });
    }
  }
  return merged;
}

/** Evidence ranges in a stable order, for hashing. */
export function sortedRanges(ranges: readonly EvidenceRange[]): readonly EvidenceRange[] {
  return [...ranges].sort(
    (a, b) => compareStrings(a.file, b.file) || a.startLine - b.startLine || a.endLine - b.endLine,
  );
}
