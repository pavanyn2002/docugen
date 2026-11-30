import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractDjangoEndpoints } from '../src/extract/endpoints/django.js';
import { extractExpressEndpoints } from '../src/extract/endpoints/express.js';
import { extractLaravelEndpoints } from '../src/extract/endpoints/laravel.js';

// Each case was found by probing a reader with valid code that no repository
// in the test corpus happened to use; each was dropped or unguarded silently.

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-probe-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  return root;
}

const DJANGO_BASE = {
  'manage.py': 'import os\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "shop.settings")\n',
  'shop/__init__.py': '',
  'shop/settings.py': 'ROOT_URLCONF = "shop.urls"\n',
};

describe('Django access control on views', () => {
  it('shows login_required, permission_required and custom *_required on function views', async () => {
    const root = await repo({
      ...DJANGO_BASE,
      'shop/urls.py':
        'from django.urls import path\nfrom shop import views\nurlpatterns = [\n' +
        '    path("orders/<int:pk>/", views.order_detail),\n' +
        '    path("refunds/", views.refunds),\n' +
        '    path("team/", views.team),\n' +
        '    path("public/", views.public),\n]\n',
      'shop/views.py':
        'from django.contrib.auth.decorators import login_required, permission_required\n' +
        'from django.views.decorators.http import require_GET\n' +
        '@login_required\ndef order_detail(request, pk): pass\n\n' +
        '@permission_required("shop.change_refund", raise_exception=True)\n@require_GET\ndef refunds(request): pass\n\n' +
        '@team_member_required\ndef team(request): pass\n\n' +
        '@require_GET\ndef public(request): pass\n',
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    const rows = Object.fromEntries(result.entries.map((entry) => [entry.path, entry.middleware]));
    expect(rows['/orders/<int:pk>']).toEqual(['login_required']);
    expect(rows['/refunds']).toEqual(['permission_required("shop.change_refund", raise_exception=True)']);
    expect(rows['/team']).toEqual(['team_member_required']);
    // require_GET limits the verb, not who may call.
    expect(rows['/public']).toEqual([]);
  });

  it('shows access mixins and method_decorator on class-based views, inherited too', async () => {
    const root = await repo({
      ...DJANGO_BASE,
      'shop/urls.py':
        'from django.urls import path\nfrom shop.views import Orders, Reports, Open\nurlpatterns = [\n' +
        '    path("orders/", Orders.as_view()),\n    path("reports/", Reports.as_view()),\n    path("open/", Open.as_view()),\n]\n',
      'shop/views.py':
        'from django.contrib.auth.mixins import LoginRequiredMixin, PermissionRequiredMixin\n' +
        'from django.utils.decorators import method_decorator\nfrom django.views import View\n' +
        'class Base(LoginRequiredMixin, View):\n    pass\n\n' +
        'class Orders(Base):\n    def get(self, request): pass\n\n' +
        '@method_decorator(staff_member_required, name="dispatch")\nclass Reports(PermissionRequiredMixin, View):\n    def get(self, request): pass\n    def post(self, request): pass\n\n' +
        'class Open(View):\n    def get(self, request): pass\n',
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    const rows = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(rows['GET /orders']).toEqual(['LoginRequiredMixin']);
    expect(rows['POST /reports']).toEqual(['PermissionRequiredMixin', 'staff_member_required']);
    expect(rows['GET /open']).toEqual([]);
  });

  it('joins adjacent string literals in a path, which Python does at compile time', async () => {
    const root = await repo({
      ...DJANGO_BASE,
      'shop/urls.py': 'from django.urls import path\nfrom shop import views\nurlpatterns = [path("v2/" "items/", views.items)]\n',
      'shop/views.py': 'def items(request): pass\n',
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.path)).toEqual(['/v2/items']);
  });
});

describe('Express route forms', () => {
  it('reads router.route(path).get(...).put(...) chains, with their middleware', async () => {
    const root = await repo({
      'package.json': '{"dependencies":{"express":"^4"}}',
      'src/app.js':
        "const express = require('express');\nconst app = express();\nconst api = express.Router();\n" +
        "api.route('/users/:id')\n  .get(requireAuth, (req, res) => res.json({}))\n  .put(requireAuth, audit('x'), (req, res) => res.json({}))\n  .delete((req, res) => res.end());\n" +
        "app.use('/api', api);\napp.listen(3000);\n",
    });
    const result = await extractExpressEndpoints({ root, exclude: [] });
    const rows = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(rows).toEqual({
      'GET /api/users/:id': ['requireAuth'],
      'PUT /api/users/:id': ['requireAuth', 'audit()'],
      'DELETE /api/users/:id': [],
    });
  });

  it('serves an array of paths at each path, and reports an array it cannot read', async () => {
    const root = await repo({
      'package.json': '{"dependencies":{"express":"^4"}}',
      'src/app.js':
        "const express = require('express');\nconst app = express();\n" +
        "app.get(['/a', '/b'], (req, res) => res.end());\napp.get(['/c', PATH], (req, res) => res.end());\napp.listen(3000);\n",
    });
    const result = await extractExpressEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`).sort()).toEqual(['GET /a', 'GET /b']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('route-path-unresolved');
  });
});

describe('Laravel route files with no application root', () => {
  const ROUTES = "<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::get('/orders', fn () => 1);\n";

  it('says why routes were not read when there is no artisan file', async () => {
    const root = await repo({ 'composer.json': '{"require":{"laravel/framework":"^11.0"}}', 'routes/api.php': ROUTES });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => `${gap.kind} ${gap.source?.file}`)).toEqual(['laravel-app-root-not-found routes/api.php']);
  });

  it('reads the routes once artisan marks the application, and stays quiet for non-Laravel code', async () => {
    const app = await repo({ 'composer.json': '{"require":{"laravel/framework":"^11.0"}}', 'routes/api.php': ROUTES, artisan: '#!/usr/bin/env php\n' });
    expect((await extractLaravelEndpoints({ root: app, exclude: [] })).entries.map((entry) => entry.path)).toEqual(['/api/orders']);
    const other = await repo({ 'composer.json': '{"require":{"slim/slim":"^4.0"}}', 'routes/api.php': ROUTES });
    expect(await extractLaravelEndpoints({ root: other, exclude: [] })).toMatchObject({ found: false, gaps: [] });
    const consoleOnly = await repo({ 'composer.json': '{"require":{"laravel/framework":"^11.0"}}', 'routes/console.php': '<?php\n' });
    expect((await extractLaravelEndpoints({ root: consoleOnly, exclude: [] })).gaps).toEqual([]);
  });
});
