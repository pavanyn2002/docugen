import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBackend, AgentOutcome, AgentRequest } from '../src/agents/types.js';

const backendState = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../src/agents/registry.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/agents/registry.js')>();
  return { ...original, resolveBackend: async () => backendState.current as AgentBackend };
});

const { runDocumentCommand } = await import('../src/commands/document.js');
const { runAnswerCommand } = await import('../src/commands/answer.js');
const { loadConfig } = await import('../src/config/load.js');
const { runExtraction } = await import('../src/pipeline.js');
const { computeExpectedFiles, findDrift } = await import('../src/verify/expected.js');
const { syncGenerated } = await import('../src/verify/write.js');
const { loadUnits } = await import('../src/narrate/store.js');
const { createLogger } = await import('../src/util/logger.js');

const created: string[] = [];

const quiet = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const APP = [
  "import express from 'express';",
  "import { requireAuth } from './auth';",
  '',
  'const app = express();',
  '',
  "app.get('/orders', requireAuth, (req, res) => {",
  '  res.json(listOrders(req.user.id));',
  '});',
  '',
  "app.post('/orders', (req, res) => {",
  '  res.status(201).json(createOrder(req.body));',
  '});',
  '',
  'app.listen(process.env.PORT);',
  '',
].join('\n');

async function makeRepo(extra: Record<string, string> = {}): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-document-'));
  created.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'shop', scripts: { start: 'node src/app.js' }, dependencies: { express: '^4.19.0' } }),
    'README.md': '# Shop\n\nAn order service.\n',
    'src/app.ts': APP,
    'src/auth.ts': 'export function requireAuth(req, res, next) {\n  if (!req.user) return res.sendStatus(401);\n  next();\n}\n',
    ...extra,
  };
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

/**
 * A backend that answers any unit plausibly: the writer files one statement,
 * citing the first line of the first file it was shown, under the first section
 * it was asked for; the checker supports every statement.
 */
