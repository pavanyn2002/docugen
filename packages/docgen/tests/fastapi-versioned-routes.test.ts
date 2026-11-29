import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';
import type { FastApiResult } from '../src/extract/endpoints/fastapi.js';
import { resolveDuplicates } from '../src/extract/endpoints/index.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>): Promise<FastApiResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastapi-versions-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return extractFastApiEndpoints({ root, exclude: [] });
}

const duplicates = (result: FastApiResult): number =>
  resolveDuplicates(result.entries.map((entry) => ({ ...entry, application: 'server' }))).duplicateGaps.length;

const HEADER = 'from fastapi import APIRouter\nfrom polar.kit.versioning import version\n\nrouter = APIRouter(prefix="/v1/orders")\n\n';

describe('FastAPI handlers selected by API version', () => {
  // Polar (server/polar/order/endpoints.py): the original handler, then a twin
  // for the same method and path decorated `@version(starting_from=V2027_01)`.
  // finalize_versioned_routes in server/polar/kit/versioning.py removes the
  // twin's versions from the original, so the `Polar-Version` header picks one.
  it('does not report an unversioned handler and its versioned twin as competing', async () => {
    const result = await extract({
      'server/polar/order/endpoints.py':
        HEADER +
        '@router.post("/", status_code=201)\nasync def create(body: OrderCreate) -> Order:\n    ...\n\n\n' +
        '@router.post(\n    "/",\n    name="create",\n    status_code=201,\n)\n' +
        '@version(starting_from=V2027_01)\nasync def create_v2027_01(body: OrderCreateV2027_01) -> Order:\n    ...\n',
    });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['POST /v1/orders', 'POST /v1/orders']);
    expect(result.entries.map((entry) => entry.requestConstrained)).toEqual([true, true]);
    expect(duplicates(result)).toBe(0);
  });

  it('reads the version decorator above the route decorator, and other version names', async () => {
    const result = await extract({
      'server/app.py':
        HEADER +
        '@router.get("/{id}")\nasync def get(id: str):\n    ...\n\n\n' +
        '@versioning.api_version("2")\n@router.get("/{id}")\nasync def get_v2(id: str):\n    ...\n\n\n' +
        '@router.delete("/{id}")\nasync def delete(id: str):\n    ...\n\n\n' +
        '@router.delete("/{id}")\n@versioned\nasync def delete_v2(id: str):\n    ...\n',
    });
    expect(result.entries.every((entry) => entry.requestConstrained === true)).toBe(true);
    expect(duplicates(result)).toBe(0);
  });

  it('still reports two unversioned handlers on one path, versioned twin or not', async () => {
    const result = await extract({
      'server/app.py':
        HEADER +
        '@router.post("/")\nasync def create():\n    ...\n\n\n' +
        '@router.post("/")\nasync def create_again():\n    ...\n\n\n' +
        '@router.post("/")\n@version(starting_from=V2027_01)\nasync def create_v2():\n    ...\n\n\n' +
        '@router.patch("/{id}")\n@cache(ttl=5)\nasync def update(id: str):\n    ...\n\n\n' +
        '@router.patch("/{id}")\nasync def update_again(id: str):\n    ...\n',
    });
    expect(result.entries.filter((entry) => entry.requestConstrained === true).map((entry) => entry.method)).toEqual(['POST']);
    expect(duplicates(result)).toBe(2);
  });
});
