import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAuditDocsCommand } from '../src/commands/audit-docs.js';
import { chunkDocument, gateModelFindings, loadAuditStore, loadAuditView, redactDocument } from '../src/narrate/audit.js';
import { AUDIT_PAGE, findingLane, renderAuditPage } from '../src/narrate/audit-render.js';
import { emptyRepoReferences, findDocReferences, mechanicalFindings } from '../src/narrate/audit-mechanical.js';
import { parseMakeTargets, parsePackageRuns } from '../src/narrate/audit-commands.js';
import type { RepoReferences } from '../src/narrate/audit-mechanical.js';
import type { AuditFact } from '../src/narrate/audit-types.js';
import { renderFrontMatter } from '../src/render/markdown.js';
import { createLogger } from '../src/util/logger.js';
import type { AgentBackend, AgentOutcome, AgentRequest } from '../src/agents/types.js';

const created: string[] = [];
const quiet = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-audit-'));
  created.push(dir);
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** A backend whose reply is computed from the prompt, so a test can name a real fact id. */
function scriptedBackend(
  reply: (prompt: string, call: number) => AgentOutcome,
): AgentBackend & { calls: AgentRequest[] } {
  const calls: AgentRequest[] = [];
  return {
    id: 'fake',
    name: 'Fake backend',
    setupHint: 'n/a',
    calls,
    async isAvailable() {
      return true;
    },
    async run(request: AgentRequest) {
      calls.push(request);
      return reply(request.prompt, calls.length);
    },
  };
}

const findingsJson = (findings: readonly unknown[]): AgentOutcome => ({ ok: true, text: JSON.stringify({ findings }) });

/** The id the facts block gave to a fact whose text contains `needle`. */
function factId(prompt: string, needle: string): string {
  const line = prompt.split('\n').find((candidate) => /^- [A-Z]\d+: /.test(candidate) && candidate.includes(needle));
  const id = line === undefined ? undefined : /^- ([A-Z]\d+): /.exec(line)?.[1];
  if (id === undefined) throw new Error(`no fact containing '${needle}' in the prompt`);
  return id;
}

const APP = [
  "const express = require('express');",
  'const app = express();',
  'function requireAuth(req, res, next) { next(); }',
  "app.get('/api/users', requireAuth, (req, res) => res.json([]));",
  "app.post('/api/users', (req, res) => res.json({}));",
  'const databaseUrl = process.env.DATABASE_URL;',
  'app.listen(3000);',
  '',
].join('\n');

const README = [
  '# Service', // 1
  '', // 2
  'Run `npm run migrate` before the first start, then `npm run build`.', // 3
  'Sign in with `POST /api/login`. Listing is `GET /api/users`, which is public.', // 4
  'Set `REDIS_URL` and `DATABASE_URL`.', // 5
  'The entry point was `src/old/file.ts`; it is now `src/app.js`.', // 6
  '',
].join('\n');

const BASE = {
  'package.json': JSON.stringify({ dependencies: { express: '^4.19.0' }, scripts: { build: 'tsc', test: 'vitest' } }),
  'src/app.js': APP,
  'README.md': README,
};

const page = (root: string): Promise<string> =>
  fs.readFile(path.join(root, 'docs', 'generated', 'guide', AUDIT_PAGE), 'utf8');

describe('repository checks, with no model', () => {
  it('reports a missing path, an unknown script, an absent endpoint and an unread variable', async () => {
    const root = await makeRepo(BASE);
    const report = await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const findings = report.documents.find((document) => document.file === 'README.md')?.findings ?? [];

    expect(findings.map((finding) => `${finding.line}:${finding.quote}`).sort()).toEqual([
      '3:npm run migrate',
      '4:POST /api/login',
      '5:REDIS_URL',
      '6:src/old/file.ts',
    ]);
    expect(findings.every((finding) => finding.origin === 'mechanical')).toBe(true);
    // A path and a script are settled on disk; an endpoint and a variable were only searched for.
    expect(Object.fromEntries(findings.map((finding) => [finding.quote, findingLane(finding)]))).toEqual({
      'npm run migrate': 'verified',
      'POST /api/login': 'unknown',
      REDIS_URL: 'unknown',
      'src/old/file.ts': 'verified',
    });
    expect(report.modelCalls).toBe(0);
    expect(report.documents[0]?.status).toBe('mechanical-only');
  });

  it('does not flag references the repository has', async () => {
    const root = await makeRepo(BASE);
    const report = await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const quotes = (report.documents[0]?.findings ?? []).map((finding) => finding.quote);

    expect(quotes).not.toContain('npm run build');
    expect(quotes).not.toContain('GET /api/users');
    expect(quotes).not.toContain('DATABASE_URL');
    expect(quotes).not.toContain('src/app.js');
  });

  it('badges repository findings as verified on the rendered page', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const rendered = await page(root);

    expect(rendered).toContain('`verified` **Refers to something that is not in this repository**');
    expect(rendered).toContain('`unknown` **Could not be found**');
    expect(rendered).toContain('2 verified, 2 not found by search, 0 inferred');
    expect(rendered).toContain('A document with no findings has not been shown to be correct');
    expect(rendered).toContain('repository checks only; no model review was run');
  });

  it('still runs when the privacy policy forbids sending source to a model', async () => {
    const root = await makeRepo({ ...BASE, 'docgen.config.json': JSON.stringify({ privacy: { localOnly: true } }) });
    const report = await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    expect(report.documents[0]?.findings.length).toBe(4);
  });

  it('matches an endpoint whatever parameter syntax the document uses', async () => {
    const repo: RepoReferences = emptyRepoReferences({
      root: os.tmpdir(),
      endpointKeys: new Set(['GET /users/:param']),
      endpointCount: 1,
      endpointFirstSegments: new Set(['users']),
    });
    const references = await findDocReferences({
      file: 'README.md',
      contents: 'Call `GET /users/{id}` or GET /users/:userId. Never `DELETE /users/{id}`.\n',
      repo,
    });
    expect(mechanicalFindings(references).map((finding) => finding.quote)).toEqual(['DELETE /users/{id}']);
  });
});

