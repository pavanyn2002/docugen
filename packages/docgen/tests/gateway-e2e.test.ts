import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/load.js';
import { runExtraction } from '../src/pipeline.js';
import type { RunResult } from '../src/pipeline.js';
import { renderAll } from '../src/render/index.js';
import { buildSnapshot } from '../src/drift/snapshot.js';
import { diffSnapshots } from '../src/drift/diff.js';
import type { EndpointsResult } from '../src/types/entries.js';
import { createLogger } from '../src/util/logger.js';

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-gateway-'));
  created.push(dir);
  await writeFiles(dir, files);
  return dir;
}

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
}

async function run(root: string): Promise<RunResult> {
  const config = await loadConfig({ root });
  return runExtraction({ config, logger: silent, only: ['endpoints'] });
}

function endpoints(result: RunResult): EndpointsResult {
  return result.results.get('endpoints') as EndpointsResult;
}

function middlewareOf(result: RunResult, method: string, routePath: string): readonly string[] {
  return endpoints(result).entries.find((entry) => entry.method === method && entry.path === routePath)?.middleware ?? ['<missing endpoint>'];
}

const EXPRESS_APP = {
  'package.json': JSON.stringify({ name: 'shop', dependencies: { express: '^4.19.0' } }),
  'src/app.js': [
    "const express = require('express');",
    'const app = express();',
    "app.get('/users', listUsers);",
    "app.get('/users/:id', getUser);",
    "app.post('/users', createUser);",
    "app.get('/health', health);",
    'app.listen(3000);',
    'function listUsers(req, res) {}',
    'function getUser(req, res) {}',
    'function createUser(req, res) {}',
    'function health(req, res) {}',
    '',
  ].join('\n'),
};

const KONG = `_format_version: "3.0"
plugins:
  - name: cors
services:
  - name: shop
    url: http://shop:3000
    routes:
      - name: api
        paths: [/api]
        plugins:
          - name: jwt
      - name: health
        paths: [/health]
        strip_path: false
`;

const NGINX = `events {}
http {
  upstream shop { server shop:3000; }
  server {
    listen 80;
    auth_request /_auth;
    location = /_auth {
      internal;
      proxy_pass http://auth:9000/verify;
    }
    location /api/ {
      proxy_pass http://shop/;
    }
    location /api/health {
      auth_request off;
      proxy_pass http://shop/health;
    }
  }
}
`;

describe('gateway guards end to end', () => {
  it('prepends Kong route plugins to the endpoints a route reaches after strip_path', async () => {
    const root = await makeRepo({ ...EXPRESS_APP, 'deploy/kong.yml': KONG });
    const result = await run(root);
    expect(middlewareOf(result, 'GET', '/users')).toEqual(['jwt (gateway: kong)']);
    expect(middlewareOf(result, 'GET', '/users/:id')).toEqual(['jwt (gateway: kong)']);
    expect(middlewareOf(result, 'POST', '/users')).toEqual(['jwt (gateway: kong)']);
    // `/health` is reached openly as `/health` (strip_path: false) and with a JWT as `/api/health`:
    // only what both routes share is shown, and the difference is a gap.
    expect(middlewareOf(result, 'GET', '/health')).toEqual([]);
    expect(endpoints(result).gaps).toContainEqual(expect.objectContaining({
      kind: 'gateway-guards-differ',
      message: expect.stringContaining('GET /health: jwt / (no guard)'),
    }));
    expect(endpoints(result).detected).toContain('gateway:kong');
    expect(endpoints(result).gateways).toEqual([
      { file: 'deploy/kong.yml', kind: 'kong', routes: 2, guards: ['jwt (gateway: kong)'], endpoints: 3 },
    ]);
  });

  it('reads nginx inheritance, prefix rewrites and auth_request off into api.md and the snapshot', async () => {
    const root = await makeRepo({ ...EXPRESS_APP, 'nginx/nginx.conf': NGINX });
    const result = await run(root);
    expect(middlewareOf(result, 'GET', '/users/:id')).toEqual(['auth_request /_auth (gateway: nginx)']);
    // `/api/health` → `/health` through the more specific location that switched auth off.
    expect(middlewareOf(result, 'GET', '/health')).toEqual(['public (gateway: nginx)']);

    const files = renderAll(result);
    const api = files.find((file) => file.path.endsWith('api.md'))?.contents ?? '';
    expect(api).toContain('## Gateway and proxy policies');
    expect(api).toContain('`auth_request /_auth (gateway: nginx)`');
    const snapshot = buildSnapshot(result.results);
    expect(snapshot.endpoints?.['GET /users/:id']?.guards).toEqual(['auth_request /_auth (gateway: nginx)']);
  });

  it('reports a removed gateway guard as a security change in docgen diff, with no change to diff itself', async () => {
    const root = await makeRepo({ ...EXPRESS_APP, 'nginx/nginx.conf': NGINX });
    const before = buildSnapshot((await run(root)).results);
    await writeFiles(root, { 'nginx/nginx.conf': NGINX.replace('    auth_request /_auth;\n', '') });
    const after = buildSnapshot((await run(root)).results);
    const changes = diffSnapshots(before, after).changes.filter((change) => change.subject === 'GET /users/:id');
    expect(changes).toEqual([
      expect.objectContaining({ category: 'endpoint', impact: 'security', field: 'guards' }),
    ]);
    expect(changes[0]?.message).toContain('auth_request /_auth (gateway: nginx)');
  });

  it('is deterministic: two runs give identical entries, gaps and api.md', async () => {
    const root = await makeRepo({ ...EXPRESS_APP, 'deploy/kong.yml': KONG, 'nginx/nginx.conf': NGINX });
    const first = await run(root);
    const second = await run(root);
    expect(JSON.stringify(endpoints(second).entries)).toBe(JSON.stringify(endpoints(first).entries));
    expect(JSON.stringify(endpoints(second).gaps)).toBe(JSON.stringify(endpoints(first).gaps));
    const page = (value: RunResult): string => renderAll(value).find((file) => file.path.endsWith('api.md'))?.contents ?? '';
    expect(page(second)).toBe(page(first));
    // Layered gateways: both apply, in the fixed outermost-first order.
    expect(middlewareOf(first, 'GET', '/users')).toEqual(['jwt (gateway: kong)', 'auth_request /_auth (gateway: nginx)']);
  });
});
