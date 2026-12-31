import { createHash } from 'node:crypto';
import type { EvidenceGraph } from '../graph/types.js';
import { readSafeSource } from '../privacy/redact-files.js';
import type { Surface } from '../surface/types.js';
import type { SourceRef } from '../types/core.js';
import { parseSourceFile, ts, walk } from '../util/ts-ast.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import type { ExtractionBundleLike } from './facts.js';
import { renderFacts } from './facts.js';
import { renderGraphNeighborhood, selectGraphNeighborhood } from './graph-context.js';

export interface EvidenceExcerpt {
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
}

/** The exact code, facts, and graph neighborhood sent for one surface. */
export interface SurfaceContext {
  readonly surface: Surface;
  readonly facts: string;
  readonly graph: string;
  readonly graphNodeCount: number;
  readonly graphEdgeCount: number;
  readonly code: string;
  readonly includedFiles: readonly string[];
  readonly omittedFiles: readonly string[];
  readonly includedEvidence: readonly EvidenceExcerpt[];
  readonly contentHash: string;
  readonly redactions: number;
  readonly redactionKinds: readonly string[];
}

export interface ContextLimits {
  readonly maxFiles: number;
  readonly maxBytesPerFile: number;
  readonly maxTotalBytes: number;
}

export async function buildSurfaceContext(args: {
  root: string;
  surface: Surface;
  bundle: ExtractionBundleLike;
  limits: ContextLimits;
  graph?: EvidenceGraph;
  redact?: boolean;
  /**
   * Functions and constants the surface's endpoints use, nearest first. What is
   * not already in an excerpt is added, so that a rule kept in another module
   * (`STANDARD_WINDOW_DAYS`, `get_member`) is shown with its value.
   */
  used?: readonly EvidenceExcerpt[];
}): Promise<SurfaceContext> {
  const { root, surface, bundle, limits } = args;
  const neighborhood = args.graph === undefined
    ? undefined
    : selectGraphNeighborhood({ graph: args.graph, surfaceId: surface.id });
  const graph = renderGraphNeighborhood(neighborhood);
  const evidenceByFile = groupEvidence(neighborhood?.evidence ?? []);
  const candidates = [
    ...new Set([
      ...surface.sourceFiles.map(toPosix).sort(compareStrings),
      ...[...evidenceByFile.keys()].sort(compareStrings),
    ]),
  ];
  const included: string[] = [];
  const omitted: string[] = [];
  const chunks: string[] = [];
  const includedEvidence: EvidenceExcerpt[] = [];
  let totalBytes = 0;
  let redactionCount = 0;
  const redactionKinds = new Set<string>();

  for (const relative of candidates) {
    if (included.length >= limits.maxFiles) {
      omitted.push(relative);
      continue;
    }
    // The same gate as every other command that sends source to a model:
    // credential files are never read, and the whole file is redacted, with the
    // reading its type calls for, before any of it is excerpted.
    const source = await readSafeSource(root, relative, args.redact !== false);
    if (source === undefined) {
      omitted.push(relative);
      continue;
    }
    const contents = source.text;

    const excerpt = renderSourceExcerpt(
      contents,
      evidenceByFile.get(relative) ?? [],
      limits.maxBytesPerFile,
      relative,
    );
    const redacted = { text: excerpt.text, count: source.redactions, kinds: source.kinds };
    redactionCount += redacted.count;
    for (const kind of redacted.kinds) redactionKinds.add(kind);

    const bytes = Buffer.byteLength(redacted.text);
    if (totalBytes + bytes > limits.maxTotalBytes) {
      omitted.push(relative);
      continue;
    }
    totalBytes += bytes;
    included.push(relative);
    includedEvidence.push(...excerpt.ranges.map((range) => ({ file: relative, ...range })));
    chunks.push(`### ${relative}\n\n\`\`\`text\n${redacted.text}\n\`\`\`\n`);
  }

  const own = chunks.length;
  const extra = await usedCode(args.used ?? [], includedEvidence, limits, totalBytes, (file) => readSafeSource(root, file, args.redact !== false));
  for (const { file, text, ranges, redactions, kinds } of extra) {
    if (!included.includes(file)) {
      redactionCount += redactions;
      for (const kind of kinds) redactionKinds.add(kind);
    }
    includedEvidence.push(...ranges.map((range) => ({ file, ...range })));
    chunks.push(`### ${file} (used by this surface)\n\n\`\`\`text\n${text}\n\`\`\`\n`);
  }
  const shown = new Set(extra.map((item) => item.file));

  const omissionNote = omitted.length === 0
    ? ''
    : `\n> Note: ${omitted.length} file(s) belonging to this graph neighborhood were not included ` +
      `(${omitted.slice(0, 5).join(', ')}${omitted.length > 5 ? ', …' : ''}). ` +
      'Do not describe behaviour that would live in them; record it as an unknown instead.\n';
  const joined = (parts: readonly string[]): string => (parts.length === 0 ? '_No source files could be read for this surface._' : parts.join('\n'));
  const renderedCode = `${omissionNote}${joined(chunks)}`;

  return {
    surface,
    facts: renderFacts(surface, bundle),
    graph,
    graphNodeCount: neighborhood?.nodes.length ?? 0,
    graphEdgeCount: neighborhood?.edges.length ?? 0,
    code: renderedCode,
    includedFiles: [...new Set([...included, ...shown])],
    omittedFiles: omitted.filter((file) => !shown.has(file)),
    includedEvidence,
    // Without the used code: a change there is found through the card's recorded
    // evidence, and cards written before it was shown are not all paid for again.
    contentHash: hashContext(surface, included, graph, `${omissionNote}${joined(chunks.slice(0, own))}`),
    redactions: redactionCount,
    redactionKinds: [...redactionKinds].sort(compareStrings),
  };
}

