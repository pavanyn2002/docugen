import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildEvidence, isReadableEvidence } from '../src/narrate/evidence.js';
import { isPlainlyBenignDefault } from '../src/privacy/benign.js';
import { isCredentialLikeLiteral, isSecretLikeName, redactionModeFor, redactSecrets } from '../src/privacy/redact.js';

/**
 * The cases two independent reviews used to get a credential past redaction.
 * Each row is a place a real repository keeps a secret; the planted value must
 * not survive. Kept as a table so a new shape is one line to add.
 */

type Mode = 'config' | 'code' | 'prose';
const S = 'Sup3rS3cretQz';

const CONFIG: readonly (readonly [string, string])[] = [
  ['compose map', `    environment:\n      POSTGRES_PASSWORD: ${S}\n`],
  ['compose list', `    environment:\n      - JWT_SECRET=${S}\n`],
  ['compose quoted list item', `    environment:\n      - "API_TOKEN=${S}"\n`],
  ['compose single-quoted list item', `    environment:\n      - 'API_TOKEN=${S}'\n`],
  ['short key PASS', `DB_PASS=${S}\n`],
  ['bare PASS', `PASS=${S}\n`],
  ['pw key', `pw: ${S}\n`],
  ['auth key', `auth: ${S}\n`],
  ['salt key', `salt: ${S}\n`],
  ['JWT_KEY', `JWT_KEY=${S}\n`],
  ['DEPLOY_KEY', `DEPLOY_KEY: ${S}\n`],
  ['one-token PGPASSWORD', `PGPASSWORD=${S}\n`],
  ['camel adminPass', `adminPass: ${S}\n`],
  ['ansible_ssh_pass', `ansible_ssh_pass=${S}\n`],
  ['dotted db.pass', `db.pass=${S}\n`],
  ['a 40-character value under a plain key', 'key: wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYa\n'],
  ['slack webhook', 'SLACK_WEBHOOK: https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX\n'],
  ['k8s name and value pair', `        env:\n          - name: DB_PASSWORD\n            value: ${S}\n`],
  ['yaml block scalar', `password: |\n  ${S}\n`],
  ['yaml folded scalar', `password: >-\n  ${S}\n`],
  ['value on the next line', `password:\n  ${S}\n`],
  ['flow map', `db: {user: app, password: ${S}}\n`],
  ['anchor', `password: &pw ${S}\n`],
  ['tag', `password: !!str ${S}\n`],
  ['flow list', `secrets: [${S}]\n`],
  ['xml element', `<password>${S}</password>\n`],
  ['xml dotted element', `<db.password>${S}</db.password>\n`],
  ['xml attribute', `<user name="app" password="${S}" />\n`],
  ['properties with a space separator', `spring.datasource.password ${S}\n`],
  ['properties with a colon', `db.password: ${S}\n`],
  ['json nested', `{"db": {"password": "${S}"}}\n`],
  ['npm auth token key', `{"//registry.example.com/:_authToken": "${S}"}\n`],
  ['terraform variable default', `variable "db_password" {\n  default = "${S}"\n}\n`],
  ['terraform locals', `locals {\n  pw = "${S}"\n}\n`],
  ['a value that begins with a dollar sign', 'password: $ecretPa55word\n'],
  ['an all-digit value', 'password: 84729105\n'],
  ['a value that begins your-', `password: your-${S}\n`],
  ['a value in angle brackets', `password: <${S}!>\n`],
  ['a value in template braces', `password: "{{${S}}}"\n`],
  ['a quoted value containing the other quote', `password: "it's ${S}"\n`],
  ['an unquoted value containing a hash', `PASSWORD=abc#${S}\n`],
  ['list-form command flag', `    command: ["node", "app.js", "--password", "${S}"]\n`],
];

const DOCKERFILE: readonly (readonly [string, string])[] = [
  ['ENV pair', `ENV NPM_TOKEN=${S}\n`],
  ['second ENV pair on a line', `ENV A=1 API_TOKEN=${S}\n`],
  ['ENV space form', `ENV API_TOKEN ${S}\n`],
  ['ARG default', `ARG DB_PASSWORD=${S}\n`],
  ['RUN echo', `RUN echo "PASSWORD=${S}" > /app/.env\n`],
  ['RUN inline assignment', `RUN PASSWORD=${S} ./install.sh\n`],
];

