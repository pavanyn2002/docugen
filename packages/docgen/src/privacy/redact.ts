import { newCodeState, redactCodeLine } from './redact-code.js';
import { newConfigState, redactConfigLine } from './redact-config.js';
import { isConfigCredentialKey } from './redact-keys.js';
import { scrubKeyless } from './redact-keyless.js';
import { hasMarker, isPlaceholder, isReference, looksLikeSecretWord, scrubGenerated } from './redact-shape.js';

export { isCredentialKey, isSecretLikeName } from './redact-keys.js';

/**
 * Remove credentials from text before it is shown to a model.
 *
 * Layers, strictest first:
 *
 *  1. Files that exist to hold credentials are never read at all
 *     (redact-files.ts; not this module's job).
 *  2. Settings files are read default-deny: a value survives only if it is
 *     harmless by shape (redact-config.ts).
 *  3. In source code, a string literal is masked when what surrounds it says a
 *     credential belongs there (redact-code.ts).
 *  4. Credentials with no name — headers, command flags, connection strings,
 *     URL credentials — are recognised by their form, in every mode
 *     (redact-keyless.ts).
 *  5. Anything that looks machine-generated is masked wherever it is
 *     (redact-shape.ts).
 *
 * What this cannot do: recognise a secret that is an ordinary word, under a
 * name that says nothing, in source code. `greeting = "hunter"` is not
 * distinguishable from any other string.
 */

export interface RedactionResult {
  readonly text: string;
  readonly count: number;
  readonly kinds: readonly string[];
}

export interface RedactionOptions {
  /**
   * `config` for files that hold settings rather than logic; `prose` for
   * hand-written documentation; `code` (the default) for everything else.
   */
  readonly mode?: 'code' | 'config' | 'prose';
}

/** Lines longer than this are processed in pieces, so no pattern ever sees an unbounded line. */
const MAX_LINE = 2000;

/** The most lines one armoured key may span. A 16k-bit RSA key is under 250. */
const MAX_KEY_LINES = 400;

const GUTTER = /^(\s{0,12}\d{1,8} \| ?)/;

type Redact = (kind: string) => void;