/** Bytes of used code added to one prompt; it supports the surface's own files and must not crowd them out. */
const MAX_USED_BYTES = 24_000;

async function usedCode(
  used: readonly EvidenceExcerpt[],
  shown: readonly EvidenceExcerpt[],
  limits: ContextLimits,
  spent: number,
  read: (file: string) => ReturnType<typeof readSafeSource>,
): Promise<readonly { file: string; text: string; ranges: readonly Omit<EvidenceExcerpt, 'file'>[]; redactions: number; kinds: readonly string[] }[]> {
  let left = Math.min(MAX_USED_BYTES, limits.maxTotalBytes - spent);
  const chosen = new Map<string, Omit<EvidenceExcerpt, 'file'>[]>();
  const sources = new Map<string, Awaited<ReturnType<typeof readSafeSource>>>();
  for (const { file, startLine, endLine } of used) {
    if (shown.some((excerpt) => excerpt.file === file && excerpt.startLine <= startLine && excerpt.endLine >= endLine)) continue;
    if (!sources.has(file)) sources.set(file, await read(file));
    const source = sources.get(file);
    if (source === undefined) continue;
    const bytes = Buffer.byteLength(source.text.split(/\r?\n/).slice(startLine - 1, endLine).join('\n')) + 9 * (endLine - startLine + 1);
    if (bytes > left) continue;
    left -= bytes;
    chosen.set(file, [...(chosen.get(file) ?? []), { startLine, endLine }]);
  }
  return [...chosen].sort(([a], [b]) => compareStrings(a, b)).flatMap(([file, ranges]) => {
    const source = sources.get(file);
    if (source === undefined) return [];
    const lines = source.text.split(/\r?\n/);
    const merged = mergeRanges(ranges);
    const text = merged.map((range) => lines.slice(range.startLine - 1, range.endLine).map((line, index) => `${(range.startLine + index).toString().padStart(6, ' ')} | ${line}`).join('\n')).join('\n');
    return [{ file, text, ranges: merged, redactions: source.redactions, kinds: source.kinds }];
  });
}

function hashContext(surface: Surface, files: readonly string[], graph: string, code: string): string {
  return createHash('sha256')
    .update(surface.id)
    .update('\u0000')
    .update(files.join('\u0000'))
    .update('\u0000')
    .update(graph)
    .update('\u0000')
    .update(code)
    .digest('hex')
    .slice(0, 32);
}

