import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';
import type { FastApiResult } from '../src/extract/endpoints/fastapi.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>): Promise<FastApiResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastapi-routers-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return extractFastApiEndpoints({ root, exclude: [] });
}

const routes = (result: FastApiResult): string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();

const unresolved = (result: FastApiResult): number =>
  result.gaps.filter((gap) => gap.kind === 'include-router-unresolved').length;

// Polar's shape: the router class comes from a factory in its own kit module,
// endpoint files import `APIRouter` from `polar.routing` and never fastapi,
// and the backoffice builds `BackofficeRouter()` routers.
const POLAR_KIT = {
  'server/polar/kit/routing.py':
    'from fastapi import APIRouter as _APIRouter\nfrom fastapi.routing import APIRoute\n\n' +
    'def get_api_router_class(route_class):\n' +
    '    class _CustomAPIRouter(_APIRouter):\n        pass\n' +
    '    return _CustomAPIRouter\n',
  'server/polar/routing.py':
    'from polar.kit.routing import get_api_router_class\n\nAPIRouter = get_api_router_class(APIRoute)\n',
  'server/polar/backoffice/routing.py':
    'from polar.kit.routing import TransactionalAPIRoute, get_api_router_class\n\n' +
    'BackofficeRouter = get_api_router_class(TransactionalAPIRoute)\n',
};

describe('FastAPI routers built from a repository-defined class', () => {
  it('reads a router file that imports APIRouter from the repository, never from fastapi', async () => {
    const result = await extract({
      ...POLAR_KIT,
      'server/polar/app.py':
        'from fastapi import FastAPI\nfrom polar.api import router\napp = FastAPI()\napp.include_router(router)\n',
      'server/polar/api.py':
        'from polar.routing import APIRouter\nfrom polar.customer_portal.endpoints import router as customer_portal_router\n' +
        'router = APIRouter(prefix="/v1")\nrouter.include_router(customer_portal_router)\n',
      'server/polar/customer_portal/endpoints/__init__.py':
        'from polar.routing import APIRouter\nfrom .order import router as order_router\n' +
        'router = APIRouter(prefix="/customer-portal", tags=["customer_portal"])\nrouter.include_router(order_router)\n',
      'server/polar/customer_portal/endpoints/order.py':
        'from polar.routing import APIRouter\nrouter = APIRouter(prefix="/orders")\n' +
        '@router.get("/{id}")\nasync def get(id: str): pass\n',
    });
    expect(routes(result)).toEqual(['GET /v1/customer-portal/orders/{id}']);
    expect(unresolved(result)).toBe(0);
  });

  it('confirms a custom router class through its factory and takes its own prefix', async () => {
    const result = await extract({
      ...POLAR_KIT,
      'server/polar/backoffice/__init__.py':
        'from fastapi import FastAPI\nfrom .orders.endpoints import router as orders_router\n' +
        'from .auth.endpoints import router as auth_router\n' +
        'app = FastAPI()\napp.include_router(orders_router, prefix="/orders")\napp.include_router(auth_router)\n',
      'server/polar/backoffice/orders/endpoints.py':
        'from polar.backoffice.routing import BackofficeRouter\nrouter = BackofficeRouter()\n' +
        '@router.get("/")\nasync def list(): pass\n@router.get("/{id}")\nasync def get(id: str): pass\n',
      'server/polar/backoffice/auth/endpoints.py':
        'from ..routing import BackofficeRouter\nrouter = BackofficeRouter(prefix="/auth", tags=["private"])\n' +
        '@router.get("/callback")\nasync def callback(): pass\n',
    });
    expect(routes(result)).toEqual(['GET /auth/callback', 'GET /orders', 'GET /orders/{id}']);
    expect(unresolved(result)).toBe(0);
  });

  it('accepts a class that subclasses APIRouter in the repository', async () => {
    const result = await extract({
      'app/routing.py': 'from fastapi import APIRouter\nclass VersionedRouter(APIRouter):\n    pass\n',
      'app/items.py':
        'from app.routing import VersionedRouter\nrouter = VersionedRouter(prefix="/items")\n' +
        '@router.post("")\nasync def create(): pass\n',
    });
    expect(routes(result)).toEqual(['POST /items']);
  });

  it('does not read a DRF router in a Django project as a FastAPI one', async () => {
    // Sentry's `SiloRouter` and NetBox's `NetBoxRouter` are database and DRF
    // routers; neither project uses FastAPI.
    const result = await extract({
      'netbox/api/routers.py':
        'from rest_framework.routers import DefaultRouter\nclass NetBoxRouter(DefaultRouter):\n    pass\n',
      'circuits/api/urls.py':
        'from netbox.api.routers import NetBoxRouter\nrouter = NetBoxRouter()\n' +
        "router.register('providers', views.ProviderViewSet)\n@router.get('/x')\ndef x(): pass\n",
      'sentry/db/router.py':
        'class SiloRouter:\n    pass\nrouter = SiloRouter()\n',
    });
    expect(result.found).toBe(false);
    expect(result.entries).toEqual([]);
  });
});

describe('FastAPI routes registered by calling the decorator', () => {
  it('records router.get("/x")(handler) and app.get("/robots.txt", ...)(fn)', async () => {
    // Polar's checkout-link app.
    const result = await extract({
      ...POLAR_KIT,
      'server/polar/checkout_link/app.py':
        'from fastapi import FastAPI\nfrom polar.kit.routing import TransactionalAPIRoute, get_api_router_class\n' +
        'from .endpoints import redirect\n\n' +
        'router = get_api_router_class(TransactionalAPIRoute)()\nrouter.get("/{client_secret}")(redirect)\n\n' +
        'app = FastAPI(\n    docs_url=None,\n)\n' +
        'app.get("/robots.txt", include_in_schema=False)(robots_txt)\napp.include_router(router)\n' +
        'value = cache.get("key")(argument)\n',
    });
    expect(routes(result)).toEqual(['GET /robots.txt', 'GET /{client_secret}']);
    expect(result.entries.find((entry) => entry.path === '/robots.txt')?.source.line).toBe(11);
    expect(unresolved(result)).toBe(0);
  });
});
