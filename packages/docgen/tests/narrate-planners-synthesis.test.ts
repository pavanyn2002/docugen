import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { runExtraction } from '../src/pipeline.js';
import { buildPlanContext } from '../src/narrate/plan.js';
import { planSynthesisUnits } from '../src/narrate/planners/synthesis.js';
import type { PlanContext, UnitSpec } from '../src/narrate/types.js';
import { createLogger } from '../src/util/logger.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(TEST_DIR, 'fixtures');

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-synthesis-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function contextFor(root: string, options: { symbols?: boolean } = {}): Promise<PlanContext> {
  const config = await loadConfig({ root });
  const run = await runExtraction({ config, logger: silent, includeSymbols: options.symbols === true });
  return buildPlanContext(run);
}

const unit = (units: readonly UnitSpec[], id: string): UnitSpec | undefined => units.find((item) => item.id === id);
const files = (spec: UnitSpec | undefined): readonly string[] => (spec?.evidence ?? []).map((request) => request.file);
const shape = (units: readonly UnitSpec[]): unknown =>
  units.map((item) => ({ id: item.id, slug: item.slug, page: item.page, sections: item.sections.map((s) => s.id) }));

const APP = {
  'README.md': '# Shop API\n\nAn API for a small shop.\n',
  'package.json': JSON.stringify({
    name: 'shop-api',
    scripts: { start: 'node src/app.js', test: 'vitest run', lint: 'eslint .' },
    dependencies: { express: '^4.19.0' },
  }),
  'Dockerfile': 'FROM node:20\nCMD ["node", "src/app.js"]\n',
  '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
  '.env': 'JWT_SECRET=real-secret-value\n',
  '.env.example': 'JWT_SECRET=\nPORT=3000\n',
  'src/app.js':
    "const express = require('express');\n" +
    "const { requireAuth } = require('./middleware/auth');\n" +
    "const orders = require('./routes/orders');\n" +
    "const products = require('./routes/products');\n" +
    'const app = express();\n' +
    "app.use('/orders', orders);\n" +
    "app.use('/products', products);\n" +
    "app.get('/health', (req, res) => res.send('ok'));\n" +
    'app.listen(process.env.PORT);\n' +
    'module.exports = { app, requireAuth };\n',
  'src/middleware/auth.js':
    'function requireAuth(req, res, next) {\n' +
    '  if (!req.headers.authorization) return res.status(401).end();\n' +
    '  next();\n' +
    '}\n' +
    'module.exports = { requireAuth };\n',
  'src/routes/orders.js':
    "const express = require('express');\n" +
    "const { requireAuth } = require('../middleware/auth');\n" +
    'const router = express.Router();\n' +
    "router.get('/', requireAuth, (req, res) => res.json([]));\n" +
    "router.post('/', requireAuth, (req, res) => res.status(201).end());\n" +
    "router.put('/:id', requireAuth, (req, res) => res.end());\n" +
    "router.delete('/:id', requireAuth, (req, res) => res.end());\n" +
    'module.exports = router;\n',
  'src/routes/products.js':
    "const express = require('express');\n" +
    'const router = express.Router();\n' +
    "router.get('/', (req, res) => res.json([]));\n" +
    "router.get('/:id', (req, res) => res.json({}));\n" +
    "router.post('/', (req, res) => res.status(201).end());\n" +
    'module.exports = router;\n',
};

