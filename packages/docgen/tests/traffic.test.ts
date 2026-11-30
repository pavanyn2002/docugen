import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runTrafficCommand } from '../src/commands/traffic.js';
import { compareTraffic, normaliseObservedPath, parseTraffic } from '../src/drift/traffic.js';
import type { EndpointEntry } from '../src/types/entries.js';
import { DocgenError } from '../src/util/errors.js';
import { createLogger } from '../src/util/logger.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const endpoint = (method: EndpointEntry['method'], routePath: string, line = 1): EndpointEntry => ({
  id: `endpoint:${method}:${routePath}`, source: { file: 'src/app.js', line }, extractionMethod: 'ast', certainty: 'high',
  method, path: routePath, params: [], middleware: [],
});

describe('reading traffic', () => {
  it('reads combined access logs, HAR exports and plain lines, and skips the rest', () => {
    const log =
      '10.0.0.1 - - [30/Nov/2026:10:00:00 +0000] "GET /orders/12?token=abc HTTP/1.1" 200 512 "-" "curl"\n' +
      '10.0.0.2 - - [30/Nov/2026:10:00:01 +0000] "POST /orders HTTP/1.1" 201 64 "-" "app"\n' +
      'garbage line\n' +
      'DELETE https://shop.example/admin/users/5\n';
    expect(parseTraffic(log)).toEqual({
      requests: [
        { method: 'GET', path: '/orders/12?token=abc' },
        { method: 'POST', path: '/orders' },
        { method: 'DELETE', path: '/admin/users/5' },
      ],
      skippedLines: 1,
    });
    const har = JSON.stringify({ log: { entries: [{ request: { method: 'get', url: 'https://x.test/api/me?x=1' } }] } });
    expect(parseTraffic(har).requests).toEqual([{ method: 'GET', path: '/api/me' }]);
  });

  it('never prints a query string, identifier, email address or token from a log', () => {
    expect(normaliseObservedPath('/users/42/reset?token=secret')).toBe('/users/{id}/reset');
    expect(normaliseObservedPath('/u/jane.doe%40example.com/files/123e4567-e89b-12d3-a456-426614174000')).toBe('/u/{email}/files/{uuid}');
    expect(normaliseObservedPath('/share/aB3dE5fG7hJ9kL1mN3pQ5rS7tU9')).toBe('/share/{token}');
  });
});

describe('comparing traffic with the code', () => {
  const code = [
    endpoint('GET', '/orders/:id', 3),
    endpoint('POST', '/orders', 4),
    endpoint('GET', '/files/*', 5),
    endpoint('GET', '/never', 6),
    endpoint('QUERY', 'users', 7),
  ];

  it('separates routes the code declares, routes it does not, and routes nobody called', () => {
    const traffic = parseTraffic('GET /orders/12\nGET /orders/13?x=1\nPOST /orders/\nHEAD /orders/9\nGET /files/a/b/c\nGET /internal/debug\nGET /internal/debug\nPUT /orders/1\n');
    const result = compareTraffic(code, traffic);
    expect(result.unknown).toEqual([
      { method: 'GET', path: '/internal/debug', count: 2 },
      { method: 'PUT', path: '/orders/{id}', count: 1 },
    ]);
    expect(result.unexercised.map((route) => `${route.method} ${route.path}`)).toEqual(['GET /never']);
    // GraphQL and tRPC operations are not HTTP paths and are not compared.
    expect(result.declared).toBe(4);
    expect(result.matched).toBe(3);
  });

  it('accounts for a prefix that a gateway adds', () => {
    const result = compareTraffic(code, parseTraffic('GET /api/orders/1\n'), { basePath: '/api' });
    expect(result.unknown).toEqual([]);
    expect(result.matched).toBe(1);
  });
});

describe('docgen traffic', () => {
  it('fails with --fail-on-unknown when traffic reaches a route the code does not declare', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-traffic-'));
    roots.push(root);
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), '{"dependencies":{"express":"^4"}}');
    await fs.writeFile(path.join(root, 'src/app.js'), "const express = require('express');\nconst app = express();\napp.get('/health', h);\napp.listen(3000);\n");
    await fs.writeFile(path.join(root, 'access.log'), '"GET /health HTTP/1.1"\n"GET /legacy/export?user=jane@example.com HTTP/1.1"\n');

    const chunks: string[] = [];
    const logger = createLogger({ level: 'error', stdout: { write: (chunk: string) => { chunks.push(chunk); return true; } } as unknown as NodeJS.WritableStream });
    const failure = await runTrafficCommand({ cwd: root, file: 'access.log', failOnUnknown: true, json: true, logger }).catch((error: unknown) => error);
    expect((failure as DocgenError).code).toBe('traffic-unknown-routes');
    const report = JSON.parse(chunks.join(''));
    expect(report.ok).toBe(false);
    expect(report.unknown).toEqual([{ method: 'GET', path: '/legacy/export', count: 1 }]);
    expect(JSON.stringify(report)).not.toContain('jane');

    await expect(runTrafficCommand({ cwd: root, file: 'access.log', json: true, logger: createLogger({ level: 'error', stdout: { write: () => true } as unknown as NodeJS.WritableStream }) })).resolves.toBeUndefined();
    const empty = await runTrafficCommand({ cwd: root, file: 'package.json', logger: createLogger({ level: 'error' }) }).catch((error: unknown) => error);
    expect((empty as DocgenError).code).toBe('traffic-empty');
  });
});