function groupEvidence(evidence: readonly SourceRef[]): ReadonlyMap<string, readonly number[]> {
  const grouped = new Map<string, Set<number>>();
  for (const ref of evidence) {
    const file = toPosix(ref.file);
    const lines = grouped.get(file) ?? new Set<number>();
    if (ref.line !== undefined) lines.add(ref.line);
    grouped.set(file, lines);
  }
  return new Map(
    [...grouped.entries()].map(([file, lines]) => [file, [...lines].sort((a, b) => a - b)]),
  );
}


function renderSourceExcerpt(
  contents: string,
  evidenceLines: readonly number[],
  maxBytes: number,
  file: string,
): { readonly text: string; readonly ranges: readonly Omit<EvidenceExcerpt, 'file'>[] } {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const windows = evidenceLines.length === 0
    ? [{ startLine: 1, endLine: lines.length }]
    : mergeRanges(componentEvidenceRanges(file, contents, evidenceLines, lines.length));
  const rendered: string[] = [];
  const ranges: Array<Omit<EvidenceExcerpt, 'file'>> = [];
  let bytes = 0;

  for (const window of windows) {
    let actualStart: number | undefined;
    let actualEnd: number | undefined;
    for (let line = window.startLine; line <= window.endLine; line += 1) {
      const value = `${line.toString().padStart(6, ' ')} | ${lines[line - 1] as string}`;
      const addition = Buffer.byteLength(`${rendered.length === 0 ? '' : '\n'}${value}`);
      if (bytes + addition > maxBytes) break;
      rendered.push(value);
      bytes += addition;
      actualStart ??= line;
      actualEnd = line;
    }
    if (actualStart !== undefined && actualEnd !== undefined) {
      ranges.push({ startLine: actualStart, endLine: actualEnd });
    }
    if (bytes >= maxBytes) break;
  }

  if (ranges.length === 0 && lines.length > 0) {
    const fallback = `     1 | ${lines[0] as string}`;
    if (Buffer.byteLength(fallback) <= maxBytes) {
      return { text: fallback, ranges: [{ startLine: 1, endLine: 1 }] };
    }
  }
  const truncated = ranges.some((range, index) => {
    const expected = windows[index];
    return expected !== undefined && range.endLine < expected.endLine;
  }) || ranges.length < windows.length;
  return {
    text: `${rendered.join('\n')}${truncated ? '\n… [source excerpt truncated by docgen]' : ''}`,
    ranges,
  };
}

function mergeRanges(
  ranges: readonly Omit<EvidenceExcerpt, 'file'>[],
): readonly Omit<EvidenceExcerpt, 'file'>[] {
  const merged: Array<Omit<EvidenceExcerpt, 'file'>> = [];
  for (const range of [...ranges].sort((a, b) => a.startLine - b.startLine)) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.startLine <= previous.endLine + 1) {
      merged[merged.length - 1] = {
        startLine: previous.startLine,
        endLine: Math.max(previous.endLine, range.endLine),
      };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

/** Expand React evidence to its enclosing component, including handlers and JSX. */
function componentEvidenceRanges(
  file: string, contents: string, evidenceLines: readonly number[], lineCount: number,
): readonly Omit<EvidenceExcerpt, 'file'>[] {
  const ranges = evidenceLines.map(line => ({ startLine: Math.max(1, line - 20), endLine: Math.min(lineCount, line + 20) }));
  if (!/\.(?:tsx|jsx|ts|js|mjs|cjs)$/.test(file) || !contents.includes('<')) return ranges;
  const source = parseSourceFile(file, contents);
  walk(source, node => {
    if (!ts.isFunctionDeclaration(node) && !ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return;
    const startLine = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const endLine = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    if (!evidenceLines.some(line => line >= startLine && line <= endLine)) return;
    let hasJsx = false;
    walk(node, child => { if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) hasJsx = true; });
    if (hasJsx) ranges.push({ startLine, endLine });
  });
  return ranges;
}
