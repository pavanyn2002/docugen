import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import { extractDjangoEndpoints } from '../src/extract/endpoints/django.js';
import type { DjangoResult } from '../src/extract/endpoints/django.js';
import type { EndpointEntry } from '../src/types/entries.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'drf-app');

describe('Django REST Framework routers', () => {
  let result: DjangoResult;
  beforeAll(async () => {
    result = await extractDjangoEndpoints({ root: FIXTURE, exclude: [] });
  });

  const label = (item: EndpointEntry): string => `${item.method} ${item.path}`;
  const routes = (): readonly string[] => result.entries.map(label);
  const entry = (route: string): EndpointEntry | undefined =>
    result.entries.find((item) => label(item) === route);

  it('expands a ModelViewSet into its six routes under the include prefix', () => {
    expect(routes()).toEqual(
      expect.arrayContaining([
        'GET /api/v1/products',
        'POST /api/v1/products',
        'GET /api/v1/products/<slug>',
        'PUT /api/v1/products/<slug>',
        'PATCH /api/v1/products/<slug>',
        'DELETE /api/v1/products/<slug>',
      ]),
    );
  });

  it('names the detail parameter after lookup_field', () => {
    expect(entry('GET /api/v1/products/<slug>')?.params).toEqual(['slug']);
    expect(entry('GET /api/v1/reports/<pk>')?.params).toEqual(['pk']);
  });

  it('adds @action routes with their methods and url_path', () => {
    expect(routes()).toEqual(
      expect.arrayContaining([
        'POST /api/v1/products/<slug>/favorite',
        'DELETE /api/v1/products/<slug>/favorite',
        'GET /api/v1/products/featured',
        'POST /api/v1/products/<slug>/publish',
      ]),
    );
  });

  it('records permission classes as middleware, with an action override', () => {
    expect(entry('GET /api/v1/products')?.middleware).toEqual(['IsAuthenticated']);
    expect(entry('POST /api/v1/products/<slug>/publish')?.middleware).toEqual(['IsAdminUser']);
  });

  it('derives routes from mixins and methods through a base class in another file', () => {
    const orders = routes().filter((route) => route.includes('/api/v1/orders'));
    expect([...orders].sort()).toEqual([
      'GET /api/v1/orders',
      'GET /api/v1/orders/<pk>',
      'POST /api/v1/orders',
      'PUT /api/v1/orders/<pk>',
    ]);
    expect(entry('GET /api/v1/orders')?.middleware).toEqual(['IsAuthenticated']);
  });

  it('limits a ReadOnlyModelViewSet to list and retrieve', () => {
    const reports = routes().filter((route) => route.includes('/api/v1/reports'));
    expect([...reports].sort()).toEqual(['GET /api/v1/reports', 'GET /api/v1/reports/<pk>']);
  });

  it('emits what is provable and a gap when a base class is outside the repository', () => {
    expect(routes().filter((route) => route.includes('/audits'))).toEqual(['GET /api/v1/audits']);
    const gap = result.gaps.find((item) => item.kind === 'drf-viewset-base-unresolved');
    expect(gap?.message).toContain('AuditedViewSet');
  });

  it('reports an unresolvable viewset or prefix instead of guessing', () => {
    const gaps = result.gaps.filter((item) => item.kind === 'drf-router-registration-unresolved');
    expect(gaps).toHaveLength(2);
    expect(routes().join(' ')).not.toContain('ghosts');
  });

  it('ignores a commented-out registration and the router API root', () => {
    expect(routes().join(' ')).not.toContain('hidden');
    expect(routes()).not.toContain('GET /api/v1');
  });

  it('follows urlpatterns = router.urls and honours trailing_slash=False', () => {
    const flat = routes().filter((route) => route.includes('/flat/'));
    expect([...flat].sort()).toEqual(['GET /flat/reports', 'GET /flat/reports/<pk>']);
  });

  it('points at the register call and the viewset class', () => {
    const products = entry('GET /api/v1/products');
    expect(products?.source).toEqual({ file: 'shop/urls.py', line: 8 });
    expect(products?.handler).toEqual({ file: 'shop/views.py', line: 10 });
  });

  it('no longer reports the router include as unresolved', () => {
    expect(result.gaps.map((item) => item.kind)).not.toContain('urlconf-include-unresolved');
  });

  it('reads verbs of DRF generic views and permission classes of class and function views', () => {
    expect(routes()).toEqual(expect.arrayContaining(['GET /api/tags', 'POST /api/tags']));
    expect(entry('POST /api/tags')?.middleware).toEqual(['IsAuthenticated']);
    expect(entry('GET /api/health')?.middleware).toEqual(['AllowAny']);
    expect(entry('GET /api/ping')?.middleware).toEqual(['IsAdminUser']);
  });
});

