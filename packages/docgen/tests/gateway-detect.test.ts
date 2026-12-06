import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { detectStack } from '../src/detect/stack.js';
import { detectGateways } from '../src/extract/gateway/discover.js';
import { runExtraction } from '../src/pipeline.js';
import { renderAll } from '../src/render/index.js';
import { createLogger } from '../src/util/logger.js';

/** Gateway and proxy kinds in the stack report and in tech-stack.md. */

const created: string[] = [];
afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-gateway-detect-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const FILES = {
  'package.json': JSON.stringify({ name: 'app', dependencies: { express: '^4.19.0' } }),
  'src/server.js': "const app = require('express')();\napp.get('/users', (req, res) => {});\n",
  'deploy/kong.yml': '_format_version: "3.0"\nservices:\n  - name: app\n    url: http://app:3000\n',
  'deploy/nginx.conf': 'server {\n  location / { proxy_pass http://app:3000; }\n}\n',
  'k8s/ingress.yaml': 'apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata: { name: app }\nspec: {}\n',
  // Not gateway configuration: no marker.
  'config/settings.yml': 'server:\n  port: 3000\n',
  // Translation catalogues are never read, whatever they contain.
  'config/locales/en.yml': 'en:\n  help: "kind: Ingress, with an http_filters list"\n',
};

describe('gateway detection', () => {
  it('names each gateway kind once, with the first file that shows it', async () => {
    const root = await makeRepo(FILES);
    expect(await detectGateways(root, [])).toEqual([
      { kind: 'kong', name: 'Kong', file: 'deploy/kong.yml' },
      { kind: 'kubernetes-ingress', name: 'Kubernetes Ingress', file: 'k8s/ingress.yaml' },
      { kind: 'nginx', name: 'nginx', file: 'deploy/nginx.conf' },
    ]);
  });

  it('lists gateways in the stack report as covered by the endpoints extractor', async () => {
    const root = await makeRepo(FILES);
    const stack = await detectStack({ root, exclude: [] });
    const gateways = stack.technologies.filter((tech) => tech.category === 'gateway');
    expect(gateways.map((tech) => [tech.id, tech.covers])).toEqual([
      ['gateway-kong', ['endpoints']],
      ['gateway-kubernetes-ingress', ['endpoints']],
      ['gateway-nginx', ['endpoints']],
    ]);
    expect(stack.unsupported.filter((tech) => tech.category === 'gateway')).toEqual([]);
  });

  it('shows gateways under deployment configuration in tech-stack.md, not as frameworks', async () => {
    const root = await makeRepo(FILES);
    const config = await loadConfig({ root });
    const run = await runExtraction({ config, logger: silent });
    const page = renderAll(run).find((file) => file.path.endsWith('/tech-stack.md'))?.contents ?? '';
    const deployment = page.slice(page.indexOf('### Deployment and platform configuration'));
    expect(deployment).toContain('| API gateway or proxy | Kong |');
    expect(deployment).toContain('| API gateway or proxy | nginx |');
    const beforeDeployment = page.slice(0, page.indexOf('### Deployment and platform configuration'));
    expect(beforeDeployment).not.toContain('Kong');
  });
});