describe('synthesis planner on an Express application', () => {
  it('plans every cross-cutting page with its fixed sections', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));

    expect(unit(units, 'overview')?.sections.map((s) => s.id)).toEqual(['what-it-is', 'main-capabilities', 'parts']);
    expect(unit(units, 'architecture')?.sections.map((s) => s.id)).toEqual([
      'components',
      'request-path',
      'data-stores',
      'external-services',
      'background-work',
    ]);
    expect(unit(units, 'security')?.sections.map((s) => s.id)).toEqual([
      'authentication',
      'authorisation',
      'protected-and-public',
      'secrets-and-config',
      'other-controls',
    ]);
    expect(unit(units, 'setup')?.sections.map((s) => s.id)).toEqual([
      'prerequisites',
      'install',
      'configure',
      'run',
      'test',
      'common-tasks',
    ]);
    expect(unit(units, 'deployment')?.sections.map((s) => s.id)).toEqual([
      'build',
      'pipeline',
      'environments-and-release',
      'runtime',
      'infrastructure',
    ]);
  });

  it('gives every unit a unique slug prefixed guide-', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    const slugs = units.map((item) => item.slug);

    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs.every((slug) => /^guide-[a-z0-9-]+$/.test(slug))).toBe(true);
  });

  it('plans the same units on every run', async () => {
    const root = await makeRepo(APP);
    const first = await planSynthesisUnits(await contextFor(root));
    const second = await planSynthesisUnits(await contextFor(root));

    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  // `sync` and `check` re-plan without symbols. A unit that existed only with
  // them would vanish from the guide the moment the command that wrote it exited.
  it('plans the same unit and section ids with and without the symbol graph', async () => {
    const root = await makeRepo(APP);
    const withSymbols = await planSynthesisUnits(await contextFor(root, { symbols: true }));
    const without = await planSynthesisUnits(await contextFor(root));

    expect(shape(withSymbols)).toEqual(shape(without));
  });

  it('only requests evidence files that exist', async () => {
    const root = await makeRepo(APP);
    const units = await planSynthesisUnits(await contextFor(root, { symbols: true }));

    for (const spec of units) {
      for (const file of files(spec)) {
        await expect(fs.stat(path.join(root, file)), `${spec.id}: ${file}`).resolves.toBeDefined();
      }
    }
  });

  it('never requests a real .env file, but does request the example', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    const all = units.flatMap((spec) => files(spec));

    expect(all).not.toContain('.env');
    expect(files(unit(units, 'setup'))).toContain('.env.example');
  });

  it('never requests a lockfile', async () => {
    const root = await makeRepo({ ...APP, 'package-lock.json': '{"lockfileVersion":3}', 'requirements.txt': 'flask\n' });
    const all = (await planSynthesisUnits(await contextFor(root))).flatMap((spec) => files(spec));

    expect(all).not.toContain('package-lock.json');
  });

  it('shows the model the README, manifest and entrypoint where they matter', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));

    expect(files(unit(units, 'overview'))).toEqual(expect.arrayContaining(['README.md', 'package.json']));
    expect(files(unit(units, 'architecture'))).toContain('src/app.js');
    expect(files(unit(units, 'deployment'))).toEqual(expect.arrayContaining(['Dockerfile', '.github/workflows/ci.yml']));
    expect(files(unit(units, 'setup'))).toEqual(expect.arrayContaining(['README.md', 'package.json']));
  });

  it('shows the overview every router, not only the one with the most endpoints', async () => {
    // With a single router file the overview described one endpoint group and then asked about the
    // others, which the extracted facts already list.
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));

    expect(files(unit(units, 'overview'))).toEqual(
      expect.arrayContaining(['src/routes/orders.js', 'src/routes/products.js']),
    );
  });

  it('does not take a tool configuration for the application entrypoint', async () => {
    // Mastodon's `.storybook/main.ts` sorted ahead of `config/application.rb` and
    // was handed to both the architecture and the security page.
    const units = await planSynthesisUnits(await contextFor(await makeRepo({
      ...APP,
      '.storybook/main.ts': 'export default { stories: [] };\n',
      'docs/index.js': 'module.exports = {};\n',
      'scripts/server.js': 'console.log(1);\n',
    })));

    for (const id of ['architecture', 'security']) {
      expect(files(unit(units, id))).toContain('src/app.js');
      expect(files(unit(units, id))).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^(?:\.storybook|docs|scripts)\//)]),
      );
    }
  });

  it('keeps each unit within the configured file limit', async () => {
    const context = await contextFor(await makeRepo(APP));
    const units = await planSynthesisUnits(context);
    const limit = context.run.config.document.maxFilesPerUnit;

    for (const spec of units) {
      expect(spec.evidence.length, spec.id).toBeLessThanOrEqual(limit);
      expect(new Set(files(spec)).size, spec.id).toBe(spec.evidence.length);
    }
  });
});

describe('security facts', () => {
  it('lists the guard declared on each endpoint and names the unguarded ones', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    const facts = unit(units, 'security')?.facts ?? '';

    expect(facts).toMatch(/`POST \/orders` \| `requireAuth`/);
    expect(facts).toMatch(/`GET \/products` \| none declared/);

    const unguarded = facts.split('**Endpoints with no guard declared on the route**')[1] ?? '';
    expect(unguarded).toContain('`GET /products`');
    expect(unguarded).toContain('`POST /products`');
    expect(unguarded).toContain('`GET /health`');
    expect(unguarded).not.toContain('/orders');
  });

  it('states how many endpoints declare a guard', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    expect(unit(units, 'security')?.facts).toContain('A guard is declared on 4 of 8 endpoint(s); 4 declare none.');
  });

  it('shows the model the guard definition', async () => {
    const root = await makeRepo(APP);
    for (const symbols of [true, false]) {
      const units = await planSynthesisUnits(await contextFor(root, { symbols }));
      expect(files(unit(units, 'security')), `symbols=${symbols}`).toContain('src/middleware/auth.js');
    }
  });

  it('lists secret-shaped environment variable names without values', async () => {
    const root = await makeRepo({
      ...APP,
      'src/config.js': 'module.exports = { secret: process.env.JWT_SECRET, port: process.env.PORT };\n',
    });
    const facts = unit(await planSynthesisUnits(await contextFor(root)), 'security')?.facts ?? '';

    expect(facts).toContain('`JWT_SECRET`');
    expect(facts).not.toContain('real-secret-value');
  });
});

