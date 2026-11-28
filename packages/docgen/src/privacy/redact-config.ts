import { isConfigCredentialKey, isSecretReferenceKey, tokensOf } from './redact-keys.js';
import { scrubKeyless } from './redact-keyless.js';
import { hasMarker, isBenignValue, isPlaceholder, isReference, scrubGenerated } from './redact-shape.js';

/**
 * Settings files, read on a default-deny basis.
 *
 * In YAML, JSON, TOML, properties, Terraform, Dockerfiles and the like, the
 * right-hand side of every key is a literal. Trying to recognise which of
 * those literals are secrets means keeping a list of every name a secret has
 * ever been given, in every structure a format allows, and the list is always
 * one entry short. So the question is turned round: a value is kept only when
 * it is plainly harmless by its shape — a port, an image, a path, an enum word,
 * a reference to a variable — and everything else is masked.
 *
 * Keys, nesting, comments and line count are preserved, so the result still
 * shows which services, images, jobs and settings exist, and line numbers in
 * citations stay true.
 */

type Redact = (kind: string) => void;

export interface ConfigState {
  /** Inside a block scalar (`key: |`): lines deeper than `indent` belong to `key`. */
  block?: { readonly indent: number; readonly key: string };
  /** Keys that opened a nested mapping or list, innermost last. */
  parents: { readonly indent: number; readonly key: string }[];
  /** The `name:` of the current list entry, for a following `value:`. */
  entry?: { readonly column: number; readonly name: string };
  /** Inside `variable "x" { … }`: `default` there is the value of `x`. */
  terraformVariable?: { readonly indent: number; readonly name: string };
}

export function newConfigState(): ConfigState {
  return { parents: [] };
}

const COMMAND_KEYS: ReadonlySet<string> = new Set([
  'RUN', 'SCRIPT', 'COMMAND', 'COMMANDS', 'CMD', 'ENTRYPOINT', 'ARGS', 'TEST', 'EXEC', 'SHELL',
  'BEFORE_SCRIPT', 'AFTER_SCRIPT', 'SCRIPTS', 'STEPS', 'INSTALL', 'BUILD', 'START', 'DEPLOY', 'RELEASE',
  'PREDEPLOY', 'POSTDEPLOY', 'WEB', 'WORKER', 'HEALTHCHECK', 'INLINE', 'PROVISIONER',
]);

/** Keys of a mapping whose children name a secret rather than hold one. */
const REFERENCE_PARENTS: ReadonlySet<string> = new Set([
  'SECRETKEYREF', 'CONFIGMAPKEYREF', 'SECRETREF', 'VALUEFROM', 'ENVFROM', 'IMAGEPULLSECRETS', 'SECRET',
  'SECRETS', 'FIELDREF', 'RESOURCEFIELDREF', 'EXISTINGSECRET', 'SECRETSTOREREF', 'REMOTEREF',
]);

/** Credential nouns that also name ordinary settings: `auth: basic`, `session: redis`. */
const SOFT_NOUNS: ReadonlySet<string> = new Set([
  'AUTH', 'AUTHORIZATION', 'AUTHORISATION', 'SESSION', 'COOKIE', 'HASH', 'CERT', 'CERTIFICATE',
  'CONNECTION', 'CONN', 'LICENSE', 'LICENCE', 'PRIVATE', 'SIGNING', 'SIGNATURE', 'KEYSTORE', 'TRUSTSTORE',
]);

const HARD_NOUN = /^(?:SECRET|SECRETS|TOKEN|TOKENS|PASSWORD|PASSWORDS|PASSWD|PASS|PWD|PW|PASSPHRASE|PIN|OTP|CREDENTIAL|CREDENTIALS|CRED|CREDS|APIKEY|BEARER|JWT|DSN|SAS|PAT|SALT|SEED|WEBHOOK|KEY|KEYS|HTPASSWD)$/;

function isSoftCredentialKey(key: string): boolean {
  const tokens = tokensOf(key);
  return tokens.some((token) => SOFT_NOUNS.has(token)) && !tokens.some((token) => HARD_NOUN.test(token) || /PASSWORD|SECRET|TOKEN/.test(token));
}

function isCommandKey(key: string): boolean {
  const tokens = tokensOf(key);
  const joined = tokens.join('_');
  return COMMAND_KEYS.has(joined) || (tokens.length > 0 && COMMAND_KEYS.has(tokens[tokens.length - 1] as string) && tokens.length <= 3);
}

