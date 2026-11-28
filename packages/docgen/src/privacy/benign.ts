import { isCredentialKey, isCredentialLikeLiteral, isSecretLikeName } from './redact.js';

/**
 * Whether a default value read from source code is safe to print.
 *
 * The usual question, "does this look like a secret?", cannot be answered
 * reliably: a password is whatever someone typed, and no list of names or
 * shapes covers `ADMIN_PIN = '84729105'` or a connection string kept under
 * `MSSQL_CONN`. A printed default sits on a line marked `verified`, in a file
 * that is committed and shared.
 *
 * So the question is turned round. A default is printed only when it is plainly
 * one of the few things a harmless default looks like: a boolean, a small
 * number, a short lowercase or uppercase word such as `development` or `INFO`,
 * a local address, a relative path. Everything else is described as "has a
 * default" and left in the source, one click away. And a name that suggests a
 * credential is never printed, whatever the value looks like.
 *
 * No imports from the model lane: the static config page uses this too.
 */

/** Fragments that mark a setting as holding, or leading to, a credential. */
const CREDENTIALISH_NAME =
  /pass|pwd|secret|token|key|auth|cred|pin\b|_pin|pin_|salt|conn|dsn|cert|sign|private|session|cookie|jwt|bearer|otp|seed|hash|nonce|license|webhook|sas\b|api_?k/i;

/** A final word saying the setting is about where, how or whether — not the credential itself. */
const DESCRIBES_NOT_HOLDS =
  /(?:^|[_.-]|(?<=[a-z]))(?:URL|URI|HOST|HOSTNAME|PORT|MODE|PATH|DIR|ENDPOINT|ENABLED|DISABLED|TYPE|TIMEOUT|TTL|ROUNDS|DOMAIN|REGION|LEVEL|PROVIDER|ALGORITHM|EXPIRY|EXPIRES)$/i;

const BOOLEAN = /^(?:true|false|yes|no|on|off|0|1)$/i;
/** Ports, limits, counts, timeouts. Longer numbers are identifiers or PINs more often than settings. */
const SMALL_NUMBER = /^\d{1,5}$/;
/** `development`, `info`, `utf8`, `us-east-1`, `INFO`: one case throughout, digits only at the end of a word. */
const ENUM_WORD =
  /^(?:[a-z]+\d{0,4}(?:[-_.](?:[a-z]+\d{0,4}|\d{1,2})){0,3}|[A-Z]+\d{0,4}(?:[-_.](?:[A-Z]+\d{0,4}|\d{1,2})){0,3})$/;
/** A local address with no user, password or query. */
const LOCAL_URL =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|::1)(?::\d{1,5})?(?:\/[A-Za-z0-9_\-./]*)?$/i;
/** A relative or root path made of ordinary name characters. */
const PLAIN_PATH = /^(?:\.{1,2})?\/[A-Za-z0-9_\-./]*$/;

function unquote(value: string): string {
  const trimmed = value.trim();
  const quoted = /^(["'`])([\s\S]*)\1$/.exec(trimmed);
  return quoted === null ? trimmed : (quoted[2] as string);
}

export function isPlainlyBenignDefault(name: string, value: string): boolean {
  if (isSecretLikeName(name) || isCredentialKey(name)) return false;
  // `AUTH_SERVICE_URL` and `SESSION_TIMEOUT` mention a credential-ish word but
  // name a location or a setting of it, not the thing itself. Their value still
  // has to be benign by shape below.
  if (CREDENTIALISH_NAME.test(name) && !DESCRIBES_NOT_HOLDS.test(name)) return false;

  const literal = unquote(value);
  if (literal.length === 0 || literal.length > 60) return false;
  if (isCredentialLikeLiteral(literal)) return false;

  if (BOOLEAN.test(literal) || SMALL_NUMBER.test(literal)) return true;
  if (literal.length <= 20 && ENUM_WORD.test(literal)) return true;
  if (LOCAL_URL.test(literal)) return true;
  return PLAIN_PATH.test(literal) && !literal.includes('..', 2);
}