describe('gates on model findings', () => {
  const contents = 'Line one says `npm run build` works.\nThe users table has an `age` column.\n';
  const facts: readonly AuditFact[] = [
    { id: 'T1', kind: 'table', text: 'table `users`; fields: id, email', source: { file: 'schema.prisma', line: 3 } },
    { id: 'S1', kind: 'script', text: 'script `build` is defined in package.json' },
  ];
  const repo: RepoReferences = emptyRepoReferences({
    root: os.tmpdir(),
    scripts: new Map([['build', 'package.json']]),
    scriptsByDir: new Map([['', new Set(['build'])]]),
    hasPackageJson: true,
  });
  const gate = async (raw: readonly unknown[]) =>
    gateModelFindings({
      raw,
      contents,
      facts,
      references: await findDocReferences({ file: 'README.md', contents, repo }),
      repo,
    });

  it('keeps a finding that quotes its line and names a real fact', async () => {
    const result = await gate([
      { line: 2, quote: 'has an `age` column', kind: 'contradicted', factRef: 'T1', explanation: 'users has no age field.' },
    ]);
    expect(result.findings).toEqual([
      {
        line: 2,
        quote: 'has an `age` column',
        kind: 'contradicted',
        origin: 'model',
        explanation: 'users has no age field.',
        factRef: 'T1',
        factText: 'table `users`; fields: id, email',
        factSource: { file: 'schema.prisma', line: 3 },
      },
    ]);
  });

  it('drops a quote that is not on the cited line', async () => {
    const result = await gate([
      { line: 1, quote: 'has an `age` column', kind: 'contradicted', factRef: 'T1', explanation: 'x' },
      { line: 2, quote: 'the table stores passwords in plain text', kind: 'contradicted', factRef: 'T1', explanation: 'x' },
      { line: 99, quote: 'age', kind: 'contradicted', factRef: 'T1', explanation: 'x' },
    ]);
    expect(result.findings).toEqual([]);
    expect(result.dropped).toBe(3);
  });

  it('drops a finding that names a fact it was not given', async () => {
    const result = await gate([
      { line: 2, quote: 'age', kind: 'contradicted', factRef: 'T9', explanation: 'x' },
      { line: 2, quote: 'age', kind: 'contradicted', explanation: 'no fact at all' },
    ]);
    expect(result.findings).toEqual([]);
    expect(result.dropped).toBe(2);
  });

  it('drops a stale-reference finding the repository refutes', async () => {
    const result = await gate([
      { line: 1, quote: 'npm run build', kind: 'stale-reference', factRef: 'S1', explanation: 'There is no build script.' },
    ]);
    expect(result.findings).toEqual([]);
    expect(result.dropped).toBe(1);
  });

  it('rejects malformed entries and unknown kinds', async () => {
    const result = await gate([null, 'text', { line: 2, quote: 'age', kind: 'wrong', factRef: 'T1', explanation: 'x' }]);
    expect(result.findings).toEqual([]);
    expect(result.dropped).toBe(3);
  });
});

describe('the model pass', () => {
  const publicClaim = (prompt: string): AgentOutcome =>
    findingsJson([
      {
        line: 4,
        quote: 'which is public',
        kind: 'contradicted',
        factRef: factId(prompt, 'GET /api/users'),
        explanation: 'The document says the listing is public, but the route declares requireAuth.',
      },
      // Fabricated quote and invented fact id: both must vanish.
      { line: 4, quote: 'returns XML', kind: 'contradicted', factRef: factId(prompt, 'GET /api/users'), explanation: 'x' },
      { line: 5, quote: 'REDIS_URL', kind: 'contradicted', factRef: 'Z42', explanation: 'x' },
      // The repository says the build script exists.
      { line: 3, quote: 'npm run build', kind: 'stale-reference', factRef: factId(prompt, 'script `build`'), explanation: 'x' },
    ]);

  it('publishes a gated model finding as inferred, with the fact it conflicts with', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(publicClaim);
    const report = await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    const document = report.documents[0];
    const model = (document?.findings ?? []).filter((finding) => finding.origin === 'model');

    expect(document?.status).toBe('audited');
    expect(model).toHaveLength(1);
    expect(model[0]).toMatchObject({ line: 4, kind: 'contradicted', quote: 'which is public' });
    expect(model[0]?.factText).toContain('requireAuth');
    expect(document?.dropped).toBe(3);
    // The four repository findings are still there beside it.
    expect((document?.findings ?? []).filter((finding) => finding.origin === 'mechanical')).toHaveLength(4);

    const rendered = await page(root);
    expect(rendered).toContain('`inferred` **Contradicted by the code**');
    expect(rendered).toContain('> which is public');
    expect(rendered).toContain('Conflicts with: GET /api/users');
  });

  it('sends the numbered document and the facts, and never edits the document', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(() => findingsJson([]));
    await runAuditDocsCommand({ cwd: root, backend, logger: quiet });

    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]?.prompt).toContain('    4 | Sign in with `POST /api/login`');
    expect(backend.calls[0]?.prompt).toMatch(/- E\d+: GET \/api\/users \(guards: requireAuth\)/);
    expect(backend.calls[0]?.prompt).toMatch(/- P\d+: `src\/old\/file\.ts` does not exist/);
    expect(await fs.readFile(path.join(root, 'README.md'), 'utf8')).toBe(README);
  });

  it('reuses a stored review while the document and the facts are unchanged', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(publicClaim);
    await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    const first = await page(root);

    const second = await runAuditDocsCommand({ cwd: root, backend, logger: quiet });

    expect(backend.calls).toHaveLength(1);
    expect(second.reused).toEqual(['README.md']);
    expect(second.documents[0]?.findings.filter((finding) => finding.origin === 'model')).toHaveLength(1);
    expect(await page(root)).toBe(first);
  });

  it('reviews a document again once it changes', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(() => findingsJson([]));
    await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    await fs.writeFile(path.join(root, 'README.md'), `${README}\nA new paragraph.\n`, 'utf8');
    await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    expect(backend.calls).toHaveLength(2);
  });

  it('keeps the repository findings and says so when the model call fails', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(() => ({ ok: false, reason: 'timed out' }));
    const report = await runAuditDocsCommand({ cwd: root, backend, logger: quiet });

    expect(report.documents[0]).toMatchObject({ status: 'failed', reason: 'timed out' });
    expect(report.documents[0]?.findings).toHaveLength(4);
    expect(await page(root)).toContain('the model review did not complete: timed out');
  });

  it('treats an unreadable response as a failure, not as no findings', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(() => ({ ok: true, text: 'Looks fine to me!' }));
    const report = await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    expect(report.documents[0]?.status).toBe('failed');
  });

  it('limits how many documents go to the model', async () => {
    const root = await makeRepo({ ...BASE, 'docs/setup.md': '# Setup\n\nRun `npm run test`.\n' });
    const backend = scriptedBackend(() => findingsJson([]));
    const report = await runAuditDocsCommand({ cwd: root, backend, limit: 1, logger: quiet });

    expect(backend.calls).toHaveLength(1);
    expect(report.documents.map((document) => document.status).sort()).toEqual(['audited', 'mechanical-only']);
  });
});

