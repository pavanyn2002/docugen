import { isConfigCredentialKey, isCredentialKey, isStrongCredentialName } from './redact-keys.js';
import { scrubKeyless } from './redact-keyless.js';
import {
  hasMarker,
  isBenignValue,
  isPlaceholder,
  isReference,
  looksLikeSecretWord,
  scrubGenerated,
} from './redact-shape.js';

/**
 * Source code.
 *
 * Here the right-hand side of a credential-named thing is usually an
 * expression — `token = jwt.sign(payload, key)` — and masking expressions would
 * hide the logic a reader came for. So only string literals are candidates,
 * and a literal is masked when its surroundings say a credential belongs
 * there: it is assigned or defaulted to something credential-named, it is the
 * fallback after an environment read, or it is an argument of a call that
 * takes a credential.
 *
 * What is deliberately kept: names (`'DB_PASSWORD'`), header and field names
 * (`'X-CSRF-Token'`), sentences (`'Password is required'`), and anything that
 * is not a literal at all.
 */

type Redact = (kind: string) => void;

export interface CodeState {
  /** A credential name whose value was left for the next line: `password =` at end of line. */
  carried?: string;
}

export function newCodeState(): CodeState {
  return {};
}

interface Literal {
  /** Index of the opening quote. */
  readonly open: number;
  /** Index of the closing quote, or the line length when unclosed. */
  readonly close: number;
  readonly text: string;
}

function findLiterals(line: string): readonly Literal[] {
  const literals: Literal[] = [];
  let index = 0;
  while (index < line.length && literals.length < 2000) {
    const char = line[index];
    if (char !== '"' && char !== "'" && char !== '`') {
      index += 1;
      continue;
    }
    // An apostrophe inside a word (`don't`) is not a quote.
    if (char === "'" && index > 0 && /[A-Za-z]/.test(line[index - 1] as string) && /[a-z]/.test(line[index + 1] ?? '')) {
      index += 1;
      continue;
    }
    let close = index + 1;
    while (close < line.length && line[close] !== char) {
      if (line[close] === '\\') close += 1;
      close += 1;
    }
    close = Math.min(close, line.length);
    literals.push({ open: index, close, text: line.slice(index + 1, close) });
    index = close + 1;
  }
  return literals;
}

/** The line with every literal's contents blanked, so structure can be read without them. */
function skeletonOf(line: string, literals: readonly Literal[]): string {
  let out = '';
  let cursor = 0;
  for (const literal of literals) {
    out += line.slice(cursor, literal.open + 1) + '_'.repeat(Math.max(0, literal.close - literal.open - 1));
    cursor = literal.close;
  }
  return out + line.slice(cursor);
}

const ENV_GETTERS = /^(?:get|getenv|getEnv|get_env|env|environ|setdefault|fetch|getOrDefault|getOrElse|getProperty|getString|getOrThrow|GetEnvironmentVariable|GetValue|config|Config|secret|getSecret|define|defined|LookupEnv|Getenv|var|optional|required|str|string)$/;

const CREDENTIAL_CALLS = /^(?:login|logIn|signIn|sign_in|signin|authenticate|auth|basicAuth|basic_auth|BasicAuth|HTTPBasicAuth|HttpBasicAuth|NetworkCredential|PasswordCredential|UsernamePasswordCredentials|connect|createConnection|create_connection|getConnection|createPool|sign|verify|createHmac|hmac|HmacSHA256|encrypt|decrypt|createCipheriv|createDecipheriv|scrypt|scryptSync|pbkdf2|pbkdf2Sync|setCredentials|withCredentials|credentials|setBasicAuth|withBasicAuth|bearer|setBearerToken|setApiKey|setToken|setSecret|setPassword|password|passwd|secret|token|apiKey|api_key|passphrase|accessToken|useSecret)$/;

const SETTER_CALL = /^(?:set|with|use)[A-Z_]?\w{0,40}(?:Password|Passwd|Secret|Token|ApiKey|Credential|Credentials|Passphrase)$/;

