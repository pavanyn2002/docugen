import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { endpointsExtractor } from '../src/extract/endpoints/index.js';
import { pyTypeFacts } from '../src/extract/shapes/python-types.js';
import type { EndpointEntry, EndpointsResult, ShapeRef } from '../src/types/entries.js';
import type { ExtractorContext } from '../src/extract/types.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>): Promise<EndpointsResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-py-'));
  created.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents, 'utf8');
  }
  const context = { root, config: { effectiveExclude: [] }, workspaces: [] } as unknown as ExtractorContext;
  return endpointsExtractor.run(context) as Promise<EndpointsResult>;
}

const byRoute = (result: EndpointsResult): Map<string, EndpointEntry> => new Map(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry]));
const brief = (shape: ShapeRef | undefined): string[] => (shape?.fields ?? []).map((field) =>
  `${field.name}:${field.type}${field.optional === true ? '?' : ''}${field.nullable === true ? ' null' : ''}${field.list === true ? ' []' : ''}${field.shape === undefined ? '' : ` ->${field.shape}`}`);

describe('Python annotations', () => {
  it('reads Optional, unions with None, lists, Annotated and forward references', () => {
    expect(pyTypeFacts('Optional[Item]')).toEqual({ nullable: true, list: false, named: 'Item' });
    expect(pyTypeFacts('Item | None')).toEqual({ nullable: true, list: false, named: 'Item' });
    expect(pyTypeFacts('list[schemas.Item]')).toEqual({ nullable: false, list: true, named: 'schemas.Item' });
    expect(pyTypeFacts('Annotated[List["Item"], Field(min_length=1)]')).toEqual({ nullable: false, list: true, named: 'Item' });
    expect(pyTypeFacts('Union[int, str]')).toEqual({ nullable: false, list: false });
    expect(pyTypeFacts('str')).toEqual({ nullable: false, list: false });
  });
});

describe('FastAPI and pydantic', () => {
  const MODELS = `from typing import Optional, List
from pydantic import BaseModel, Field, ConfigDict
from pydantic.alias_generators import to_camel


class Base(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)
    created_at: str = None


class Line(Base):
    sku: str
    qty: int = 1


class ItemIn(Base):
    item_name: str
    price: Optional[float]
    note: str | None = None
    tags: List[str] = Field(default_factory=list)
    code: str = Field(..., alias="item_code")
    lines: list[Line]
    secret_code: int = 0
    _private: int = 0


class ItemOut(BaseModel):
    id: int
    name: str


class Weird(BaseModel):
    model_config = ConfigDict(alias_generator=my_generator)
    some_field: int
`;
  const ROUTES = `from fastapi import APIRouter, Depends, Query
from app.models import ItemIn, ItemOut, Weird
from app import models

router = APIRouter()


@router.post("/items", response_model=ItemOut)
async def create(item: ItemIn, q: str | None = None, user=Depends(current_user)):
    pass


@router.get("/items/{item_id}")
async def read(item_id: int) -> models.ItemOut:
    pass


@router.get("/items")
async def list_items(limit: int = Query(10)) -> list[ItemOut]:
    pass


@router.put("/weird", response_model=None)
async def weird(body: Weird, other: Weird):
    pass
`;
  const MAIN = 'from fastapi import FastAPI\nfrom app.routes import router\napp = FastAPI()\napp.include_router(router)\n';
  const files = { 'app/__init__.py': '', 'app/models.py': MODELS, 'app/routes.py': ROUTES, 'app/main.py': MAIN };

  it('names the body model and the response model, with fields, aliases, defaults and nested models', async () => {
    const result = await extract(files);
    const create = byRoute(result).get('POST /items');
    expect(create?.requestShape).toMatchObject({ name: 'ItemIn', kind: 'pydantic', source: { file: 'app/models.py', line: 16 }, fieldsComplete: true });
    expect(brief(create?.requestShape)).toEqual([
      'createdAt:str?',
      'itemName:str',
      'price:Optional[float] null',
      'note:str | None? null',
      'tags:List[str]? []',
      'item_code:str',
      'lines:list[Line] [] ->Line',
      'secretCode:int?',
    ]);
    expect(create?.responseShape).toMatchObject({ name: 'ItemOut', fieldsComplete: true });
    expect(brief(create?.responseShape)).toEqual(['id:int', 'name:str']);
    expect(result.shapes?.map((shape) => `${shape.kind}:${shape.name}`)).toEqual(['pydantic:Line']);
    expect(brief(result.shapes?.[0])).toEqual(['createdAt:str?', 'sku:str', 'qty:int?']);
  });

  it('uses a model return annotation, names a list response without fields, and skips response_model=None and several bodies', async () => {
    const routes = byRoute(await extract(files));
    expect(routes.get('GET /items/{item_id}')?.responseShape).toMatchObject({ name: 'ItemOut', fields: [{ name: 'id' }, { name: 'name' }] });
    expect(routes.get('GET /items')?.responseShape).toEqual({ name: 'list[ItemOut]', kind: 'pydantic' });
    expect(routes.get('GET /items')).not.toHaveProperty('requestShape');
    expect(routes.get('PUT /weird')).not.toHaveProperty('requestShape');
    expect(routes.get('PUT /weird')).not.toHaveProperty('responseShape');
  });

  it('marks a model with an unknown alias generator or a base outside the repository incomplete', async () => {
    const result = await extract({
      ...files,
      'app/routes.py': `from fastapi import APIRouter\nfrom app.models import Weird\nfrom lib import External\nrouter = APIRouter()\n\n@router.post("/w", response_model=Weird)\nasync def w():\n    pass\n\n@router.post("/x", response_model=Ext)\nasync def x():\n    pass\n\nclass Ext(External):\n    a: int\n`,
    });
    const routes = byRoute(result);
    expect(routes.get('POST /w')?.responseShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'some_field' }] });
    expect(routes.get('POST /x')?.responseShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'a' }] });
  });
});