describe('flows', () => {
  it('writes a flow for the groups with the most state-changing endpoints first', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    const flows = units.filter((spec) => spec.page === 'flows');

    expect(flows.map((spec) => spec.id)).toEqual(['flows:api:orders', 'flows:api:products']);
    expect(flows.map((spec) => spec.order)).toEqual([0, 1]);
    expect(flows[0]?.title).toMatch(/ flow$/);
  });

  it('makes one section per state-changing endpoint, at most three', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    const orders = unit(units, 'flows:api:orders');

    expect(orders?.sections.map((s) => s.heading)).toEqual([
      '`POST /orders` step by step',
      '`DELETE /orders/:id` step by step',
      '`PUT /orders/:id` step by step',
    ]);
    expect(orders?.sections.every((s) => s.fact?.includes('src/routes/orders.js'))).toBe(true);
    expect(files(orders)).toContain('src/routes/orders.js');
  });

  it('skips a group that changes nothing', async () => {
    const units = await planSynthesisUnits(await contextFor(await makeRepo(APP)));
    expect(units.some((spec) => spec.id.startsWith('flows:') && spec.id.includes('health'))).toBe(false);
  });

  it('honours document.maxFlows, including zero', async () => {
    const one = await makeRepo({ ...APP, 'docgen.config.json': JSON.stringify({ document: { maxFlows: 1 } }) });
    const none = await makeRepo({ ...APP, 'docgen.config.json': JSON.stringify({ document: { maxFlows: 0 } }) });

    const single = (await planSynthesisUnits(await contextFor(one))).filter((spec) => spec.page === 'flows');
    const zero = (await planSynthesisUnits(await contextFor(none))).filter((spec) => spec.page === 'flows');

    expect(single.map((spec) => spec.id)).toEqual(['flows:api:orders']);
    expect(zero).toEqual([]);
  });
});

describe('pages that depend on files being present', () => {
  it('plans no setup or deployment page for a repository with nothing to base them on', async () => {
    const root = await makeRepo({
      'src/routes/items.js':
        "const express = require('express');\nconst router = express.Router();\n" +
        "router.post('/items', (req, res) => res.end());\nmodule.exports = router;\n",
    });
    const units = await planSynthesisUnits(await contextFor(root));

    expect(unit(units, 'setup')).toBeUndefined();
    expect(unit(units, 'deployment')).toBeUndefined();
  });

  it('plans setup but not deployment when there is a manifest and no CI or container file', async () => {
    const root = await makeRepo({ 'package.json': APP['package.json'], 'src/app.js': APP['src/app.js'] });
    const units = await planSynthesisUnits(await contextFor(root));

    expect(unit(units, 'setup')).toBeDefined();
    expect(unit(units, 'deployment')).toBeUndefined();
  });

  it('plans no security page when there are no endpoints or screens', async () => {
    const root = await makeRepo({ 'README.md': '# Library\n', 'package.json': '{"name":"lib"}', 'src/util.js': 'module.exports = 1;\n' });
    const units = await planSynthesisUnits(await contextFor(root));

    expect(unit(units, 'security')).toBeUndefined();
    expect(units.filter((spec) => spec.page === 'flows')).toEqual([]);
  });
});

describe('synthesis planner on repository fixtures', () => {
  it.each(['express-service', 'next-app', 'fastapi-service', 'spring-app', 'monorepo'])(
    'plans stable, well-formed units for %s',
    async (fixture) => {
      const root = path.join(FIXTURES, fixture);
      const units = await planSynthesisUnits(await contextFor(root));
      const again = await planSynthesisUnits(await contextFor(root, { symbols: true }));

      expect(shape(again)).toEqual(shape(units));
      expect(units.length).toBeGreaterThan(0);
      for (const spec of units) {
        expect(spec.sections.length, spec.id).toBeGreaterThan(0);
        expect(spec.evidence.length, spec.id).toBeGreaterThan(0);
        expect(spec.task.length, spec.id).toBeGreaterThan(20);
        expect(new Set(spec.sections.map((s) => s.id)).size, spec.id).toBe(spec.sections.length);
        for (const file of files(spec)) {
          await expect(fs.stat(path.join(root, file)), `${spec.id}: ${file}`).resolves.toBeDefined();
          expect(file).not.toMatch(/(^|\/)\.env$/);
        }
      }
    },
  );
});

describe('module facts of the architecture page', () => {
  it('groups other languages where the code divides and names them', async () => {
    const base = 'core/src/main/java/org/shop';
    const root = await makeRepo({
      [`${base}/api/A.java`]: 'package org.shop.api;\nimport org.shop.service.S;\nclass A { S s; }\n',
      [`${base}/service/S.java`]: 'package org.shop.service;\npublic class S {}\n',
      'docker-compose.yml': 'services:\n  shop:\n    build: ./core\n',
    });
    const facts = unit(await planSynthesisUnits(await contextFor(root)), 'architecture')?.facts;
    expect(facts).toContain('Code areas (module graph of Java)');
    expect(facts).toMatch(/shop\/api\S* → \S*shop\/service\S*: 1 import\(s\)/);
  });

  it('describes a JavaScript repository as before', async () => {
    const root = await makeRepo(APP);
    const facts = unit(await planSynthesisUnits(await contextFor(root)), 'architecture')?.facts;
    expect(facts).toContain('Code areas (JavaScript/TypeScript module graph)');
  });
});
