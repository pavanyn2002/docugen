/**
 * Deciding whether a name is the name of a credential.
 *
 * Names are split into tokens at case, digit-free separators and punctuation,
 * so `DB_PASSWORD`, `dbPassword`, `db.password` and `db-password` are the same
 * question. A whole-word regex cannot ask it: `_` is a word character.
 */

export function tokensOf(name: string): readonly string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((token) => token.toUpperCase());
}

/** Nouns that name a credential wherever they appear in a key. */
const STRONG_NOUNS: ReadonlySet<string> = new Set([
  'SECRET', 'SECRETS', 'TOKEN', 'TOKENS', 'PASSWORD', 'PASSWORDS', 'PASSWD', 'PASS', 'PWD', 'PW',
  'PASSPHRASE', 'PIN', 'OTP', 'CREDENTIAL', 'CREDENTIALS', 'CRED', 'CREDS', 'APIKEY', 'APIKEYS',
  'BEARER', 'JWT', 'DSN', 'SAS', 'PAT', 'AUTHTOKEN', 'ACCESSKEY', 'SECRETKEY', 'PRIVATEKEY',
]);

/** Nouns that name a credential in settings files, where every value is a literal. */
const CONFIG_NOUNS: ReadonlySet<string> = new Set([
  'AUTH', 'AUTHORIZATION', 'AUTHORISATION', 'CERT', 'CERTIFICATE', 'PRIVATE', 'SIGNATURE', 'SIGNING',
  'SALT', 'HASH', 'SEED', 'COOKIE', 'SESSION', 'WEBHOOK', 'CONN', 'CONNECTION', 'CONNECTIONSTRING',
  'LICENSE', 'LICENCE', 'HTPASSWD', 'KEYSTORE', 'TRUSTSTORE',
]);

/** Qualifiers that make a trailing `KEY` a credential: `API_KEY`, `signingKey`. */
const KEY_QUALIFIERS: ReadonlySet<string> = new Set([
  'API', 'ACCESS', 'PRIVATE', 'SECRET', 'SIGNING', 'SIGN', 'ENCRYPTION', 'ENCRYPT', 'DECRYPT', 'CRYPTO',
  'AUTH', 'CLIENT', 'MASTER', 'SERVICE', 'LICENSE', 'LICENCE', 'APP', 'JWT', 'DEPLOY', 'SSH', 'HMAC',
  'SESSION', 'COOKIE', 'STRIPE', 'AWS', 'GCP', 'AZURE', 'ACCOUNT', 'STORAGE', 'CONSUMER',
  'WEBHOOK', 'ROOT', 'ADMIN', 'SERVER', 'TLS', 'SSL', 'GPG', 'PGP', 'RSA', 'DSA', 'ED25519',
]);

/** Qualifiers that make a trailing `KEY` an ordinary word: `primaryKey`, `cacheKey`. */
const PLAIN_KEY_QUALIFIERS: ReadonlySet<string> = new Set([
  'PRIMARY', 'FOREIGN', 'SORT', 'CACHE', 'PARTITION', 'ROW', 'INDEX', 'UNIQUE', 'GROUP', 'ORDER',
  'LOOKUP', 'MAP', 'OBJECT', 'DICT', 'ROUTE', 'ROUTING', 'STORAGE_OBJECT', 'I18N', 'LOCALE',
  'TRANSLATION', 'MESSAGE', 'EVENT', 'IDEMPOTENCY', 'DEDUPE', 'HASH', 'RANGE', 'COMPOSITE', 'NATURAL',
  'SURROGATE', 'BUSINESS', 'REACT', 'ITEM', 'LIST', 'TAB', 'MENU', 'QUERY', 'SEARCH', 'FILTER',
  'S3', 'BUCKET', 'FILE', 'PATH', 'PUBLIC',
]);

function hasCredentialSubstring(tokens: readonly string[]): boolean {
  // One-token names such as PGPASSWORD, MYSQLPASSWORD, REFRESHTOKEN.
  return tokens.some((token) => token.length > 6 && /PASSWORD|PASSWD|SECRET|TOKEN|APIKEY/.test(token));
}

function keyIsCredential(tokens: readonly string[], bareKeyCounts: boolean): boolean {
  const last = tokens.at(-1);
  if (last !== 'KEY' && last !== 'KEYS') return false;
  const previous = tokens.at(-2);
  if (previous === undefined) return bareKeyCounts;
  if (PLAIN_KEY_QUALIFIERS.has(previous)) return false;
  return KEY_QUALIFIERS.has(previous) || bareKeyCounts;
}

function connectionLike(tokens: readonly string[]): boolean {
  const last = tokens.at(-1);
  const previous = tokens.at(-2);
  return (last === 'STRING' && previous === 'CONNECTION') || last === 'CONNSTR' || last === 'CONNECTIONSTRING';
}

/**
 * A credential name as used in source code.
 *
 * Deliberately narrower than the settings-file test below. In code, `auth`,
 * `session`, `hash` and a bare `key` are everyday variable names, and masking
 * what they are assigned would hide the logic a reader came for.
 */
