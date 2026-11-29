import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';
import type { FastApiResult } from '../src/extract/endpoints/fastapi.js';
import { evaluatePythonString, moduleStringConstants } from '../src/extract/endpoints/python.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>): Promise<FastApiResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastapi-prefixes-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return extractFastApiEndpoints({ root, exclude: [] });
}

const routes = (result: FastApiResult): string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();

describe('Python string expressions', () => {
  it('evaluates literals, module constants, f-strings and concatenation, and nothing else', () => {
    const constants = moduleStringConstants(
      'base_prefix = "/organizers"\nuser_prefix: str = \'/users\'\nfull = f"{base_prefix}/categories"\ncomputed = make()\n',
    );
    expect([...constants.entries()]).toEqual([
      ['base_prefix', '/organizers'],
      ['user_prefix', '/users'],
      ['full', '/organizers/categories'],
    ]);
    expect(evaluatePythonString('user_prefix', constants)).toBe('/users');
    expect(evaluatePythonString('f"{base_prefix}/tags"', constants)).toBe('/organizers/tags');
    expect(evaluatePythonString('"/api" + user_prefix', constants)).toBe('/api/users');
    expect(evaluatePythonString('f"{{literal}}/{base_prefix}"', constants)).toBe('{literal}//organizers');
    expect(evaluatePythonString('settings.API_PREFIX', constants)).toBeUndefined();
    expect(evaluatePythonString('f"{settings.prefix}/x"', constants)).toBeUndefined();
    expect(evaluatePythonString('computed', constants)).toBeUndefined();
  });
});

describe('FastAPI prefixes built from expressions', () => {
  // Mealie: `include_router(ratings.router, prefix=user_prefix)` with
  // `user_prefix = "/users"`, and `APIRouter(prefix=f"{base_prefix}/categories")`.
  // Only literal prefixes were read, so these were dropped without a gap and 37
  // of its 292 endpoints were documented at the wrong path.
  it('applies constant and f-string prefixes', async () => {
    const result = await extract({
      'app/main.py':
        'from fastapi import FastAPI\nfrom app import users, explore\napp = FastAPI()\n' +
        'app.include_router(users.router, prefix="/api")\napp.include_router(explore.router, prefix="/api/explore")\n',
      'app/users/__init__.py':
        'from fastapi import APIRouter\nfrom . import ratings\nuser_prefix = "/users"\nrouter = APIRouter()\n' +
        'router.include_router(ratings.router, prefix=user_prefix, tags=["Users: Ratings"])\n',
      'app/users/ratings.py':
        'from fastapi import APIRouter\nrouter = APIRouter()\n' +
        'class Controller:\n    @router.get("/{id}/ratings", response_model=list)\n    def ratings(self): pass\n',
      'app/explore.py':
        'from fastapi import APIRouter\nbase_prefix = "/organizers"\nRECIPES = "/recipes"\n' +
        'categories_router = APIRouter(prefix=f"{base_prefix}/categories")\nrouter = APIRouter()\n' +
        'router.include_router(categories_router)\n' +
        '@categories_router.get("")\ndef all_categories(): pass\n' +
        '@router.get(RECIPES)\ndef recipes(): pass\n' +
        '@router.get(path="/{slug}", name="one")\ndef one(): pass\n',
    });
    expect(routes(result)).toEqual([
      'GET /api/explore/organizers/categories',
      'GET /api/explore/recipes',
      'GET /api/explore/{slug}',
      'GET /api/users/{id}/ratings',
    ]);
    expect(result.entries.every((entry) => entry.finalPathResolved !== false)).toBe(true);
    expect(result.gaps).toEqual([]);
  });

  it('reports a prefix or path it cannot evaluate, and marks what hangs beneath it', async () => {
    const result = await extract({
      'app/main.py':
        'from fastapi import FastAPI\nfrom app.config import settings\nfrom app import items\napp = FastAPI()\n' +
        'app.include_router(items.router, prefix=settings.API_PREFIX)\n',
      'app/items.py':
        'from fastapi import APIRouter\nfrom app.paths import ITEM_PATH\nrouter = APIRouter(prefix=get_prefix())\n' +
        '@router.get("/list")\ndef listed(): pass\n' +
        '@router.get(ITEM_PATH)\ndef item(): pass\n',
    });
    expect(routes(result)).toEqual(['GET /list']);
    expect(result.entries[0]?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind).sort()).toEqual([
      'fastapi-prefix-unresolved',
      'fastapi-prefix-unresolved',
      'route-path-unresolved',
    ]);
  });
});