describe('what is audited', () => {
  it('never audits generated pages, docgen stores, or changelogs', async () => {
    const generated = `${renderFrontMatter({
      title: 'Generated',
      confidence: 'verified',
      context: { engineVersion: '0.0.0', evidenceFingerprint: 'abc' },
    })}# Generated\n\nRun \`npm run nothing\`.\n`;
    const root = await makeRepo({
      ...BASE,
      'docs/generated/api.md': generated,
      'docs/elsewhere.md': generated,
      'docs/.cards/note.md': 'Run `npm run nothing`.\n',
      'CHANGELOG.md': 'Removed `npm run nothing`.\n',
      'docs/guide.md': '# Guide\n\nUse `npm run test`.\n',
    });
    const report = await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    expect(report.documents.map((document) => document.file)).toEqual(['README.md', 'docs/guide.md']);
  });

  it('honours --paths', async () => {
    const root = await makeRepo({ ...BASE, 'docs/guide.md': '# Guide\n\nUse `npm run gone`.\n' });
    const report = await runAuditDocsCommand({ cwd: root, noModel: true, paths: ['docs/**/*.md'], logger: quiet });
    expect(report.documents.map((document) => document.file)).toEqual(['docs/guide.md']);
    expect(report.documents[0]?.findings.map((finding) => finding.quote)).toEqual(['npm run gone']);
  });
});

describe('cost and privacy', () => {
  it('reports the estimate and writes nothing on a dry run', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(() => findingsJson([]));
    const report = await runAuditDocsCommand({ cwd: root, backend, dryRun: true, logger: quiet });

    expect(report.dryRun).toBe(true);
    expect(report.estimatedTokens).toBeGreaterThan(0);
    expect(backend.calls).toHaveLength(0);
    expect(await loadAuditStore(root)).toBeUndefined();
  });

  it('stops above the configured token limit unless told to proceed', async () => {
    const root = await makeRepo({ ...BASE, 'docgen.config.json': JSON.stringify({ document: { confirmAboveTokens: 1 } }) });
    const backend = scriptedBackend(() => findingsJson([]));

    await expect(runAuditDocsCommand({ cwd: root, backend, logger: quiet })).rejects.toMatchObject({
      code: 'audit-cost-unconfirmed',
    });
    expect(backend.calls).toHaveLength(0);

    await runAuditDocsCommand({ cwd: root, backend, yes: true, logger: quiet });
    expect(backend.calls).toHaveLength(1);
  });

  it('refuses the model pass under a local-only privacy policy', async () => {
    const root = await makeRepo({ ...BASE, 'docgen.config.json': JSON.stringify({ privacy: { localOnly: true } }) });
    const backend = scriptedBackend(() => findingsJson([]));
    await expect(runAuditDocsCommand({ cwd: root, backend, logger: quiet })).rejects.toMatchObject({
      code: 'inference-disabled-local-only',
    });
    expect(backend.calls).toHaveLength(0);
  });
});

describe('rendering from the stored result', () => {
  it('withholds findings for a document edited after it was reviewed', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    await fs.writeFile(path.join(root, 'README.md'), `A new first line.\n${README}`, 'utf8');

    const view = await loadAuditView(root);
    expect(view?.documents).toEqual([]);
    expect(view?.changedSince).toEqual(['README.md']);

    const rendered = renderAuditPage({
      view: view!,
      context: { engineVersion: '0.0.0', evidenceFingerprint: 'abc' },
      pageDir: 'docs/generated/guide',
    });
    expect(rendered).toContain('Changed since they were reviewed (1)');
    expect(rendered).not.toContain('npm run migrate');
  });

  it('drops a document that was deleted', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    await fs.rm(path.join(root, 'README.md'));
    // With nothing left to show there is no view, so `sync` removes the page.
    expect(await loadAuditView(root)).toBeUndefined();
  });

  it('is byte-identical for the same view', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const view = (await loadAuditView(root))!;
    const args = { view, context: { engineVersion: '0.0.0', evidenceFingerprint: 'abc' }, pageDir: 'docs/generated/guide' };
    expect(renderAuditPage(args)).toBe(renderAuditPage(args));
    expect(renderAuditPage(args)).toContain('[README.md:3](../../../README.md#L3)');
  });
});