const CODE: readonly (readonly [string, string])[] = [
  ['env fallback with ||', `const password = process.env.DB_PASSWORD || '${S}';`],
  ['env fallback with ??', `const password = process.env.DB_PASSWORD ?? "${S}";`],
  ['fallback inside an options object', `const pool = new Pool({ host: 'db', password: process.env.PGPASSWORD || '${S}' });`],
  ['python environ.get default', `password = os.environ.get("DB_PASSWORD", "${S}")`],
  ['python setdefault', `os.environ.setdefault("DB_PASSWORD", "${S}")`],
  ['ruby ENV.fetch', `password = ENV.fetch("DB_PASSWORD", "${S}")`],
  ['java getOrDefault', `String pw = env.getOrDefault("DB_PASSWORD", "${S}");`],
  ['spring @Value default', `@Value("\${db.password:${S}}") private String password;`],
  ['php env default', `'token' => env('API_TOKEN', '${S}'),`],
  ['positional login', `client.login('admin', '${S}');`],
  ['jwt.sign literal', `const token = jwt.sign(payload, '${S}');`],
  ['php define', `define('DB_PASSWORD', '${S}');`],
  ['php array index', `$cfg['password'] = '${S}';`],
  ['csharp NetworkCredential', `var c = new NetworkCredential("user", "${S}");`],
  ['java getConnection', `DriverManager.getConnection(url, "sa", "${S}");`],
  ['go typed const', `const Password string = "${S}"`],
  ['csharp property initialiser', `public string Password { get; set; } = "${S}";`],
  ['list assigned to a credential name', `secrets = ['${S}']`],
  ['comparison', `if (password === '${S}') { allow(); }`],
  ['setter call', `config.setPassword('${S}');`],
  ['concatenation', `PASSWORD = "abc" + "${S}"`],
  ['django settings', `DATABASES = {'default': {'PASSWORD': '${S}'}}`],
  ['django secret key', `SECRET_KEY = 'django-insecure-${S}'`],
  ['bare assignment', `password = ${S}`],
];

const KEYLESS: readonly (readonly [string, string])[] = [
  ['bearer header', `Authorization: Bearer ${S}`],
  ['token header', `Authorization: token ${S}`],
  ['api key header', `X-Api-Key: ${S}`],
  ['curl -u', `curl -u admin:${S} https://api.example.com/x`],
  ['mysql -p', `mysql -u root -p${S} mydb`],
  ['docker login -p', `docker login -u ci -p ${S} registry.example.com`],
  ['sshpass', `sshpass -p '${S}' ssh host`],
  ['redis requirepass', `redis-server --requirepass ${S}`],
  ['ado connection string', `Server=db;User Id=sa;Password=${S};`],
  ['jdbc query password', `jdbc:mysql://db/app?user=a&password=${S}`],
  ['postgres query password', `postgresql://db/app?password=${S}`],
  ['redis url with empty user', `redis://:${S}@cache:6379/0`],
  ['shell export', `export PGPASSWORD=${S}`],
  ['shell inline', `PGPASSWORD=${S} psql -h db`],
  ['shell local', `local password=${S}`],
  ['shell readonly', `readonly API_TOKEN=${S}`],
  ['shell default expansion', `echo "\${DB_PASSWORD:-${S}}"`],
];

const PROSE: readonly (readonly [string, string])[] = [
  ['a sentence', `The admin password is ${S}`],
  ['a table cell', `| DB_PASSWORD | ${S} |`],
  ['an assignment in text', `Set PGPASSWORD=${S} before running.`],
  ['a yaml pair in a list', `- name: DB_PASSWORD\n  value: ${S}`],
];

const TOKENS: readonly string[] = [
  'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  'github_pat_11ABCDEFG0abcdefghijklmnopqrstuv',
  'glpat-ABCDEFGHIJKLMNOPQRST',
  'npm_abcdefghijklmnopqrstuvwxyz0123456789',
  'sk_live_51H8abcdefghijklmnopqrstuv',
  'whsec_abcdefghijklmnopqrstuvwxyz',
  'AKIAIOSFODNN7EXAMPLE',
  'xoxb-123456789012-abcdefghijkl',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
];