/** Words that are names, schemes and enum values in authentication code, not secrets. */
const VOCABULARY: ReadonlySet<string> = new Set([
  'password', 'passwd', 'pass', 'pwd', 'token', 'tokens', 'secret', 'key', 'keys', 'bearer', 'basic', 'digest',
  'include', 'omit', 'same', 'origin', 'strict', 'lax', 'none', 'required', 'optional', 'text', 'hidden',
  'string', 'header', 'headers', 'cookie', 'cookies', 'query', 'body', 'authorization', 'authentication',
  'auth', 'x', 'api', 'csrf', 'xsrf', 'access', 'refresh', 'id', 'client', 'credentials', 'credential',
  'code', 'grant', 'type', 'username', 'user', 'email', 'name', 'session', 'sid', 'jwt', 'oauth', 'oauth2',
  'openid', 'profile', 'scope', 'post', 'get', 'form', 'json', 'local', 'new', 'current', 'old', 'confirm',
  'confirmation', 'reset', 'forgot', 'change', 'update', 'field', 'input', 'value', 'null', 'undefined',
  'true', 'false', 'on', 'off', 'yes', 'no', 'private', 'public', 'signature', 'salt', 'hash', 'hashed',
  'encrypted', 'plain', 'plaintext', 'raw', 'env', 'vault', 'file', 'memory', 'redis', 'db', 'database',
  'app', 'default', 'test', 'dev', 'prod', 'www', 'authenticate', 'realm', 'otp', 'totp', 'pin', 'mfa',
]);

const ALGORITHM = /^(?:HS|RS|ES|PS)(?:256|384|512)$|^(?:sha-?(?:1|224|256|384|512)|md5|aes-?(?:128|192|256)(?:-(?:gcm|cbc|ctr|ecb))?|bcrypt|scrypt|argon2(?:id|i|d)?|pbkdf2|hex|base64|base64url|utf-?8|ascii|binary|latin1|rsa|ecdsa|ed25519|hmac|none)$/i;

function isVocabulary(text: string): boolean {
  const parts = text.toLowerCase().split(/[-_.\s:]+/).filter(Boolean);
  return parts.length > 0 && parts.length <= 6 && parts.every((part) => VOCABULARY.has(part));
}