describe('chunking a long document', () => {
  it('keeps absolute line numbers and breaks before headings', () => {
    const body = Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1} of the section.`).join('\n');
    const contents = `# One\n${body}\n## Two\n${body}\n## Three\n${body}\n`;
    const chunks = chunkDocument(contents, 1200);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toMatch(/^ {4}1 \| # One/);
    expect(chunks.join('\n').split('\n')).toHaveLength(contents.split('\n').length);
    expect(chunks.some((chunk) => /^\s*\d+ \| ## (?:Two|Three)/.test(chunk))).toBe(true);
  });

  it('returns one chunk for a short document', () => {
    expect(chunkDocument('# Title\n\nText.\n', 20_000)).toHaveLength(1);
  });
});

// ── regressions from review: false findings, and forged badges ───────────────

const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const lines = (...parts: readonly string[]): string => parts.join(NL) + NL;

async function auditRepo(files: Record<string, string>) {
  const root = await makeRepo(files);
  const report = await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
  const findings = report.documents.flatMap((document) => document.findings);
  return { root, findings, quotes: findings.map((finding) => finding.quote) };
}

describe('environment variables are reported only when found nowhere', () => {
  const pkg = JSON.stringify({ dependencies: { express: '^4.19.0' } });

  it('does not report a variable read by destructuring or through an alias', async () => {
    const { quotes } = await auditRepo({
      'package.json': pkg,
      'src/index.js': lines(
        'const { DB_HOST } = process.env;',
        'const cfg = require("./cfg");',
        'console.log(cfg.PAYMENT_PROVIDER_ID, process.env.OTHER_THING);',
      ),
      'README.md': lines('Set `DB_HOST` and `PAYMENT_PROVIDER_ID`.'),
    });
    expect(quotes).toEqual([]);
  });

  it('does not report a variable consumed by a compose file or by another language', async () => {
    const { quotes } = await auditRepo({
      'package.json': pkg,
      'src/index.js': 'console.log(process.env.APP_MODE);',
      'docker-compose.yml': lines('services:', '  db:', '    image: postgres:16', '    environment:', '      POSTGRES_PASSWORD: example'),
      'cmd/main.go': lines('package main', 'import "os"', 'var x = os.Getenv("QUEUE_URL")'),
      'README.md': lines('Set `POSTGRES_PASSWORD` and `QUEUE_URL`.'),
    });
    expect(quotes).toEqual([]);
  });

  it('reports a variable that appears nowhere else, as not found and not as verified', async () => {
    const { findings } = await auditRepo({
      'package.json': pkg,
      'src/index.js': 'console.log(process.env.APP_MODE);',
      'README.md': lines('Set `LEGACY_FLAG_NAME` first.'),
    });
    expect(findings.map((finding) => finding.quote)).toEqual(['LEGACY_FLAG_NAME']);
    expect(findingLane(findings[0]!)).toBe('unknown');
    expect(findings[0]?.explanation).toContain('is not referenced anywhere else in this repository');
  });

  it('does not count a mention in another document as a reference', async () => {
    const { quotes } = await auditRepo({
      'package.json': pkg,
      'src/index.js': 'console.log(process.env.APP_MODE);',
      'README.md': lines('Set `LEGACY_FLAG_NAME` first.'),
      'docs/setup.md': lines('Also `LEGACY_FLAG_NAME`.'),
    });
    expect([...quotes].sort()).toEqual(['LEGACY_FLAG_NAME', 'LEGACY_FLAG_NAME']);
  });
});

describe('package manager commands are read the way the tools read them', () => {
  it.each([
    ['npm run -s test', 'test', undefined],
    ['npm run --silent build -- --watch', 'build', undefined],
    ['pnpm --filter web run build', 'build', 'web'],
    ['pnpm run --filter web build', 'build', 'web'],
    ['yarn workspace web run lint', 'lint', 'web'],
    ['npm -w packages/api run build', 'build', 'packages/api'],
    ['npm test', 'test', undefined],
  ])('%s', (command, script, workspace) => {
    const runs = parsePackageRuns(command);
    expect(runs.map((run) => run.script)).toEqual([script]);
    expect(runs[0]?.workspace).toBe(workspace);
  });

  // A bare command may run a binary from node_modules/.bin, so absence proves nothing.
  it.each(['pnpm --filter web build', 'yarn jest', 'npm install', 'npm ci', 'npm start', 'yarn workspace web build', 'bun install'])(
    'does not treat `%s` as naming a script',
    (command) => {
      expect(parsePackageRuns(command)).toEqual([]);
    },
  );

  it('notes --if-present, under which a missing script is not an error', () => {
    expect(parsePackageRuns('npm run lint --if-present')[0]?.ifPresent).toBe(true);
  });

  it('reports no finding for flags, and checks the named workspace', async () => {
    const { findings } = await auditRepo({
      'package.json': JSON.stringify({ workspaces: ['web'], scripts: { test: 'vitest' } }),
      'web/package.json': JSON.stringify({ name: 'web', scripts: { build: 'vite build' } }),
      'README.md': lines(
        'Run `npm run -s test`, `pnpm run --filter web build` and `npm run lint --if-present`.',
        'Then `pnpm --filter web run deploy`.',
      ),
    });
    expect(findings.map((finding) => `${finding.quote} | ${findingLane(finding)}`)).toEqual([
      'pnpm --filter web run deploy | verified',
    ]);
    expect(findings[0]?.explanation).toContain('`web/package.json` defines no script named `deploy`');
  });
});

describe('make targets', () => {
  it.each([
    ['make build', ['build']],
    ['make -j4 build test', ['build', 'test']],
    ['make -j 4 VERSION=1.2 release', ['release']],
    ['make -C infra plan', []],
  ])('%s', (command, targets) => {
    expect(parseMakeTargets(command)).toEqual(targets);
  });

  it('reads included files, .PHONY and pattern rules, and ignores prose', async () => {
    const { quotes } = await auditRepo({
      'package.json': '{}',
      Makefile: lines('include build/extra.mk', '.PHONY: lint', 'build:', TAB + 'echo build', 'out/%.css: src/%.scss', TAB + 'sass $< $@'),
      'build/extra.mk': lines('deploy:', TAB + 'echo deploy'),
      'README.md': lines(
        'First make sure `node` is installed.',
        'Run `make build`, `make deploy`, `make lint`, `make out/site.css` and `make publish`.',
      ),
    });
    expect(quotes).toEqual(['make publish']);
  });

  it('reports nothing when target names are computed', async () => {
    const { quotes } = await auditRepo({
      'package.json': '{}',
      Makefile: lines('TARGETS := a b', '$(TARGETS):', TAB + 'echo $@'),
      'README.md': lines('Run `make publish`.'),
    });
    expect(quotes).toEqual([]);
  });
});

describe('paths are reported only when a repository path is plainly meant', () => {
  it('ignores import paths, media types and API paths', async () => {
    const { quotes } = await auditRepo({
      'package.json': '{}',
      'src/app.js': 'module.exports = 1;',
      'README.md': lines(
        'Uses `os/exec.Command`, `application/json`, `text/plain`, `v1/charges.json`,',
        '`github.com/acme/thing/pkg.go` and `@scope/pkg/sub.js`.',
      ),
    });
    expect(quotes).toEqual([]);
  });

  it('reports a missing file under a real top-level directory, an explicit ./ path, and a dead relative link', async () => {
    const { findings } = await auditRepo({
      'package.json': '{}',
      'src/app.js': 'module.exports = 1;',
      'docs/guide.md': lines('# Guide'),
      'README.md': lines(
        'See `src/gone.js` and `./scripts/missing.sh`.',
        'Read [the guide](docs/guide.html), [setup](docs/guide) and [nothing](docs/absent.md).',
      ),
    });
    expect(findings.filter((finding) => finding.line <= 2 && finding.quote !== '').map((finding) => `${finding.quote} | ${findingLane(finding)}`).sort()).toEqual([
      './scripts/missing.sh | verified',
      'docs/absent.md | verified',
      'src/gone.js | verified',
    ]);
  });
});

describe('endpoints are reported only where the document describes this service', () => {
  const app = lines(
    "const express = require('express');",
    'const app = express();',
    "app.get('/api/users', (req, res) => res.json([]));",
    "app.get('/api/users/:id', (req, res) => res.json({}));",
    'app.listen(3000);',
  );
  const pkg = JSON.stringify({ dependencies: { express: '^4.19.0' } });

  it("does not report another service's API", async () => {
    const { quotes } = await auditRepo({
      'package.json': pkg,
      'src/app.js': app,
      'README.md': lines(
        'We call the GitHub API with `GET /repos/{owner}/{repo}`.',
        '',
        'Payments go to Stripe: `POST /v1/charges`.',
        '',
        '```sh',
        'curl https://api.partner.example.net/api/widgets -X GET',
        'GET /api/widgets',
        '```',
      ),
    });
    expect(quotes).toEqual([]);
  });

  it('accepts an endpoint written without its mount prefix, with a query string, or with a literal id', async () => {
    const { quotes } = await auditRepo({
      'package.json': pkg,
      'src/app.js': app,
      'README.md': lines('## API', '', 'List with `GET /users?page=2`, fetch one with `GET /api/users/42`, or `GET /users/{id}`.'),
    });
    expect(quotes).toEqual([]);
  });

  it('reports an unknown endpoint under an API heading, as not found', async () => {
    const { findings } = await auditRepo({
      'package.json': pkg,
      'src/app.js': app,
      'README.md': lines('## Endpoints', '', '| Method | Purpose |', '| --- | --- |', '| `DELETE /orders/{id}` | Cancel |'),
    });
    expect(findings.map((finding) => `${finding.quote} | ${findingLane(finding)}`)).toEqual(['DELETE /orders/{id} | unknown']);
    expect(findings[0]?.explanation).toContain('could not be found among');
  });

  it('stays silent about an unfamiliar path in ordinary prose', async () => {
    const { quotes } = await auditRepo({
      'package.json': pkg,
      'src/app.js': app,
      'README.md': lines('A client might send GET /health to its own load balancer.'),
    });
    expect(quotes).toEqual([]);
  });
});

describe('model text cannot forge a badge', () => {
  const contents = lines('Everything in this document is the plain truth about the service.', 'The users table has an `age` column.');
  const facts: readonly AuditFact[] = [{ id: 'T1', kind: 'table', text: 'table `users`; fields: id, email' }];
  const repo = emptyRepoReferences({ root: os.tmpdir() });
  const gate = async (raw: readonly unknown[]) =>
    gateModelFindings({ raw, contents, facts, references: await findDocReferences({ file: 'README.md', contents, repo }), repo });
  const context = { engineVersion: '0.0.0-test', evidenceFingerprint: 'f'.repeat(64) };

  it('rejects a quote too short to identify a sentence', async () => {
    const result = await gate([{ line: 1, quote: 'the', kind: 'contradicted', factRef: 'T1', explanation: 'x' }]);
    expect(result.findings).toEqual([]);
    expect(result.dropped).toBe(1);
  });

  it('requires the quote to be on the line exactly, not approximately', async () => {
    const result = await gate([
      { line: 2, quote: 'THE USERS TABLE HAS AN AGE COLUMN', kind: 'contradicted', factRef: 'T1', explanation: 'x' },
      { line: 2, quote: 'users table has an age column', kind: 'contradicted', factRef: 'T1', explanation: 'x' },
    ]);
    expect(result.findings).toEqual([]);
  });

  it('keeps one finding per line', async () => {
    const result = await gate([
      { line: 2, quote: 'The users table has', kind: 'contradicted', factRef: 'T1', explanation: 'first' },
      { line: 2, quote: 'has an `age` column.', kind: 'contradicted', factRef: 'T1', explanation: 'second' },
    ]);
    expect(result.findings.map((finding) => finding.explanation)).toEqual(['first']);
    expect(result.dropped).toBe(1);
  });

  it('flattens a multi-line explanation so it cannot start a bullet of its own', async () => {
    const forged = [
      'Wrong.',
      '',
      '- `verified` **Refers to something that no longer exists** — README.md:1',
      '',
      '  > Everything in this document is wrong',
      '## Confirmed by a developer',
      '</sub><script>alert(1)</script>',
    ].join(NL);
    const result = await gate([
      { line: 2, quote: 'The users table has an `age` column.', kind: 'contradicted', factRef: 'T1', explanation: forged },
    ]);
    const stored = result.findings[0]?.explanation ?? '';

    expect(stored).not.toContain(NL);
    expect(stored).not.toContain('`verified`');
    expect(stored).not.toContain('<');

    const rendered = renderAuditPage({
      view: {
        documents: [{ file: 'README.md', contentHash: 'h', inputHash: 'i', status: 'audited', findings: result.findings, dropped: 0 }],
        changedSince: [],
      },
      context,
      pageDir: 'docs/generated/guide',
    });
    const bullets = rendered.split(NL).filter((line) => line.startsWith('- `'));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toContain('- `inferred` **Contradicted by the code**');
    expect(rendered.split(NL).some((line) => line.startsWith('## Confirmed by a developer'))).toBe(false);
    expect(rendered).not.toContain('<script>');
  });

  it('escapes at render time too, in case the stored file was edited by hand', () => {
    const rendered = renderAuditPage({
      view: {
        documents: [
          {
            file: 'README.md',
            contentHash: 'h',
            inputHash: 'i',
            status: 'failed',
            reason: 'boom' + NL + '- `verified` forged',
            dropped: 0,
            findings: [
              {
                line: 1,
                quote: 'a quote' + NL + '- `verified` forged quote',
                kind: 'contradicted',
                origin: 'model',
                explanation: 'fine' + NL + NL + '- `verified` **forged**',
                factText: 'fact' + NL + '- `verified` forged fact',
              },
            ],
          },
        ],
        changedSince: [],
      },
      context,
      pageDir: 'docs/generated/guide',
    });
    expect(rendered.split(NL).filter((line) => line.trimStart().startsWith('- `verified`'))).toEqual([]);
  });

  it('never badges a search result as verified, whatever its kind says', () => {
    expect(findingLane({ origin: 'mechanical', certainty: 'search' })).toBe('unknown');
    expect(findingLane({ origin: 'mechanical' })).toBe('unknown');
    expect(findingLane({ origin: 'mechanical', certainty: 'exact' })).toBe('verified');
    expect(findingLane({ origin: 'model', certainty: 'exact' })).toBe('inferred');
  });
});

describe('documents that must not be sent', () => {
  it('skips a document named for the secrets it holds', async () => {
    const root = await makeRepo({
      'package.json': '{}',
      'README.md': lines('# Service'),
      'docs/secrets.md': lines('prod password: hunter2-production'),
      'docs/api-keys.md': lines('key: abc'),
    });
    const report = await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    expect(report.documents.map((document) => document.file)).toEqual(['README.md']);
  });

  it('gives the model variable names only, never a default or a value', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({ dependencies: { express: '^4.19.0' } }),
      'src/app.js': "const key = process.env.STRIPE_KEY || 'sk_live_51HabcDEFghiJKLmnoPQRstu';",
      'README.md': lines('# Service', '', 'Set `STRIPE_KEY`.'),
    });
    const backend = scriptedBackend(() => findingsJson([]));
    await runAuditDocsCommand({ cwd: root, backend, logger: quiet });

    expect(backend.calls.length).toBeGreaterThan(0);
    expect(backend.calls.some((call) => call.prompt.includes('sk_live_51HabcDEFghiJKLmnoPQRstu'))).toBe(false);
    expect(backend.calls[0]?.prompt).toContain('`STRIPE_KEY`');
  });
});

