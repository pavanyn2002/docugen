import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { endpointsExtractor } from '../src/extract/endpoints/index.js';
import { loadConfig } from '../src/config/load.js';
import type { EndpointsResult } from '../src/types/entries.js';
import { createLogger } from '../src/util/logger.js';

/**
 * Mapping gateway routes to code: explicit config, upstream names, build
 * directories, the single-application fallback, and the gaps when none
 * applies. Each case runs the whole endpoints extractor on a small repository.
 */

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function runOn(files: Record<string, string>): Promise<EndpointsResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-gateway-map-'));
  created.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  const config = await loadConfig({ root });
  return (await endpointsExtractor.run({ root: config.root, config, logger: silent })) as EndpointsResult;
}

function expressService(dir: string, routes: readonly string[]): Record<string, string> {
  const prefix = dir === '' ? '' : `${dir}/`;
  return {
    [`${prefix}package.json`]: JSON.stringify({ name: dir || 'app', dependencies: { express: '^4.19.0' } }),
    [`${prefix}src/server.js`]: [
      "const express = require('express');",
      'const app = express();',
      ...routes.map((route) => {
        const [method, routePath] = route.split(' ') as [string, string];
        return `app.${method.toLowerCase()}('${routePath}', handler);`;
      }),
      'function handler(req, res) {}',
      'app.listen(3000);',
      '',
    ].join('\n'),
  };
}

const guardsOf = (result: EndpointsResult, method: string, routePath: string, workspace?: string): readonly string[] =>
  result.entries
    .find((entry) => entry.method === method && entry.path === routePath && (workspace === undefined || entry.workspace === workspace))
    ?.middleware.filter((name) => name.includes('(gateway:')) ?? ['<missing endpoint>'];

const MONOREPO = {
  'package.json': JSON.stringify({ name: 'shop', private: true, workspaces: ['services/*'] }),
  ...expressService('services/users', ['GET /users', 'GET /users/:id']),
  ...expressService('services/orders', ['GET /orders', 'POST /orders']),
};