describe('FastAPI guards declared as dependencies', () => {
  // Mealie protects routes through router classes whose constructors pass
  // `dependencies=[Depends(get_current_user)]`; no FastAPI guard was ever read,
  // so every endpoint showed no protection at all.
  it('reads dependencies from router classes, routers, includes, decorators and Security parameters', async () => {
    const result = await extract({
      'app/routers.py':
        'from fastapi import APIRouter, Depends\nfrom app.deps import get_current_user, get_admin_user\n' +
        'class UserAPIRouter(APIRouter):\n' +
        '    def __init__(self, tags=None, prefix: str = "", **kwargs):\n' +
        '        super().__init__(tags=tags, prefix=prefix, dependencies=[Depends(get_current_user)], **kwargs)\n' +
        'class AdminAPIRouter(UserAPIRouter):\n' +
        '    def __init__(self, **kwargs):\n' +
        '        super().__init__(dependencies=[Depends(get_admin_user)], **kwargs)\n',
      'app/main.py':
        'from fastapi import FastAPI, Depends\nfrom app import users, admin, public\nfrom app.deps import verify_key\napp = FastAPI()\n' +
        'app.include_router(users.router, prefix="/api")\n' +
        'app.include_router(admin.router, prefix="/api/admin", dependencies=[Depends(verify_key)])\n' +
        'app.include_router(public.router)\n',
      'app/users.py':
        'from app.routers import UserAPIRouter\nrouter = UserAPIRouter(prefix="/users")\n' +
        '@router.get("/me")\ndef me(): pass\n',
      'app/admin.py':
        'from app.routers import AdminAPIRouter\nrouter = AdminAPIRouter()\n' +
        '@router.delete("/{id}", dependencies=[Depends(audit_log), require(Perm.GROUP_ORGANIZE)])\ndef remove(id: int): pass\n',
      'app/public.py':
        'from fastapi import APIRouter, Depends, Security\nfrom app.db import get_db\nrouter = APIRouter()\n' +
        '@router.get("/health")\ndef health(db = Depends(get_db)): pass\n' +
        '@router.get("/scoped")\ndef scoped(user = Security(get_scoped_user, scopes=["read"])): pass\n',
    });
    const middleware = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(middleware).toEqual({
      'GET /api/users/me': ['get_current_user'],
      'DELETE /api/admin/{id}': ['audit_log', 'get_admin_user', 'get_current_user', 'require(Perm.GROUP_ORGANIZE)', 'verify_key'],
      // A parameter Depends() is how a database session is declared too; not a guard.
      'GET /health': [],
      'GET /scoped': ['get_scoped_user'],
    });
  });
});

describe('FastAPI parameter dependencies', () => {
  it('counts a parameter Depends as a guard only when the same callable guards something elsewhere', async () => {
    // FastAPI's documented style is `user: User = Depends(get_current_user)`.
    // It is a guard when `get_current_user` is shown to be one (here in a
    // router's dependencies=); `Depends(get_db)` never is.
    const result = await extract({
      'app/main.py':
        'from fastapi import FastAPI, APIRouter, Depends\nfrom app import deps\napp = FastAPI()\n' +
        'private = APIRouter(prefix="/private", dependencies=[Depends(deps.get_current_user)])\n' +
        '@private.get("/x")\ndef x(): pass\n' +
        'app.include_router(private)\n' +
        '@app.get("/me")\ndef me(user = Depends(get_current_user), db = Depends(get_db)): pass\n' +
        '@app.get("/items")\ndef items(db = Depends(get_db), page = Depends(Pagination)): pass\n',
    });
    const middleware = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(middleware).toEqual({
      'GET /private/x': ['deps.get_current_user'],
      'GET /me': ['get_current_user'],
      'GET /items': [],
    });
  });
});
