import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractKoaEndpoints } from '../src/extract/endpoints/koa.js';
import type { KoaResult } from '../src/extract/endpoints/koa.js';
import type { EndpointEntry } from '../src/types/entries.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'koa-app');
const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-koa-'));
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

const run = (root = FIXTURE): Promise<KoaResult> => extractKoaEndpoints({ root, exclude: [] });
const route = (result: KoaResult, method: string, routePath: string): EndpointEntry | undefined =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);
const listing = (result: KoaResult): readonly string[] => result.entries.map((entry) => `${entry.method} ${entry.path}`);
const kinds = (result: KoaResult): readonly string[] => result.gaps.map((gap) => gap.kind);

describe('Koa application fixture', () => {
  it('lists every route with router, nesting and prefix() prefixes composed', async () => {
    const result = await run();

    expect(result.found).toBe(true);
    expect(listing(result)).toEqual([
      'GET /api/articles/:slug',
      'ALL /api/articles/:slug/ping',
      'GET /api/health',
      'GET /api/me',
      'GET /api/public',
      'GET /api/users',
      'POST /api/users',
      'DELETE /api/users/:id',
    ]);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('reads a named route by its path, not its name', async () => {
    expect(route(await run(), 'GET', '/api/health')).toBeDefined();
  });

  it('applies router.use(fn) only to routes declared after it', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/public')?.middleware).toEqual([]);
    expect(route(result, 'GET', '/api/me')?.middleware).toEqual(['auth']);
  });

  it('carries a parent router guard onto routes nested after it', async () => {
    const result = await run();
    expect(route(result, 'GET', '/api/users')?.middleware).toEqual(['auth']);
    expect(route(result, 'GET', '/api/articles/:slug')?.middleware).toEqual(['auth']);
  });

  it('lists route-level middleware in order and names the validated body', async () => {
    const created = route(await run(), 'POST', '/api/users');
    expect(created?.middleware).toEqual(['auth', 'validate()', 'requireAdmin']);
    expect(created?.requestShape).toEqual({ name: 'CreateUser', kind: 'validator-argument' });
  });

  it('does not list application-level middleware as a route guard', async () => {
    const result = await run();
    expect(result.entries.some((entry) => entry.middleware.includes('bodyParser()'))).toBe(false);
  });

  it('ignores Map.get, test files and commented-out routes', async () => {
    expect(listing(await run()).join(' ')).not.toMatch(/not-a-route|test-only|commented/);
  });

  it('reports a computed route path', async () => {
    expect(kinds(await run())).toEqual(['koa-route-path-unresolved']);
  });

  it('marks every resolved route as resolved', async () => {
    expect((await run()).entries.every((entry) => entry.finalPathResolved === undefined)).toBe(true);
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
  });
});

describe('Koa source shapes', () => {
  it('reads ES module routers, path-scoped use and array paths', async () => {
    const root = await makeRepo({
      'src/index.ts':
        "import Koa from 'koa';\nimport Router from '@koa/router';\nimport { reports } from './reports';\n" +
        'const app = new Koa();\nconst router = new Router();\n' +
        "router.use('/admin', requireAdmin);\n" +
        "router.get(['/admin/stats', '/stats'], stats);\n" +
        "router.use('/reports', reports.routes());\n" +
        'app.use(router.routes());\n',
      'src/reports.ts':
        "import Router from '@koa/router';\nexport const reports = new Router();\nreports.get('/daily', daily);\n",
    });
    const result = await run(root);

    expect(listing(result)).toEqual(['GET /admin/stats', 'GET /reports/daily', 'GET /stats']);
    expect(route(result, 'GET', '/admin/stats')?.middleware).toEqual(['requireAdmin']);
    expect(route(result, 'GET', '/stats')?.middleware).toEqual([]);
  });

  it('follows a router attached inside a function the application is passed to', async () => {
    const root = await makeRepo({
      'src/app.js': "const Koa = require('koa');\nconst app = new Koa();\nrequire('./routes')(app);\n",
      'src/routes.js':
        "const Router = require('koa-router');\nconst router = new Router({ prefix: '/v2' });\n" +
        "router.put('/items/:id', update);\nmodule.exports = (app) => {\n  app.use(router.routes());\n};\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['PUT /v2/items/:id']);
    expect(result.entries[0]?.finalPathResolved).toBeUndefined();
  });

  it('marks nested routes unresolved when the nesting prefix is computed', async () => {
    const root = await makeRepo({
      'src/app.js':
        "const Router = require('@koa/router');\nconst parent = new Router();\nconst child = new Router();\n" +
        "child.get('/x', handler);\nconst base = '/' + process.env.API_VERSION;\nparent.use(base, child.routes());\n",
    });
    const result = await run(root);
    expect(route(result, 'GET', '/x')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toContain('koa-mount-prefix-unresolved');
  });

  it('reports a router it cannot follow and stops trusting unmounted routers as roots', async () => {
    const root = await makeRepo({
      'src/app.js':
        "const Koa = require('koa');\nconst Router = require('@koa/router');\nconst app = new Koa();\n" +
        "const loose = new Router();\nloose.get('/loose', handler);\napp.use(buildRouter().routes());\n",
    });
    const result = await run(root);
    expect(kinds(result)).toContain('koa-mount-unresolved');
    expect(route(result, 'GET', '/loose')?.finalPathResolved).toBe(false);
  });

  it('publishes nothing for a parameter that is never shown to be a router', async () => {
    const root = await makeRepo({
      'src/app.js':
        "const Koa = require('koa');\nconst Router = require('@koa/router');\nconst app = new Koa();\n" +
        "const router = new Router();\nrouter.get('/real', h);\napp.use(router.routes());\n",
      'src/sdk.js': "module.exports = (client) => {\n  client.get('/v1/invoices', onDone);\n  client.get(key, fallback);\n};\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['GET /real']);
    expect(result.gaps).toEqual([]);
  });

  it('finds nothing in a repository that does not use Koa', async () => {
    const root = await makeRepo({ 'src/app.js': "const app = require('express')();\napp.get('/x', handler);\n" });
    expect(await run(root)).toEqual({ found: false, entries: [], gaps: [] });
  });
});

describe('Koa review regressions', () => {
  const HEAD = "const Koa = require('koa');\nconst Router = require('@koa/router');\nconst mount = require('koa-mount');\n";

  it('composes a koa-mount prefix with the router prefix', async () => {
    const root = await makeRepo({
      'src/app.js':
        HEAD +
        'const app = new Koa();\nconst api = new Router();\n' +
        "api.prefix('/pfx');\napi.get('/one', handler);\n" +
        "app.use(mount('/v2', api.routes()));\n",
    });
    const result = await run(root);
    expect(listing(result)).toEqual(['GET /v2/pfx/one']);
    expect(route(result, 'GET', '/v2/pfx/one')?.finalPathResolved).toBeUndefined();
  });

  it('marks routes unresolved when a koa-mount prefix is computed', async () => {
    const root = await makeRepo({
      'src/app.js':
        HEAD + "const app = new Koa();\nconst api = new Router();\napi.get('/one', handler);\napp.use(mount(PREFIX, api.routes()));\n",
    });
    const result = await run(root);
    expect(route(result, 'GET', '/one')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toContain('koa-mount-prefix-unresolved');
  });

  it('does not report a router nothing mounts as a resolved root', async () => {
    const root = await makeRepo({
      'src/app.js':
        HEAD +
        'const app = new Koa();\nconst api = new Router();\n' +
        "const unmounted = new Router({ prefix: '/ghost' });\n" +
        "api.get('/real', handler);\nunmounted.get('/x', handler);\napp.use(api.routes());\n",
    });
    const result = await run(root);
    expect(route(result, 'GET', '/real')?.finalPathResolved).toBeUndefined();
    expect(route(result, 'GET', '/ghost/x')?.finalPathResolved).toBe(false);
    expect(kinds(result)).toContain('koa-router-not-mounted');
  });

  it('scopes router.use([...paths], fn) to those paths', async () => {
    const root = await makeRepo({
      'src/app.js':
        HEAD +
        'const app = new Koa();\nconst api = new Router();\n' +
        "api.use(['/m1', '/m2'], multi);\n" +
        "api.get('/m1/a', handler);\napi.get('/m2', handler);\napi.get('/users', handler);\n" +
        'app.use(api.routes());\n',
    });
    const result = await run(root);
    expect(route(result, 'GET', '/m1/a')?.middleware).toEqual(['multi']);
    expect(route(result, 'GET', '/m2')?.middleware).toEqual(['multi']);
    expect(route(result, 'GET', '/users')?.middleware).toEqual([]);
  });
});
