import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/agents/registry.js';
import { runBootstrapCommand } from '../src/commands/bootstrap.js';
import { loadConfig } from '../src/config/load.js';
import { collectOtherEnvReads } from '../src/extract/config/index.js';
import { runExtraction } from '../src/pipeline.js';
import { renderAll } from '../src/render/index.js';
import type { ConfigEntry, EndpointEntry, JobEntry } from '../src/types/entries.js';
import type { Logger } from '../src/util/logger.js';
import { parseSourceFile, ts } from '../src/util/ts-ast.js';

// Gaps found when 2.1.0 was tried on repositories it had never seen.

const lines: string[] = [];
const write = (text: string): void => { lines.push(text); };
const logger: Logger = { level: 'silent', error: write, warn: write, info: write, debug: vi.fn(), heading: vi.fn(), output: write };
const folders: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  lines.length = 0;
  await Promise.all(folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })));
});

async function folder(files: Record<string, string>): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-gaps-')));
  folders.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

async function extract(root: string) {
  const run = await runExtraction({ config: await loadConfig({ root }), logger });
  const pages = new Map(renderAll(run).map((file) => [path.posix.basename(file.path), file.contents]));
  const of = <T>(id: 'endpoints' | 'jobs' | 'config' | 'schema') => (run.results.get(id)?.entries ?? []) as readonly T[];
  const gaps = [...run.results.values()].flatMap((result) => result.gaps);
  return { pages, of, gaps, paths: of<EndpointEntry>('endpoints').map((entry) => `${entry.method} ${entry.path}`) };
}

describe('Express', () => {
  it.each([
    ["const e = require('express');\nconst app = e();"],
    ["import createApp from 'express';\nconst app = createApp();"],
    ["import * as web from 'express';\nconst app = web();"],
    ["const app = require('express')();"],
    ["import { Router as R } from 'express';\nconst app = R();"],
  ])('finds routes whatever the import is called: %s', async (setup) => {
    const { paths } = await extract(await folder({ 'app.js': `${setup}\napp.get('/a', (q, r) => r.send('x'));\n` }));
    expect(paths).toEqual(['GET /a']);
  });

  it('does not take a factory of another module for Express', async () => {
    const { paths } = await extract(await folder({ 'app.js': "import e from 'other';\nconst app = e();\napp.get('/a', () => 1);\n" }));
    expect(paths).toEqual([]);
  });
});

describe('FastAPI prefixes kept in a settings class', () => {
  const app = (config: string, prefix = 'settings.API_V1_STR') => folder({
    'app/core/config.py': config,
    'app/routes.py': "from fastapi import APIRouter\nrouter = APIRouter()\n\n@router.get('/items')\ndef items():\n    return []\n",
    'app/main.py': `from fastapi import FastAPI\nfrom app.core.config import settings\nfrom app.routes import router\n\napp = FastAPI()\napp.include_router(router, prefix=${prefix})\n`,
  });
  const settings = (body: string, created = 'Settings()') =>
    `from pydantic_settings import BaseSettings\n\nclass Settings(BaseSettings):\n${body}\n\nsettings = ${created}\n`;

  it.each(['settings.API_V1_STR', 'f"{settings.API_V1_STR}"'])('reads the default for %s, and says the environment can change it', async (prefix) => {
    const { paths, gaps, pages } = await extract(await app(settings('    NAME: str\n    API_V1_STR: str = "/api/v1"'), prefix));
    expect(paths).toEqual(['GET /api/v1/items']);
    expect(gaps.map((gap) => gap.kind)).toContain('fastapi-prefix-from-settings');
    expect(pages.get('api.md')).not.toContain('path unresolved');
  });

  it.each([
    ['no default', settings('    API_V1_STR: str')],
    ['a value given to the constructor', settings('    API_V1_STR: str = "/api/v1"', 'Settings(API_V1_STR="/v2")')],
    ['a value set in a method', settings('    API_V1_STR: str = "/api/v1"\n    def model_post_init(self, _):\n        self.API_V1_STR = "/v2"')],
  ])('marks the row, not only the end of the page, with %s', async (_name, config) => {
    const { paths, pages } = await extract(await app(config));
    expect(paths).toEqual(['GET /items']);
    expect(pages.get('api.md')).toMatch(/`\/items`.*`path unresolved`/);
  });
});

