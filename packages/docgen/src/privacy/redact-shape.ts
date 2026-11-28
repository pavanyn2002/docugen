/**
 * What a value looks like, independent of the name it sits under.
 *
 * Two questions are answered here. "Is this plainly harmless?" is what lets a
 * settings file be read on a default-deny basis without losing its structure:
 * ports, image names, paths and enum words pass, everything else is masked.
 * "Does this look machine-generated?" catches a key or token wherever it is,
 * with no name to give it away.
 *
 * Every check is anchored on a single bounded token, so the cost is linear in
 * the input however it is shaped.
 */

export const MARKER = '[REDACTED:';

export function hasMarker(value: string): boolean {
  return value.includes(MARKER);
}

/** Letter-to-digit and digit-to-letter boundaries: frequent in generated text, rare in names. */
export function digitTransitions(value: string): number {
  let count = 0;
  for (let index = 1; index < value.length; index += 1) {
    const a = value.charCodeAt(index - 1);
    const b = value.charCodeAt(index);
    const aDigit = a >= 48 && a <= 57;
    const bDigit = b >= 48 && b <= 57;
    const aLetter = (a >= 65 && a <= 90) || (a >= 97 && a <= 122);
    const bLetter = (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
    if ((aDigit && bLetter) || (aLetter && bDigit)) count += 1;
  }
  return count;
}

function classes(value: string): { upper: boolean; lower: boolean; digit: boolean; symbol: boolean } {
  let upper = false;
  let lower = false;
  let digit = false;
  let symbol = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 65 && code <= 90) upper = true;
    else if (code >= 97 && code <= 122) lower = true;
    else if (code >= 48 && code <= 57) digit = true;
    else symbol = true;
  }
  return { upper, lower, digit, symbol };
}

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * A word that reads as a password or token rather than a name: mixed letters
 * and digits with several boundaries between them. Used only where the
 * context already says a credential is expected.
 */
export function looksLikeSecretWord(value: string): boolean {
  if (value.length < 6) return false;
  const kinds = classes(value);
  if (!kinds.digit && !kinds.symbol) return false;
  if (kinds.digit && (kinds.upper || kinds.lower) && digitTransitions(value) >= 2) return true;
  if (kinds.upper && kinds.lower && kinds.digit) return true;
  return kinds.symbol && /[!@#$%^&*+=~]/.test(value) && (kinds.upper || kinds.lower);
}

const VENDOR_TOKEN =
  /^(?:AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|gl(?:pat|rt|cbt|dt|ft|soat)-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{32,}|do[or]_v1_[a-f0-9]{32,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|key-[a-f0-9]{32}|SK[0-9a-f]{32}|AC[0-9a-f]{32}|AIza[0-9A-Za-z_-]{35}|ya29\.[A-Za-z0-9_.-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}|shp(?:at|ss|ca|pa)_[a-f0-9]{32}|sq0[a-z]{3}-[A-Za-z0-9_-]{22,}|EAA[A-Za-z0-9]{24,}|dckr_pat_[A-Za-z0-9_-]{20,}|vault:v\d+:[A-Za-z0-9+/=]{16,}|hv[sb]\.[A-Za-z0-9_-]{20,})$/;

/** Characters a token of interest is made of. */
function isTokenChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 45 || // -
    code === 43 || // +
    code === 47 || // /
    code === 61 || // =
    code === 46 || // .
    code === 58 // : (vault:v1:...)
  );
}

/** Why a token looks generated, or undefined when it does not. */
export function generatedKind(token: string): string | undefined {
  if (token.length < 16 || token.length > 4096) return undefined;
  const trimmed = token.replace(/^[.:/=+-]+|[.:/=+-]+$/g, '');
  if (trimmed.length < 16) return undefined;
  if (VENDOR_TOKEN.test(trimmed)) return trimmed.startsWith('eyJ') ? 'jwt' : 'known-token';

  // Paths, dotted names and `key:value` pairs are not single tokens.
  if (trimmed.includes(':') || trimmed.includes('.')) return undefined;

  if (!trimmed.includes('/')) {
    if (/^[0-9a-f]{32,}$/i.test(trimmed) && /\d/.test(trimmed) && /[a-f]/i.test(trimmed)) return 'hex-token';
    if (trimmed.length < 20) return undefined;
    const kinds = classes(trimmed);
    if (!kinds.digit || !(kinds.upper || kinds.lower)) return undefined;
    if (digitTransitions(trimmed) >= 4) return 'high-entropy';
    if (trimmed.length >= 24 && kinds.upper && kinds.lower && entropy(trimmed) >= 4.3) return 'high-entropy';
    return undefined;
  }

  // Forty base64 characters with slashes: the shape of an AWS secret access key.
  if (trimmed.length === 40 && /^[A-Za-z0-9+/]+$/.test(trimmed)) {
    const kinds = classes(trimmed.replace(/[+/]/g, ''));
    if (kinds.upper && kinds.lower && kinds.digit) return 'known-token';
  }
  return undefined;
}

