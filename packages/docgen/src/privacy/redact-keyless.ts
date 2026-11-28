import { isConfigCredentialKey, isCredentialKey, isSecretReferenceKey } from './redact-keys.js';
import { hasMarker, isBenignValue, isPlaceholder, isReference, looksLikeSecretWord, MARKER } from './redact-shape.js';

/**
 * Credentials that carry no name of their own.
 *
 * `Authorization: Bearer x`, `curl -u admin:x`, `mysql -px`,
 * `Server=db;Password=x;`, `?token=x`, `redis://:x@host`. None of these has a
 * key called "password" on the left of an equals sign, so a name-driven rule
 * walks past all of them. They are recognised by the form around the value.
 *
 * Applied to every line in every mode. Each pattern is a single alternation
 * over bounded classes, and the caller caps line length, so cost stays linear.
 */

type Redact = (kind: string) => void;

interface Rule {
  readonly kind: string;
  readonly pattern: RegExp;
  /** Index of the capture group holding the secret. Every group is re-emitted; this one is masked. */
  readonly secret: number;
  /** Optional veto: the match is masked only when this returns true. `groups[0]` is the whole match. */
  readonly when?: (groups: readonly string[], line: string) => boolean;
}

const VALUE = '[A-Za-z0-9._~+/=!@#%^*-]';
const SCHEME_WORDS = /^(?:bearer|basic|token|digest|apikey|negotiate)$/i;

/** A header or query value worth masking: long, or built like a secret. */
function tokenLike(value: string): boolean {
  if (SCHEME_WORDS.test(value)) return false;
  return value.length >= 20 || looksLikeSecretWord(value);
}