describe('NestJS background work', () => {
  it('lists processors, crons, intervals and timeouts, following names into other modules', async () => {
    const { of, gaps } = await extract(await folder({
      'src/queues.ts': "export enum QueueName { EMAIL = 'email-queue' }\n",
      'src/email.ts':
        "import { Processor } from '@nestjs/bullmq';\nimport { QueueName } from './queues';\n@Processor(QueueName.EMAIL, { concurrency: 2 })\nexport class EmailProcessor {}\n" +
        "@Processor({ name: 'files' })\nexport class FileProcessor {}\n",
      'src/producer.ts': "import { Queue } from 'bullmq';\nexport const queue = new Queue('email-queue');\n",
      'src/tasks.ts':
        "import { Cron, CronExpression, Interval, Timeout } from '@nestjs/schedule';\nexport class Tasks {\n" +
        "  @Cron(CronExpression.EVERY_HOUR)\n  hourly() {}\n  @Cron('0 3 * * *', { name: 'nightly' })\n  night() {}\n" +
        "  @Interval('cleanup', 24 * 60 * 60 * 1000)\n  clean() {}\n  @Timeout(5000)\n  start() {}\n  @Cron(process.env.WHEN)\n  unknown() {}\n}\n",
      'src/other.ts': "import { Cron } from './my-decorators';\nexport class Other { @Cron('* * * * *') run() {} }\n",
    }));
    expect(of<JobEntry>('jobs').map((job) => [job.name, job.kind, job.channel ?? job.schedule])).toEqual([
      ['cleanup', 'scheduled-task', 'every 86400000 ms'],
      ['email-queue', 'queue-consumer', 'email-queue'],
      ['files', 'queue-consumer', 'files'],
      ['nightly', 'cron', '0 3 * * *'],
      ['Tasks.hourly', 'cron', 'CronExpression.EVERY_HOUR'],
      ['Tasks.start', 'scheduled-task', 'once, 5000 ms after start'],
    ].sort((a, b) => ((a[0] as string) < (b[0] as string) ? -1 : 1)));
    // The enqueued queue has its worker here, so it is not reported as consumed elsewhere.
    expect(gaps.filter((gap) => gap.extractor === 'jobs').map((gap) => gap.kind)).toEqual(['nest-job-trigger-unresolved']);
  });
});

describe('what cannot be read is not shown as absent', () => {
  it('names Kysely and its migrations, and does not call the page verified', async () => {
    const { pages, gaps } = await extract(await folder({
      'package.json': JSON.stringify({ name: 'app', dependencies: { kysely: '^0.27.0' } }),
      'migrations/001.ts': "import { type Kysely } from 'kysely';\nexport async function up(db: Kysely<any>) { await db.schema.createTable('users').addColumn('id', 'uuid').execute(); }\n",
    }));
    expect(gaps.find((gap) => gap.kind === 'kysely-migrations-not-read')).toMatchObject({ source: { file: 'migrations/001.ts' }, framework: 'kysely' });
    expect(pages.get('schema.md')).toContain('**Kysely**');
    expect(pages.get('schema.md')).toContain('confidence: unknown');
    expect(pages.get('schema.md')).not.toContain('Read from `knex`');
  });

  it('marks an empty page unknown and one with entries verified', async () => {
    const { pages } = await extract(await folder({ 'app.js': "const app = require('express')();\napp.get('/a', () => 1);\n" }));
    expect(pages.get('api.md')).toContain('confidence: verified');
    expect(pages.get('jobs.md')).toContain('confidence: unknown');
    expect(pages.get('jobs.md')).toContain('not proof that there are none');
  });

  it.each([
    ['a.rb', "ENV['A_KEY']\nENV.fetch('B_KEY', nil)\n# ENV['NO']\nENV[name]", ['A_KEY', 'B_KEY']],
    ['a.go', 'os.Getenv("A_KEY")\nos.LookupEnv("B_KEY")\n// os.Getenv("NO")', ['A_KEY', 'B_KEY']],
    ['A.java', 'System.getenv("A_KEY");\n * System.getenv("NO")', ['A_KEY']],
    ['a.kt', 'System.getenv("A_KEY") ?: ""', ['A_KEY']],
    ['a.php', "env('A_KEY', 'x'); getenv('B_KEY'); $_ENV['C_KEY'];\n$x->env('NO');", ['A_KEY', 'B_KEY', 'C_KEY']],
    ['A.cs', 'Environment.GetEnvironmentVariable("A_KEY");', ['A_KEY']],
    ['a.rs', 'std::env::var("A_KEY")?; env!("B_KEY");', ['A_KEY', 'B_KEY']],
  ])('reads environment variables in %s', (file, contents, expected) => {
    const reads = new Map();
    collectOtherEnvReads(file, contents, reads);
    expect([...reads.keys()].sort()).toEqual(expected);
  });

  it('lists the reads of a Ruby application', async () => {
    const { of } = await extract(await folder({ 'config/app.rb': "KEY = ENV.fetch('SMTP_HOST')\n" }));
    expect(of<ConfigEntry>('config').map((entry) => entry.name)).toEqual(['SMTP_HOST']);
  });
});

