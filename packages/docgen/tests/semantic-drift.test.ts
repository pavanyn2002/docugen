import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCheckCommand } from '../src/commands/check.js';
import { runDiffCommand } from '../src/commands/diff.js';
import { runExtractCommand } from '../src/commands/extract.js';
import { diffSnapshots, parseFailOn } from '../src/drift/diff.js';
import type { SemanticChange } from '../src/drift/diff.js';
import { buildSnapshot, parseSnapshot, serialiseSnapshot, SNAPSHOT_FORMAT, SNAPSHOT_MARKER, SnapshotFormatError } from '../src/drift/snapshot.js';
import type { Snapshot } from '../src/drift/snapshot.js';
import { DocgenError } from '../src/util/errors.js';
import { assertGeneratedTargets, isGeneratedFile } from '../src/util/generated.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];
const quiet = createLogger({ level: 'error' });

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function capture(): { logger: ReturnType<typeof createLogger>; json: () => any } {
  const chunks: string[] = [];
  const stream = { write(chunk: string): boolean { chunks.push(chunk); return true; } } as unknown as NodeJS.WritableStream;
  return { logger: createLogger({ level: 'error', stdout: stream }), json: () => JSON.parse(chunks.join('')) };
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const ROUTES = `import { Router } from 'express';
import { auth } from './auth';

const router = Router();

router.get('/orders', auth, listOrders);
router.get('/orders/:orderId', auth, getOrder);
router.delete('/orders/:orderId', auth, deleteOrder);

export default router;
`;

const SCHEMA = `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

model User {
  id    Int     @id @default(autoincrement())
  email String  @unique
  name  String?
  bio   String?
}
`;

const CONFIG = `export const port = process.env.PORT ?? '3000';
export const apiKey = process.env.API_KEY ?? 'sk-live-do-not-leak';
`;

async function write(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
}

/** An Express + Prisma repo with generated docs committed, as a team would have it. */
async function committedRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-semantic-'));
  created.push(root);
  await write(root, {
    'package.json': JSON.stringify({ name: 'shop', dependencies: { express: '^4.19.0', '@prisma/client': '^5.0.0' } }),
    'src/routes.ts': ROUTES,
    'src/auth.ts': 'export function auth(req, res, next) { next(); }\n',
    'src/config.ts': CONFIG,
    'prisma/schema.prisma': SCHEMA,
  });
  await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'dev@example.com');
  git(root, 'config', 'user.name', 'Developer');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'initial');
  return root;
}

async function diffJson(root: string, extra: Partial<Parameters<typeof runDiffCommand>[0]> = {}): Promise<any> {
  const out = capture();
  await runDiffCommand({ cwd: root, json: true, logger: out.logger, ...extra });
  return out.json();
}

const brief = (changes: readonly SemanticChange[]): string[] =>
  changes.map((change) => `${change.impact} ${change.category} ${change.change} ${change.subject}${change.field === undefined ? '' : ` .${change.field}`}`);

describe('snapshot.json', () => {
  it('is written with the pages, marked as generated, deterministic, and free of secret defaults', async () => {
    const root = await committedRepo();
    const file = path.join(root, 'docs/generated/snapshot.json');
    const first = await fs.readFile(file, 'utf8');
    expect(isGeneratedFile('docs/generated/snapshot.json', first)).toBe(true);
    const snapshot = parseSnapshot(first);
    expect(snapshot.format).toBe(SNAPSHOT_FORMAT);
    expect(Object.keys(snapshot.endpoints ?? {})).toEqual(['DELETE /orders/:orderId', 'GET /orders', 'GET /orders/:orderId']);
    expect(snapshot.endpoints?.['DELETE /orders/:orderId']?.guards).toEqual(['auth']);
    expect(Object.keys(snapshot.tables?.['User']?.columns ?? {})).toEqual(['bio', 'email', 'id', 'name']);
    // Recorded as written in the code, quotes included, as config.md shows it.
    expect(snapshot.config?.['PORT']?.default).toBe("'3000'");
    // A secret-looking name never has its fallback recorded.
    expect(snapshot.config?.['API_KEY']?.secretLike).toBe(true);
    expect(first).not.toContain('sk-live-do-not-leak');
    // No line numbers: they move whenever anything above them is edited.
    expect(first).not.toMatch(/"line"/);

    await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
    expect(await fs.readFile(file, 'utf8')).toBe(first);
  });

  it('refuses to overwrite a hand-written snapshot.json', async () => {
    const root = await committedRepo();
    await fs.writeFile(path.join(root, 'docs/generated/snapshot.json'), '{"mine": true}\n');
    await expect(assertGeneratedTargets(root, ['docs/generated/snapshot.json'])).rejects.toThrow(/unmarked file/);
  });

  it('rejects files that are not snapshots', () => {
    expect(() => parseSnapshot('not json')).toThrow(SnapshotFormatError);
    expect(() => parseSnapshot('{"format":"other/9"}')).toThrow(/unsupported format/);
    expect(() => parseSnapshot(`{"format":"${SNAPSHOT_FORMAT}","endpoints":[]}`)).toThrow(/endpoints/);
  });
});

