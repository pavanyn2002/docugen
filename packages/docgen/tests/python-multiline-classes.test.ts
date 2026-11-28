import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractDjangoEndpoints, methodsOfView } from '../src/extract/endpoints/django.js';
import type { EndpointEntry } from '../src/types/entries.js';
import { scanPythonClasses } from '../src/extract/schema/python-model-scan.js';
import { parsePythonModels, pythonModelsProvider } from '../src/extract/schema/python-models.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-py-multiline-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

// Polar's `orders`, `products`, `checkouts`, `checkout_links` and
// `oauth2_authorization_codes` are all declared with a wrapped header.
const POLAR_ORDER =
  'from sqlalchemy.orm import Mapped, mapped_column\n' +
  'from polar.kit.db.models import RecordModel\n\n' +
  'class Order(\n' +
  '    MetadataMixin, RecordModel\n' +
  '):\n' +
  '    __tablename__ = "orders"\n\n' +
  '    status: Mapped[str] = mapped_column(String, nullable=False)\n' +
  '    net_amount: Mapped[int] = mapped_column(\n' +
  '        Integer, nullable=False\n' +
  '    )\n\n' +
  '    def total(self):\n' +
  '        self.ignored = 1\n';

describe('Python class headers whose bases wrap onto several lines', () => {
  it('scans the class with its bases, start line and body', () => {
    const [order] = scanPythonClasses('server/polar/models/order.py', POLAR_ORDER);
    expect(order?.className).toBe('Order');
    expect(order?.startLine).toBe(4);
    expect(order?.bases).toEqual(['MetadataMixin', 'RecordModel']);
    expect(order?.tableName).toBe('orders');
    expect(order?.attributes.map((attribute) => attribute.name)).toEqual(['status', 'net_amount']);
  });

  it('reads bases that hold calls and keyword arguments', () => {
    const [user] = scanPythonClasses(
      'models.py',
      'class User(\n    declarative_base(),\n    Mixin[int],\n    table=True,\n):\n    __tablename__ = "users"\n',
    );
    expect(user?.bases).toEqual(['declarative_base()', 'Mixin']);
    expect(user?.declaresTable).toBe(true);
    expect(user?.tableName).toBe('users');
  });

  it('documents the table across files once the root base resolves', async () => {
    const root = await repository({
      'server/polar/kit/db/models/base.py':
        'from sqlalchemy.orm import DeclarativeBase\n' +
        'class Model(DeclarativeBase):\n    pass\n' +
        'class RecordModel(Model):\n    __abstract__ = True\n    id: Mapped[int] = mapped_column(primary_key=True)\n',
      'server/polar/models/order.py': POLAR_ORDER,
    });
    const result = await pythonModelsProvider.run({ root, exclude: [] });
    const orders = result.entries.find((entry) => entry.name === 'orders');
    expect(orders?.source.line).toBe(4);
    expect((orders?.fields ?? []).map((field) => field.name)).toEqual(
      expect.arrayContaining(['id', 'status', 'net_amount']),
    );
  });

  it('keeps the single-line and nested class headers it already read', () => {
    const parsed = parsePythonModels(
      'app/models.py',
      'from django.db import models\n' +
        'class Post(models.Model):\n    title = models.CharField(max_length=10)\n' +
        '    class Meta:\n        db_table = "posts"\n',
    );
    expect(parsed.entries.map((entry) => entry.name)).toEqual(['posts']);
  });
});

describe('a base named like a model but imported from somewhere else', () => {
  it('does not make a serializer a table because a model mixin shares its base name', async () => {
    // NetBox: `OwnerMixin` is a Django model in netbox/models/mixins.py and a DRF
    // serializer in users/api/serializers_/mixins.py. ConfigTemplateSerializer
    // imports the serializer one, in a file that also imports django's models.
    const root = await repository({
      'netbox/netbox/models/mixins.py':
        'from django.db import models\nclass OwnerMixin(models.Model):\n    owner = models.ForeignKey("users.Owner", on_delete=models.PROTECT)\n    class Meta:\n        abstract = True\n',
      'netbox/extras/models/configs.py':
        'from django.db import models\nfrom netbox.models.mixins import OwnerMixin\nclass ConfigTemplate(OwnerMixin, models.Model):\n    name = models.CharField(max_length=100)\n',
      'netbox/extras/api/serializers_/configtemplates.py':
        'from django.db import models\nfrom users.api.serializers_.mixins import OwnerMixin\n' +
        'class ConfigTemplateSerializer(OwnerMixin, ValidatedModelSerializer):\n    data_file = DataFileSerializer(nested=True)\n' +
        'class RenderSerializer(serializers.Serializer):\n    limit = serializers.IntegerField(max_value=models.BigIntegerField.MAX_BIGINT)\n',
      'netbox/users/api/serializers_/mixins.py':
        'from rest_framework import serializers\nclass OwnerMixin(serializers.Serializer):\n    pass\n',
    });
    const result = await pythonModelsProvider.run({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['extras_configtemplate']);
    expect((result.entries[0]?.fields ?? []).map((field) => field.name)).toEqual(
      expect.arrayContaining(['owner', 'name']),
    );
  });

  it('still follows a base re-exported from a package', async () => {
    const root = await repository({
      'app/core/models/base.py':
        'from django.db import models\nclass Stamped(models.Model):\n    created = models.DateTimeField()\n    class Meta:\n        abstract = True\n',
      'app/core/models/__init__.py': 'from .base import Stamped\n',
      'app/blog/models.py':
        'from django.db import models\nfrom core.models import Stamped\nclass Post(Stamped):\n    title = models.CharField(max_length=10)\n',
    });
    const result = await pythonModelsProvider.run({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['blog_post']);
  });
});

describe('Django class-based views with a wrapped header', () => {
  it('reads the handler methods of the view', () => {
    const source =
      'from django.views import View\n' +
      'class OrderView(\n    LoginRequiredMixin,\n    View,\n):\n' +
      '    def get(self, request):\n        pass\n\n' +
      '    def post(self, request):\n        pass\n';
    expect(methodsOfView(source, 'OrderView')).toEqual(['GET', 'POST']);
  });

  // drf.ts reads class headers with a pattern that already spans lines; this
  // pins that down alongside the Django fix.
  it('routes a DRF view whose wrapped header names its base', async () => {
    const root = await repository({
      'project/urls.py':
        "from django.urls import path\nfrom shop import views\nurlpatterns = [path('orders/', views.OrderList.as_view())]\n",
      'shop/views.py':
        'from rest_framework.views import APIView\n' +
        'class OrderList(\n    PermissionMixin,\n    APIView,\n):\n' +
        '    def get(self, request):\n        pass\n',
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry: EndpointEntry) => `${entry.method} ${entry.path}`)).toEqual(['GET /orders']);
  });
});