function expectMasked(mode: Mode, rows: readonly (readonly [string, string])[]): void {
  it.each(rows)('%s', (_label, text) => {
    const out = redactSecrets(text, { mode }).text;
    for (const secret of [S, '$ecretPa55word', '84729105', 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEYa', 'XXXXXXXXXXXXXXXXXXXXXXXX']) {
      if (text.includes(secret)) expect(out).not.toContain(secret);
    }
    // Masking never changes how many lines there are: citations depend on it.
    expect(out.split('\n')).toHaveLength(text.split('\n').length);
  });
}

describe('settings files: every value that is not plainly safe is masked', () => {
  expectMasked('config', CONFIG);
});

describe('Dockerfiles', () => {
  it.each(DOCKERFILE)('%s', (_label, text) => {
    expect(redactionModeFor('Dockerfile')).toBe('config');
    expect(redactSecrets(text, { mode: 'config' }).text).not.toContain(S);
  });
});

describe('source code: literals governed by a credential', () => {
  expectMasked('code', CODE);
});

describe('credentials with no key name', () => {
  describe.each(['config', 'code', 'prose'] as const)('in %s mode', (mode) => {
    expectMasked(mode, KEYLESS);
  });
});

describe('hand-written documentation', () => {
  expectMasked('prose', PROSE);

  it('keeps the documented name, so the audit can still check it', () => {
    const out = redactSecrets(`| DB_PASSWORD | ${S} |\nSet \`REDIS_URL\` and \`PORT\`.`, { mode: 'prose' }).text;
    expect(out).toContain('DB_PASSWORD');
    expect(out).toContain('REDIS_URL');
    expect(out).toContain('PORT');
  });
});

describe('generated-looking tokens, in any mode', () => {
  it.each(TOKENS)('%s', (token) => {
    for (const mode of ['config', 'code', 'prose'] as const) {
      expect(redactSecrets(`value here ${token} end`, { mode }).text).not.toContain(token);
    }
  });

  it('masks a PGP private key block and keeps the line count', () => {
    const block = ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'lQOYBGXXXXXXXXXXXX', '=AbCd', '-----END PGP PRIVATE KEY BLOCK-----'].join('\n');
    const out = redactSecrets(`a\n${block}\nz`).text;
    expect(out).not.toContain('lQOYBGXXXXXXXXXXXX');
    expect(out.split('\n')).toHaveLength(6);
  });
});

describe('what is kept, so the result is still documentation', () => {
  it.each([
    ['config', 'services:\n  api:\n    image: node:20-alpine\n    ports:\n      - "3000:3000"\n    restart: unless-stopped\n'],
    ['config', '    environment:\n      DB_PASSWORD: ${DB_PASSWORD}\n      PORT: 3000\n      LOG_LEVEL: debug\n      NODE_ENV: production\n'],
    ['config', 'secretName: db-credentials\nexistingSecret: my-secret\nimagePullSecrets:\n  - name: regcred\n'],
    ['config', 'tokenUrl: https://auth.example.com/oauth/token\npasswordPolicy: strict\n'],
    ['config', 'jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: npm test\n'],
    ['config', 'FROM node:20-alpine AS build\nWORKDIR /app\nRUN npm ci\nEXPOSE 3000\nCMD ["node", "dist/server.js"]\n'],
    ['code', 'const token = jwt.sign(payload, key);\nconst password = req.body.password;\nconst primaryKey = "id";\n'],
    ['code', "const tokenType = 'Bearer';\nconst tokenHeader = 'X-CSRF-Token';\nconst credentials = 'include';\nconst tokenExpiry = '7d';\n"],
    ['code', "errors.password = 'Password is required';\nconst tokenUrl = '/oauth/token';\n"],
    ['code', 'const tokenCount = 4;\nconst passwordPolicy = true;\n'],
  ] as const)('%s: unchanged', (mode, text) => {
    expect(redactSecrets(text, { mode }).text).toBe(text);
  });
});