// ── review findings ──────────────────────────────────────────────────────────

const createdRepos: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-drf-'));
  createdRepos.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(createdRepos.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const labelsOf = (result: DjangoResult): readonly string[] =>
  result.entries.map((item) => `${item.method} ${item.path}`).sort();

const URLS_WITH_ROUTER = [
  'from django.urls import include, path',
  'from rest_framework.routers import DefaultRouter',
  'from . import views',
  'router = DefaultRouter()',
  "router.register(r'products', views.ProductViewSet)",
  "urlpatterns = [path('api/', include(router.urls))]",
].join('\n');

describe('http_method_names on a ViewSet', () => {
  // A ModelViewSet restricted to GET serves no write route, whatever its base offers.
  it('limits the routes and @action methods to the listed verbs', async () => {
    const root = await makeRepo({
      'shop/urls.py': URLS_WITH_ROUTER,
      'shop/views.py': [
        'from rest_framework import viewsets',
        'from rest_framework.decorators import action',
        'class ProductViewSet(viewsets.ModelViewSet):',
        "    http_method_names = ['get', 'head']",
        '',
        "    @action(detail=True, methods=['post'])",
        '    def publish(self, request, pk=None):',
        '        pass',
        '',
        '    @action(detail=False)',
        '    def featured(self, request):',
        '        pass',
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual([
      'GET /api/products',
      'GET /api/products/<pk>',
      'GET /api/products/featured',
    ]);
  });

  it('inherits the restriction from a base class in the repository', async () => {
    const root = await makeRepo({
      'shop/urls.py': URLS_WITH_ROUTER,
      'shop/views.py': [
        'from rest_framework import viewsets',
        'class ReadOnlyBase(viewsets.ModelViewSet):',
        "    http_method_names = ('get',)",
        '',
        'class ProductViewSet(ReadOnlyBase):',
        '    queryset = None',
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual(['GET /api/products', 'GET /api/products/<pk>']);
  });

  it('keeps every route and records a gap when the list is computed', async () => {
    const root = await makeRepo({
      'shop/urls.py': URLS_WITH_ROUTER,
      'shop/views.py': [
        'from rest_framework import viewsets',
        'class ProductViewSet(viewsets.ReadOnlyModelViewSet):',
        '    http_method_names = ALLOWED',
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual(['GET /api/products', 'GET /api/products/<pk>']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('drf-http-method-names-unresolved');
  });
});

describe('permission classes written as calls', () => {
  it('records the class or factory name, never text from inside its arguments', async () => {
    const root = await makeRepo({
      'shop/urls.py': URLS_WITH_ROUTER,
      'shop/views.py': [
        'from rest_framework import viewsets, permissions',
        'class ProductViewSet(viewsets.ReadOnlyModelViewSet):',
        "    permission_classes = [HasScope('write'), permissions.IsAuthenticated]",
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(result.entries[0]?.middleware).toEqual(['HasScope', 'IsAuthenticated']);
  });
});

describe('router.urls combined with a list', () => {
  const views = [
    'from rest_framework import viewsets',
    'from rest_framework.decorators import api_view',
    'class ProductViewSet(viewsets.ReadOnlyModelViewSet):',
    '    queryset = None',
    '',
    "@api_view(['GET'])",
    'def health(request):',
    '    pass',
  ].join('\n');

  it.each([
    ["urlpatterns = [path('health/', views.health)] + router.urls"],
    ["urlpatterns = router.urls + [path('health/', views.health)]"],
    ["urlpatterns = [\n    path('health/', views.health),\n]\nurlpatterns.extend(router.urls)"],
  ])('includes the router routes for %s', async (assignment) => {
    const root = await makeRepo({
      'shop/urls.py': [
        'from django.urls import path',
        'from rest_framework.routers import SimpleRouter',
        'from . import views',
        'router = SimpleRouter()',
        "router.register(r'products', views.ProductViewSet)",
        assignment,
      ].join('\n'),
      'shop/views.py': views,
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual(['GET /health', 'GET /products', 'GET /products/<pk>']);
  });
});

describe('a generic view that overrides one verb', () => {
  // ListCreateAPIView still answers GET when the class only rewrites post().
  it('keeps the verbs the base class provides', async () => {
    const root = await makeRepo({
      'shop/urls.py': [
        'from django.urls import path',
        'from . import views',
        "urlpatterns = [path('api/orders/', views.OrderList.as_view())]",
      ].join('\n'),
      'shop/views.py': [
        'from rest_framework import generics',
        'class OrderList(generics.ListCreateAPIView):',
        '    def post(self, request, *args, **kwargs):',
        '        return super().post(request, *args, **kwargs)',
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual(['GET /api/orders', 'POST /api/orders']);
  });
});

describe('patterns written inside include([...])', () => {
  const views = [
    'from rest_framework import viewsets',
    'from rest_framework.decorators import api_view',
    'class ProductViewSet(viewsets.ReadOnlyModelViewSet):',
    '    queryset = None',
    '',
    "@api_view(['GET'])",
    'def health(request):',
    '    pass',
    '',
    "@api_view(['POST'])",
    'def login(request):',
    '    pass',
  ].join('\n');

  const urls = [
    'from django.urls import include, path, re_path',
    'from django.views.generic import RedirectView',
    'from rest_framework.routers import DefaultRouter',
    'from . import views',
    'router = DefaultRouter()',
    "router.register(r'products', views.ProductViewSet)",
    'urlpatterns = [',
    '    re_path(',
    '        r"^api/",',
    '        include(',
    '            [',
    '                re_path(',
    '                    "^auth/",',
    '                    include(',
    '                        (',
    '                            [path("login/", views.login, name="login")],',
    '                            "rest_framework",',
    '                        ),',
    '                        namespace="rest_framework",',
    '                    ),',
    '                ),',
    '                path("health/", views.health),',
    '                *router.urls,',
    '            ],',
    '        ),',
    '    ),',
    '    path("ping/", views.health),',
    '    re_path(',
    '        "^go/",',
    '        RedirectView.as_view(',
    '            url="api/health/",',
    '        ),',
    '    ),',
    ']',
  ].join('\n');

  it('puts every nested row and the router under the paths that enclose it', async () => {
    const root = await makeRepo({ 'shop/urls.py': urls, 'shop/views.py': views });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual([
      'ALL /go',
      'GET /api/health',
      'GET /api/products',
      'GET /api/products/<pk>',
      'GET /ping',
      'POST /api/auth/login',
    ]);
  });

  // A Windows checkout: the router must not drift into the list before it.
  it('reads the same routes from a file with CRLF line endings', async () => {
    const crlf = urls
      .replace('                path("health/", views.health),', '                path("health/", include([path("live/", views.health)])),')
      .split('\n')
      .join('\r\n');
    const root = await makeRepo({ 'shop/urls.py': crlf, 'shop/views.py': views });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual([
      'ALL /go',
      'GET /api/health/live',
      'GET /api/products',
      'GET /api/products/<pk>',
      'GET /ping',
      'POST /api/auth/login',
    ]);
  });

  it('keeps a target that spans lines on one line in its gap', async () => {
    const root = await makeRepo({ 'shop/urls.py': urls, 'shop/views.py': views });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    const messages = result.gaps.map((gap) => gap.message);
    expect(messages.some((message) => message.includes('RedirectView'))).toBe(true);
    expect(messages.every((message) => !message.includes('\n'))).toBe(true);
  });
});

describe('a base class written with a type parameter', () => {
  // django-stubs style: `ModelViewSet[Product]` is ModelViewSet to the runtime.
  it('reads the base under the subscript', async () => {
    const root = await makeRepo({
      'shop/urls.py': URLS_WITH_ROUTER,
      'shop/views.py': [
        'from typing import Any',
        'from rest_framework.generics import GenericAPIView',
        'from rest_framework.viewsets import ModelViewSet',
        'class ProductViewSet(GenericAPIView[Any], ModelViewSet[Product]):',
        '    queryset = None',
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual([
      'DELETE /api/products/<pk>',
      'GET /api/products',
      'GET /api/products/<pk>',
      'PATCH /api/products/<pk>',
      'POST /api/products',
      'PUT /api/products/<pk>',
    ]);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('drf-viewset-base-unresolved');
  });

  it('reads a nested type parameter and a repository base the same way', async () => {
    const root = await makeRepo({
      'shop/urls.py': URLS_WITH_ROUTER,
      'shop/views.py': [
        'from rest_framework import viewsets',
        'class Base(viewsets.ReadOnlyModelViewSet[dict[str, Any]]):',
        '    queryset = None',
        '',
        'class ProductViewSet(Base[Product]):',
        '    queryset = None',
      ].join('\n'),
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });

    expect(labelsOf(result)).toEqual(['GET /api/products', 'GET /api/products/<pk>']);
  });
});

describe('Django REST Framework router subclasses', () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  async function repository(files: Record<string, string>): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-drf-router-'));
    roots.push(root);
    for (const [file, contents] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), contents);
    }
    return root;
  }

  it('expands a router class the repository derives from DefaultRouter, and says it may add routes', async () => {
    // NetBox registers every API ViewSet on `NetBoxRouter(DefaultRouter)`; none of them were listed.
    const root = await repository({
      'netbox/netbox/urls.py':
        "from django.urls import include, path\nurlpatterns = [path('api/circuits/', include('circuits.api.urls'))]\n",
      'netbox/netbox/api/routers.py':
        'from rest_framework.routers import DefaultRouter\nclass BaseRouter(DefaultRouter):\n    pass\nclass NetBoxRouter(BaseRouter):\n    def get_routes(self, viewset): pass\n',
      'netbox/circuits/api/urls.py':
        "from netbox.api.routers import NetBoxRouter\nfrom . import views\nrouter = NetBoxRouter()\nrouter.register('providers', views.ProviderViewSet)\nurlpatterns = router.urls\n",
      'netbox/circuits/api/views.py':
        'from rest_framework.viewsets import ModelViewSet\nclass ProviderViewSet(ModelViewSet):\n    pass\n',
      'netbox/other/urls.py':
        "from django.urls import path\nfrom thing import FancyRouter\nrouter = FancyRouter()\nrouter.register('x', views.X)\nurlpatterns = router.urls\n",
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    expect(result.entries.map((item) => `${item.method} ${item.path}`)).toEqual(
      expect.arrayContaining(['GET /api/circuits/providers', 'POST /api/circuits/providers', 'DELETE /api/circuits/providers/<pk>']),
    );
    expect(result.entries.map((item) => item.path).join(' ')).not.toContain('/x');
    const custom = result.gaps.filter((item) => item.kind === 'drf-custom-router');
    expect(custom).toEqual([expect.objectContaining({ source: { file: 'netbox/circuits/api/urls.py', line: 4 } })]);
    expect(custom[0]?.message).toContain('NetBoxRouter (netbox/netbox/api/routers.py:4)');
  });
});