function isSentence(text: string): boolean {
  const words = text.trim().split(/\s+/);
  if (words.length < 2) return false;
  return words.every((word) => /^[("'[]?[A-Za-z][A-Za-z'’-]*[)"'\].,:;!?…]*$/.test(word) || /^[%{][\w.]{0,20}[}sd]?$/.test(word));
}

/** A literal that may stay even though a credential-named thing governs it. */
function isBenignLiteral(text: string, strong: boolean): boolean {
  const trimmed = text.trim();
  if (trimmed.length <= 2 || hasMarker(trimmed)) return true;
  if (isReference(trimmed) || isPlaceholder(trimmed)) return true;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(trimmed) || /^[A-Z]{2,40}$/.test(trimmed)) return true; // a NAME
  if (ALGORITHM.test(trimmed) || isVocabulary(trimmed) || isSentence(trimmed)) return true;
  if (strong) return false;
  return isBenignValue(trimmed);
}

interface Governor {
  readonly name: string;
  /** How the literal relates to the name; `call` literals use a stricter keep-list. */
  readonly via: 'name' | 'call';
}

const NAME_BEFORE = /(?:^|[^A-Za-z0-9_$])[$@:]?([A-Za-z_][A-Za-z0-9_$]{0,80})\s{0,3}\??\s{0,3}(?::\s{0,3}[A-Za-z_][\w<>[\]., |?]{0,60})?\s{0,3}(?:=>|:=|\|\|=|\?\?=|===|!==|==|!=|=|:)\s{0,3}$/;
const TYPED_BEFORE = /([A-Za-z_][A-Za-z0-9_]{0,80})\s{1,3}(?:[A-Za-z_][\w.*[\]]{0,40}\s{0,3}=|\{[^{}]{0,40}\}\s{0,3}=)\s{0,3}$/;
const TARGET = /^\s{0,40}(?:(?:export|const|let|var|val|final|static|private|public|protected|readonly|internal|def|my|our|local)\s{1,3}){0,4}(?:[A-Za-z_][\w<>[\],.?]{0,60}\s{1,3}){0,2}[$@]?([A-Za-z_][A-Za-z0-9_$.]{0,120})\s{0,3}(?::\s{0,3}[A-Za-z_][\w<>[\]., |?]{0,60})?\s{0,3}(?:=|:=|\|\|=|\?\?=)(?!=)/;

function lastSegment(name: string): string {
  const parts = name.split('.');
  return parts[parts.length - 1] ?? name;
}

/** The innermost unclosed `(` before `position`, with the identifier that precedes it. */
function enclosingCall(skeleton: string, position: number): { open: number; callee: string } | undefined {
  let depth = 0;
  const floor = Math.max(0, position - 600);
  for (let index = position - 1; index >= floor; index -= 1) {
    const char = skeleton[index];
    if (char === ')') depth += 1;
    else if (char === '(') {
      if (depth === 0) {
        const before = /([A-Za-z_$][A-Za-z0-9_$]{0,80})\s{0,2}$/.exec(skeleton.slice(Math.max(0, index - 90), index));
        return { open: index, callee: before === null ? '' : (before[1] as string) };
      }
      depth -= 1;
    } else if (char === ';' && depth === 0) {
      return undefined;
    }
  }
  return undefined;
}

function governorOf(
  skeleton: string,
  literals: readonly Literal[],
  index: number,
  state: CodeState,
): Governor | undefined {
  const literal = literals[index] as Literal;
  const left = skeleton.slice(Math.max(0, literal.open - 240), literal.open);

  // `"password": "x"`, `['password'] = 'x'`, `:password => "x"`: the key is itself a literal.
  const previous = literals[index - 1];
  if (previous !== undefined) {
    const between = skeleton.slice(previous.close + 1, literal.open);
    if (/^\s{0,3}\]?\s{0,3}(?:=>|:|=|\|\|=)\s{0,3}$/.test(between)) {
      // A key sits where a key can: after an opening bracket or a comma, not
      // after the `?` of a ternary, whose `'a' : 'b'` reads the same.
      const before = skeleton.slice(Math.max(0, previous.open - 40), previous.open).trimEnd();
      const keyPosition = before === '' || /[{,[(]$/.test(before);
      if (keyPosition && isCredentialKey(previous.text)) return { name: previous.text, via: 'name' };
    }
  }

  let named = false;
  for (const pattern of [NAME_BEFORE, TYPED_BEFORE]) {
    const direct = pattern.exec(left);
    if (direct === null) continue;
    if (isCredentialKey(direct[1] as string)) return { name: direct[1] as string, via: 'name' };
    // `{ expiresIn: '15m' }`: a property with its own, ordinary name.
    if (pattern === NAME_BEFORE && /[:=]\s{0,3}$/.test(left) && !/(?:===|!==|==|!=)\s{0,3}$/.test(left)) named = true;
  }

  const call = enclosingCall(skeleton, literal.open);
  const target = TARGET.exec(skeleton);
  const targetName = target === null ? state.carried : lastSegment(target[1] as string);
  const targetIsCredential = targetName !== undefined && isCredentialKey(targetName);

  // `password: process.env.PGPASSWORD || 'x'` — a literal fallback straight
  // after something credential-named. Checked before the call rules, because
  // an options object passed to a constructor is "inside a call" too, and that
  // is exactly where connection settings with a hardcoded fallback live.
  if (/(?:\|\||\?\?|\bor\b|\?:)\s{0,3}$/.test(left)) {
    const clause = left.slice(Math.max(left.lastIndexOf(';'), left.lastIndexOf('{'), left.lastIndexOf(',')) + 1);
    const governing = (clause.match(/[A-Za-z_][A-Za-z0-9_$]{1,80}/g) ?? []).find((word) => isStrongCredentialName(word));
    if (governing !== undefined) return { name: governing, via: 'name' };
  }

  if (call !== undefined && call.callee !== '') {
    const earlier = literals.filter((other) => other.open > call.open && other.open < literal.open);
    if (ENV_GETTERS.test(call.callee)) {
      // The first literal is the variable's name; later ones are its default.
      const key = earlier[0];
      if (key !== undefined && (isConfigCredentialKey(key.text) || targetIsCredential)) {
        return { name: isConfigCredentialKey(key.text) ? key.text : (targetName as string), via: 'name' };
      }
      return undefined;
    }
    if (named) return undefined;
    if (CREDENTIAL_CALLS.test(call.callee) || SETTER_CALL.test(call.callee)) return { name: call.callee, via: 'call' };
    // An argument of some other call is that call's business, not the assignment's.
    return undefined;
  }

  // A fallback, a concatenation operand, or an element of a list assigned to a credential.
  if (targetIsCredential && literal.open > (target === null ? -1 : target[0].length - 1)) {
    return { name: targetName as string, via: 'name' };
  }

  // `x || 'default'` after something credential-named on the same statement.
  if (/(?:\|\||\?\?|\bor\b|\?:)\s{0,3}$/.test(left)) {
    const statement = left.slice(Math.max(left.lastIndexOf(';'), left.lastIndexOf('{')) + 1);
    const named = (statement.match(/[A-Za-z_][A-Za-z0-9_$]{1,80}/g) ?? []).find((word) => isStrongCredentialName(word));
    if (named !== undefined) return { name: named, via: 'name' };
  }
  return undefined;
}

/** `${db.password:default}` and `${DB_PASSWORD:-default}` inside a literal. */
function scrubInterpolatedDefaults(text: string, redact: Redact): string {
  if (!text.includes('${')) return text;
  return text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_.-]{0,120})(:-?)([^{}]{1,400})\}/g,
    (match: string, name: string, sep: string, fallback: string) => {
      if (!isConfigCredentialKey(name) || isReference(fallback) || isPlaceholder(fallback) || hasMarker(fallback)) return match;
      redact('named-secret');
      return `\${${name}${sep}[REDACTED:named-secret]}`;
    },
  );
}

