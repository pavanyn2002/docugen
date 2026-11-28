import fs from 'node:fs/promises';
import path from 'node:path';
import { redactionModeFor, redactSecrets } from './redact.js';

/**
 * Files that are never shown to a model, whatever asks for them.
 *
 * Redaction is a second line of defence. The first is not reading a file whose
 * whole purpose is to hold credentials: no rule that masks values inside a
 * `.env` is as reliable as leaving the `.env` on disk.
 *
 * Matching is on the repo-relative POSIX path, case-insensitively, because the
 * same name on Windows and macOS is the same file.
 */

/** Suffixes editors and tools add when they copy a file aside. */
const BACKUP_SUFFIX = /(?:~|\.bak|\.backup|\.orig|\.old|\.save|\.swp|\.swo|\.tmp|\.copy|\.\d{1,3})$/i;

/** A name that marks a file as a template to be filled in, not the filled-in thing. */
const EXAMPLE_PART =
  /[./_-](?:example|sample|template|tmpl|dist|defaults?|skel)(?:\.(?:ya?ml|json|env|properties|toml|ini|txt|tfvars))?$/i;

const BLOCKED: readonly RegExp[] = [
  // dotenv in every spelling: .env, .env.local, .env-prod, .envrc, prod.env, env.production, env.txt
  /(?:^|\/)\.env(?:[.\-_~][^/]*)?$/i,
  /(?:^|\/)\.envrc(?:[.\-_~][^/]*)?$/i,
  // Files named for one credential, per-user tool settings, and local databases.
  /(?:^|\/)[^/]*(?:token|api[-_]?key|passwd|password)s?\.(?:txt|json)$/i,
  /(?:^|\/)\.(?:ssh|gnupg|m2|chef|docker)\/[^/]+$/i,
  /(?:^|\/)(?:\.gitconfig|pip\.conf|local\.properties)$/i,
  /\.(?:sqlite3?|db|mdb|kdb)$/i,
  /(?:^|\/)[^/]*\.env$/i,
  /(?:^|\/)env\.(?:prod|production|staging|stage|dev|development|local|test|qa|uat|live|txt|sh|json|ya?ml)[^/]*$/i,
  /(?:^|\/)\.envs\//i,
  /(?:^|\/)\.(?:flaskenv|dev\.vars|secrets?|vault-token|vault_pass|boto|s3cfg|dockercfg|terraformrc|my\.cnf|pgpass|netrc|npmrc|yarnrc\.yml|pypirc|htpasswd|git-credentials|gem\/credentials)(?:[.\-_][^/]*)?$/i,
  /(?:^|\/)(?:_netrc|htpasswd|terraform\.rc|wp-config(?:-[a-z]+)?\.php|local\.settings\.json|auth\.json|token\.json|tokens?\.json|master\.key|deploy_key|deploy_rsa)$/i,
  // Key material and keystores. Never an "example" worth sending.
  /\.(?:pem|key|p8|p12|pfx|keystore|jks|bks|kdbx|gpg|pgp|asc|ppk|der|crt\.key|enc)$/i,
  /\.(?:jks|keystore|pem|p12|pfx)\.[^/]*$/i,
  /\.key\.(?:bak|backup|example|sample|old|orig|txt|pub|enc|\d{1,3})$/i,
  /(?:^|\/)id_(?:rsa|dsa|ed25519|ecdsa)[^/]*$/i,
  /(?:^|\/)[^/]*(?:_|-)(?:rsa|ed25519|ecdsa)(?:_key)?$/i,
  // Cloud and cluster credentials.
  /(?:^|\/)kubeconfig[^/]*$/i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.?(?:aws|gcloud|azure|oci|gem|docker|config\/gcloud)\/(?:credentials|config\.json|access_tokens\.db|credentials\.db)[^/]*$/i,
  /(?:^|\/)[^/]*firebase-adminsdk[^/]*\.json$/i,
  /(?:^|\/)(?:google-services\.json|GoogleService-Info\.plist)$/i,
  /(?:^|\/)[^/]*(?:service[-_]?account|client[-_]?secret)[^/]*\.json$/i,
  /(?:^|\/)[^/]*[-_]key\.json$/i,
  /(?:^|\/)(?:key|sa|credentials?|creds?)\.json$/i,
  // Files and folders named for what they hold.
  // A folder named for secrets: its data files, not source code that manages secrets.
  /(?:^|\/)\.?secrets?\/(?:.*\/)?[^/.]*$/i,
  /(?:^|\/)\.?secrets?\/.*\.(?:ya?ml|json|txt|env|properties|ini|toml|conf|cfg|csv|xml|enc|key|pem)$/i,
  /(?:^|\/)(?:secrets?|credentials?|creds?|passwords?)(?:[.\-_][^/]*)?\.(?:ya?ml|json|toml|ini|properties|txt|csv|enc|xml|conf|cfg)$/i,
  /(?:^|\/)credentials(?:\/[^/]+)?\.ya?ml\.enc$/i,
  /(?:^|\/)(?:group_vars|host_vars)\/(?:.*\/)?vault[^/]*$/i,
  /(?:^|\/)vault[^/]*\.ya?ml$/i,
  // Environment-specific settings carry the real values.
  /(?:^|\/)appsettings\.[^/.]+\.json$/i,
  /(?:^|\/)application-(?:prod|production|secret|secrets|live|staging|local)[^/]*\.(?:ya?ml|properties)$/i,
  /(?:^|\/)values[-_.](?:prod|production|secret|secrets|live|staging)[^/]*\.ya?ml$/i,
  // Terraform variable values and state.
  /\.tfvars(?:\.json)?$/i,
  /\.tfstate(?:\.[^/]*)?$/i,
  // The repository's own plumbing, and database dumps.
  /(?:^|\/)\.git\//i,
  /(?:^|\/)(?:dump|backup|export)[^/]*\.sql(?:\.gz)?$/i,
  /(?:^|\/)[^/]*[-_.](?:dump|backup)\.sql(?:\.gz)?$/i,
];

