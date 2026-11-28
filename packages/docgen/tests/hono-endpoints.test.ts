import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractHonoEndpoints } from '../src/extract/endpoints/hono.js';
import type { HonoResult } from '../src/extract/endpoints/hono.js';
import type { EndpointEntry } from '../src/types/entries.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'hono-app');
const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-hono-'));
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

const run = (root = FIXTURE): Promise<HonoResult> => extractHonoEndpoints({ root, exclude: [] });
const route = (result: HonoResult, method: string, routePath: string): EndpointEntry | undefined =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);
const listing = (result: HonoResult): readonly string[] => result.entries.map((entry) => `${entry.method} ${entry.path}`);
const kinds = (result: HonoResult): readonly string[] => result.gaps.map((gap) => gap.kind);

describe('Hono application fixture', () => {
  it('lists every route with basePath and route() prefixes composed', async () => {
    const result = await run();

    expect(result.found).toBe(true);
    expect(listing(result)).toEqual([
      'DELETE /api/admin/users/:id',
      'GET /api/books',
      'POST /api/books',
      'GET /api/books/:id{[0-9]+}',
      'GET /api/echo',
      'POST /api/echo',
      'GET /api/health',
    ]);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
    expect(result.entries.every((entry) => entry.finalPathResolved === undefined)).toBe(true);
  });

  it('reads every call of a chained declaration, each at its own line', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/books')?.source).toMatchObject({ file: 'src/routes/books.ts', line: 5 });
    expect(route(result, 'POST', '/api/books')?.source).toMatchObject({ file: 'src/routes/books.ts', line: 6 });
  });

  it('strips a parameter pattern from the parameter name', async () => {
    expect(route(await run(), 'GET', '/api/books/:id{[0-9]+}')?.params).toEqual(['id']);
  });

  it('applies middleware only to routes registered after it', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/health')?.middleware).toEqual([]);
    expect(route(result, 'GET', '/api/echo')?.middleware).toEqual(['logger()']);
  });

  it('applies path-scoped middleware only beneath its path, through a mounted sub-app', async () => {
    const result = await run();
    expect(route(result, 'DELETE', '/api/admin/users/:id')?.middleware).toEqual(['requireAdmin', 'logger()', 'audit']);
    expect(route(result, 'GET', '/api/books')?.middleware).toEqual(['logger()']);
  });

  it('lists a validator as middleware and names the JSON body schema', async () => {
    const created = route(await run(), 'POST', '/api/books');
    expect(created?.middleware).toEqual(['logger()', 'zValidator()']);
    expect(created?.requestShape).toEqual({ name: 'CreateBook', kind: 'validator-argument' });
  });

  it('ignores Map.get, test files and commented-out routes', async () => {
    expect(listing(await run()).join(' ')).not.toMatch(/not-a-route|test-only|commented/);
  });

  it('reports a computed route path', async () => {
    expect(kinds(await run())).toEqual(['hono-route-path-unresolved']);
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
  });
});

describe('Hono source shapes', () => {
  it('reads app.on with one method, and a sub-app mounted twice', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import { Hono } from 'hono';\nconst sub = new Hono();\nsub.get('/ping', ping);\n" +
        "const app = new Hono();\napp.on('PUT', ['/a', '/b'], put);\n" +
        "app.route('/v1', sub);\napp.route('/v2', sub);\nexport default app;\n",
    });
    expect(listing(await run(root))).toEqual(['PUT /a', 'PUT /b', 'GET /v1/ping', 'GET /v2/ping']);
  });

  it('follows an app handed to a registration function', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import { Hono } from 'hono';\nimport { registerRoutes } from './routes';\n" +
        "const app = new Hono().basePath('/api');\nregisterRoutes(app);\n",
      'src/routes.ts': "export function registerRoutes(app) {\n  app.patch('/orders/:id', patchOrder);\n}\n",
    });
    expect(listing(await run(root))).toEqual(['PATCH /api/orders/:id']);
  });

  it('reports a sub-app it cannot follow and stops trusting unmounted apps as roots', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import { Hono } from 'hono';\nconst loose = new Hono();\nloose.get('/loose', handler);\n" +
        "const app = new Hono();\napp.get('/top', handler);\napp.route('/x', makeSub());\n",
    });
    const result = await run(root);
    expect(kinds(result)).toContain('hono-mount-unresolved');
    expect(route(result, 'GET', '/loose')?.finalPathResolved).toBe(false);
  });

  it('marks a sub-app mounted at a computed prefix as unresolved', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import { Hono } from 'hono';\nconst sub = new Hono();\nsub.get('/ping', ping);\n" +
        'const app = new Hono();\napp.route(prefixFromEnv, sub);\n',
    });
    const result = await run(root);
    expect(route(result, 'GET', '/ping')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toEqual(['hono-mount-prefix-unresolved']);
  });

  it('publishes nothing for a client that merely has the same method names', async () => {
    const root = await makeRepo({
      'src/app.ts': "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/real', handler);\n",
      'src/sdk.ts':
        "import axios from 'axios';\nexport function load(client) {\n  client.get('/v1/invoices', onDone);\n" +
        "  axios.get('/v1/users');\n  client.route('/x', other);\n}\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['GET /real']);
    expect(result.gaps).toEqual([]);
  });

  it('finds nothing in a repository that does not use Hono', async () => {
    const root = await makeRepo({ 'src/app.js': "const app = require('express')();\napp.get('/x', handler);\n" });
    expect(await run(root)).toEqual({ found: false, entries: [], gaps: [] });
  });
});