const BARE_ASSIGNMENT = /^(\s{0,40}(?:(?:export|const|let|var|val|final|local)\s{1,3}){0,2}[$@]?([A-Za-z_][A-Za-z0-9_$.]{0,120})\s{0,3}(?::=|=)\s{0,3})([A-Za-z0-9_\-!@#$%^&*+]{6,200})(\s{0,3};?\s{0,3}(?:(?:#|\/\/).{0,400})?)$/;

/** Redact one line of source code. */
export function redactCodeLine(line: string, state: CodeState, redact: Redact): string {
  const literals = findLiterals(line);
  const skeleton = literals.length === 0 ? line : skeletonOf(line, literals);

  let out = '';
  let cursor = 0;
  for (let index = 0; index < literals.length; index += 1) {
    const literal = literals[index] as Literal;
    if (literal.text === '' || hasMarker(literal.text)) continue;

    let replacement: string | undefined;
    const governor = governorOf(skeleton, literals, index, state);
    if (governor !== undefined) {
      const strong = governor.via === 'call' || isStrongCredentialName(governor.name);
      const keep =
        governor.via === 'call'
          ? literal.text.length <= 2 ||
            ALGORITHM.test(literal.text) ||
            /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(literal.text) ||
            (/[./:]/.test(literal.text) && isBenignValue(literal.text) && !looksLikeSecretWord(literal.text))
          : isBenignLiteral(literal.text, strong);
      if (!keep) {
        redact('named-secret');
        replacement = '[REDACTED:named-secret]';
      }
    }
    if (replacement === undefined) {
      const inner = scrubInterpolatedDefaults(literal.text, redact);
      if (inner !== literal.text) replacement = inner;
    }
    if (replacement === undefined) continue;
    out += line.slice(cursor, literal.open + 1) + replacement;
    cursor = literal.close;
  }
  let result = out + line.slice(cursor);

  // `password = plainSecret123`: an unquoted right-hand side that is no expression.
  const bare = BARE_ASSIGNMENT.exec(result);
  if (bare !== null && !hasMarker(bare[3] as string)) {
    const name = lastSegment(bare[2] as string);
    const value = bare[3] as string;
    if (isStrongCredentialName(name) && /\d/.test(value) && /[A-Za-z]/.test(value) && !isReference(value)) {
      redact('named-secret');
      result = `${bare[1] as string}[REDACTED:named-secret]${bare[4] as string}`;
    }
  }

  // A credential name left dangling at the end of a line governs the next one.
  const dangling = /[$@:]?([A-Za-z_][A-Za-z0-9_$]{0,80})\s{0,3}(?:=|:|=>|:=|\(|\|\||\?\?|\+)\s{0,3}$/.exec(skeleton.slice(-200));
  if (dangling !== null && isStrongCredentialName(dangling[1] as string)) state.carried = dangling[1] as string;
  else if (line.trim() !== '') delete state.carried;

  result = scrubKeyless(result, { strictAssignments: false }, redact);
  return scrubGenerated(result, redact);
}