/** A command line: kept, with every keyless credential form and generated token masked. */
function scrubCommand(text: string, redact: Redact): string {
  return scrubGenerated(scrubKeyless(text, { strictAssignments: true }, redact), redact);
}

interface DecideOptions {
  /** The nearest enclosing key names a secret reference, e.g. `secretKeyRef`. */
  readonly parentIsReference: boolean;
}

/** The text a value is replaced with, or the value itself when it may stay. */
/** `name[:tag][@sha256:digest]`, optionally with a registry and path, and no userinfo. */
const IMAGE_REFERENCE =
  /^[a-z0-9][a-z0-9._-]{0,127}(?::\d{1,5})?(?:\/[a-z0-9][a-z0-9._-]{0,127}){0,6}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

function decide(key: string, value: string, options: DecideOptions, redact: Redact): string {
  const trimmed = value.trim();
  if (trimmed === '' || (hasMarker(trimmed) && isPlaceholder(trimmed))) return value;
  if (/^(?:true|false|null|~|yes|no|on|off)$/i.test(trimmed)) return value;
  if (isCommandKey(key)) return scrubCommand(value, redact);
  // `image: node:20-alpine`. Without a registry path a `name:tag` looks like
  // `user:password`, so it is accepted only under a key that says it is an image.
  if (/^(?:image|base[-_]?image|from)$/i.test(key) && IMAGE_REFERENCE.test(trimmed.replace(/^["']|["']$/g, ''))) return value;

  if (isConfigCredentialKey(key)) {
    if (isReference(trimmed) || isPlaceholder(trimmed)) return value;
    const defaulted = /^(\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=?+])(.{0,2000})\}$/.exec(trimmed);
    if (defaulted !== null) {
      const fallback = defaulted[2] as string;
      if (isReference(fallback) || isPlaceholder(fallback)) return value;
      redact('named-secret');
      return `${defaulted[1] as string}[REDACTED:named-secret]}`;
    }
    if (isSecretReferenceKey(key) || options.parentIsReference) {
      const cleaned = scrubCommand(value, redact);
      if (isBenignValue(cleaned)) return cleaned;
    } else if (isSoftCredentialKey(key) && /^[a-z][a-z0-9-]{0,24}$/.test(trimmed) && !/\d.*[a-z].*\d/.test(trimmed)) {
      return value;
    }
    redact('named-secret');
    return '[REDACTED:named-secret]';
  }

  const cleaned = scrubCommand(value, redact);
  if (isBenignValue(cleaned)) return cleaned;
  redact('value');
  return '[REDACTED:value]';
}

function indentOf(line: string): number {
  let index = 0;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
  return index;
}

/** Index of the quote that closes the one at `open`, honouring backslash escapes; -1 when unclosed. */
function closingQuote(text: string, open: number): number {
  const quote = text[open];
  for (let index = open + 1; index < text.length; index += 1) {
    if (text[index] === '\\' && quote !== "'") index += 1;
    else if (text[index] === quote) return index;
  }
  return -1;
}

interface Separator {
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly valueStart: number;
  readonly key: string;
}

/**
 * Locate `key: value`, `key = value`, `key=value` or `"key": value` in a line
 * body that starts at `from`. A key is one token, or one quoted string.
 */
function findSeparator(line: string, from: number): Separator | undefined {
  let keyStart = from;
  let keyEnd: number;
  let cursor: number;

  const first = line[from];
  if (first === '"' || first === "'") {
    const close = closingQuote(line, from);
    if (close === -1) return undefined;
    keyStart = from + 1;
    keyEnd = close;
    cursor = close + 1;
  } else {
    cursor = from;
    while (cursor < line.length && cursor - from <= 200) {
      const char = line[cursor] as string;
      if (char === '=' || char === ' ' || char === '\t' || char === '{' || char === '[' || char === '"' || char === "'") break;
      if (char === ':' && (cursor + 1 >= line.length || line[cursor + 1] === ' ' || line[cursor + 1] === '\t')) break;
      cursor += 1;
    }
    keyEnd = cursor;
    if (keyEnd === from || cursor - from > 200) return undefined;
  }

  while (cursor < line.length && (line[cursor] === ' ' || line[cursor] === '\t')) cursor += 1;
  const sep = line[cursor];
  if (sep !== ':' && sep !== '=') return undefined;
  if (sep === '=' && line[cursor + 1] === '=') return undefined;
  if (sep === ':' && cursor + 1 < line.length && !/[\s"'[{]/.test(line[cursor + 1] as string) && first !== '"' && first !== "'") {
    return undefined;
  }
  let valueStart = cursor + 1;
  if (line[valueStart] === '>') valueStart += 1; // `=>`
  while (valueStart < line.length && (line[valueStart] === ' ' || line[valueStart] === '\t')) valueStart += 1;
  return { keyStart, keyEnd, valueStart, key: line.slice(keyStart, keyEnd) };
}

/** Where a simple scalar value ends: before a trailing comment, comma or semicolon. */
function scalarBounds(line: string, start: number): { innerStart: number; innerEnd: number } {
  let innerStart = start;
  // YAML anchors and tags: `&name value`, `!!str value`, `!Ref value`.
  for (let guard = 0; guard < 3; guard += 1) {
    const tag = /^(?:&[A-Za-z0-9_-]{1,60}|![!A-Za-z0-9_:.-]{0,60})[ \t]+/.exec(line.slice(innerStart, innerStart + 80));
    if (tag === null) break;
    innerStart += tag[0].length;
  }

  const opener = line[innerStart];
  if (opener === '"' || opener === "'" || opener === '`') {
    const close = closingQuote(line, innerStart);
    if (close !== -1) return { innerStart: innerStart + 1, innerEnd: close };
    return { innerStart: innerStart + 1, innerEnd: line.length };
  }

  let innerEnd = line.length;
  // A comment starts at ` #` or ` //`; a `#` inside a value is part of it.
  const comment = /[ \t](?:#|\/\/)/.exec(line.slice(innerStart));
  if (comment !== null) innerEnd = innerStart + comment.index;
  while (innerEnd > innerStart && /[\s,;]/.test(line[innerEnd - 1] as string)) innerEnd -= 1;
  return { innerStart, innerEnd };
}

const HCL_BLOCK = /^(?:variable|locals|resource|provider|module|data|output|terraform|backend|provisioner|connection|lifecycle|dynamic|required_providers)\b[^={}]{0,200}\{\s*$/;
const DOCKER_INSTRUCTION = /^(ENV|ARG|RUN|CMD|ENTRYPOINT|HEALTHCHECK|LABEL|FROM|COPY|ADD|EXPOSE|WORKDIR|USER|VOLUME|SHELL|ONBUILD|STOPSIGNAL|MAINTAINER)[ \t]+/;

/** Mask the values of `K=V K2=V2` and `K value` forms after ENV, ARG or LABEL. */
function scrubDockerPairs(rest: string, redact: Redact): string {
  if (!rest.includes('=')) {
    const space = /^([A-Za-z_][A-Za-z0-9_.-]{0,120})([ \t]+)(.+)$/.exec(rest);
    if (space === null) return rest;
    return `${space[1] as string}${space[2] as string}${decide(space[1] as string, space[3] as string, { parentIsReference: false }, redact)}`;
  }
  let out = '';
  let cursor = 0;
  const pair = /([A-Za-z_][A-Za-z0-9_.-]{0,120})=/g;
  for (let match = pair.exec(rest); match !== null; match = pair.exec(rest)) {
    if (match.index > 0 && !/[\s]/.test(rest[match.index - 1] as string)) continue;
    const valueStart = match.index + match[0].length;
    const opener = rest[valueStart];
    let innerStart = valueStart;
    let innerEnd: number;
    if (opener === '"' || opener === "'") {
      const close = closingQuote(rest, valueStart);
      innerStart = valueStart + 1;
      innerEnd = close === -1 ? rest.length : close;
    } else {
      innerEnd = valueStart;
      while (innerEnd < rest.length && !/\s/.test(rest[innerEnd] as string)) innerEnd += 1;
    }
    const replaced = decide(match[1] as string, rest.slice(innerStart, innerEnd), { parentIsReference: false }, redact);
    out += rest.slice(cursor, innerStart) + replaced;
    cursor = innerEnd;
    pair.lastIndex = Math.max(innerEnd, valueStart);
  }
  return out + rest.slice(cursor);
}

/** XML: attribute values and single-line element text. */
function scrubXmlLine(line: string, state: ConfigState, indent: number, redact: Redact): string {
  const none = { parentIsReference: false };
  let out = line.replace(
    /([A-Za-z_:][A-Za-z0-9_:.-]{0,80})(\s{0,3}=\s{0,3})(["'])([^"'<>]{0,2000})\3/g,
    (_match: string, name: string, eq: string, quote: string, value: string) =>
      `${name}${eq}${quote}${decide(name, value, none, redact)}${quote}`,
  );
  out = out.replace(
    /<([A-Za-z_][A-Za-z0-9_:.-]{0,80})((?:\s[^<>]{0,2000})?)>([^<>]{1,2000})<\/\1>/g,
    (_match: string, tag: string, attrs: string, text: string) =>
      `<${tag}${attrs}>${decide(tag, text, none, redact)}</${tag}>`,
  );
  // `<password>` on its own line: the text on the following lines belongs to it.
  const opening = /^\s*<([A-Za-z_][A-Za-z0-9_:.-]{0,80})(?:\s[^<>]{0,400})?>\s*$/.exec(out);
  if (opening !== null) state.parents.push({ indent, key: opening[1] as string });
  return out;
}

type Token =
  | { readonly kind: 'string'; readonly start: number; readonly end: number; readonly text: string }
  | { readonly kind: 'bare'; readonly start: number; readonly end: number; readonly text: string }
  | { readonly kind: 'punct'; readonly start: number; readonly end: number; readonly text: string };

function tokenise(line: string, from: number): readonly Token[] {
  const tokens: Token[] = [];
  let index = from;
  while (index < line.length && tokens.length < 4000) {
    const char = line[index] as string;
    if (char === ' ' || char === '\t') {
      index += 1;
    } else if (char === '"' || char === "'") {
      const close = closingQuote(line, index);
      const end = close === -1 ? line.length : close;
      tokens.push({ kind: 'string', start: index + 1, end, text: line.slice(index + 1, end) });
      index = end + 1;
    } else if ('{}[],'.includes(char)) {
      tokens.push({ kind: 'punct', start: index, end: index + 1, text: char });
      index += 1;
    } else if (char === '=' || (char === ':' && (index + 1 >= line.length || /[\s"'[{]/.test(line[index + 1] as string)))) {
      tokens.push({ kind: 'punct', start: index, end: index + 1, text: ':' });
      index += char === '=' && line[index + 1] === '>' ? 2 : 1;
    } else {
      let end = index;
      while (end < line.length) {
        const next = line[end] as string;
        if (' \t{}[],"\'='.includes(next)) break;
        if (next === ':' && (end + 1 >= line.length || /[\s"'[{]/.test(line[end + 1] as string))) break;
        end += 1;
      }
      if (end === index) end = index + 1;
      tokens.push({ kind: 'bare', start: index, end, text: line.slice(index, end) });
      index = end;
    }
  }
  return tokens;
}

/** JSON objects, YAML flow maps and HCL one-liners: several keys and values on one line. */
function scrubStructured(line: string, from: number, outerKey: string, parentIsReference: boolean, redact: Redact): string {
  const tokens = tokenise(line, from);
  const frames: { key: string; entry?: string; array: boolean }[] = [{ key: outerKey, array: false }];
  let currentKey: string | undefined;
  let out = '';
  let cursor = 0;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    const frame = frames[frames.length - 1] as { key: string; entry?: string; array: boolean };

    if (token.kind === 'punct') {
      if (token.text === '{' || token.text === '[') {
        frames.push({ key: currentKey ?? frame.key, array: token.text === '[' });
        currentKey = undefined;
      } else if (token.text === '}' || token.text === ']') {
        if (frames.length > 1) frames.pop();
        currentKey = undefined;
      } else if (token.text === ',') {
        currentKey = undefined;
      }
      continue;
    }

    const next = tokens[index + 1];
    const isKey = !frame.array && currentKey === undefined && next?.kind === 'punct' && next.text === ':';
    if (isKey) {
      currentKey = token.text;
      index += 1;
      continue;
    }

    let effective = currentKey ?? frame.key;
    if (currentKey !== undefined && /^name$/i.test(currentKey)) frame.entry = token.text;
    if (currentKey !== undefined && /^(?:value|default)$/i.test(currentKey) && frame.entry !== undefined) effective = frame.entry;

    const replaced = decide(effective, token.text, { parentIsReference }, redact);
    if (replaced !== token.text) {
      out += line.slice(cursor, token.start) + replaced;
      cursor = token.end;
    }
  }
  return out + line.slice(cursor);
}

function popParents(state: ConfigState, indent: number, listItem: boolean): void {
  while (state.parents.length > 0) {
    const top = state.parents[state.parents.length - 1] as { indent: number; key: string };
    // A YAML list may sit at the same indent as the key that owns it.
    if (top.indent < indent || (listItem && top.indent === indent)) break;
    state.parents.pop();
  }
  if (state.entry !== undefined && indent < state.entry.column) delete state.entry;
  if (state.terraformVariable !== undefined && indent <= state.terraformVariable.indent) delete state.terraformVariable;
}

function nearestParent(state: ConfigState): string {
  return state.parents.length === 0 ? '' : (state.parents[state.parents.length - 1] as { key: string }).key;
}

function parentIsReference(state: ConfigState): boolean {
  return state.parents.slice(-2).some((parent) => REFERENCE_PARENTS.has(tokensOf(parent.key).join('')));
}

/**
 * Redact one line of a settings file. `line` has no line terminator and no
 * excerpt gutter. The state carries what earlier lines established.
 */
export function redactConfigLine(line: string, state: ConfigState, redact: Redact): string {
  const indent = indentOf(line);
  const content = line.slice(indent);

  if (state.block !== undefined) {
    if (content === '') return line;
    if (indent > state.block.indent) {
      return line.slice(0, indent) + decide(state.block.key, content, { parentIsReference: false }, redact);
    }
    delete state.block;
  }
  if (content === '') return line;

  // Comments are prose: they are searched for credentials, not parsed.
  if (content.startsWith('#') || content.startsWith('//') || content.startsWith('<!--') || content.startsWith(';')) {
    return scrubCommand(line, redact);
  }

  const docker = DOCKER_INSTRUCTION.exec(content);
  if (docker !== null) {
    const head = line.slice(0, indent) + docker[0];
    const rest = content.slice(docker[0].length);
    const instruction = docker[1] as string;
    if (instruction === 'ENV' || instruction === 'ARG' || instruction === 'LABEL') return head + scrubDockerPairs(rest, redact);
    return head + scrubCommand(rest, redact);
  }

  // Structure-only lines: braces, brackets, section headers, document markers.
  if (/^[\]})\s,;]+$/.test(content) || /^(?:---|\.\.\.)\s*$/.test(content)) {
    popParents(state, indent + 1, false);
    if (/^[\]}]/.test(content)) popParents(state, indent, false);
    return line;
  }
  if (/^\[{1,2}[A-Za-z0-9_ .:"'*/-]{1,200}\]{1,2}\s*(?:[#;].*)?$/.test(content)) {
    state.parents.length = 0;
    return line;
  }

  if (content.startsWith('<')) {
    popParents(state, indent, false);
    return scrubXmlLine(line, state, indent, redact);
  }

  // Terraform block headers: `variable "db_password" {`.
  if (HCL_BLOCK.test(content)) {
    popParents(state, indent, false);
    const variable = /^variable\s+"([^"]{1,120})"/.exec(content);
    if (variable !== null) state.terraformVariable = { indent, name: variable[1] as string };
    return line;
  }

  // Strip list dashes and shell-style prefixes to find where the key starts.
  let bodyStart = indent;
  let listItem = false;
  while (line[bodyStart] === '-' && (line[bodyStart + 1] === ' ' || line[bodyStart + 1] === '\t')) {
    listItem = true;
    bodyStart += 2;
    while (line[bodyStart] === ' ') bodyStart += 1;
  }
  const prefix = /^(?:export|set|setx|declare -x|readonly|local)[ \t]+/.exec(line.slice(bodyStart, bodyStart + 20));
  if (prefix !== null) bodyStart += prefix[0].length;
  popParents(state, indent, listItem);

  const body = line.slice(bodyStart);
  const reference = parentIsReference(state);

  // A quoted list item or array element: `- "API_TOKEN=x"`, `"value",`.
  if ((body.startsWith('"') || body.startsWith("'")) && findSeparator(line, bodyStart) === undefined) {
    const close = closingQuote(line, bodyStart);
    const end = close === -1 ? line.length : close;
    const inner = line.slice(bodyStart + 1, end);
    const pair = /^([A-Za-z_][A-Za-z0-9_.-]{0,120})=(.*)$/.exec(inner);
    const replaced =
      pair === null
        ? decide(nearestParent(state), inner, { parentIsReference: reference }, redact)
        : `${pair[1] as string}=${decide(pair[1] as string, pair[2] as string, { parentIsReference: reference }, redact)}`;
    return line.slice(0, bodyStart + 1) + replaced + line.slice(end);
  }

  // A line that opens or continues a JSON object or flow collection.
  if (body.startsWith('{') || body.startsWith('[')) {
    return scrubStructured(line, bodyStart, nearestParent(state), reference, redact);
  }

  const separator = findSeparator(line, bodyStart);
  if (separator === undefined) {
    // No key on this line: a list item, a continued scalar, or `key value`.
    const spaced = /^([A-Za-z_][A-Za-z0-9_.-]{0,160})[ \t]+(\S.*)$/.exec(body);
    if (spaced !== null && !listItem && state.parents.length === 0 && ((spaced[1] as string).includes('.') || isConfigCredentialKey(spaced[1] as string))) {
      const valueStart = bodyStart + (spaced[1] as string).length + (body.length - (spaced[1] as string).length - (spaced[2] as string).length);
      return line.slice(0, valueStart) + decide(spaced[1] as string, spaced[2] as string, { parentIsReference: false }, redact);
    }
    // Several `K=V` pairs on a line (an inventory host, a shell command).
    if (/[A-Za-z_][A-Za-z0-9_.-]{0,80}=/.test(body)) {
      const cleaned = scrubCommand(body, redact);
      return line.slice(0, bodyStart) + (isBenignValue(cleaned) ? cleaned : maskUnsafeWords(cleaned, redact));
    }
    return line.slice(0, bodyStart) + decide(nearestParent(state), body, { parentIsReference: reference }, redact);
  }

  const { key, valueStart } = separator;
  const keyColumn = separator.keyStart;
  const rest = line.slice(valueStart);

  // `key:` with nothing after it opens a nested mapping, list or next-line scalar.
  if (rest.trim() === '' || /^(?:#|\/\/)/.test(rest.trim())) {
    state.parents.push({ indent: listItem ? keyColumn : indent, key });
    return line;
  }
  // Block scalars: `key: |`, `key: >-`.
  if (/^[|>][+-]?\d?\s*(?:#.*)?$/.test(rest.trim())) {
    state.block = { indent, key };
    return line;
  }
  // Flow collections and inline JSON.
  if (/^[{[]/.test(rest)) {
    const opens = (rest.match(/[{[]/g) ?? []).length;
    const closes = (rest.match(/[}\]]/g) ?? []).length;
    if (opens > closes) state.parents.push({ indent: listItem ? keyColumn : indent, key });
    return scrubStructured(line, valueStart, key, reference, redact);
  }

  let effective = key;
  if (/^name$/i.test(key)) {
    const bounds = scalarBounds(line, valueStart);
    state.entry = { column: keyColumn, name: line.slice(bounds.innerStart, bounds.innerEnd) };
  } else if (/^(?:value|default)$/i.test(key)) {
    if (state.terraformVariable !== undefined && /^default$/i.test(key)) effective = state.terraformVariable.name;
    else if (state.entry !== undefined && state.entry.column === keyColumn) effective = state.entry.name;
  }

  const { innerStart, innerEnd } = scalarBounds(line, valueStart);
  const inner = line.slice(innerStart, innerEnd);
  const replaced = decide(effective, inner, { parentIsReference: reference && /^(?:name|key|optional)$/i.test(key) }, redact);
  const tail = scrubCommand(line.slice(innerEnd), redact);
  return line.slice(0, innerStart) + replaced + tail;
}

/** Keep the harmless words of a line of pairs; mask the rest. */
function maskUnsafeWords(text: string, redact: Redact): string {
  return text
    .split(/(\s+)/)
    .map((word) => {
      if (word.trim() === '' || isBenignValue(word)) return word;
      const eq = word.indexOf('=');
      redact('value');
      return eq > 0 ? `${word.slice(0, eq + 1)}[REDACTED:value]` : '[REDACTED:value]';
    })
    .join('');
}