/**
 * Mask every generated-looking token on a line. One pass, one token at a time.
 */
export function scrubGenerated(line: string, onRedact: (kind: string) => void): string {
  let out = '';
  let index = 0;
  while (index < line.length) {
    if (!isTokenChar(line.charCodeAt(index))) {
      out += line[index];
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < line.length && isTokenChar(line.charCodeAt(end))) end += 1;
    const token = line.slice(index, end);
    // `[REDACTED:kind]` is ours; its inside must not be re-read as a token.
    const insideMarker = out.endsWith('[') && token.startsWith('REDACTED:');
    const kind = insideMarker ? undefined : generatedKind(token);
    if (kind === undefined) {
      out += token;
    } else {
      onRedact(kind);
      out += `[REDACTED:${kind}]`;
    }
    index = end;
  }
  return out;
}

// ── benign shapes ────────────────────────────────────────────────────────────

const BOOLEAN = /^(?:true|false|null|none|nil|undefined|yes|no|on|off|~)$/i;
const NUMBER = /^-?\d{1,6}(?:\.\d{1,6})?%?$/;
const DURATION = /^\d{1,6}(?:\.\d{1,3})?(?:ns|us|ms|s|m|h|d|w|y|Ki|Mi|Gi|Ti|k|K|M|G|T|kb|mb|gb|tb|KB|MB|GB|TB|B|b|px|em|rem|x)$/;
const VERSION = /^(?:[~^]|[<>]=?|==?|~>|!=)?\s?v?\d{1,5}(?:\.(?:\d{1,5}|x|\*)){0,3}(?:[-+][A-Za-z0-9.]{1,30})?$/;
const PORT_MAP = /^(?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:)?\d{1,5}(?::\d{1,5})?(?:\/(?:tcp|udp))?$/;
const CRON_FIELD = /^[0-9*/,?LW#-]{1,30}$/;
const OPERATOR = /^(?:==|!=|===|!==|&&|\|\||<=|>=|<|>|!|=|\+|-|\*|\/|\||&|->|=>|::|\.\.\.)$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,80}$/;
const LOWER_NAME = /^[a-z_][a-z_]{0,80}$/;