function isSuspiciousProseValue(value: string): boolean {
  const bare = value.replace(/^[`"'(]+|[`"').,;:!?]+$/g, '');
  if (bare === '' || isPlaceholder(bare) || isReference(bare) || hasMarker(bare)) return false;
  if (looksLikeSecretWord(bare)) return true;
  return bare.length >= 6 && /\d/.test(bare) && !/^v?\d+(?:\.\d+){1,3}$/.test(bare);
}

/**
 * Documentation text: `password is x`, `` `token`: `x` ``, `| DB_PASSWORD | x |`.
 * The documented name always survives; only what follows it is masked.
 */
function redactProseLine(line: string, redact: Redact): string {
  let out = line.replace(
    /(`?)([A-Za-z_][A-Za-z0-9_.-]{1,80})(`?)(\s{1,3}(?:is|was|to|as)\s{1,3}|\s{0,3}[:=]\s{0,3})(`?)([^\s`|,;]{1,200})/g,
    (match: string, q1: string, name: string, q2: string, sep: string, q3: string, value: string) => {
      if (!isConfigCredentialKey(name) || !isSuspiciousProseValue(value)) return match;
      redact('named-secret');
      return `${q1}${name}${q2}${sep}${q3}[REDACTED:named-secret]`;
    },
  );

  // Table rows: a cell naming a credential, then a cell holding one token.
  if (out.includes('|')) {
    const cells = out.split('|');
    let named = false;
    for (let index = 0; index < cells.length; index += 1) {
      const cell = (cells[index] as string).trim().replace(/^`|`$/g, '');
      if (/^[A-Za-z_][A-Za-z0-9_.-]{1,80}$/.test(cell) && isConfigCredentialKey(cell)) {
        named = true;
        continue;
      }
      if (named && cell !== '' && !/\s/.test(cell) && isSuspiciousProseValue(cell)) {
        redact('named-secret');
        cells[index] = (cells[index] as string).replace(cell, '[REDACTED:named-secret]');
      }
    }
    out = cells.join('|');
  }

  out = scrubKeyless(out, { strictAssignments: false }, redact);
  return scrubGenerated(out, redact);
}

/** Cut an over-long line where a statement, pair or word ends, so pieces can be read on their own. */
function pieces(line: string): readonly string[] {
  if (line.length <= MAX_LINE) return [line];
  const parts: string[] = [];
  let start = 0;
  while (start < line.length) {
    let end = Math.min(line.length, start + MAX_LINE);
    if (end < line.length) {
      const window = line.slice(start + MAX_LINE / 2, end);
      const cut = Math.max(window.lastIndexOf(';'), window.lastIndexOf(','), window.lastIndexOf(' '));
      if (cut !== -1) end = start + MAX_LINE / 2 + cut + 1;
    }
    parts.push(line.slice(start, end));
    start = end;
  }
  return parts;
}

/** Deterministically remove credentials before model context is built. */
export function redactSecrets(input: string, options: RedactionOptions = {}): RedactionResult {
  const mode = options.mode ?? 'code';
  let count = 0;
  const kinds = new Set<string>();
  const redact: Redact = (kind) => {
    count += 1;
    kinds.add(kind);
  };

  const configState = newConfigState();
  const codeState = newCodeState();
  let keyLinesLeft = 0;
  /** In prose: the previous line named a credential (`name: DB_PASSWORD`). */
  let proseCredentialName = false;

  const lines = input.split('\n');
  const out: string[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex] as string;
    const carriage = rawLine.endsWith('\r') ? '\r' : '';
    const withoutCarriage = carriage === '' ? rawLine : rawLine.slice(0, -1);
    const gutter = GUTTER.exec(withoutCarriage)?.[1] ?? '';
    let body = withoutCarriage.slice(gutter.length);

    // Armoured key material spans lines; everything up to its END marker goes.
    if (keyLinesLeft > 0) {
      keyLinesLeft -= 1;
      out.push(gutter + carriage);
      continue;
    }
    const begin = body.indexOf('-----BEGIN ');
    if (begin !== -1) {
      const headerEnd = body.indexOf('-----', begin + 11);
      const header = headerEnd === -1 ? body.slice(begin + 11, begin + 80) : body.slice(begin + 11, headerEnd);
      // Only a real armour header opens a block: capitals and spaces between
      // the dashes. Source code that merely mentions the marker does not.
      if (headerEnd !== -1 && /^[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?$/.test(header) && body.indexOf('-----END ', begin + 11) === -1) {
        // Blank through the END marker. With no END in sight the key is taken to
        // run on, but not past a bound, so a stray header cannot blank a file.
        let span = 0;
        for (let ahead = lineIndex + 1; ahead < lines.length && ahead <= lineIndex + MAX_KEY_LINES; ahead += 1) {
          span += 1;
          if ((lines[ahead] as string).includes('-----END ')) break;
        }
        redact('private-key');
        keyLinesLeft = span;
        body = `${body.slice(0, begin)}[REDACTED:private-key]`;
        out.push(gutter + body + carriage);
        continue;
      }
    }

    if (body.trim() === '' || /^…\s*\|?$/.test(body.trim())) {
      out.push(withoutCarriage + carriage);
      continue;
    }

    let processed = '';
    for (const piece of pieces(body)) {
      // The keyless pass runs again over whatever the settings reader kept: a
      // command written as a list (`["app", "--password", "x"]`) is kept as a
      // command, and its flag value is only recognisable by the flag.
      if (mode === 'config') {
        processed += scrubKeyless(redactConfigLine(piece, configState, redact), { strictAssignments: false }, redact);
      }
      else if (mode === 'prose') {
        // A YAML-style pair pasted into text without a fence: `- name:
        // DB_PASSWORD` on one line, `value: x` on the next.
        const paired = /^(\s{0,40}(?:-\s{1,3})?value\s{0,3}[:=]\s{0,3})(["']?)([^\s"']{1,400})/i.exec(piece);
        if (paired !== null && proseCredentialName && !isReference(paired[3] as string) && !isPlaceholder(paired[3] as string)) {
          redact('named-secret');
          processed += `${paired[1] as string}${paired[2] as string}[REDACTED:named-secret]${piece.slice(paired[0].length)}`;
        } else {
          processed += redactProseLine(piece, redact);
        }
        const named = /(?:^|\s|-)name\s{0,3}[:=]\s{0,3}["'`]?([A-Za-z_][A-Za-z0-9_.-]{1,80})/i.exec(piece);
        proseCredentialName = named !== null && isConfigCredentialKey(named[1] as string);
      }
      else processed += redactCodeLine(piece, codeState, redact);
    }
    out.push(gutter + processed + carriage);
  }

  return { text: out.join('\n'), count, kinds: [...kinds].sort() };
}

/** True when a literal itself is, or contains, something that should not be printed. */
export function isCredentialLikeLiteral(value: string): boolean {
  const unquoted = value.trim().replace(/^["'`]|["'`]$/g, '');
  if (unquoted === '' || isPlaceholder(unquoted) || isReference(unquoted)) return false;
  if (/^\d{6,}$/.test(unquoted)) return true;
  if (looksLikeSecretWord(unquoted)) return true;
  let changed = false;
  const mark = (): void => {
    changed = true;
  };
  for (const piece of pieces(unquoted.replace(/\r?\n/g, ' '))) {
    scrubGenerated(scrubKeyless(piece, { strictAssignments: true }, mark), mark);
  }
  return changed;
}

const CONFIG_FILE =
  /\.(?:ya?ml|json5?|jsonc|toml|ini|cfg|conf|cnf|properties|env|tf|tfvars|hcl|plist|xml|config|csproj|props|targets|editorconfig|npmrc|yarnrc)$|(?:^|\/)(?:Dockerfile|Containerfile)[^/]*$|\.dockerfile$|(?:^|\/)\.env[^/]*$|(?:^|\/)(?:Procfile|docker-compose[^/]*|compose[^/]*|Vagrantfile|Caddyfile|nginx\.conf|inventory|hosts)$/i;
const PROSE_FILE = /\.(?:md|mdx|markdown|rst|adoc|asciidoc|txt)$|(?:^|\/)(?:README|CONTRIBUTING|CHANGELOG|NOTICE|AUTHORS)[^/]*$/i;

/** Which reading a file gets: settings files default-deny, documentation as prose, the rest as code. */
export function redactionModeFor(file: string): 'code' | 'config' | 'prose' {
  const posix = file.replace(/\\/g, '/');
  if (CONFIG_FILE.test(posix)) return 'config';
  return PROSE_FILE.test(posix) ? 'prose' : 'code';
}