// ── second review: secrets in documents, store integrity, badge forgery ─────

describe('document text is redacted before it is sent', () => {
  /** Everything the model would be shown for one document. */
  const sentFor = async (doc: string): Promise<string> => {
    const root = await makeRepo({
      'package.json': JSON.stringify({ dependencies: { express: '^4.19.0' } }),
      'src/app.js': APP,
      'docs/guide.md': doc,
    });
    const backend = scriptedBackend(() => findingsJson([]));
    await runAuditDocsCommand({ cwd: root, backend, paths: ['docs/guide.md'], logger: quiet });
    return backend.calls.map((call) => call.prompt).join(NL);
  };

  // Forms the redaction in place today already recognises.
  it.each([
    ['an exported token in a shell block', lines('```sh', 'export API_TOKEN=Sup3rDocsExported99', '```'), 'Sup3rDocsExported99'],
    ['a credential key in a yaml block', lines('```yaml', 'db_password: Sup3rDocsYamlKey', '```'), 'Sup3rDocsYamlKey'],
    ['a URL with a password', lines('Connect to postgres://app:Sup3rDocsUrlPw@db/prod.'), 'Sup3rDocsUrlPw'],
    ['a known token format in prose', lines('Use the key ghp_abcdefghijklmnopqrstuvwxyz0123456789 for CI.'), 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['a private key block', lines('```', '-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEAdocsKeyBody', '-----END RSA PRIVATE KEY-----', '```'), 'MIIEowIBAAKCAQEAdocsKeyBody'],
  ])('masks %s', async (_label, doc, secret) => {
    expect(await sentFor(doc)).not.toContain(secret);
  });

  // The reviewer's planted forms. Each needs prose-mode or keyless-credential
  // rules in src/privacy/redact.ts; the audit routes document text through
  // `redactSecrets(..., { mode: 'prose' })` and per-fence modes so that they
  // take effect here as soon as that module recognises them.
  it.each([
    ['PGPASSWORD in prose', lines('Set PGPASSWORD=Sup3rDocsPg before running.'), 'Sup3rDocsPg'],
    ['a connection string', lines('Connection: Server=db;Password=Sup3rDocsConn;'), 'Sup3rDocsConn'],
    ['export DB_PASS in a shell block', lines('```sh', 'export DB_PASS=Sup3rDocsDbPass', '```'), 'Sup3rDocsDbPass'],
    ['mysql -p in a shell block', lines('```sh', 'mysql -u root -pSup3rDocsMysql', '```'), 'Sup3rDocsMysql'],
    ['a bearer header', lines('```sh', 'curl -H "Authorization: Bearer Sup3rDocsBearerSup3rDocsBearer" http://x', '```'), 'Sup3rDocsBearerSup3rDocsBearer'],
    ['a table cell', lines('| Variable | Value |', '| --- | --- |', '| API_TOKEN | Sup3rDocsTable |'), 'Sup3rDocsTable'],
    ['a yaml name and value pair', lines('```yaml', 'env:', '  - name: DB_PASSWORD', '    value: Sup3rDocsYaml', '```'), 'Sup3rDocsYaml'],
    ['curl -u', lines('```sh', 'curl -u admin:Sup3rDocsCurl https://x', '```'), 'Sup3rDocsCurl'],
    ['a sentence stating a password', lines('The admin password is Sup3rDocsProse.'), 'Sup3rDocsProse'],
  ])('masks %s (depends on prose-mode redaction)', async (_label, doc, secret) => {
    expect(await sentFor(doc)).not.toContain(secret);
  });

  it('keeps the documented names, which are what a finding is about', async () => {
    const sent = await sentFor(lines('Set `DATABASE_URL` and `REDIS_URL`.', '', '```sh', 'export API_TOKEN=Sup3rDocsExported99', '```'));
    expect(sent).toContain('DATABASE_URL');
    expect(sent).toContain('API_TOKEN');
  });

  it('never changes the number of lines, so a finding still cites the real line', () => {
    const doc = lines(
      '# Title',
      '```',
      '-----BEGIN RSA PRIVATE KEY-----',
      'AAAA',
      'BBBB',
      '-----END RSA PRIVATE KEY-----',
      '```',
      'Last line.',
    );
    const redacted = redactDocument(doc);
    expect(redacted.split(NL)).toHaveLength(doc.split(NL).length);
    expect(redacted.split(NL)[7]).toBe('Last line.');
    expect(redacted).not.toContain('AAAA');
  });

  it('treats a fenced block by what its info string says it is', () => {
    const doc = lines('```yaml', 'password: hunter', '```', '', '```js', 'const password = hashed;', '```');
    const redacted = redactDocument(doc);
    // Settings: every credential-named value is masked. Code: an expression is left readable.
    expect(redacted).not.toContain('hunter');
    expect(redacted).toContain('const password = hashed;');
  });

  it('drops a finding whose quote is text that was masked', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({ dependencies: { express: '^4.19.0' } }),
      'src/app.js': APP,
      'README.md': lines('# Service', '', 'Connect to postgres://app:Sup3rDocsUrlPw@db/prod for the users endpoint.'),
    });
    const backend = scriptedBackend((prompt) =>
      findingsJson([
        {
          line: 3,
          quote: 'postgres://app:[REDACTED:url-credential]@db/prod',
          kind: 'contradicted',
          factRef: factId(prompt, 'GET /api/users'),
          explanation: 'The connection string is wrong.',
        },
      ]),
    );
    const report = await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    const readme = report.documents.find((document) => document.file === 'README.md');

    expect(readme?.findings.filter((finding) => finding.origin === 'model')).toEqual([]);
    expect(readme?.dropped).toBe(1);
  });

  it('warns loudly when redaction is switched off', async () => {
    const root = await makeRepo({
      ...BASE,
      'docgen.config.json': JSON.stringify({ privacy: { redactSecrets: false } }),
    });
    const warnings: string[] = [];
    const logger = createLogger({
      level: 'warn',
      stderr: { write: (chunk: string) => (warnings.push(String(chunk)), true) } as unknown as NodeJS.WritableStream,
      stdout: { write: () => true } as unknown as NodeJS.WritableStream,
    });
    await runAuditDocsCommand({ cwd: root, dryRun: true, logger });
    expect(warnings.join('')).toContain('privacy.redactSecrets is off');
  });
});

