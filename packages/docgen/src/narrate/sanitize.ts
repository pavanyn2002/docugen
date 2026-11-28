/**
 * Make model-written text safe to place on a page beside trusted text.
 *
 * The guide's whole value is that a reader can tell, line by line, which text a
 * parser or a person stands behind. Text a model wrote is printed inside a
 * bullet that says `inferred`. If that text may contain a line break, it can
 * end its own bullet and start anything: a heading reading "Confirmed by a
 * developer", a bullet badged `verified`, an attribution to a real person. If
 * it may contain a code span, it can print a badge of its own. If it may
 * contain a link or an image, it can send a reader somewhere, or fetch a URL
 * the moment the page is opened. A README or code comment that talks the
 * writer model into any of that would forge the one signal the page carries.
 *
 * So model text is reduced to a single line of plain prose with inert inline
 * code, before it is stored and again when it is rendered. The function is
 * idempotent: sanitising twice gives the same text as sanitising once.
 */

/** The words only the renderer may print as a badge. */
const BADGE_WORDS: readonly string[] = ['verified', 'inferred', 'unknown'];

/** One line, no HTML, no links, no forged badge, bounded length. Inline code spans are kept. */
export function inlineText(value: string, maxLength = 1500): string {
  let text = withoutInvisibles(value).normalize('NFKC');
  // NFKC can itself produce characters this function removes (a fullwidth
  // grave accent becomes a backtick), so the look-alike pass runs on both sides.
  text = withoutInvisibles(text);
  // A backtick written as a character reference is not a code-span delimiter,
  // but it renders as a literal backtick, and `verified` in literal backticks
  // reads the same to a person. Turned into an apostrophe like the look-alikes.
  text = text.replace(/&(?:#0*96|#x0*60|grave|DiacriticalGrave);?/gi, "'");

  // A fence is a run of three or more; so is a longer code-span delimiter. One
  // backtick is the only form kept, which makes span boundaries unambiguous.
  text = text.replace(/`{2,}/g, '`').replace(/~{3,}/g, '~');
  text = text.replace(/\s+/g, ' ').trim();
  if (countOf(text, '`') % 2 !== 0) text = text.replace(/`/g, "'");

  text = withoutBadgeSpans(text);
  text = mapOutsideCode(text, neutraliseProse);
  text = text.replace(/\s+/g, ' ').trim();

  // After flattening, a leading marker can no longer start a block, but a
  // leading `#`, `>` or list marker still reads as one in some renderers.
  let previous: string;
  do {
    previous = text;
    text = text.replace(/^(?:[#\-*+=]+\s*|\d+[.)]\s+)+/, '');
  } while (text !== previous);

  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength - 1).trimEnd()}…`;
    // The cut may have landed inside a code span.
    if (countOf(text, '`') % 2 !== 0) text = text.replace(/`/g, "'");
  }
  return text;
}

/**
 * An identifier that is safe inside a shell command printed for copy-paste.
 *
 * Question ids appear in `docgen answer <slug> <id>`. Anything but lowercase
 * letters, digits and hyphens is removed, so an id cannot carry a quote, a
 * semicolon or a pipe onto a line a developer is told to run.
 */
export function safeId(value: string, fallback = 'question'): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return cleaned === '' ? fallback : cleaned;
}

function countOf(text: string, char: string): number {
  let count = 0;
  for (const current of text) if (current === char) count += 1;
  return count;
}

/** Characters that draw nothing: zero-width, joiners, bidirectional controls, soft hyphen. */
function isInvisible(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x061c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff ||
    (code >= 0xfe00 && code <= 0xfe0f)
  );
}

/** Characters that look like a backtick but are not one to a Markdown parser. */
function isBacktickLookalike(code: number): boolean {
  return (
    code === 0x00b4 ||
    code === 0x02ca ||
    code === 0x02cb ||
    code === 0x1fef ||
    code === 0x2018 ||
    code === 0x2019 ||
    code === 0x201b ||
    code === 0x2032 ||
    code === 0x2035 ||
    code === 0xff40
  );
}

/**
 * Drop invisible characters, turn every kind of line break and control
 * character into a space, and turn backtick look-alikes into apostrophes so
 * normalisation cannot promote them to real backticks.
 */
function withoutInvisibles(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (isInvisible(code)) continue;
    if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) out += ' ';
    else if (isBacktickLookalike(code)) out += "'";
    else out += char;
  }
  return out;
}

/** What a reader would see of a span's content: letters and digits only, case-folded. */
function visibleWord(content: string): string {
  return content
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function startsWithBadge(content: string): boolean {
  const word = visibleWord(content);
  return BADGE_WORDS.some((badge) => word.startsWith(badge));
}

/**
 * Unwrap any code span that would read as a badge.
 *
 * Text is already reduced to single backticks in balanced pairs, so spans are
 * simply every second segment. Unwrapping one removes a whole pair and leaves
 * the pairing of the others as it was.
 */
function withoutBadgeSpans(text: string): string {
  const segments = text.split('`');
  let out = '';
  for (const [index, segment] of segments.entries()) {
    const isCode = index % 2 === 1;
    out += isCode && !startsWithBadge(segment) ? `\`${segment}\`` : segment;
  }
  return out;
}

/** Apply a transform to the text outside code spans, leaving spans untouched. */
function mapOutsideCode(text: string, transform: (prose: string) => string): string {
  return text
    .split('`')
    .map((segment, index) => (index % 2 === 1 ? segment : transform(segment)))
    .join('`');
}

/**
 * Make prose inert.
 *
 * Links and images are reduced to their text: the renderer adds the only links
 * a guide page should carry, and an image is fetched by whoever opens the page.
 * What is left of Markdown's active characters is written as entities, which
 * display as themselves and start nothing. Entities also make this idempotent:
 * a second pass finds no bracket, pipe or backslash to escape again.
 */
function neutraliseProse(prose: string): string {
  let text = prose;
  // Images, then links, innermost first, to a fixed point.
  let before: string;
  do {
    before = text;
    text = text.replace(/!?\[([^[\]]*)\]\([^()]*(?:\([^()]*\)[^()]*)*\)/g, '$1');
    text = text.replace(/!?\[([^[\]]*)\]\[[^[\]]*\]/g, '$1');
  } while (text !== before);

  text = text
    // Schemes that run code or carry a payload when followed.
    .replace(/\b(?:javascript|vbscript|data)\s*:/gi, '')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/\|/g, '&#124;')
    // A backslash escape could re-arm a character the renderer would otherwise ignore.
    .replace(/\\/g, '&#92;');

  // Emphasis around a badge word is not the badge, but it is dressed as one.
  for (const badge of BADGE_WORDS) {
    text = text
      .replace(new RegExp(`[*_~]+(\\s*${badge})`, 'gi'), '$1')
      .replace(new RegExp(`(${badge}\\s*)[*_~]+`, 'gi'), '$1');
  }
  return text;
}
