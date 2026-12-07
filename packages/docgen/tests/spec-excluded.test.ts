import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractNestEndpoints } from '../src/extract/endpoints/nest.js';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';
import { buildSnapshot } from '../src/drift/snapshot.js';
import type { Snapshot } from '../src/drift/snapshot.js';
import { diffSnapshots } from '../src/drift/diff.js';
import type { EndpointEntry, EndpointsResult } from '../src/types/entries.js';
import type { ExtractResult, ExtractorId } from '../src/types/core.js';

// immich serves PATCH aliases of its PUT endpoints marked @ApiExcludeEndpoint(),
// so they are absent from its generated OpenAPI document on purpose. They are
// real routes: docgen documents them and marks them hidden, instead of either
// dropping them or reporting them as missing from the spec.

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-spec-excluded-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

const byRoute = (entries: readonly EndpointEntry[]): Record<string, boolean> =>
  Object.fromEntries(entries.map((entry) => [`${entry.method} ${entry.path}`, entry.specExcluded === true]));

describe('routes hidden from the generated API spec', () => {
  it('marks NestJS @ApiExcludeEndpoint() and @ApiExcludeController() routes, and keeps @ApiExcludeEndpoint(false) visible', async () => {
    const root = await repository({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/api-key.controller.ts':
        "import { Controller, Put, Patch, Get } from '@nestjs/common';\n" +
        "import { ApiExcludeEndpoint } from '@nestjs/swagger';\n" +
        "@Controller('api-keys')\nexport class ApiKeyController {\n" +
        "  @Put(':id') update() {}\n" +
        "  @Patch(':id')\n  @ApiExcludeEndpoint()\n  updateV3() {}\n" +
        "  @Get(':id')\n  @ApiExcludeEndpoint(false)\n  get() {}\n}\n",
      'src/internal.controller.ts':
        "import { Controller, Get } from '@nestjs/common';\nimport { ApiExcludeController } from '@nestjs/swagger';\n" +
        "@ApiExcludeController()\n@Controller('internal')\nexport class InternalController {\n  @Get('health') health() {}\n}\n",
    });
    const result = await extractNestEndpoints({ root, exclude: [] });
    expect(byRoute(result.entries)).toEqual({
      'PUT /api-keys/:id': false,
      'PATCH /api-keys/:id': true,
      'GET /api-keys/:id': false,
      'GET /internal/health': true,
    });
  });

  it('marks FastAPI include_in_schema=False on decorators, api_route and call-style routes', async () => {
    const root = await repository({
      'app/main.py':
        'from fastapi import FastAPI\napp = FastAPI()\n' +
        '@app.get("/visible")\ndef visible(): pass\n' +
        '@app.get(\n    "/metrics",\n    include_in_schema=False,\n)\ndef metrics(): pass\n' +
        '@app.api_route("/legacy", methods=["GET", "POST"], include_in_schema=False)\ndef legacy(): pass\n' +
        'def robots(): pass\napp.get("/robots.txt", include_in_schema=False)(robots)\n' +
        '@app.get("/kept", include_in_schema=True)\ndef kept(): pass\n',
    });
    const result = await extractFastApiEndpoints({ root, exclude: [] });
    expect(byRoute(result.entries)).toEqual({
      'GET /visible': false,
      'GET /metrics': true,
      'GET /legacy': true,
      'POST /legacy': true,
      'GET /robots.txt': true,
      'GET /kept': false,
    });
  });

  it('records the mark in snapshot.json and reports a change to it as info, not breaking', () => {
    const entry = (specExcluded: boolean): EndpointEntry => ({
      id: 'endpoint:PATCH:/api-keys/:id',
      source: { file: 'src/api-key.controller.ts', line: 5 },
      extractionMethod: 'ast',
      certainty: 'high',
      method: 'PATCH',
      path: '/api-keys/:id',
      params: ['id'],
      middleware: [],
      ...(specExcluded ? { specExcluded: true } : {}),
    });
    const snapshot = (specExcluded: boolean): Snapshot => {
      const endpoints: EndpointsResult = {
        extractor: 'endpoints', applicable: true, detected: ['nestjs'], entries: [entry(specExcluded)], gaps: [], skips: [], durationMs: 0,
      };
      return buildSnapshot(new Map<ExtractorId, ExtractResult>([['endpoints', endpoints]]));
    };
    const hidden = snapshot(true);
    expect(Object.values(hidden.endpoints ?? {})[0]).toMatchObject({ specExcluded: true });
    expect(Object.values(snapshot(false).endpoints ?? {})[0]).not.toHaveProperty('specExcluded');

    const changes = diffSnapshots(snapshot(false), hidden).changes;
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ impact: 'info', field: 'specExcluded', before: 'false', after: 'true' });
  });
});
