import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';
import { evaluatePythonString } from '../src/extract/endpoints/python.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastapi-forms-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return extractFastApiEndpoints({ root, exclude: [] });
}

describe('FastAPI route forms that are not a single verb decorator', () => {
  // Found by probing the reader with valid FastAPI code: `api_route` and
  // `add_api_route` registrations were dropped with no endpoint and no gap.
  it('reads api_route with methods, api_route without (GET), and add_api_route', async () => {
    const result = await extract({
      'app/main.py':
        'from fastapi import FastAPI, APIRouter, Depends\napp = FastAPI()\nrouter = APIRouter(prefix="/items")\n' +
        '@router.api_route("/multi", methods=["GET", "post"])\ndef multi(): pass\n' +
        '@router.api_route(path="/default")\ndef default(): pass\n' +
        'def replace(): pass\n' +
        'router.add_api_route("/added", replace, methods=["PUT"], dependencies=[Depends(get_current_user)])\n' +
        'router.add_api_route(path="/kw", endpoint=handlers.listing)\n' +
        'app.include_router(router, prefix="/api")\n',
    });
    const rows = result.entries.map((entry) => `${entry.method} ${entry.path} [${entry.middleware.join(',')}]`).sort();
    expect(rows).toEqual([
      'GET /api/items/default []',
      'GET /api/items/kw []',
      'GET /api/items/multi []',
      'POST /api/items/multi []',
      'PUT /api/items/added [get_current_user]',
    ]);
    // Every route is read; what is left open is `get_current_user`, which the fixture never defines.
    expect(result.gaps).toEqual([expect.objectContaining({ kind: 'fastapi-dependency-unresolved', affects: ['PUT /api/items/added'] })]);
  });

  it('reports methods it cannot evaluate instead of guessing them', async () => {
    const result = await extract({
      'app/main.py':
        'from fastapi import FastAPI, APIRouter\nfrom app.config import ALLOWED\napp = FastAPI()\nrouter = APIRouter()\n' +
        '@router.api_route("/x", methods=ALLOWED)\ndef x(): pass\n' +
        'router.add_api_route("/y", handler, methods=[verb for verb in VERBS])\n' +
        'app.include_router(router)\n',
    });
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => `${gap.kind} ${gap.source?.line}`)).toEqual([
      'route-methods-unresolved 5',
      'route-methods-unresolved 7',
    ]);
  });

  it('evaluates adjacent string literals, which Python joins at compile time', async () => {
    expect(evaluatePythonString('"/a" "/b"', new Map())).toBe('/a/b');
    expect(evaluatePythonString("'/a'  \"/b\" + SUFFIX", new Map([['SUFFIX', '/c']]))).toBe('/a/b/c');
    expect(evaluatePythonString('"/a" SUFFIX', new Map([['SUFFIX', '/c']]))).toBeUndefined();
    const result = await extract({
      'app/main.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/v1" "/health")\ndef health(): pass\n',
    });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['GET /v1/health']);
    expect(result.gaps).toEqual([]);
  });
});