function scriptedBackend(options: { question?: boolean } = {}): AgentBackend & { calls: AgentRequest[] } {
  const calls: AgentRequest[] = [];
  return {
    id: 'fake',
    name: 'Fake backend',
    setupHint: 'n/a',
    calls,
    async isAvailable() {
      return true;
    },
    async run(request: AgentRequest): Promise<AgentOutcome> {
      calls.push(request);
      const prompt = request.prompt;

      if (prompt.includes('## Statements to check')) {
        const statements = prompt.slice(prompt.indexOf('## Statements to check'), prompt.indexOf('## Source excerpts'));
        const verdicts = [...statements.matchAll(/^(\d+)\. /gm)].map((match) => ({
          n: Number(match[1]),
          verdict: 'supported',
          reason: 'shown',
        }));
        const nonce = /<<<BEGIN ([0-9a-f-]{36})>>>/.exec(prompt)?.[1] ?? '';
        return { ok: true, text: JSON.stringify({ nonce, verdicts }) };
      }

      const sections = prompt.slice(prompt.indexOf('## Sections to fill'), prompt.indexOf('## What to produce'));
      const sectionId = /^- `([^`]+)` — /m.exec(sections)?.[1];
      const evidence = prompt.slice(prompt.indexOf('## Source excerpts'));
      const file = /^### (.+)$/m.exec(evidence)?.[1];
      if (sectionId === undefined || file === undefined) return { ok: true, text: '{"sections":[]}' };

      return {
        ok: true,
        text: JSON.stringify({
          sections: [{ id: sectionId, claims: [{ text: `Statement about ${sectionId}.`, evidence: [{ file, line: 1 }] }] }],
          unknowns:
            options.question === true
              ? [{ id: 'intent', question: 'Is this intended?', why: 'Intent is not in code.', options: ['Yes', 'No'] }]
              : [],
        }),
      };
    },
  };
}

async function drift(root: string): Promise<readonly string[]> {
  const config = await loadConfig({ root });
  const run = await runExtraction({ config, logger: quiet });
  return (await findDrift(root, 'docs/generated', await computeExpectedFiles(run))).map((item) => `${item.kind} ${item.file}`);
}

async function guideFiles(root: string): Promise<readonly string[]> {
  try {
    return (await fs.readdir(path.join(root, 'docs/generated/guide'))).sort();
  } catch {
    return [];
  }
}

beforeEach(() => {
  backendState.current = scriptedBackend();
});

afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('docgen document', () => {
  it('reports the plan and its cost without calling a model on a dry run', async () => {
    const root = await makeRepo();
    const backend = scriptedBackend();
    backendState.current = backend;

    await runDocumentCommand({ cwd: root, dryRun: true, logger: quiet });

    expect(backend.calls).toEqual([]);
    expect(await guideFiles(root)).toEqual([]);
    expect((await loadUnits(root)).size).toBe(0);
  });

  it('writes the guide, and leaves the repository passing the drift check', async () => {
    const root = await makeRepo();

    await runDocumentCommand({ cwd: root, logger: quiet });

    const files = await guideFiles(root);
    expect(files).toEqual(expect.arrayContaining(['README.md', 'api.md', 'overview.md', 'security.md', 'setup.md']));
    expect(await drift(root)).toEqual([]);

    const api = await fs.readFile(path.join(root, 'docs/generated/guide/api.md'), 'utf8');
    expect(api).toContain('confidence: inferred');
    expect(api).toContain('`inferred` Statement about');
    expect(api).toContain('`verified`');
  });

  it('makes two calls per unit: one to write and one to check', async () => {
    const root = await makeRepo();
    const backend = scriptedBackend();
    backendState.current = backend;

    await runDocumentCommand({ cwd: root, pages: ['overview'], logger: quiet });

    expect(backend.calls).toHaveLength(2);
    expect(backend.calls[1]?.prompt).toContain('## Statements to check');
  });

  it('halves the calls and says the statements were not cross-checked when verification is off', async () => {
    const root = await makeRepo();
    const backend = scriptedBackend();
    backendState.current = backend;

    await runDocumentCommand({ cwd: root, pages: ['overview'], noVerify: true, logger: quiet });

    expect(backend.calls).toHaveLength(1);
    const page = await fs.readFile(path.join(root, 'docs/generated/guide/overview.md'), 'utf8');
    expect(page).toContain('second-pass verification did not run for');
  });

  it('calls nothing on a second run when the code has not changed', async () => {
    const root = await makeRepo();
    await runDocumentCommand({ cwd: root, logger: quiet });
    const before = await loadUnits(root);

    const backend = scriptedBackend();
    backendState.current = backend;
    await runDocumentCommand({ cwd: root, logger: quiet });

    expect(backend.calls).toEqual([]);
    expect((await loadUnits(root)).size).toBe(before.size);
    expect(await drift(root)).toEqual([]);
  });

  it('rewrites only the units whose source changed', async () => {
    const root = await makeRepo();
    await runDocumentCommand({ cwd: root, pages: ['overview', 'security'], logger: quiet });

    await fs.writeFile(path.join(root, 'src/auth.ts'), 'export function requireAuth(req, res, next) {\n  next();\n}\n', 'utf8');
    const backend = scriptedBackend();
    backendState.current = backend;
    await runDocumentCommand({ cwd: root, pages: ['overview', 'security'], logger: quiet });

    const written = backend.calls.filter((call) => !call.prompt.includes('## Statements to check'));
    expect(written).toHaveLength(1);
    expect(written[0]?.prompt).toContain('src/auth.ts');
  });

  // An outage must not delete documentation that was already written.
  it('keeps what was stored for a unit when the backend cannot be reached', async () => {
    const root = await makeRepo();
    await runDocumentCommand({ cwd: root, pages: ['overview'], logger: quiet });
    const before = await fs.readFile(path.join(root, 'docs/generated/guide/overview.md'), 'utf8');

    backendState.current = {
      id: 'down',
      name: 'Down',
      setupHint: 'n/a',
      isAvailable: async () => true,
      run: async () => ({ ok: false as const, reason: 'usage limit reached' }),
    };
    await expect(runDocumentCommand({ cwd: root, pages: ['overview'], force: true, logger: quiet })).rejects.toMatchObject({
      code: 'inference-failed',
      message: expect.stringContaining('usage limit reached'),
    });

    expect(await fs.readFile(path.join(root, 'docs/generated/guide/overview.md'), 'utf8')).toBe(before);
    expect(await drift(root)).toEqual([]);
  });

  it('keeps other pages when a run is restricted with --only', async () => {
    const root = await makeRepo();
    await runDocumentCommand({ cwd: root, pages: ['overview'], logger: quiet });
    await runDocumentCommand({ cwd: root, pages: ['setup'], logger: quiet });

    expect(await guideFiles(root)).toEqual(['README.md', 'overview.md', 'setup.md']);
  });

  it('writes only as many units as --limit allows and keeps the rest for next time', async () => {
    const root = await makeRepo();
    const backend = scriptedBackend();
    backendState.current = backend;

    await runDocumentCommand({ cwd: root, limit: 1, noVerify: true, logger: quiet });

    expect(backend.calls).toHaveLength(1);
    expect((await loadUnits(root)).size).toBe(1);
  });

  // A large repository must not be billed by accident.
  it('stops above the configured token estimate unless --yes is given', async () => {
    const root = await makeRepo({ 'docgen.config.json': JSON.stringify({ document: { confirmAboveTokens: 10 } }) });
    const backend = scriptedBackend();
    backendState.current = backend;

    await expect(runDocumentCommand({ cwd: root, logger: quiet })).rejects.toMatchObject({
      code: 'document-cost-unconfirmed',
    });
    expect(backend.calls).toEqual([]);

    await runDocumentCommand({ cwd: root, pages: ['overview'], yes: true, logger: quiet });
    expect(backend.calls.length).toBeGreaterThan(0);
  });

  it('sends nothing to a model when the repository is local-only', async () => {
    const root = await makeRepo({ 'docgen.config.json': JSON.stringify({ privacy: { localOnly: true } }) });
    const backend = scriptedBackend();
    backendState.current = backend;

    await expect(runDocumentCommand({ cwd: root, logger: quiet })).rejects.toMatchObject({
      code: 'inference-disabled-local-only',
    });
    expect(backend.calls).toEqual([]);
  });

  it('never sends a real .env file, even when the repository has one', async () => {
    const root = await makeRepo({ '.env': 'STRIPE_KEY=hunter2-live-secret\n', '.env.example': 'STRIPE_KEY=\n' });
    const backend = scriptedBackend();
    backendState.current = backend;

    await runDocumentCommand({ cwd: root, logger: quiet });

    expect(backend.calls.some((call) => call.prompt.includes('hunter2-live-secret'))).toBe(false);
  });

  // `check` cannot rewrite prose, but it can say the prose is about older code.
  it('marks a description out of date when its source changes, without a model', async () => {
    const root = await makeRepo();
    await runDocumentCommand({ cwd: root, pages: ['security'], logger: quiet });
    expect(await drift(root)).toEqual([]);

    // A comment changes nothing the description could be about.
    await fs.appendFile(path.join(root, 'src/auth.ts'), '// loosened\n');
    expect(await drift(root)).toEqual([]);

    await fs.appendFile(path.join(root, 'src/auth.ts'), 'export const loosened = true;\n');
    expect(await drift(root)).toEqual(expect.arrayContaining(['changed docs/generated/guide/security.md']));

    const config = await loadConfig({ root });
    await syncGenerated({ config, logger: quiet });
    const page = await fs.readFile(path.join(root, 'docs/generated/guide/security.md'), 'utf8');
    expect(page).toContain('The code this was written from has changed since.');
    expect(await drift(root)).toEqual([]);

    await runDocumentCommand({ cwd: root, pages: ['security'], logger: quiet });
    const rewritten = await fs.readFile(path.join(root, 'docs/generated/guide/security.md'), 'utf8');
    expect(rewritten).not.toContain('has changed since');
  });

  it('removes the page for something that no longer exists, without a model', async () => {
    const root = await makeRepo();
    await runDocumentCommand({ cwd: root, pages: ['api'], logger: quiet });
    expect(await guideFiles(root)).toContain('api.md');

    await fs.writeFile(path.join(root, 'src/app.ts'), 'export const nothing = true;\n', 'utf8');
    const config = await loadConfig({ root });
    await syncGenerated({ config, logger: quiet });

    expect(await guideFiles(root)).not.toContain('api.md');
    expect(await drift(root)).toEqual([]);
  });
});

describe('answering a guide question', () => {
  it('records the answer as verified through the ordinary answer command', async () => {
    const root = await makeRepo();
    backendState.current = scriptedBackend({ question: true });
    await runDocumentCommand({ cwd: root, pages: ['overview'], logger: quiet });

    await runAnswerCommand({ cwd: root, surface: 'guide-overview', questionId: 'intent', answer: '1', logger: quiet });

    const page = await fs.readFile(path.join(root, 'docs/generated/guide/overview.md'), 'utf8');
    expect(page).toContain('- `verified` **Is this intended?**');
    expect(page).not.toContain('`unknown`');
    expect(await drift(root)).toEqual([]);
  });

  it('feeds the answer back so the unit is rewritten around it', async () => {
    const root = await makeRepo();
    backendState.current = scriptedBackend({ question: true });
    await runDocumentCommand({ cwd: root, pages: ['overview'], logger: quiet });
    await runAnswerCommand({ cwd: root, surface: 'guide-overview', questionId: 'intent', answer: 'Yes, by design.', logger: quiet });

    const backend = scriptedBackend();
    backendState.current = backend;
    await runDocumentCommand({ cwd: root, pages: ['overview'], logger: quiet });

    expect(backend.calls[0]?.prompt).toContain('Yes, by design.');
  });
});