describe('docgen diff on deliberate code changes', () => {
  it('reports nothing for edits that change no fact: comments, blank lines, moved lines', async () => {
    const root = await committedRepo();
    await write(root, {
      'src/routes.ts': `// Order routes.\n\n${ROUTES.replace("router.get('/orders', auth, listOrders);\n", '')
        .replace('export default router;', "router.get('/orders', auth, listOrders);\n\nexport default router;")}`,
      'prisma/schema.prisma': `// The schema.\n${SCHEMA}`,
    });
    const result = await diffJson(root);
    expect(result.changes).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('classifies removed endpoints, dropped guards, schema and configuration changes', async () => {
    const root = await committedRepo();
    await write(root, {
      'src/routes.ts': ROUTES
        .replace("router.delete('/orders/:orderId', auth, deleteOrder);", "router.delete('/orders/:orderId', deleteOrder);")
        .replace("router.get('/orders/:orderId', auth, getOrder);\n", '')
        .replace('export default router;', "router.post('/orders', auth, createOrder);\n\nexport default router;"),
      'prisma/schema.prisma': SCHEMA
        .replace('  name  String?\n', '  name  String\n')
        .replace('  bio   String?\n', '  phone String\n'),
      'src/config.ts': `${CONFIG.replace("'3000'", "'8080'")}export const origin = process.env.CORS_ORIGIN;\n`,
    });

    const result = await diffJson(root);
    expect(brief(result.changes)).toEqual([
      'breaking column removed User.bio',
      'breaking column changed User.name .nullable',
      'breaking column added User.phone',
      'breaking endpoint removed GET /orders/:orderId',
      'security endpoint changed DELETE /orders/:orderId .guards',
      'additive config added CORS_ORIGIN',
      'additive endpoint added POST /orders',
      'info config changed PORT .default',
    ]);
    expect(result.counts).toEqual({ breaking: 4, security: 1, behaviour: 0, additive: 2, info: 1 });
    const guard = result.changes.find((change: SemanticChange) => change.impact === 'security');
    expect(guard.message).toBe('DELETE /orders/:orderId lost `auth` and now has no guard or middleware.');
  });

  it('fails only on the impacts named by --fail-on', async () => {
    const root = await committedRepo();
    await write(root, { 'src/routes.ts': ROUTES.replace("router.delete('/orders/:orderId', auth, deleteOrder);", "router.delete('/orders/:orderId', deleteOrder);") });
    await expect(runDiffCommand({ cwd: root, json: true, logger: capture().logger, failOn: 'breaking' })).resolves.toBeUndefined();
    const failure = await runDiffCommand({ cwd: root, json: true, logger: capture().logger, failOn: 'security' }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DocgenError);
    expect((failure as DocgenError).code).toBe('semantic-change-blocked');
  });

  it('compares against an older revision, and says so when the base has no snapshot', async () => {
    const root = await committedRepo();
    await write(root, { 'src/routes.ts': ROUTES.replace("router.get('/orders', auth, listOrders);\n", '') });
    await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
    git(root, 'commit', '-q', '-am', 'drop list');
    // Working tree equals HEAD; HEAD~1 still had the endpoint.
    expect((await diffJson(root)).changes).toEqual([]);
    expect(brief((await diffJson(root, { base: 'HEAD~1' })).changes)).toEqual(['breaking endpoint removed GET /orders']);

    await fs.rm(path.join(root, 'docs/generated/snapshot.json'));
    git(root, 'commit', '-q', '-am', 'no snapshot');
    const missing = await runDiffCommand({ cwd: root, json: true, logger: capture().logger }).catch((error: unknown) => error);
    expect((missing as DocgenError).code).toBe('snapshot-missing-at-base');
    const unsafe = await runDiffCommand({ cwd: root, json: true, logger: capture().logger, base: '--output=/tmp/x' }).catch((error: unknown) => error);
    expect((unsafe as DocgenError).code).toBe('git-base-invalid');
  });

  it('compares two snapshot files without touching Git', async () => {
    const root = await committedRepo();
    const before = path.join(root, 'before.json');
    await fs.copyFile(path.join(root, 'docs/generated/snapshot.json'), before);
    await write(root, { 'src/routes.ts': ROUTES.replace("router.get('/orders', auth, listOrders);\n", '') });
    await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
    const result = await diffJson(root, { from: before, to: path.join(root, 'docs/generated/snapshot.json') });
    expect(brief(result.changes)).toEqual(['breaking endpoint removed GET /orders']);
  });
});

describe('docgen check explains drift semantically', () => {
  it('lists what changed when the committed docs are stale', async () => {
    const root = await committedRepo();
    await write(root, { 'src/routes.ts': ROUTES.replace("router.delete('/orders/:orderId', auth, deleteOrder);", "router.delete('/orders/:orderId', deleteOrder);") });
    const out = capture();
    await expect(runCheckCommand({ cwd: root, json: true, logger: out.logger })).rejects.toThrow(/out of date/);
    const report = out.json();
    expect(report.semantic.status).toBe('compared');
    expect(brief(report.semantic.changes)).toEqual(['security endpoint changed DELETE /orders/:orderId .guards']);
  });

  it('says the comparison is unavailable when no snapshot was committed yet', async () => {
    const root = await committedRepo();
    await fs.rm(path.join(root, 'docs/generated/snapshot.json'));
    const out = capture();
    await expect(runCheckCommand({ cwd: root, json: true, logger: out.logger })).rejects.toThrow(/out of date/);
    const report = out.json();
    expect(report.drift).toContainEqual({ file: 'docs/generated/snapshot.json', kind: 'missing' });
    expect(report.semantic.status).toBe('missing');
  });

  it('does not compare when the docs are current', async () => {
    const root = await committedRepo();
    const out = capture();
    await runCheckCommand({ cwd: root, json: true, logger: out.logger });
    expect(out.json().semantic).toBeUndefined();
  });
});

describe('snapshot identity', () => {
  const endpointEntry = (application: string, file: string) => ({
    id: `${application}:${file}`, source: { file, line: 3 }, extractionMethod: 'ast' as const, certainty: 'high' as const,
    method: 'GET' as const, path: '/health', params: [], middleware: [], application,
  });
  const results = (entries: ReturnType<typeof endpointEntry>[]) => new Map([[
    'endpoints' as const,
    { extractor: 'endpoints' as const, applicable: true, detected: ['express'], entries, gaps: [], skips: [], durationMs: 0 },
  ]]);

  it('keys an endpoint by method and path, so moving the app file is not a removal', () => {
    const before = buildSnapshot(results([endpointEntry('.:express:src/app.ts#app', 'src/app.ts')]));
    const after = buildSnapshot(results([endpointEntry('.:express:src/server/app.ts#app', 'src/server/app.ts')]));
    expect(Object.keys(before.endpoints ?? {})).toEqual(['GET /health']);
    expect(brief(diffSnapshots(before, after).changes)).toEqual(['info endpoint changed GET /health .file']);
  });

  it('adds the application scope only when two applications serve the same route', () => {
    const snapshot = buildSnapshot(results([
      endpointEntry('api:express:api/app.ts#app', 'api/app.ts'),
      endpointEntry('admin:express:admin/app.ts#app', 'admin/app.ts'),
    ]));
    expect(Object.keys(snapshot.endpoints ?? {})).toEqual([
      'GET /health [admin:express:admin/app.ts#app]',
      'GET /health [api:express:api/app.ts#app]',
    ]);
  });
});

describe('diff rules', () => {
  const base = (parts: Partial<Snapshot>): Snapshot => ({ $generated: SNAPSHOT_MARKER, format: SNAPSHOT_FORMAT, gaps: {}, ...parts });
  const endpoint = { method: 'GET', path: '/a', params: [], guards: ['auth'], resolved: true, certainty: 'high', file: 'a.ts' };

  it('does not read a section that exists on one side only as everything removed', () => {
    const result = diffSnapshots(base({ endpoints: { 'GET /a': endpoint } }), base({}));
    expect(result.changes).toEqual([]);
    expect(result.incomparable).toEqual(['endpoints']);
  });

  it('treats new middleware as breaking, reordering as info, and a moved handler as info', () => {
    const result = diffSnapshots(
      base({ endpoints: { 'GET /a': { ...endpoint, guards: ['auth', 'log'] } } }),
      base({ endpoints: { 'GET /a': { ...endpoint, guards: ['log', 'auth', 'rateLimit'], file: 'b.ts' } } }),
    );
    expect(brief(result.changes)).toEqual(['breaking endpoint changed GET /a .guards', 'info endpoint changed GET /a .file']);
    const reorder = diffSnapshots(
      base({ endpoints: { 'GET /a': { ...endpoint, guards: ['auth', 'log'] } } }),
      base({ endpoints: { 'GET /a': { ...endpoint, guards: ['log', 'auth'] } } }),
    );
    expect(brief(reorder.changes)).toEqual(['info endpoint changed GET /a .guards']);
  });

  it('treats a shape becoming visible or invisible as info, and one named shape replacing another as breaking', () => {
    const at = (request?: string) => base({ endpoints: { 'GET /a': { ...endpoint, ...(request === undefined ? {} : { request }) } } });
    expect(brief(diffSnapshots(at(), at('CreateDto')).changes)).toEqual(['info endpoint changed GET /a .request']);
    expect(brief(diffSnapshots(at('CreateDto'), at()).changes)).toEqual(['info endpoint changed GET /a .request']);
    expect(brief(diffSnapshots(at('CreateDto'), at('CreateDtoV2')).changes)).toEqual(['breaking endpoint changed GET /a .request']);
  });

  it('reports a lost config default and coverage changes', () => {
    const result = diffSnapshots(
      base({ config: { PORT: { name: 'PORT', kind: 'env', secretLike: false, declared: false, default: '3000' } }, gaps: { 'endpoints/route-path-unresolved': 1 } }),
      base({ config: { PORT: { name: 'PORT', kind: 'env', secretLike: false, declared: false } }, gaps: { 'endpoints/route-path-unresolved': 3 } }),
    );
    expect(brief(result.changes)).toEqual(['breaking config changed PORT .default', 'info coverage changed endpoints/route-path-unresolved .unresolved']);
  });

  it('serialises one entity per line', () => {
    const text = serialiseSnapshot(base({ endpoints: { 'GET /a': endpoint, 'GET /b': { ...endpoint, path: '/b' } } }));
    expect(text.split('\n').filter((line) => line.startsWith('    "GET'))).toHaveLength(2);
    expect(parseSnapshot(text).endpoints?.['GET /b']?.path).toBe('/b');
  });

  it('parses --fail-on', () => {
    expect(parseFailOn(undefined)).toEqual([]);
    expect(parseFailOn('none')).toEqual([]);
    expect(parseFailOn('any')).toEqual(['breaking', 'security', 'behaviour', 'additive', 'info']);
    expect(parseFailOn('breaking, security')).toEqual(['breaking', 'security']);
    expect(() => parseFailOn('breaking,oops')).toThrow(/oops/);
  });
});
