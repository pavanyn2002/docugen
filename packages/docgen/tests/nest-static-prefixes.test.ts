import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractNestEndpoints } from '../src/extract/endpoints/nest.js';
import { aliasCandidates, loadPathAliases } from '../src/util/tsconfig.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-nest-prefix-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

async function extract(files: Record<string, string>) {
  const root = await repository(files);
  return extractNestEndpoints({ root, exclude: ['**/node_modules/**'] });
}

const rows = (entries: readonly { method: string; path: string }[]) =>
  entries.map((entry) => `${entry.method} ${entry.path}`).sort();

const controller = (imports: string, argument: string, extra = '') =>
  `import { Controller, Get, Post } from '@nestjs/common';\n${imports}\n` +
  `@Controller(${argument})\nexport class ThingController {\n  @Get(':id') one() {}\n  @Post() create() {}\n${extra}}\n`;

describe('BUG-001: NestJS controller prefixes resolved from constants', () => {
  // immich 6563fa6: `server/tsconfig.json` has `baseUrl: "./"` and no `paths`,
  // and the controllers import `RouteKey` from 'src/enum'. TypeScript resolves
  // that bare specifier against baseUrl; docgen did not, and the 30 asset and
  // user routes were listed under no prefix at all.
  it('resolves an enum imported through baseUrl alone (no paths)', async () => {
    const result = await extract({
      'server/package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'server/tsconfig.json': '{"compilerOptions":{"baseUrl":"./"}}',
      'server/src/enum.ts': "export enum RouteKey {\n  ASSET = 'assets',\n  USER = 'users',\n}\n",
      'server/src/controllers/asset.controller.ts': controller("import { RouteKey } from 'src/enum';", 'RouteKey.ASSET'),
      'server/src/controllers/user.controller.ts': controller("import { RouteKey } from 'src/enum';", 'RouteKey.USER'),
    });
    expect(rows(result.entries)).toEqual(['GET /assets/:id', 'GET /users/:id', 'POST /assets', 'POST /users']);
    expect(result.entries.every((entry) => entry.certainty === 'high' && entry.finalPathResolved !== false)).toBe(true);
    expect(result.gaps.filter((gap) => gap.kind === 'controller-prefix-not-literal')).toEqual([]);
  });

  it('inherits baseUrl from an extended config and resolves against the declaring config', async () => {
    const root = await repository({
      'tsconfig.base.json': '{"compilerOptions":{"baseUrl":"./packages/api"}}',
      'packages/api/tsconfig.json': '{"extends":"../../tsconfig.base.json","compilerOptions":{"strict":true}}',
      'packages/api/src/enum.ts': '',
    });
    const aliases = await loadPathAliases(root);
    expect(aliasCandidates('src/enum', aliases, 'packages/api/src/a.ts')).toContain('packages/api/src/enum');
  });

  it('uses the baseUrl fallback only when no paths pattern matches, as TypeScript does', async () => {
    const root = await repository({
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["lib/*"]}}}',
    });
    const aliases = await loadPathAliases(root);
    expect(aliasCandidates('@app/x', aliases)).toEqual(['lib/x']);
    expect(aliasCandidates('src/y', aliases)).toEqual(['src/y']);
  });

  it('resolves aliased imports, re-exports and namespace imports', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/routes/keys.ts': "export enum Keys { Album = 'albums' }\nexport const PREFIX = 'v1';\n",
      'src/routes/index.ts': "export { Keys as RouteKeys, PREFIX } from './keys';\nexport * from './more';\n",
      'src/routes/more.ts': "export const ORDERS = 'orders';\n",
      'src/a.controller.ts': controller("import { RouteKeys as RK } from './routes';", 'RK.Album'),
      'src/b.controller.ts': controller("import * as routes from './routes/keys';", 'routes.Keys.Album + "-ns"'),
      'src/c.controller.ts': controller("import { ORDERS } from './routes';", 'ORDERS'),
      'src/d.controller.ts': controller("import * as R from './routes/keys';", '`${R.PREFIX}/things`'),
    });
    expect(rows(result.entries)).toEqual([
      'GET /albums-ns/:id', 'GET /albums/:id', 'GET /orders/:id', 'GET /v1/things/:id',
      'POST /albums', 'POST /albums-ns', 'POST /orders', 'POST /v1/things',
    ]);
  });

  it('resolves as-const objects, template literals and nested constants', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/routes.ts':
        "const API = 'api';\nconst VERSION = `${API}/v2`;\n" +
        "export const ROUTES = { users: `${VERSION}/users`, admin: { root: 'admin' } } as const;\n" +
        "export enum Nested { Base = 'base', Child = `${Nested.Base}/child` }\n",
      'src/a.controller.ts': controller("import { ROUTES } from './routes';", 'ROUTES.users'),
      'src/b.controller.ts': controller("import { ROUTES } from './routes';", "{ path: ROUTES['admin'].root }"),
      'src/c.controller.ts': controller("import { Nested } from './routes';", 'Nested.Child'),
    });
    expect(rows(result.entries)).toEqual([
      'GET /admin/:id', 'GET /api/v2/users/:id', 'GET /base/child/:id',
      'POST /admin', 'POST /api/v2/users', 'POST /base/child',
    ]);
  });

  it('resolves a verb decorator path given as a constant', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/paths.ts': "export const ById = ':id/details';\n",
      'src/a.controller.ts':
        "import { Controller, Get } from '@nestjs/common';\nimport { ById } from './paths';\n" +
        "@Controller('things')\nexport class A {\n  @Get(ById) one() {}\n  @Get(['x', 'y']) two() {}\n}\n",
    });
    expect(rows(result.entries)).toEqual(['GET /things/:id/details', 'GET /things/x', 'GET /things/y']);
  });

  it('resolves const enums, destructured constants, default exports and arrays of constants', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/routes.ts':
        "export const enum K { A = 'ka' }\nconst ALL = { users: 'users', nested: { deep: 'deep' } } as const;\n" +
        "export const { users: USERS, nested: { deep } } = ALL;\nexport default { root: 'root' };\n",
      'src/a.controller.ts': controller("import { K } from './routes';", 'K.A'),
      'src/b.controller.ts': controller("import { USERS, deep } from './routes';", '[USERS, deep]'),
      'src/c.controller.ts': controller("import R from './routes';", 'R.root'),
    });
    expect(rows(result.entries.filter((entry) => entry.method === 'POST'))).toEqual(['POST /deep', 'POST /ka', 'POST /root', 'POST /users']);
  });

  it('resolves a constant from a workspace package', async () => {
    const result = await extract({
      'package.json': '{"private":true,"workspaces":["packages/*","apps/*"]}',
      'packages/contracts/package.json': '{"name":"@acme/contracts","main":"dist/index.js"}',
      'packages/contracts/src/index.ts': "export * from './routes';\n",
      'packages/contracts/src/routes.ts': "export enum Route { Orders = 'orders' }\n",
      'apps/api/package.json': '{"dependencies":{"@nestjs/core":"10","@acme/contracts":"*"}}',
      'apps/api/src/a.controller.ts': controller("import { Route } from '@acme/contracts';", 'Route.Orders'),
    });
    expect(rows(result.entries)).toEqual(['GET /orders/:id', 'POST /orders']);
  });

  it('never replaces an unresolved prefix with an empty one', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/a.controller.ts': controller("import { prefixFor } from 'some-package';", "prefixFor('assets')"),
    });
    expect(rows(result.entries)).toEqual(["GET /${prefixFor('assets')}/:id", "POST /${prefixFor('assets')}"]);
    for (const entry of result.entries) {
      expect(entry.certainty).toBe('low');
      expect(entry.finalPathResolved).toBe(false);
      expect(entry.params).toEqual(entry.path.endsWith(':id') ? ['id'] : []);
    }
    const gap = result.gaps.find((item) => item.kind === 'controller-prefix-not-literal');
    expect(gap).toMatchObject({
      framework: 'nestjs',
      expression: "prefixFor('assets')",
      certainty: 'low',
      affects: ['ThingController'],
      source: { file: 'src/a.controller.ts', line: 3 },
    });
  });

  it('reports an unresolved verb path with the handler it affects', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/a.controller.ts':
        "import { Controller, Get } from '@nestjs/common';\nimport { dynamic } from 'elsewhere';\n" +
        "@Controller('things')\nexport class A {\n  @Get(dynamic.path) one() {}\n}\n",
    });
    expect(rows(result.entries)).toEqual(['GET /things/${dynamic.path}']);
    expect(result.entries[0]).toMatchObject({ certainty: 'low', finalPathResolved: false });
    expect(result.gaps.find((gap) => gap.kind === 'route-path-not-literal')).toMatchObject({
      expression: 'dynamic.path',
      affects: ['A.one'],
    });
  });

  it('stops on circular constants instead of looping', async () => {
    const result = await extract({
      'package.json': '{"dependencies":{"@nestjs/core":"10"}}',
      'src/a.ts': "import { B } from './b';\nexport const A = B;\n",
      'src/b.ts': "import { A } from './a';\nexport const B = A;\n",
      'src/x.controller.ts': controller("import { A } from './a';", 'A'),
    });
    expect(rows(result.entries)).toEqual(['GET /${A}/:id', 'POST /${A}']);
    expect(result.gaps.some((gap) => gap.kind === 'controller-prefix-not-literal' && gap.expression === 'A')).toBe(true);
  });
});