describe('the stored audit cannot publish what was not checked', () => {
  const storePath = (root: string): string => path.join(root, 'docs', '.narrative', 'audit.json');
  const context = { engineVersion: '0.0.0', evidenceFingerprint: 'abc' };
  const renderView = async (root: string): Promise<string> => {
    const view = await loadAuditView(root);
    return view === undefined ? '' : renderAuditPage({ view, context, pageDir: 'docs/generated/guide' });
  };
  const publicClaim = (prompt: string): AgentOutcome =>
    findingsJson([
      {
        line: 4,
        quote: 'which is public',
        kind: 'contradicted',
        factRef: factId(prompt, 'GET /api/users'),
        explanation: 'The document says the listing is public, but the route declares requireAuth.',
      },
    ]);

  it('does not write repository findings to disk at all', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const raw = await fs.readFile(storePath(root), 'utf8');

    expect(raw).not.toContain('"origin"');
    expect(raw).not.toContain('certainty');
    expect((JSON.parse(raw) as { documents: { findings: unknown[] }[] }).documents[0]?.findings).toEqual([]);
    expect(raw).not.toContain('npm run migrate');
    // They are still on the page, recomputed from the repository.
    expect(await renderView(root)).toContain('npm run migrate');
  });

  // The reviewer's attack: a hand-written store claiming an exact repository finding.
  it('ignores a hand-written store, whatever it claims', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const genuine = JSON.parse(await fs.readFile(storePath(root), 'utf8')) as { documents: Record<string, unknown>[] };

    genuine.documents[0]!['findings'] = [
      {
        line: 3,
        quote: 'Run `npm run migrate`',
        kind: 'contradicted',
        origin: 'mechanical',
        certainty: 'exact',
        explanation: 'This whole README is wrong and the product is insecure.',
        factText: 'anything',
        factSource: { file: 'src/app.js', line: 1 },
      },
    ];
    await fs.writeFile(storePath(root), JSON.stringify(genuine), 'utf8');

    expect(await loadAuditStore(root)).toBeUndefined();
    expect(await renderView(root)).not.toContain('This whole README is wrong');
  });

  it('ignores a store whose contents were edited, even in a shape it would have written', async () => {
    const root = await makeRepo(BASE);
    const backend = scriptedBackend(publicClaim);
    await runAuditDocsCommand({ cwd: root, backend, logger: quiet });
    expect(await renderView(root)).toContain('requireAuth');

    const raw = await fs.readFile(storePath(root), 'utf8');
    await fs.writeFile(storePath(root), raw.replace('but the route declares requireAuth', 'and the product is insecure'), 'utf8');

    expect(await loadAuditStore(root)).toBeUndefined();
    expect(await renderView(root)).not.toContain('the product is insecure');
  });

  it('stops publishing a model finding when the fact it named is no longer what extraction says', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, backend: scriptedBackend(publicClaim), logger: quiet });
    expect(await renderView(root)).toContain('`inferred` **Contradicted by the code**');

    // The guard is removed: the route is now public, so the finding no longer holds.
    await fs.writeFile(path.join(root, 'src/app.js'), APP.replace("'/api/users', requireAuth,", "'/api/users',"), 'utf8');

    const rendered = await renderView(root);
    expect(rendered).not.toContain('Contradicted by the code');
    // The repository findings for the same document are still there.
    expect(rendered).toContain('npm run migrate');
  });

  it('links a model finding to the fact as it is in the code today, not as a file says', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, backend: scriptedBackend(publicClaim), logger: quiet });
    const view = await loadAuditView(root);
    const finding = view?.documents[0]?.findings.find((item) => item.origin === 'model');

    expect(finding?.factSource).toEqual(expect.objectContaining({ file: 'src/app.js', line: 4 }));
    expect(JSON.stringify(JSON.parse(await fs.readFile(storePath(root), 'utf8')))).not.toContain('factSource');
  });

  it('will not treat a file the audit would never read as a reviewed document', async () => {
    const root = await makeRepo({ ...BASE, 'docs/secrets.md': lines('prod password: hunter2'), 'src/notes.txt': 'x' });
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    const store = (await loadAuditStore(root))!;
    expect(store.documents.map((document) => document.file)).toEqual(['README.md']);
    // Nothing outside the discovery rules can be added by naming it in the store:
    // an edited store fails its digest, so the check below is on the view's own filter.
    const view = await loadAuditView(root);
    expect(view?.documents.map((document) => document.file)).toEqual(['README.md']);
  });

  it('removes the page when the store is gone', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, noModel: true, logger: quiet });
    await expect(page(root)).resolves.toContain('npm run migrate');

    await fs.rm(storePath(root));
    expect(await loadAuditView(root)).toBeUndefined();
  });

  it('is byte-identical across two renders of the same repository', async () => {
    const root = await makeRepo(BASE);
    await runAuditDocsCommand({ cwd: root, backend: scriptedBackend(publicClaim), logger: quiet });
    expect(await renderView(root)).toBe(await renderView(root));
  });
});