describe('files that are never sent', () => {
  it.each([
    'env.production', 'env.txt', '.env~', '.env.bak', 'id_rsa.bak', 'keystore.jks.bak', '.npmrc.bak',
    'private.pem.example', 'deploy_key', 'ssh/id_ed25519_work', 'wp-config.php', 'local.settings.json',
    'appsettings.Production.json', 'application-prod.yml', '.terraformrc', '.boto', '.s3cfg', '.dockercfg',
    'auth.json', '.vault-token', '.dev.vars', '.flaskenv', '.my.cnf', 'htpasswd', '_netrc', 'kubeconfig.yaml',
    'aws/credentials', '.gem/credentials', 'firebase-adminsdk-abc.json', 'google-services.json', 'gcp-key.json',
    'token.json', 'secrets/prod.yaml', '.secrets', 'config/credentials/production.yml.enc', 'vault.yml',
    'helm/values-prod.yaml', '.git/config', 'dump.sql',
  ])('%s', (file) => {
    expect(isReadableEvidence(file)).toBe(false);
  });

  it.each(['.env.example', 'src/config.ts', 'supabase/migrations/0001_initial.sql', 'docker-compose.yml', 'appsettings.json', 'k8s/deployment.yaml'])(
    'still reads %s',
    (file) => {
      expect(isReadableEvidence(file)).toBe(true);
    },
  );

  const created: string[] = [];
  afterAll(async () => {
    await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it.each([
    ['a Secret with a trailing comment', 'apiVersion: v1\nkind:   Secret # db\nstringData:\n  url: Sup3rCommentedKind\n'],
    ['a Secret inside a List', 'apiVersion: v1\nkind: List\nitems:\n  - kind: Secret\n    stringData:\n      url: Sup3rListKind\n'],
    ['a service account key under an ordinary name', '{"type": "service_account", "private_key_id": "abc123def456", "private_key": "-----BEGIN PRIVATE KEY-----\\nMIIE\\n-----END PRIVATE KEY-----\\n"}'],
    ['an Ansible vault', '$ANSIBLE_VAULT;1.1;AES256\n6162636465666768\n'],
  ])('skips %s by its contents', async (_label, contents) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-gate-'));
    created.push(root);
    await fs.mkdir(path.join(root, 'deploy'), { recursive: true });
    await fs.writeFile(path.join(root, 'deploy/app.yaml'), contents, 'utf8');
    const evidence = await buildEvidence({
      root,
      requests: [{ file: 'deploy/app.yaml' }],
      limits: { maxFiles: 5, maxBytesPerFile: 20_000, maxTotalBytes: 100_000 },
      redact: true,
    });
    expect(evidence.includedFiles).toEqual([]);
  });
});

describe('defaults printed on a verified line', () => {
  it.each([
    ['DB_PASS', "'Sup3rDbPassDefault!'"],
    ['PGPASSWORD', "'Sup3rPoolPw'"],
    ['MSSQL_CONN', "'Server=db;User Id=sa;Password=Sup3rConnDefault;'"],
    ['ADMIN_PIN', "'84729105'"],
    ['STRIPE', '"whsec_abcdefghijklmnopqrstuvwxyz"'],
    ['GREETING', "'Sup3rS3cretQz'"],
  ])('withholds %s', (name, value) => {
    expect(isPlainlyBenignDefault(name, value)).toBe(false);
  });

  it.each([
    ['PORT', "'3000'"],
    ['NODE_ENV', "'development'"],
    ['LOG_LEVEL', 'info'],
    ['AUTH_SERVICE_URL', "'http://localhost:8001'"],
    ['ENABLE_CACHE', 'true'],
    ['UPLOAD_DIR', "'./uploads'"],
  ])('prints %s', (name, value) => {
    expect(isPlainlyBenignDefault(name, value)).toBe(true);
  });

  it('classifies environment variable names', () => {
    for (const name of ['DB_PASS', 'PGPASSWORD', 'MSSQL_CONN', 'ADMIN_PIN', 'AUTH_SECRET', 'SLACK_WEBHOOK_URL', 'API_KEY']) {
      expect(isSecretLikeName(name), name).toBe(true);
    }
    for (const name of ['AUTH_MODE', 'AUTH_SERVICE_URL', 'CERTIFICATE_PATH', 'SALT_ROUNDS', 'PORT', 'TOKEN_URL']) {
      expect(isSecretLikeName(name), name).toBe(false);
    }
  });

  it('recognises a credential-shaped literal', () => {
    expect(isCredentialLikeLiteral("'Server=db;Password=x1y2z3;'")).toBe(true);
    expect(isCredentialLikeLiteral("'84729105'")).toBe(true);
    expect(isCredentialLikeLiteral("'development'")).toBe(false);
  });
});

describe('performance', () => {
  // Each of these shapes took over twenty seconds at 200 KB before.
  it.each([
    ['leading whitespace', ' '.repeat(200_000)],
    ['dotted run', 'a.'.repeat(100_000)],
    ['repeated credential word', 'password'.repeat(25_000)],
    ['long url', `http://${'a'.repeat(200_000)}`],
    ['jwt-like', `eyJ${'a'.repeat(100_000)}.${'b'.repeat(100_000)}`],
    ['sendgrid-like', 'SG.aaa.'.repeat(28_000)],
  ])('stays linear on %s', (_label, text) => {
    for (const mode of ['config', 'code', 'prose'] as const) {
      const started = Date.now();
      redactSecrets(text, { mode });
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
});