describe('hostile repositories', () => {
  it('reads the rest of a repository when one file nests too deeply, and names the file', async () => {
    const { paths, gaps } = await extract(await folder({
      'app.js': "const app = require('express')();\napp.get('/a', () => 1);\n",
      'deep.js': `const app = require('express')();\napp.get('/b', ${'['.repeat(20_000)}${']'.repeat(20_000)});\n`,
    }));
    expect(paths).toEqual(['GET /a']);
    expect(gaps.filter((gap) => gap.kind === 'source-file-too-deep').map((gap) => gap.source?.file)).toContain('deep.js');
  });

  it('reads the rest of a Rails application when one Ruby file nests too deeply', async () => {
    const deep = `${'('.repeat(20_000)}1${')'.repeat(20_000)}`;
    const { paths, gaps } = await extract(await folder({
      Gemfile: "gem 'rails'\n",
      'config/routes.rb': "Rails.application.routes.draw do\n  get '/ok', to: 'ok#show'\nend\n",
      'app/controllers/ok_controller.rb': `class OkController < ApplicationController\n  Y = ${deep}\nend\n`,
    }));
    expect(paths).toEqual(['GET /ok']);
    expect(gaps.filter((gap) => gap.kind === 'source-file-too-deep').map((gap) => gap.source?.file)).toContain('app/controllers/ok_controller.rb');
  });

  it('still reads code nested as deeply as a long method chain', () => {
    const chain = parseSourceFile('a.ts', `x${'.y()'.repeat(600)};`);
    expect(ts.isExpressionStatement(chain.statements[0] as ts.Node)).toBe(true);
  });

  it('does not follow links out of the repository, directly or through another link', async () => {
    const outside = await folder({ 'app.js': "const app = require('express')();\napp.get('/private', () => 1);\n" });
    const root = await folder({
      'app.js': "const app = require('express')();\napp.get('/a', () => 1);\n",
      'shared/app.js': "const app = require('express')();\napp.get('/shared', () => 1);\n",
      'holder/keep.txt': '',
    });
    await fs.symlink(outside, path.join(root, 'vendor'), 'junction');
    await fs.symlink(outside, path.join(root, 'holder', 'inner'), 'junction');
    await fs.symlink(path.join(root, 'holder'), path.join(root, 'alias'), 'junction');
    await fs.symlink(path.join(root, 'shared'), path.join(root, 'linked'), 'junction');
    const { of, gaps } = await extract(root);
    const files = of<EndpointEntry>('endpoints').map((entry) => entry.source.file).sort();
    expect(files).toEqual(['app.js', 'linked/app.js', 'shared/app.js']);
    expect(gaps.filter((gap) => gap.kind === 'link-outside-repository').map((gap) => gap.source?.file).sort()).toEqual(['alias', 'holder/inner', 'vendor']);
  });
});

describe('bootstrap cost', () => {
  const repository = () => folder({
    'app.js': "const app = require('express')();\n// costs $& and $$ kept\napp.get('/a', (q, r) => r.send('x'));\n",
    'docgen.config.json': JSON.stringify({ document: { confirmAboveTokens: 10 } }),
  });

  it('prints an estimate in a dry run without calling a model', async () => {
    const resolve = vi.spyOn(registry, 'resolveBackend');
    vi.spyOn(registry, 'probeBackends').mockResolvedValue([]);
    await runBootstrapCommand({ cwd: await repository(), dryRun: true, logger });
    expect(lines.join('\n')).toMatch(/estimate +about [\d,]+ input tokens/);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('stops above the limit until --yes, and sends the code unchanged', async () => {
    const run = vi.fn().mockResolvedValue({ ok: false, reason: 'offline' });
    const resolve = vi.spyOn(registry, 'resolveBackend').mockResolvedValue({ id: 'fake', name: 'Fake', setupHint: '', isAvailable: async () => true, run });
    const cwd = await repository();
    await expect(runBootstrapCommand({ cwd, logger })).rejects.toMatchObject({ code: 'bootstrap-cost-unconfirmed' });
    expect(resolve).not.toHaveBeenCalled();
    await expect(runBootstrapCommand({ cwd, yes: true, logger })).rejects.toThrow();
    expect(run).toHaveBeenCalled();
    expect((run.mock.calls[0]![0] as { prompt: string }).prompt).toContain('costs $& and $$ kept');
  });
});