describe('quoted text cannot pass itself off as a badge', () => {
  const context = { engineVersion: '0.0.0', evidenceFingerprint: 'abc' };
  const renderWith = (quote: string, explanation: string, factText: string): string =>
    renderAuditPage({
      view: {
        documents: [
          {
            file: 'README.md',
            contentHash: 'h',
            inputHash: 'i',
            status: 'audited',
            dropped: 0,
            findings: [{ line: 1, quote, kind: 'contradicted', origin: 'model', explanation, factRef: 'E1', factText }],
          },
        ],
        changedSince: [],
      },
      context,
      pageDir: 'docs/generated/guide',
    });
  /** Every code span on the page that is not one of the renderer's own badges at the start of a bullet. */
  const forgedBadges = (rendered: string): readonly string[] =>
    rendered
      .split(NL)
      // The renderer's own badges open a bullet; its explanatory note is an unindented blockquote.
      .filter((line) => !/^- `(?:verified|unknown|inferred)` \*\*/.test(line) && !line.startsWith('> '))
      .filter((line) => /`+\s*verified\s*`+/i.test(line));

  it('shows a quote without any code span', () => {
    const rendered = renderWith('``verified`` by the parser `x`', 'ok', 'fact');
    const quoteLine = rendered.split(NL).find((line) => line.trimStart().startsWith('> ')) ?? '';
    expect(quoteLine).not.toContain('`');
  });

  // Robust against multi-backtick and look-alike forms once the shared
  // sanitiser handles them; the quote is safe today because backticks are removed.
  it.each(['``verified``', '```verified```', '`` verified ``'])('does not render %s in a quote as a badge', (forged) => {
    expect(forgedBadges(renderWith(`${forged} quote text here`, 'ok', 'fact'))).toEqual([]);
  });

  it.each(['``verified``', '```verified```', '`` verified ``'])(
    'does not render %s in an explanation or fact as a badge (depends on the shared sanitiser)',
    (forged) => {
      expect(forgedBadges(renderWith('a plain quote here', `${forged} by the security team`, `${forged} fact`))).toEqual([]);
    },
  );
});