describe('mapping gateway routes to applications', () => {
  it('maps by Kubernetes Service name to the workspace of the same name, per Ingress path', async () => {
    const result = await runOn({
      ...MONOREPO,
      'k8s/ingress.yaml': `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
  annotations:
    nginx.ingress.kubernetes.io/auth-url: http://sso/verify
spec:
  rules:
    - http:
        paths:
          - { path: /users, pathType: Prefix, backend: { service: { name: users, port: { number: 80 } } } }
          - { path: /orders, pathType: Prefix, backend: { service: { name: orders, port: { number: 80 } } } }
`,
    });
    expect(guardsOf(result, 'GET', '/users/:id', 'services/users')).toEqual(['auth-url http://sso/verify (gateway: ingress-nginx)']);
    expect(guardsOf(result, 'POST', '/orders', 'services/orders')).toEqual(['auth-url http://sso/verify (gateway: ingress-nginx)']);
    expect(result.gaps.filter((gap) => gap.kind.startsWith('gateway-'))).toEqual([]);
  });

  it('applies a rewrite-target capture group: /api/users(/|$)(.*) → /$2 reaches the service root paths', async () => {
    const result = await runOn({
      ...expressService('', ['GET /', 'GET /profile', 'GET /other']),
      'k8s/ingress.yaml': `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: app
  annotations:
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/auth-type: basic
spec:
  rules:
    - http:
        paths:
          - { path: /app(/|$)(.*), pathType: ImplementationSpecific, backend: { service: { name: whatever, port: { number: 80 } } } }
`,
    });
    // One application in the repository: the route maps to it.
    expect(guardsOf(result, 'GET', '/profile')).toEqual(['basic-auth (gateway: ingress-nginx)']);
    expect(guardsOf(result, 'GET', '/')).toEqual(['basic-auth (gateway: ingress-nginx)']);
  });

  it('strips a configured prefix and maps an upstream by docgen.config.json', async () => {
    const result = await runOn({
      ...MONOREPO,
      'docgen.config.json': JSON.stringify({
        gateways: { services: [{ upstream: 'legacy-users-svc', application: 'services/users', stripPrefix: '/u' }] },
      }),
      'kong.yml': `_format_version: "3.0"
services:
  - name: users
    url: http://legacy-users-svc:8080
    routes:
      - name: users
        paths: [/u/users]
        strip_path: false
        plugins: [{ name: key-auth }]
`,
    });
    expect(guardsOf(result, 'GET', '/users/:id', 'services/users')).toEqual(['key-auth (gateway: kong)']);
    expect(guardsOf(result, 'GET', '/orders', 'services/orders')).toEqual([]);
  });

  it('matches regex locations with nginx semantics, and reports a location that covers only some ids', async () => {
    const result = await runOn({
      ...expressService('', ['GET /reports/:id', 'GET /reports/:id/pdf', 'GET /files/:name']),
      'nginx.conf': `server {
  location / { proxy_pass http://app:3000; }
  location ~ ^/reports/[^/]+/pdf$ { auth_basic "PDF"; proxy_pass http://app:3000; }
  location ~ ^/files/[0-9]+$ { deny all; proxy_pass http://app:3000; }
}`,
    });
    expect(guardsOf(result, 'GET', '/reports/:id/pdf')).toEqual(['auth_basic (gateway: nginx)']);
    expect(guardsOf(result, 'GET', '/reports/:id')).toEqual([]);
    expect(guardsOf(result, 'GET', '/files/:name')).toEqual([]);
    expect(result.gaps).toContainEqual(expect.objectContaining({
      kind: 'gateway-guards-differ',
      message: expect.stringContaining('GET /files/:name'),
    }));
  });

  it('maps a Compose service to the workspace it is built from, even under a different name', async () => {
    const result = await runOn({
      ...MONOREPO,
      'docker-compose.yml': `services:
  edge-users:
    build: ./services/users
    labels:
      - traefik.http.routers.u.rule=PathPrefix(\`/users\`)
      - traefik.http.routers.u.middlewares=sso
      - traefik.http.middlewares.sso.forwardauth.address=http://sso
`,
    });
    expect(guardsOf(result, 'GET', '/users', 'services/users')).toEqual(['forwardAuth (gateway: traefik)']);
    expect(guardsOf(result, 'GET', '/orders', 'services/orders')).toEqual([]);
  });

  it('never guesses: a guarded route whose upstream matches nothing is a gap', async () => {
    const result = await runOn({
      ...MONOREPO,
      'kong.yml': `_format_version: "3.0"
services:
  - name: payments
    url: http://payments:80
    routes: [{ name: pay, paths: [/pay], plugins: [{ name: jwt }] }]
`,
    });
    expect(result.entries.every((entry) => !entry.middleware.some((name) => name.includes('(gateway:')))).toBe(true);
    expect(result.gaps).toContainEqual(expect.objectContaining({
      kind: 'gateway-route-unmapped',
      message: expect.stringContaining('`payments`'),
      source: { file: 'kong.yml', line: 5 },
    }));
  });

  it('reports a mapped guarded route that reaches no endpoint', async () => {
    const result = await runOn({
      ...expressService('', ['GET /users']),
      'kong.yml': `_format_version: "3.0"
services:
  - name: app
    url: http://app:3000
    routes:
      - { name: users, paths: [/users], strip_path: false }
      - { name: gone, paths: [/legacy], strip_path: false, plugins: [{ name: jwt }] }
`,
    });
    expect(result.gaps).toContainEqual(expect.objectContaining({ kind: 'gateway-route-unmatched', message: expect.stringContaining('Kong route gone') }));
  });

  it('applies guards declared by hand in docgen.config.json, by path glob and method', async () => {
    const result = await runOn({
      ...MONOREPO,
      'docgen.config.json': JSON.stringify({
        gateways: {
          guards: [
            { name: 'corp-sso', paths: ['/users/**'], application: 'services/users' },
            { name: 'waf-write-block', paths: ['/**'], methods: ['POST'] },
          ],
        },
      }, null, 2),
    });
    expect(guardsOf(result, 'GET', '/users/:id', 'services/users')).toEqual(['corp-sso (gateway: config)']);
    // A trailing `/**` also covers the directory itself, as in every glob docgen reads.
    expect(guardsOf(result, 'GET', '/users', 'services/users')).toEqual(['corp-sso (gateway: config)']);
    expect(guardsOf(result, 'POST', '/orders', 'services/orders')).toEqual(['waf-write-block (gateway: config)']);
    expect(guardsOf(result, 'GET', '/orders', 'services/orders')).toEqual([]);
    expect(result.gateways).toContainEqual(expect.objectContaining({ file: 'docgen.config.json', kind: 'config', endpoints: 3 }));
  });

  it('evaluates Istio policies against the workload selected by label', async () => {
    const result = await runOn({
      ...MONOREPO,
      'istio/authz.yaml': `apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata: { name: orders-jwt, namespace: shop }
spec:
  selector: { matchLabels: { app: orders } }
  rules:
    - from: [{ source: { requestPrincipals: ["*"] } }]
      to: [{ operation: { methods: [POST] } }]
    - to: [{ operation: { methods: [GET] } }]
`,
    });
    expect(guardsOf(result, 'POST', '/orders', 'services/orders')).toEqual(['jwt required (AuthorizationPolicy orders-jwt) (gateway: istio)']);
    expect(guardsOf(result, 'GET', '/orders', 'services/orders')).toEqual(['public (gateway: istio)']);
    expect(guardsOf(result, 'GET', '/users', 'services/users')).toEqual([]);
  });

  it('runs AWS API Gateway in front of an Express app wrapped for Lambda, by CodeUri', async () => {
    const result = await runOn({
      ...MONOREPO,
      'services/orders/template.yaml': `Transform: AWS::Serverless-2016-10-31
Resources:
  OrdersFn:
    Type: AWS::Serverless::Function
    Properties:
      CodeUri: src/
      Handler: lambda.handler
      Events:
        Proxy:
          Type: Api
          Properties:
            Path: /{proxy+}
            Method: ANY
            Auth:
              Authorizer: AWS_IAM
`,
    });
    expect(guardsOf(result, 'POST', '/orders', 'services/orders')).toEqual(['iam (gateway: aws-apigateway)']);
    expect(guardsOf(result, 'GET', '/users', 'services/users')).toEqual([]);
  });
});