/** `${NAME}`, `$NAME`, `${{ secrets.X }}`, `{{ .Values.x }}`, `%NAME%`, Terraform references. */
export function isReference(value: string): boolean {
  const text = value.trim();
  if (text === '') return false;

  const dollar = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(text);
  if (dollar !== null) return ENV_NAME.test(dollar[1] as string) || LOWER_NAME.test(dollar[1] as string);
  if (/^%[A-Z_][A-Z0-9_]*%$/.test(text)) return true;

  const templated = /^\$?\{\{\s*([^{}]{1,200}?)\s*\}\}$/.exec(text);
  if (templated !== null) return isTemplateExpression(templated[1] as string);

  if (/^(?:var|local|module|data|each|count|self|path|terraform|aws_[a-z0-9_]+|random_[a-z0-9_]+|google_[a-z0-9_]+|azurerm_[a-z0-9_]+)\.[A-Za-z0-9_.[\]"*-]{1,200}$/.test(text)) {
    return true;
  }
  return false;
}

function isTemplateExpression(expression: string): boolean {
  // The names a template expression is built from must be names, not a value
  // dressed up in braces: `{{ .Values.db.password }}` yes, `{{Sup3rS3cretPw}}` no.
  const words = expression.split(/[\s|()"',]+/).filter(Boolean);
  if (words.length === 0) return false;
  let sawPath = false;
  for (const word of words) {
    if (OPERATOR.test(word)) continue;
    const bare = word.replace(/^[.$]/, '');
    if (bare === '') continue;
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(bare)) return false;
    if (digitTransitions(bare) >= 2) return false;
    if (word.includes('.') || ENV_NAME.test(bare) || LOWER_NAME.test(bare)) sawPath = true;
    else if (/[A-Z]/.test(bare) && /\d/.test(bare)) return false;
  }
  return sawPath;
}

/** Text that stands in for a value: `changeme`, `<your-token>`, `xxxx`. */
export function isPlaceholder(value: string): boolean {
  const text = value.trim();
  if (text === '') return true;
  if (/^(?:changeme|change-me|change_me|todo|tbd|replace-me|replace_me|replaceme|example|placeholder|redacted|dummy|none|n\/a|null)$/i.test(text)) return true;
  if (/^(?:x{3,}|\*{3,}|\.{3,}|-{1,3}|_{3,}|0{3,})$/i.test(text)) return true;
  if (/^<[A-Za-z][A-Za-z _-]{0,60}>$/.test(text)) return true;
  if (/^your[-_ ][a-z][a-z _-]{0,40}$/i.test(text) && !/\d/.test(text)) return true;
  return hasMarker(text) && text.replace(/\[REDACTED:[a-z-]+\]/g, '').trim() === '';
}

function isUrlWithoutCredentials(text: string): boolean {
  const match = /^([a-z][a-z0-9+.-]{1,20}):\/\/([^\s/?#@]{1,255})(\/[^\s?#@]{0,1000})?$/i.exec(text);
  if (match === null) return false;
  const host = match[2] as string;
  return /^[A-Za-z0-9.\-_:[\]${}]+$/.test(host) && !isGeneratedSegment(match[3] ?? '');
}

function isGeneratedSegment(pathText: string): boolean {
  return pathText.split('/').some((segment) => segment.length >= 20 && generatedKind(segment) !== undefined);
}

function isPathLike(text: string): boolean {
  if (!/^[A-Za-z0-9_.~*${}:\\/\-[\]]{1,400}$/.test(text)) return false;
  if (!/[/\\]/.test(text) && !/^\.{1,2}$/.test(text) && !/\*\.[a-z]/.test(text)) return false;
  return !text.split(/[/\\:]/).some((segment) => digitTransitions(segment) >= 3 && segment.length >= 8);
}

function isImageOrActionRef(text: string): boolean {
  // `postgres:16`, `ghcr.io/org/app:1.2@sha256:…`, `actions/checkout@v4`.
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}(?::[A-Za-z0-9._-]{1,128})?@sha256:[a-f0-9]{64}$/.test(text)) return true;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\/[A-Za-z0-9._/-]{1,200}@[A-Za-z0-9._/-]{1,100}$/.test(text)) {
    const ref = text.slice(text.lastIndexOf('@') + 1);
    return /^[0-9a-f]{40}$/.test(ref) || digitTransitions(ref) < 3;
  }
  return false;
}

/** A single word that is a name or an enum, not a value someone invented to be secret. */
export function isPlainWord(text: string): boolean {
  if (text.length === 0 || text.length > 80) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.\-+#]*$/.test(text)) return false;
  const kinds = classes(text);
  if (!kinds.digit) return true;
  return digitTransitions(text) < 3;
}

function isBenignToken(token: string): boolean {
  const text = token;
  if (text === '') return true;
  if (hasMarker(text)) return isPlaceholder(text) || /^[^[]*(?:\[REDACTED:[a-z-]+\][^[]*)+$/.test(text);
  if (BOOLEAN.test(text) || NUMBER.test(text) || DURATION.test(text) || VERSION.test(text)) return true;
  if (PORT_MAP.test(text) || CRON_FIELD.test(text) || OPERATOR.test(text)) return true;
  if (isReference(text)) return true;
  if (isImageOrActionRef(text) || isUrlWithoutCredentials(text)) return true;
  if (/^--?[A-Za-z][A-Za-z0-9-]{0,40}(?:=[A-Za-z0-9_./:-]{0,80})?$/.test(text)) {
    const eq = text.indexOf('=');
    return eq === -1 || isBenignToken(text.slice(eq + 1));
  }
  if (isPlainWord(text)) return true;
  return isPathLike(text);
}

/**
 * Whether a whole value is harmless by its shape alone.
 *
 * A value may be several words: a description, a command, a list. Each word
 * must be harmless, with light punctuation and quotes around it ignored.
 */
export function isBenignValue(value: string): boolean {
  const text = value.trim();
  if (text.length === 0) return true;
  if (text.length > 600) return false;
  if (isBenignToken(text)) return true;

  const words = text.split(/[\s,;]+/).filter(Boolean);
  if (words.length > 60) return false;
  for (const raw of words) {
    const word = raw.replace(/^[("'`[{]+|[)"'`\]}.,:;!?]+$/g, '');
    if (word === '' || isBenignToken(word)) continue;
    // `key=value` inside a list of words.
    const eq = word.indexOf('=');
    if (eq > 0 && isPlainWord(word.slice(0, eq)) && isBenignToken(word.slice(eq + 1))) continue;
    return false;
  }
  return true;
}