export function isCredentialKey(name: string): boolean {
  const tokens = tokensOf(name);
  if (tokens.length === 0) return false;
  if (tokens.some((token) => STRONG_NOUNS.has(token))) return true;
  if (hasCredentialSubstring(tokens)) return true;
  if (tokens.at(-1) === 'SALT' || tokens.at(-1) === 'WEBHOOK' || tokens.at(-1) === 'AUTH') return true;
  return keyIsCredential(tokens, false) || connectionLike(tokens);
}

/**
 * A credential name as used in a settings file, where the right-hand side is
 * always a literal and a wrong guess costs one masked value.
 */
export function isConfigCredentialKey(name: string): boolean {
  const tokens = tokensOf(name);
  if (tokens.length === 0) return false;
  if (tokens.some((token) => STRONG_NOUNS.has(token) || CONFIG_NOUNS.has(token))) return true;
  if (hasCredentialSubstring(tokens)) return true;
  return keyIsCredential(tokens, true) || connectionLike(tokens) || tokens.at(-1) === 'CONN';
}

/**
 * Whether the credential noun is the thing being named (`password`,
 * `jwtSecret`) rather than a property of it (`passwordField`, `tokenUrl`).
 * Only the former governs an ordinary word on its right-hand side.
 */
export function isStrongCredentialName(name: string): boolean {
  const tokens = tokensOf(name);
  const last = tokens.at(-1);
  if (last === undefined) return false;
  if (STRONG_NOUNS.has(last) || last === 'SALT') return true;
  if (/PASSWORD|PASSWD|SECRET|TOKEN|APIKEY/.test(last) && last.length > 6) return true;
  return keyIsCredential(tokens, false) || connectionLike(tokens);
}

/** Suffixes after which a credential-named key holds a reference, a policy or a location, not the secret. */
const REFERENCE_SUFFIXES: ReadonlySet<string> = new Set([
  'NAME', 'NAMES', 'REF', 'REFS', 'POLICY', 'METHOD', 'TYPE', 'URL', 'URI', 'ENDPOINT', 'HEADER',
  'FIELD', 'PATH', 'FILE', 'DIR', 'ENV', 'VAR', 'EXPIRY', 'EXPIRES', 'EXPIRATION', 'TTL', 'LENGTH',
  'ENABLED', 'REQUIRED', 'ALGORITHM', 'ALG', 'PREFIX', 'SUFFIX', 'FORMAT', 'PROVIDER', 'STORE',
  'MOUNT', 'VOLUME', 'KEYREF', 'TIMEOUT', 'ROUNDS', 'ISSUER', 'AUDIENCE', 'SCOPE', 'SCOPES', 'MIN', 'MAX',
]);

/** Exact names that end in `Secret` or `Credentials` and still hold only a reference. */
const REFERENCE_NAMES: ReadonlySet<string> = new Set([
  'EXISTINGSECRET', 'CREDENTIALSSECRET', 'TLSSECRET', 'IMAGEPULLSECRET', 'IMAGEPULLSECRETS', 'PULLSECRET',
  'PULLSECRETS', 'SECRETNAME', 'SECRETREF', 'SECRETKEYREF', 'SECRETSTORE', 'SECRETSTOREREF',
  'SECRETPROVIDERCLASS', 'EXISTINGSECRETNAME', 'AUTHSECRET', 'AUTHSECRETNAME', 'SERVICEACCOUNT',
  'SERVICEACCOUNTNAME',
]);

/** A credential-named key whose value is a pointer to a secret rather than the secret. */
export function isSecretReferenceKey(name: string): boolean {
  const tokens = tokensOf(name);
  const last = tokens.at(-1);
  if (last === undefined) return false;
  if (REFERENCE_NAMES.has(tokens.join(''))) return true;
  return REFERENCE_SUFFIXES.has(last);
}

/** Names whose adjacent values must never be retained in generated evidence or printed as a default. */
export function isSecretLikeName(name: string): boolean {
  const tokens = tokensOf(name);
  if (tokens.length === 0) return false;

  // This judges the names of environment variables, which are not settings-file
  // keys: `AUTH_MODE`, `CERTIFICATE_PATH` and `SALT_ROUNDS` are ordinary
  // configuration, and `AUTH_SECRET` is a secret, not a Kubernetes reference.
  // So the broad settings-file nouns and the reference-name list do not apply.
  const last = tokens.at(-1) as string;
  const describes = REFERENCE_SUFFIXES.has(last);
  if (!describes && tokens.some((token) => STRONG_NOUNS.has(token))) return true;
  if (!describes && hasCredentialSubstring(tokens)) return true;
  if (tokens.includes('WEBHOOK')) return true;
  if (connectionLike(tokens) || last === 'CONN' || last === 'DSN') return true;
  // Kept from the original rule: `*_KEY` and `*_KEY_ID` in environment variables.
  if (last === 'KEY') return true;
  return tokens.length >= 2 && tokens.at(-2) === 'KEY' && last === 'ID';
}
