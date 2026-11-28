import fg from 'fast-glob';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sourceLink } from '../../render/markdown.js';
import type { SourceRef } from '../../types/core.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { isReadableEvidence } from '../evidence.js';
import { GUIDE_DIR } from '../render.js';
import type { EvidenceRequest, PlanContext } from '../types.js';

/**
 * Helpers shared by the unit planners.
 *
 * Planners are deterministic and model-free: they decide which units exist,
 * what each must establish, and which source to show. Nothing here reads model
 * output, so a plan is reproducible from the repository alone.
 */

/**
 * A readable identifier that is also unique.
 *
 * Reducing `/a/b`, `/a-b` and `/a_b` to letters and hyphens gives all three the
 * same name, and cutting a long path at a fixed length does the same to two
 * files that share their first ninety characters. Whenever the readable form
 * has lost anything, a short hash of the exact input is appended, so two
 * different subjects can never share an identity.
 */
function readableUnique(parts: readonly string[], maxLength: number, fallback: string): string {
  const exact = parts.filter((part) => part !== '').join('-');
  const readable = exact
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // Only a single part that is already in its final form goes unhashed. With
  // several parts the join is itself lossy: ('api', 'orders', '2') and
  // ('api', 'orders-2') read the same once joined.
  if (parts.length === 1 && readable === exact && readable !== '' && readable.length <= maxLength) return readable;

  const hash = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 8);
  const head = readable.slice(0, maxLength - 9).replace(/-+$/g, '');
  return `${head === '' ? fallback : head}-${hash}`;
}

/** A filesystem-safe unit slug. Every guide unit is prefixed so it cannot collide with a surface slug. */
export function unitSlug(...parts: readonly string[]): string {
  return `guide-${readableUnique(parts, 90, 'unit')}`;
}

/** A section id safe to round-trip through a model: lowercase letters, digits and hyphens. */
export function sectionId(...parts: readonly string[]): string {
  return readableUnique(parts, 120, 'section');
}

/**
 * Repository text as inline code that cannot escape its span.
 *
 * Headings and fact lines are printed beside a `verified` badge, so nothing in
 * them may be able to end the line or the span and start something else. A
 * route can legally contain a backtick, and a file name almost anything. The
 * fence is made one backtick longer than the longest run inside, which is the
 * CommonMark rule for quoting text that contains backticks; control characters
 * and line breaks become spaces.
 */
export function codeSpan(value: string): string {
  let text = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const breaking = code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029;
    text += breaking ? ' ' : char;
  }
  text = text.replace(/ {2,}/g, ' ').trim();
  if (text === '') return '` `';

  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  if (longest === 0) return `\`${text}\``;
  const fence = '`'.repeat(longest + 1);
  // Padding is required when the content starts or ends with a backtick.
  return `${fence} ${text} ${fence}`;
}

/** Repository text placed in prose outside a code span: one line, with Markdown's active characters inert. */
export function plainText(value: string): string {
  return codeSpan(value).replace(/^`+ ?| ?`+$/g, '').replace(/[`*_[\]<>|\\]/g, (char) => `&#${char.codePointAt(0)};`);
}

/** A markdown link to source, relative to where guide pages are written. */
export function guideLink(context: PlanContext, ref: SourceRef | undefined): string {
  return sourceLink(ref, `${toPosix(context.run.config.outDir)}/${GUIDE_DIR}`);
}

/** An evidence request for the lines around a source reference. */
export function evidenceAt(ref: SourceRef | undefined): readonly EvidenceRequest[] {
  if (ref === undefined) return [];
  return [{ file: toPosix(ref.file), ...(ref.line === undefined ? {} : { lines: [ref.line] }) }];
}

/**
 * Repo-relative files matching the globs, honouring the configured excludes.
 *
 * Sorted, capped, and stripped of anything that must never reach a model, so a
 * planner cannot widen what is disclosed by matching a broad pattern.
 */
export async function findFiles(
  context: PlanContext,
  patterns: readonly string[],
  options: { readonly limit?: number; readonly deep?: number } = {},
): Promise<readonly string[]> {
  const found = await fg([...patterns], {
    cwd: context.root,
    ignore: [...context.run.config.effectiveExclude],
    onlyFiles: true,
    dot: true,
    followSymbolicLinks: false,
    ...(options.deep === undefined ? {} : { deep: options.deep }),
  });
  return found
    .map(toPosix)
    .filter((file) => isReadableEvidence(file) && !isTestFile(file))
    .sort((a, b) => a.split('/').length - b.split('/').length || compareStrings(a, b))
    .slice(0, options.limit ?? 20);
}

const TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|fixtures|e2e|spec|cypress|playwright)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$|(?:^|\/)test_[^/]+\.py$|Tests?\.(?:java|kt|cs)$/i;

/**
 * Whether a file is test code.
 *
 * Tests describe how the code is exercised, not how the product behaves, and a
 * mocked guard in a test reads exactly like a real one. They are kept out of
 * what the guide is written from.
 */
export function isTestFile(file: string): boolean {
  return TEST_FILE.test(toPosix(file));
}

export async function fileExists(context: PlanContext, relative: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(context.root, relative))).isFile();
  } catch {
    return false;
  }
}

/** Split a list into consecutive batches of at most `size`. */
export function batches<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}
