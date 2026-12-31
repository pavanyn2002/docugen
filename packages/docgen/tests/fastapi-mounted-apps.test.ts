import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function extract(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastapi-mount-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  const result = await extractFastApiEndpoints({ root, exclude: [] });
  return { routes: result.entries.map((entry) => `${entry.method} ${entry.path}`).sort(), entries: result.entries, gaps: result.gaps };
}
const router = (prefix: string): string => `from fastapi import APIRouter\nrouter: APIRouter = APIRouter(prefix="${prefix}")\n@router.get("/list")\ndef list_all(): ...\n`;

describe('routers included in a loop', () => {
  const PACKAGE = { 'src/shop/__init__.py': '', 'src/shop/api/__init__.py': 'from . import orders, users\n', 'src/shop/api/orders.py': router('/orders'), 'src/shop/api/users.py': router('/users') };

  it('includes each element of a module-level tuple, named through its package', async () => {
    const { routes, gaps } = await extract({ ...PACKAGE,
      'src/shop/server.py': 'from fastapi import FastAPI\nimport shop.api as api\nROUTERS = (\n    api.orders.router,\n    api.users.router,\n)\napp = FastAPI()\nfor router in ROUTERS:\n    app.include_router(router, prefix="/v1")\n' });
    expect(routes).toEqual(['GET /v1/orders/list', 'GET /v1/users/list']);
    expect(gaps).toEqual([]);
  });

  it('reads a list written in the loop, inside a function', async () => {
    const { routes } = await extract({ ...PACKAGE,
      'src/shop/server.py': 'from fastapi import FastAPI\nfrom shop.api import orders, users\ndef create():\n    app = FastAPI()\n    for item in [orders.router, users.router]:\n        app.include_router(item, prefix="/v1")\n    return app\n' });
    expect(routes).toEqual(['GET /v1/orders/list', 'GET /v1/users/list']);
  });

  it('reports a list that is changed after it is written', async () => {
    const { gaps } = await extract({ ...PACKAGE,
      'src/shop/server.py': 'from fastapi import FastAPI\nfrom shop.api import orders\nROUTERS = [orders.router]\nROUTERS.append(extra())\napp = FastAPI()\nfor item in ROUTERS:\n    app.include_router(item, prefix="/v1")\n' });
    expect(gaps.map((gap) => gap.kind)).toEqual(['include-router-unresolved']);
  });
});

describe('applications mounted on another', () => {
  it('serves its routes under the mount, once, and without the outer dependencies', async () => {
    const { routes, entries } = await extract({ 'main.py': 'from fastapi import Depends, FastAPI, HTTPException\nfrom fastapi.staticfiles import StaticFiles\ndef deny():\n    raise HTTPException(status_code=401)\napi = FastAPI()\n@api.get("/items")\ndef items(): ...\napp = FastAPI(dependencies=[Depends(deny)])\n@app.get("/ready")\ndef ready(): ...\napp.mount("/api", app=api, name="api")\napp.mount("/static", StaticFiles(directory="x"))\n' });
    expect(routes).toEqual(['GET /api/items', 'GET /ready']);
    expect(entries.map((entry) => [entry.path, entry.middleware])).toEqual([['/api/items', []], ['/ready', ['deny']]]);
  });

  it('follows an application returned by a factory in the same file', async () => {
    const { routes } = await extract({ 'main.py': 'from fastapi import FastAPI\ndef create_inner(title: str) -> FastAPI:\n    inner = FastAPI(title=title)\n    @inner.get("/items")\n    def items(): ...\n    return inner\ndef create():\n    app = FastAPI()\n    api = create_inner("x")\n    app.mount("/api", api)\n    return app\n' });
    expect(routes).toEqual(['GET /api/items']);
  });

  it('lists known mounts and reports a computed one', async () => {
    const source = (mounts: string): string => `from fastapi import FastAPI\nfrom settings import BASE\napi = FastAPI()\n@api.get("/items")\ndef items(): ...\napp = FastAPI()\n${mounts}`;
    const both = await extract({ 'main.py': source('if BASE:\n    app.mount(BASE.value(), api)\nelse:\n    app.mount("/api", api)\n') });
    expect(both.routes).toEqual(['GET /api/items']);
    expect(both.gaps.map((gap) => gap.kind)).toEqual(['fastapi-prefix-unresolved']);
    const only = await extract({ 'main.py': source('app.mount(BASE.value(), api)\n') });
    expect(only.entries).toMatchObject([{ path: '/items', finalPathResolved: false }]);
  });
});