describe('Django REST framework serializers', () => {
  const SERIALIZERS = `from rest_framework import serializers


class TagSerializer(serializers.Serializer):
    name = serializers.CharField()


class BaseSerializer(serializers.Serializer):
    id = serializers.IntegerField(read_only=True)


class OrderSerializer(BaseSerializer):
    customer = serializers.CharField(max_length=40)
    note = serializers.CharField(required=False, allow_null=True)
    tags = TagSerializer(many=True)
    password = serializers.CharField(write_only=True)
    computed = serializers.SerializerMethodField()


class ModelOrderSerializer(serializers.ModelSerializer):
    note = serializers.CharField(required=False)

    class Meta:
        model = Order
        fields = ["id", "note", "total"]
        read_only_fields = ["id"]
`;
  const VIEWS = `from rest_framework import viewsets
from rest_framework.decorators import action
from .serializers import OrderSerializer, ModelOrderSerializer, TagSerializer


class BaseViewSet(viewsets.ModelViewSet):
    serializer_class = OrderSerializer


class OrderViewSet(BaseViewSet):
    queryset = None

    @action(detail=True, methods=["post"], serializer_class=TagSerializer)
    def tag(self, request, pk=None):
        pass

    @action(detail=False, methods=["get"])
    def summary(self, request):
        pass


class ModelOrderViewSet(viewsets.ModelViewSet):
    serializer_class = ModelOrderSerializer


class DynamicViewSet(viewsets.ModelViewSet):
    def get_serializer_class(self):
        return OrderSerializer
`;
  const URLS = `from django.urls import include, path
from rest_framework.routers import DefaultRouter
from shop import views

router = DefaultRouter()
router.register("orders", views.OrderViewSet)
router.register("model-orders", views.ModelOrderViewSet)
router.register("dynamic", views.DynamicViewSet)

urlpatterns = [path("api/", include(router.urls))]
`;
  const files = {
    'requirements.txt': 'Django>=5.0\ndjangorestframework>=3.15\n',
    'manage.py': 'import django\n',
    'shop/__init__.py': '',
    'shop/serializers.py': SERIALIZERS,
    'shop/views.py': VIEWS,
    'shop/urls.py': URLS,
    'proj/settings.py': 'ROOT_URLCONF = "shop.urls"\nINSTALLED_APPS = ["rest_framework"]\n',
  };

  it('uses the ViewSet serializer (inherited) for requests of POST/PUT/PATCH and responses, actions their own or none', async () => {
    const result = await extract(files);
    const routes = byRoute(result);
    const create = routes.get('POST /api/orders');
    expect(create?.requestShape).toMatchObject({ name: 'OrderSerializer', kind: 'drf-serializer', fieldsComplete: true });
    expect(brief(create?.requestShape)).toEqual([
      'id:IntegerField?', 'customer:CharField', 'note:CharField? null', 'tags:TagSerializer [] ->TagSerializer',
      'password:CharField?', 'computed:SerializerMethodField',
    ]);
    expect(routes.get('GET /api/orders')).not.toHaveProperty('requestShape');
    expect(routes.get('GET /api/orders')?.responseShape?.name).toBe('OrderSerializer');
    expect(routes.get('DELETE /api/orders/<pk>')).not.toHaveProperty('responseShape');
    expect(routes.get('POST /api/orders/<pk>/tag')?.requestShape).toMatchObject({ name: 'TagSerializer', fields: [{ name: 'name' }] });
    expect(routes.get('GET /api/orders/summary')).not.toHaveProperty('responseShape');
    expect(routes.get('GET /api/dynamic')).not.toHaveProperty('responseShape');
    expect(result.shapes?.map((shape) => shape.name)).toEqual(['TagSerializer']);
  });

  it('lists a ModelSerializer by Meta.fields, model fields by name only and incomplete', async () => {
    const shape = byRoute(await extract(files)).get('POST /api/model-orders')?.requestShape;
    expect(shape?.fieldsComplete).toBe(false);
    expect(brief(shape)).toEqual(['id:?', 'note:CharField?', 'total:']);
  });

  it('follows `from . import serializers` and star re-exports, and names the shape by its class', async () => {
    const result = await extract({
      ...files,
      'shop/serializers.py': 'from .serializers_.orders import *\n',
      'shop/serializers_/__init__.py': '',
      'shop/serializers_/orders.py': SERIALIZERS,
      'shop/views.py': 'from rest_framework import viewsets\nfrom . import serializers\n\n\nclass OrderViewSet(viewsets.ModelViewSet):\n    serializer_class = serializers.OrderSerializer\n',
      'shop/urls.py': 'from django.urls import include, path\nfrom rest_framework.routers import DefaultRouter\nfrom shop import views\n\nrouter = DefaultRouter()\nrouter.register("orders", views.OrderViewSet)\n\nurlpatterns = [path("api/", include(router.urls))]\n',
    });
    expect(byRoute(result).get('GET /api/orders')?.responseShape).toMatchObject({
      name: 'OrderSerializer', source: { file: 'shop/serializers_/orders.py', line: 12 }, fieldsComplete: true,
    });
  });
});