describe('Hono review regressions', () => {
  // basePath() returns a new instance; the app it was called on keeps its own paths.
  it('does not prefix the original app when basePath() is called on it', async () => {
    const root = await makeRepo({
      'src/index.ts':
        "import { Hono } from 'hono';\n" +
        'const app = new Hono();\n' +
        "const v1 = app.basePath('/v1');\n" +
        "app.get('/root-only', h);\n" +
        "v1.get('/versioned', h);\n" +
        'export default app;\n',
    });
    expect(listing(await run(root))).toEqual(['GET /root-only', 'GET /v1/versioned']);
  });

  it('marks an app that is never served or mounted as unresolved', async () => {
    const root = await makeRepo({
      'src/index.ts':
        "import { Hono } from 'hono';\n" +
        'const app = new Hono();\n' +
        'const never = new Hono();\n' +
        "app.get('/served', h);\n" +
        "never.get('/never-mounted', h);\n" +
        'export default app;\n',
    });
    const result = await run(root);
    expect(route(result, 'GET', '/served')?.finalPathResolved).toBeUndefined();
    expect(route(result, 'GET', '/never-mounted')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toContain('hono-app-not-mounted');
  });

  it('treats an app passed to serve() in another file as a root', async () => {
    const root = await makeRepo({
      'src/app.ts':
        "import { Hono } from 'hono';\nexport const app = new Hono();\nexport const other = new Hono();\n" +
        "app.get('/a', h);\nother.get('/b', h);\n",
      'src/main.ts': "import { serve } from '@hono/node-server';\nimport { app } from './app';\nserve(app);\n",
    });
    const result = await run(root);
    expect(route(result, 'GET', '/a')?.finalPathResolved).toBeUndefined();
    expect(route(result, 'GET', '/b')?.finalPathResolved).toBe(false);
  });

  it('matches a use() pattern that contains a parameter', async () => {
    const root = await makeRepo({
      'src/index.ts':
        "import { Hono } from 'hono';\n" +
        'const app = new Hono();\n' +
        "app.use('/api/:tenant/*', tenantMw);\n" +
        "app.get('/api/acme/x', h);\n" +
        "app.get('/api/:t/y', h);\n" +
        "app.get('/other', h);\n" +
        'export default app;\n',
    });
    const result = await run(root);
    expect(route(result, 'GET', '/api/acme/x')?.middleware).toEqual(['tenantMw']);
    expect(route(result, 'GET', '/api/:t/y')?.middleware).toEqual(['tenantMw']);
    expect(route(result, 'GET', '/other')?.middleware).toEqual([]);
  });

  it('reads zod-openapi routes and factory-created apps', async () => {
    const root = await makeRepo({
      'src/index.ts':
        "import { OpenAPIHono, createRoute } from '@hono/zod-openapi';\n" +
        "import { createFactory } from 'hono/factory';\n" +
        'const o = new OpenAPIHono();\n' +
        "const listRoute = createRoute({ method: 'get', path: '/items/{id}' });\n" +
        'o.openapi(listRoute, h);\n' +
        "o.openapi(createRoute({ method: 'post', path: '/items' }), h);\n" +
        'o.openapi(buildRoute(), h);\n' +
        'const factory = createFactory();\n' +
        'const fa = factory.createApp();\n' +
        "fa.get('/factory', h);\n" +
        "o.route('/f', fa);\n" +
        'export default o;\n',
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['GET /f/factory', 'POST /items', 'GET /items/:id']);
    expect(kinds(result)).toContain('hono-openapi-route-unresolved');
  });

  it('ignores stub servers in e2e, fixture and mock directories', async () => {
    const stub = "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/stub', h);\nexport default app;\n";
    const root = await makeRepo({
      'src/index.ts': "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/real', h);\nexport default app;\n",
      'e2e/stub-server.ts': stub,
      '__fixtures__/srv.ts': stub,
      'cypress/support/server.ts': stub,
      'mocks/server.ts': stub,
    });
    expect(listing(await run(root))).toEqual(['GET /real']);
  });
});