/** Names whose example variants are safe to read: they hold names and placeholders. */
const EXAMPLE_ELIGIBLE = /(?:^|\/)\.env[.\-_]|(?:^|\/)env\.|\.env$|(?:secrets?|credentials?|creds?|passwords?)[.\-_]|\.tfvars|appsettings\.|application-|values[-_.]|\.(?:npmrc|netrc|pypirc|flaskenv)/i;

function stripBackup(path: string): string {
  let current = path;
  for (let guard = 0; guard < 3; guard += 1) {
    const next = current.replace(BACKUP_SUFFIX, '');
    if (next === current || next === '' || next.endsWith('/')) break;
    current = next;
  }
  return current;
}

/** Whether a repo-relative file may be read as evidence. */
export function isReadableEvidence(file: string): boolean {
  const posix = file.replace(/\\/g, '/').replace(/^\.\//, '');
  // NTFS alternate streams and trailing dots or spaces resolve to the same file.
  if (/::\$|:\$DATA/i.test(posix) || /[. ]$/.test(posix)) return false;

  for (const candidate of new Set([posix, stripBackup(posix)])) {
    if (!BLOCKED.some((pattern) => pattern.test(candidate))) continue;
    const base = candidate.split('/').pop() ?? candidate;
    const example = EXAMPLE_ELIGIBLE.test(candidate) && EXAMPLE_PART.test(base) && candidate === posix;
    if (!example) return false;
  }
  return true;
}

/**
 * Content that is a credential store whatever the file is called.
 *
 * Checked on the raw contents before anything is numbered or redacted.
 */
export function holdsCredentials(contents: string): boolean {
  const head = contents.length > 400_000 ? contents.slice(0, 400_000) : contents;
  // A Kubernetes Secret at any indent, quoted or commented, alone or inside a List.
  if (/^[ \t-]{0,40}kind[ \t]{0,8}:[ \t]{0,8}["']?Secret["']?[ \t]{0,8}(?:#.*)?$/m.test(head)) return true;
  // Armoured private keys, including PGP and encrypted PEM.
  if (/-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----/.test(head)) return true;
  // Service-account style JSON.
  if (/"type"\s{0,4}:\s{0,4}"service_account"/.test(head) || /"private_key"\s{0,4}:\s{0,4}"/.test(head)) return true;
  // Ansible vault.
  return /^\$ANSIBLE_VAULT;/m.test(head);
}

export interface SafeSource {
  /** The file's text, with the same number of lines as on disk. */
  readonly text: string;
  readonly redactions: number;
  readonly kinds: readonly string[];
}

/**
 * Read a repository file for use as model context, or refuse.
 *
 * One function, used by every command that sends source to a model, so the
 * gate cannot be forgotten by a new caller: the name must be readable, the
 * path must stay inside the repository after links are resolved, the content
 * must not be a credential store, and the whole file is redacted before any
 * part of it is excerpted — a window that opens halfway through a multi-line
 * secret would otherwise show its second half.
 *
 * A hard link to a credential file cannot be told from an ordinary file by
 * name; only the content check and redaction stand behind that case.
 */
export async function readSafeSource(root: string, relative: string, redact: boolean): Promise<SafeSource | undefined> {
  const posix = relative.replace(/\\/g, '/');
  if (!isReadableEvidence(posix)) return undefined;

  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, relative);
  const relation = path.relative(resolvedRoot, target);
  if (relation === '' || relation === '..' || relation.startsWith(`..${path.sep}`) || path.isAbsolute(relation)) {
    return undefined;
  }
  if (!isReadableEvidence(relation.split(path.sep).join('/'))) return undefined;

  let contents: string;
  try {
    // `lstat`, not `stat`: a tracked link `config.txt -> ../.env` would
    // otherwise be read under an innocent name, or reach outside the repository.
    const stat = await fs.lstat(target);
    if (!stat.isFile()) return undefined;
    const real = path.relative(await fs.realpath(resolvedRoot), await fs.realpath(target)).split(path.sep).join('/');
    if (real === '' || real.startsWith('..') || path.isAbsolute(real) || !isReadableEvidence(real)) return undefined;
    contents = await fs.readFile(target, 'utf8');
  } catch {
    return undefined;
  }
  // A NUL byte means binary; numbering its "lines" would be noise.
  if (contents.includes(String.fromCharCode(0)) || holdsCredentials(contents)) return undefined;

  const normalised = contents.replace(/\r\n/g, '\n');
  if (!redact) return { text: normalised, redactions: 0, kinds: [] };
  const result = redactSecrets(normalised, { mode: redactionModeFor(posix) });
  return { text: result.text, redactions: result.count, kinds: result.kinds };
}

