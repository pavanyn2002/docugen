import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractDjangoEndpoints } from '../src/extract/endpoints/django.js';
import { extractFlaskEndpoints } from '../src/extract/endpoints/flask.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function project(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-drf-nested-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  return root;
}
const django = async (files: Record<string, string>) => extractDjangoEndpoints({ root: await project(files), exclude: [] });
const routes = (result: { entries: readonly { method: string; path: string }[] }): readonly string[] => result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();

const BASE = {
  'manage.py': "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'site.settings')\n",
  'site/__init__.py': '', 'shop/__init__.py': '',
  'site/settings.py': "ROOT_URLCONF = 'site.urls'\n",
  'site/urls.py': "from django.urls import include, path\nurlpatterns = [path('api/', include('shop.urls'))]\n",
  'shop/views.py': `from typing import Generic, TypeVar
from rest_framework import mixins, viewsets
T = TypeVar('T')
class OrderViewSet(viewsets.ReadOnlyModelViewSet):
    lookup_field = 'number'
class LineViewSet(mixins.ListModelMixin, viewsets.GenericViewSet, Generic[T]):
    pass
class NoteViewSet(mixins.DestroyModelMixin, viewsets.GenericViewSet):
    pass
`,
};
const urls = (body: string): Record<string, string> => ({ ...BASE, 'shop/urls.py': `from django.urls import include, path\nfrom rest_framework_nested import routers\nfrom .views import LineViewSet, NoteViewSet, OrderViewSet\n${body}` });

describe('nested routers', () => {
  it('places routes under the parent ViewSet, named after its lookup', async () => {
    const result = await django(urls(`router = routers.DefaultRouter()
router.register(r'orders', OrderViewSet)
lines = routers.NestedSimpleRouter(router, r'orders', lookup='order')
lines.register(r'lines', LineViewSet)
notes = routers.NestedSimpleRouter(lines, 'lines', lookup='line')
notes.register('notes', NoteViewSet)
urlpatterns = [path('', include(router.urls)), path('', include(lines.urls)), path('', include(notes.urls))]
`));
    expect(routes(result)).toEqual([
      'DELETE /api/orders/<order_number>/lines/<line_pk>/notes/<pk>',
      'GET /api/orders', 'GET /api/orders/<number>',
      'GET /api/orders/<order_number>/lines',
    ]);
    expect(result.gaps).toEqual([]);
  });

  it('handles a parent registered at the root of its router', async () => {
    const result = await django(urls("router = routers.DefaultRouter()\nrouter.register(r'', OrderViewSet)\nlines = routers.NestedSimpleRouter(router, r'', lookup='order')\nlines.register(r'lines', LineViewSet)\nurlpatterns = [path('orders/', include(router.urls)), path('orders/', include(lines.urls))]\n"));
    expect(routes(result)).toEqual(['GET /api/orders', 'GET /api/orders/<number>', 'GET /api/orders/<order_number>/lines']);
  });

  it('documents nothing below a parent it cannot find, and says so', async () => {
    const result = await django(urls("lines = routers.NestedSimpleRouter(make_router(), r'orders', lookup='order')\nlines.register(r'lines', LineViewSet)\nurlpatterns = [path('', include(lines.urls))]\n"));
    expect(routes(result)).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind).join(' ')).toMatch(/nested-router-unresolved|include-unresolved/);
  });
});

it('adds the methods a router class maps onto DRF routes, only for ViewSets that have them', async () => {
  const result = await django({
    ...BASE,
    'shop/routers.py': "from rest_framework.routers import DefaultRouter\nclass BulkRouter(DefaultRouter):\n    def __init__(self, *args, **kwargs):\n        super().__init__(*args, **kwargs)\n        self.routes[0].mapping.update({\n            'put': 'bulk_update',\n            'delete': 'bulk_destroy',\n        })\nclass ShopRouter(BulkRouter):\n    pass\n",
    'shop/views.py': "from rest_framework import mixins, viewsets\nclass BulkMixin:\n    def bulk_destroy(self, request): ...\nclass OrderViewSet(BulkMixin, mixins.ListModelMixin, viewsets.GenericViewSet):\n    pass\nclass LineViewSet(mixins.ListModelMixin, viewsets.GenericViewSet):\n    pass\n",
    'shop/urls.py': "from .routers import ShopRouter\nfrom . import views\nrouter = ShopRouter()\nrouter.register('orders', views.OrderViewSet)\nrouter.register('lines', views.LineViewSet)\nurlpatterns = router.urls\n",
  });
  expect(routes(result)).toEqual(['DELETE /api/orders', 'GET /api/lines', 'GET /api/orders']);
});

it('reads url_path patterns, and never falls back to the method name when there is one', async () => {
  const action = (urlPath: string, name: string): string => `    @action(detail=False, url_path=${urlPath})\n    def ${name}(self, request): ...\n`;
  const result = await django({
    ...BASE,
    'shop/views.py': `from rest_framework import viewsets\nfrom rest_framework.decorators import action\nclass OrderViewSet(viewsets.GenericViewSet):\n${action('r"by-uuid/(?P<uuid>[0-9a-f-]{8}(?:x)?)"', 'by_uuid')}${action("'plain'", 'named')}${action('r"v[12]/x"', 'odd')}${action('PATH', 'computed')}`,
    'shop/urls.py': "from rest_framework.routers import DefaultRouter\nfrom . import views\nrouter = DefaultRouter()\nrouter.register('orders', views.OrderViewSet)\nurlpatterns = router.urls\n",
  });
  expect(routes(result)).toEqual(['GET /api/orders/by-uuid/<uuid>', 'GET /api/orders/plain']);
  expect(result.gaps.map((gap) => gap.kind)).toEqual(['drf-action-unresolved', 'drf-action-unresolved']);
});

it('says when routes are declared with Flask-AppBuilder', async () => {
  const root = await project({ 'app/api.py': "from flask_appbuilder.api import BaseApi, expose\nclass OrderApi(BaseApi):\n    @expose('/', methods=['GET'])\n    def all(self): ...\n    @expose('/<pk>')\n    def one(self, pk): ...\n" });
  const result = await extractFlaskEndpoints({ root, exclude: [] });
  expect(result).toMatchObject({ found: true, entries: [], gaps: [{ kind: 'flask-appbuilder-not-extracted', source: { file: 'app/api.py', line: 3 } }] });
  expect(result.gaps[0]?.message).toContain('2 route(s)');
});
