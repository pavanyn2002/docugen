import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractFastifyEndpoints } from '../src/extract/endpoints/fastify.js';
import type { FastifyResult } from '../src/extract/endpoints/fastify.js';
import type { EndpointEntry } from '../src/types/entries.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'fastify-app');
const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastify-'));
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

const run = (root = FIXTURE): Promise<FastifyResult> => extractFastifyEndpoints({ root, exclude: [] });
const route = (result: FastifyResult, method: string, routePath: string): EndpointEntry | undefined =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);
const listing = (result: FastifyResult): readonly string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}`);
const kinds = (result: FastifyResult): readonly string[] => result.gaps.map((gap) => gap.kind);

describe('Fastify application fixture', () => {
  it('lists every route at its registered prefix, and nothing else', async () => {
    const result = await run();

    expect(result.found).toBe(true);
    expect(listing(result)).toEqual([
      'ALL /admin/stats',
      'GET /api/users',
      'POST /api/users',
      'GET /api/users/:id',
      'DELETE /api/users/danger/:id',
      'GET /health',
      'GET /items',
      'GET /reports/daily',
      'GET /search',
      'POST /search',
      'GET /thing',
    ]);
  });

  it('reads the syntax tree, so entries are high certainty', async () => {
    const result = await run();
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('links a route to the file and line that declares it', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/users/:id')?.source).toMatchObject({ file: 'src/routes/users.js', line: 5 });
    expect(route(result, 'GET', '/api/users/:id')?.params).toEqual(['id']);
  });

  it('does not read a call on an HTTP client as a route', async () => {
    const result = await run();
    expect(listing(result).join(' ')).not.toContain('/not-a-route');
  });

  it('skips test files and commented-out routes', async () => {
    const result = await run();
    expect(listing(result).join(' ')).not.toMatch(/test-only|commented/);
  });

  it('applies a scope hook to every route in the plugin and in plugins nested under it', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/users')?.middleware).toEqual(['fastify.authenticate']);
    expect(route(result, 'DELETE', '/api/users/danger/:id')?.middleware).toEqual(['fastify.authenticate']);
    expect(route(result, 'GET', '/health')?.middleware).toEqual([]);
  });

  it('adds route-level hooks after the scope hooks', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/users/:id')?.middleware).toEqual(['fastify.authenticate', 'checkId']);
    expect(route(result, 'POST', '/api/users')?.middleware).toEqual(['fastify.authenticate', 'fastify.csrf']);
  });

  it('reads route({ method: [...], url, preHandler, schema })', async () => {
    const result = await run();
    for (const method of ['GET', 'POST']) {
      expect(route(result, method, '/search')).toMatchObject({
        middleware: ['fastify.authenticate', 'audit'],
        requestShape: { name: 'SearchBody', kind: 'fastify-schema' },
      });
    }
    expect(route(result, 'POST', '/api/users')?.requestShape).toEqual({ name: 'CreateUser', kind: 'fastify-schema' });
  });

  it('marks routes under a computed prefix as unresolved instead of guessing it', async () => {
    const result = await run();
    expect(route(result, 'GET', '/thing')?.finalPathResolved).toBe(false);
    expect(route(result, 'GET', '/health')?.finalPathResolved).toBeUndefined();
    expect(kinds(result)).toContain('fastify-plugin-prefix-unresolved');
  });

  it('places autoloaded plugins by the folder convention and says the prefix was derived', async () => {
    const result = await run();
    expect(route(result, 'GET', '/items')?.finalPathResolved).toBeUndefined();
    expect(route(result, 'GET', '/reports/daily')?.source.file).toBe('src/auto/reports/index.js');
    expect(kinds(result)).toContain('fastify-autoload-prefix-derived');
  });

  // autoload loads only the index file of a directory that has one.
  it('does not list a file autoload would not load', async () => {
    expect(listing(await run()).join(' ')).not.toContain('never-loaded');
  });

  it('leaves the prefix unresolved when an autoload option changes the convention', async () => {
    const root = await makeRepo({
      'app.js':
        "const app = require('fastify')();\nconst path = require('node:path');\n" +
        "app.register(require('@fastify/autoload'), { dir: path.join(__dirname, 'routes'), routeParams: true });\n" +
        "app.register(require('@fastify/autoload'), { dir: pluginDir });\n",
      'routes/users/_id/index.js': "module.exports = async (f) => {\n  f.get('/', readUser);\n};\n",
      'routes/autohooks.js': "module.exports = async (f) => {\n  f.addHook('onRequest', guard);\n};\n",
    });
    const result = await run(root);

    expect(route(result, 'GET', '/users/_id')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toEqual([
      'fastify-autohooks-not-attributed',
      'fastify-autoload-not-extracted',
      'fastify-autoload-not-extracted',
    ]);
  });

  it('reports a computed route path and a hook that escapes its plugin', async () => {
    const result = await run();
    expect(kinds(result)).toContain('fastify-route-path-unresolved');
    expect(kinds(result)).toContain('fastify-shared-hook-not-attributed');
    expect(result.entries.some((entry) => entry.middleware.includes('rateLimit'))).toBe(false);
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
  });
});

describe('Fastify source shapes', () => {
  it('follows an ES module plugin registered with a dynamic import', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import Fastify from 'fastify';\n" +
        'export function build() {\n' +
        '  const app = Fastify();\n' +
        "  app.register(import('./routes.js'), { prefix: '/v1' });\n" +
        "  app.get('/ping', async () => 'pong');\n" +
        '  return app;\n' +
        '}\n',
      'src/routes.ts':
        "import type { FastifyInstance } from 'fastify';\n" +
        'export default async function routes(app: FastifyInstance) {\n' +
        "  app.put('/things/:id', updateThing);\n" +
        '}\n',
    });
    expect(listing(await run(root))).toEqual(['GET /ping', 'PUT /v1/things/:id']);
  });

  it('follows an instance handed to a registration function', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import { fastify } from 'fastify';\nimport { registerRoutes } from './routes';\n" +
        'const server = fastify();\nregisterRoutes(server);\n',
      'src/routes.ts': "export function registerRoutes(app) {\n  app.patch('/orders/:id', patchOrder);\n}\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['PATCH /orders/:id']);
    expect(result.entries[0]?.finalPathResolved).toBeUndefined();
  });

  it('lists a typed plugin nothing registers as unresolved, with a gap', async () => {
    const root = await makeRepo({
      'src/app.ts': "import Fastify from 'fastify';\nexport const app = Fastify();\n",
      'src/orphan.ts':
        "import type { FastifyInstance } from 'fastify';\n" +
        "export default async function (app: FastifyInstance) {\n  app.get('/orphan', handler);\n}\n",
    });
    const result = await run(root);
    expect(route(result, 'GET', '/orphan')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toContain('fastify-plugin-unresolved');
  });

  // The parameter is never shown to be a Fastify instance, so its calls are not routes.
  it('publishes nothing for a function whose parameter is never proven to be an instance', async () => {
    const root = await makeRepo({
      'src/app.js': "const app = require('fastify')();\napp.get('/real', handler);\n",
      'src/sdk.js':
        "module.exports = function wrap(api) {\n  api.get('/v1/invoices', onInvoices);\n  api.get(key, fallback);\n}\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['GET /real']);
    expect(result.gaps).toEqual([]);
  });

  // fastify-cli builds the instance itself, so the application never calls fastify().
  it('treats the plugin a `fastify start` script launches as the application root', async () => {
    const root = await makeRepo({
      'package.json': '{"scripts":{"start":"fastify start -l info app.js"}}',
      'app.js':
        "const fp = require('fastify-plugin');\n" +
        'module.exports = async function (fastify, opts) {\n' +
        '  fastify\n' +
        '    .register(fp(decorate))\n' +
        "    .register(require('./user'), { prefix: '/api/user' });\n" +
        '};\n',
      'user.js':
        'module.exports = async function (fastify) {\n' +
        "  fastify.post('/login', { schema: loginSchema }, login);\n" +
        '  fastify.register(async function (fastify) {\n' +
        "    fastify.addHook('preHandler', fastify.authPreHandler);\n" +
        "    fastify.get('/me', me);\n" +
        '  });\n' +
        '};\n',
    });
    const result = await run(root);

    expect(listing(result)).toEqual(['POST /api/user/login', 'GET /api/user/me']);
    expect(route(result, 'GET', '/api/user/me')?.middleware).toEqual(['fastify.authPreHandler']);
    expect(route(result, 'POST', '/api/user/login')?.middleware).toEqual([]);
    expect(result.entries.every((entry) => entry.finalPathResolved === undefined)).toBe(true);
  });

  it('reports a plugin it cannot follow', async () => {
    const root = await makeRepo({
      'src/app.js': "const app = require('fastify')();\napp.register(buildPlugin(), { prefix: '/x' });\n",
    });
    expect(kinds(await run(root))).toEqual(['fastify-plugin-unresolved']);
  });

  it('finds nothing in a repository that does not use Fastify', async () => {
    const root = await makeRepo({ 'src/app.js': "const app = require('express')();\napp.get('/x', handler);\n" });
    expect(await run(root)).toEqual({ found: false, entries: [], gaps: [] });
  });
});

describe('Fastify review regressions', () => {
  const APP =
    "const path = require('node:path');\nconst AutoLoad = require('@fastify/autoload');\n" +
    'module.exports = async function (fastify, opts) {\n' +
    "  fastify.register(AutoLoad, { dir: path.join(__dirname, 'routes') });\n" +
    "  fastify.get('/health', async () => ({ ok: true }));\n" +
    '};\n';
  const ROOT_ROUTE = "module.exports = async function (fastify, opts) {\n  fastify.get('/', async () => ({ root: true }));\n};\n";

  // The start command lives in a Dockerfile, so no package script names app.js.
  it('reads a fastify-cli application whose start command is not in package.json', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({ dependencies: { fastify: '^5.0.0', '@fastify/autoload': '^6.0.0' } }),
      'app.js': APP,
      'routes/root.js': ROOT_ROUTE,
      Dockerfile: 'CMD ["npx", "fastify", "start", "-l", "info", "app.js"]\n',
    });
    const result = await run(root);
    expect(result.found).toBe(true);
    expect(listing(result)).toEqual(['GET /', 'GET /health']);
    expect(result.entries.every((entry) => entry.finalPathResolved === undefined)).toBe(true);
  });

  it('does not pick a root when two unregistered candidates exist', async () => {
    const root = await makeRepo({
      'package.json': JSON.stringify({ dependencies: { fastify: '^5.0.0' } }),
      'app.js': "module.exports = async function (fastify, opts) {\n  fastify.get('/a', async () => 1);\n};\n",
      'server.js': "module.exports = async function (fastify, opts) {\n  fastify.get('/b', async () => 1);\n};\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['GET /a', 'GET /b']);
    expect(result.entries.every((entry) => entry.finalPathResolved === false)).toBe(true);
    expect(kinds(result)).toContain('fastify-root-unproven');
  });

  it('ignores a stub server under e2e', async () => {
    const root = await makeRepo({
      'src/server.js': "const fastify = require('fastify')();\nfastify.get('/real', async () => 1);\n",
      'e2e/stub-server.js': "const fastify = require('fastify')();\nfastify.get('/e2e-stub', async () => 1);\n",
    });
    expect(listing(await run(root))).toEqual(['GET /real']);
  });
});