const RULES: readonly Rule[] = [
  // Authorization: Bearer x  |  "Authorization": "token x"  |  Authorization=Basic x
  {
    kind: 'auth-header',
    pattern: new RegExp(
      `((?:Proxy-)?Authori[sz]ation["']?\\s{0,3}[:=]\\s{0,3}["']?\\s{0,3}(?:(?:Bearer|Basic|Token|Digest|ApiKey|Negotiate)\\s{1,3})?)(${VALUE}{6,2000})`,
      'gi',
    ),
    secret: 2,
    when: (groups) => tokenLike(groups[2] as string),
  },
  {
    kind: 'auth-header',
    pattern: new RegExp(`(\\b(?:Bearer|Basic)\\s{1,3})(${VALUE}{16,2000})`, 'g'),
    secret: 2,
    when: (groups) => tokenLike(groups[2] as string),
  },
  // X-Api-Key: x  |  'X-Auth-Token': "x"
  {
    kind: 'auth-header',
    pattern: new RegExp(
      `(\\bX-[A-Za-z-]{0,40}(?:Api-Key|Auth-Token|Access-Token|Token|Secret|Key|Signature)["']?\\s{0,3}[:=]\\s{0,3}["']?\\s{0,3})(${VALUE}{6,2000})`,
      'gi',
    ),
    secret: 2,
    when: (groups) => tokenLike(groups[2] as string),
  },
  // --password x  |  --requirepass=x  |  "--requirepass", "x"
  {
    kind: 'command-flag',
    pattern:
      /((?:^|[\s"'[,(])--?(?:password|passwd|requirepass|masterauth|passphrase|storepass|keypass|pass)(?:=|\s{1,3}|["'],\s{0,3}))(["']?)([^\s"',\]]{1,2000})/gi,
    secret: 3,
  },
  // --token x  |  --secret=x  |  --api-key x   (kept when the value is an ordinary lowercase word)
  {
    kind: 'command-flag',
    pattern:
      /((?:^|[\s"'[,(])--(?:token|secret|api-key|apikey|access-token|auth-token|client-secret|secret-key|access-key|private-key|auth)(?:=|\s{1,3}|["'],\s{0,3}))(["']?)([^\s"',\]]{1,2000})/gi,
    secret: 3,
    when: (groups) => !/^[a-z-]{1,14}$/.test(groups[3] as string),
  },
  // curl -u user:pass  |  --user user:pass
  {
    kind: 'command-flag',
    pattern: /((?:^|\s)(?:-u|--user)\s{1,3}["']?[^\s:"']{1,200}:)([^\s"']{1,2000})/g,
    secret: 2,
    // `docker run -u 1000:1000` is a user and group id.
    when: (groups) => !/^\d{1,6}$/.test(groups[2] as string),
  },
  // mysql -u root -pSecret  |  mysqladmin ping -pSecret
  {
    kind: 'command-flag',
    pattern:
      /(\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mariadb|mariadb-dump|mysqlsh)\b[^\n|;&]{0,300}?\s-p)([^\s"']{1,2000})/g,
    secret: 2,
  },
  // docker login -p x  |  sshpass -p 'x'
  {
    kind: 'command-flag',
    pattern:
      /(\b(?:docker\s{1,3}login|podman\s{1,3}login|helm\s{1,3}registry\s{1,3}login|sshpass|smbclient|mongo|mongosh|mongodump|mongorestore)\b[^\n|;&]{0,300}?\s(?:-p|--password)\s{1,3})(["']?)([^\s"']{1,2000})/g,
    secret: 3,
  },
  // redis-cli -a x
  { kind: 'command-flag', pattern: /(\bredis-cli\b[^\n|;&]{0,300}?\s-a\s{1,3})(["']?)([^\s"']{1,2000})/g, secret: 3 },
  // ;Password=x;  |  Pwd=x;  |  AccountKey=x   (connection strings: no spaces round the equals)
  {
    kind: 'connection-string',
    pattern:
      /((?:^|[;"'\s])(?:Password|Pwd|AccountKey|SharedAccessKey|SharedAccessSignature|AccessKey|SecretKey|Secret|ClientSecret|ApiKey)=)([^;"'\s&]{1,2000})/gi,
    secret: 2,
    // Only inside something that is a connection string: other `k=v;` pairs on the line.
    when: (_groups, line) => /[A-Za-z ]{2,40}=[^;=\n]{0,400};/.test(line) || /;\s{0,3}[A-Za-z ]{2,40}=/.test(line),
  },
  // ?password=x  &token=x  &sig=x   (URL queries and JDBC parameters)
  {
    kind: 'url-credential',
    pattern:
      /([?&](?:password|passwd|pwd|pass|token|access_token|refresh_token|id_token|api_key|apikey|api-key|sig|signature|secret|client_secret|authkey|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)([^&\s"'#;<>]{1,2000})/gi,
    secret: 2,
  },
  {
    kind: 'url-credential',
    pattern: /([?&](?:key|code|auth|sv|se|sp)=)([^&\s"'#;<>]{1,2000})/gi,
    secret: 2,
    when: (groups) => tokenLike(groups[2] as string),
  },
  // scheme://user:secret@host, including an empty user
  {
    kind: 'url-credential',
    pattern: /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"']{0,200}:)([^\s/@"']{1,2000})(@)/gi,
    secret: 2,
  },
  // .netrc lines: machine x login u password secret
  {
    kind: 'named-secret',
    pattern: /(\b(?:login|machine)\b[^\n]{0,300}?\bpassword\s{1,3})([^\s"']{1,2000})/gi,
    secret: 2,
    when: (groups, line) => /\bmachine\b/i.test(line) || looksLikeSecretWord(groups[2] as string),
  },
  // npm: //registry/:_authToken=x  |  :_authToken x  |  ":_authToken": "x"
  {
    kind: 'named-secret',
    pattern: /(:_(?:authToken|auth|password)["']?\s{0,3}[=: ]\s{0,3}["']?)([^\s"']{1,2000})/g,
    secret: 2,
  },
  // Webhook URLs: the path is the credential.
  {
    kind: 'webhook',
    pattern:
      /(\bhttps:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks|[a-z0-9-]{1,60}\.webhook\.office\.com\/webhookb2|outlook\.office\.com\/webhook|hooks\.zapier\.com\/hooks\/catch|api\.telegram\.org\/bot)\/?)([^\s"'<>]{1,2000})/gi,
    secret: 2,
  },
  // Password hashes: $apr1$…, $2y$…, $6$…
  {
    kind: 'password-hash',
    pattern: /(^|[\s:"'=])(\$(?:apr1|2[abxy]|1|5|6|argon2(?:id|i|d)|pbkdf2[a-z0-9-]{0,20}|scrypt)\$[^\s"']{4,2000})/g,
    secret: 2,
  },
];

function unquote(value: string): string {
  return value.replace(/^["'`]+|["'`,;)\]}]+$/g, '');
}

function isHarmless(value: string): boolean {
  const bare = unquote(value);
  return bare === '' || hasMarker(bare) || isReference(bare) || isPlaceholder(bare);
}

/** `-----BEGIN … PRIVATE KEY-----` to its end marker, or to the end of the line. */
function scrubInlineKeyMaterial(line: string, redact: Redact): string {
  if (!line.includes('-----BEGIN ')) return line;
  let out = line;
  let from = 0;
  for (let guard = 0; guard < 20; guard += 1) {
    const begin = out.indexOf('-----BEGIN ', from);
    if (begin === -1) return out;
    const headerEnd = out.indexOf('-----', begin + 11);
    if (headerEnd === -1) return out;
    const header = out.slice(begin + 11, headerEnd);
    from = headerEnd + 5;
    if (header.length > 60 || !/PRIVATE KEY/.test(header)) continue;
    const endMarker = out.indexOf('-----END ', from);
    const closing = endMarker === -1 ? -1 : out.indexOf('-----', endMarker + 9);
    const stop = closing === -1 ? out.length : closing + 5;
    redact('private-key');
    out = `${out.slice(0, begin)}[REDACTED:private-key]${out.slice(stop)}`;
    from = begin + 22;
  }
  return out;
}

/** `scheme://token@host`: a credential with no user name in front of it. */
function scrubBareUserinfo(line: string, redact: Redact): string {
  if (!line.includes('://')) return line;
  return line.replace(
    /(\b[a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/:@"']{1,2000})(@)/gi,
    (match: string, scheme: string, userinfo: string, at: string) => {
      if (hasMarker(userinfo)) return match;
      // `git@github.com`, `user@host`: a name, not a token.
      if (!looksLikeSecretWord(userinfo) && userinfo.length < 20) return match;
      redact('url-credential');
      return `${scheme}[REDACTED:url-credential]${at}`;
    },
  );
}

const ASSIGNMENT = /(^|[\s;"'`({,|&])([A-Za-z_][A-Za-z0-9_.-]{0,80})=/g;

/**
 * `NAME=value` with no spaces: shell assignments, `export`, `ENV`, `.env`
 * lines, inline pairs in a command or an inventory file.
 *
 * `strict` is for settings files and command lines, where the right-hand side
 * is a literal. Elsewhere a bare right-hand side is usually a variable, so only
 * values built like a secret are masked, and quoted values are left to the
 * code reader, which knows what surrounds them.
 */
function scrubAssignments(line: string, strict: boolean, redact: Redact): string {
  if (!line.includes('=')) return line;
  let out = '';
  let cursor = 0;
  ASSIGNMENT.lastIndex = 0;

  for (let match = ASSIGNMENT.exec(line); match !== null; match = ASSIGNMENT.exec(line)) {
    const name = match[2] as string;
    const valueStart = match.index + match[0].length;
    const opener = line[valueStart] ?? '';
    const quoted = opener === '"' || opener === "'";

    let valueEnd: number;
    if (quoted) {
      const close = line.indexOf(opener, valueStart + 1);
      valueEnd = close === -1 ? line.length : close;
    } else {
      valueEnd = valueStart;
      while (valueEnd < line.length && !/[\s"';)]/.test(line[valueEnd] as string)) valueEnd += 1;
      // `${NAME:-default}` contains characters that would otherwise end a bare value.
      if (line.startsWith('${', valueStart)) {
        const brace = line.indexOf('}', valueStart);
        if (brace !== -1) valueEnd = brace + 1;
      }
    }
    const value = line.slice(quoted ? valueStart + 1 : valueStart, valueEnd);
    ASSIGNMENT.lastIndex = Math.max(valueEnd, valueStart);

    const credential = strict ? isConfigCredentialKey(name) : isCredentialKey(name);
    if (!credential || hasMarker(value) || value === '') continue;
    if (line[valueStart - 2] === '=' || line[valueStart] === '=') continue; // `==`, `===`

    let replacement: string | undefined;
    const defaulted = /^(\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=?+])(.{0,2000})\}$/.exec(value);
    if (defaulted !== null) {
      // ${NAME:-default}: the reference is kept, the default is the secret.
      if (!isHarmless(defaulted[2] as string)) replacement = `${defaulted[1] as string}[REDACTED:named-secret]}`;
    } else if (value.startsWith('$(') || value.startsWith('`')) {
      replacement = undefined; // handled by scrubSubstitutions
    } else if (isHarmless(value) || /^(?:true|false|yes|no|on|off)$/i.test(value)) {
      replacement = undefined;
    } else if (strict) {
      if (!(isSecretReferenceKey(name) && isBenignValue(value))) replacement = '[REDACTED:named-secret]';
    } else if (!quoted) {
      const bare = unquote(value);
      const expression = /[.([]/.test(bare) && !looksLikeSecretWord(bare);
      if (!expression && bare.length >= 6 && (looksLikeSecretWord(bare) || /\d/.test(bare))) {
        replacement = '[REDACTED:named-secret]';
      }
    }
    if (replacement === undefined) continue;

    redact('named-secret');
    out += line.slice(cursor, quoted ? valueStart + 1 : valueStart) + replacement;
    cursor = valueEnd;
  }
  return out + line.slice(cursor);
}

/** `TOKEN=$(echo Sup3r…)`: inside a substitution assigned to a credential, mask secret-looking words. */
function scrubSubstitutions(line: string, redact: Redact): string {
  if (!line.includes('$(') && !line.includes('`')) return line;
  return line.replace(
    /(\b([A-Za-z_][A-Za-z0-9_]{0,80})=["']?(?:\$\(|`))([^)`\n]{1,1000})/g,
    (match: string, head: string, name: string, body: string) => {
      if (!isConfigCredentialKey(name)) return match;
      let changed = false;
      const scrubbed = body.replace(/[^\s"'|;&<>]{6,200}/g, (word: string) => {
        if (hasMarker(word) || !looksLikeSecretWord(word)) return word;
        changed = true;
        return '[REDACTED:named-secret]';
      });
      if (!changed) return match;
      redact('named-secret');
      return `${head}${scrubbed}`;
    },
  );
}

export interface KeylessOptions {
  /** Treat bare `NAME=value` right-hand sides as literals. */
  readonly strictAssignments: boolean;
}

/** Apply every keyless rule to one line. */
export function scrubKeyless(input: string, options: KeylessOptions, redact: Redact): string {
  let line = scrubInlineKeyMaterial(input, redact);

  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    if (!rule.pattern.test(line)) continue;
    rule.pattern.lastIndex = 0;
    const current = line;
    line = current.replace(rule.pattern, (...args: unknown[]) => {
      const groups = args.slice(0, -2) as string[];
      const whole = groups[0] as string;
      const secret = groups[rule.secret] ?? '';
      if (secret === '' || isHarmless(secret) || whole.includes(MARKER)) return whole;
      if (rule.when !== undefined && !rule.when(groups, current)) return whole;
      redact(rule.kind);
      let out = '';
      for (let index = 1; index < groups.length; index += 1) {
        out += index === rule.secret ? `[REDACTED:${rule.kind}]` : (groups[index] ?? '');
      }
      return out;
    });
  }

  line = scrubBareUserinfo(line, redact);
  line = scrubSubstitutions(line, redact);
  return scrubAssignments(line, options.strictAssignments, redact);
}
