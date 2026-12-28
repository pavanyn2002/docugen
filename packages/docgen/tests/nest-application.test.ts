import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractNestEndpoints } from '../src/extract/endpoints/nest.js';
import { resolveDuplicates } from '../src/extract/endpoints/index.js';
import { aliasCandidates, loadPathAliases } from '../src/util/tsconfig.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-nest-app-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

// The shape of immich's server package: a package tsconfig maps `src/*`,
// controller prefixes come from an enum, `setGlobalPrefix('api', { exclude })`
// takes an imported array, an APP_GUARD protects the API app, and a second root
// module, booted only in maintenance mode, serves overlapping paths.
const IMMICH = {
  'package.json': '{"private":true}',
  'server/package.json': '{"name":"server","dependencies":{"@nestjs/core":"10"}}',
  'server/tsconfig.json': '{"compilerOptions":{"baseUrl":"./","paths":{"src/*":["./src/*"]}}}',
  'server/src/enum.ts': "export enum RouteKey { Asset = 'assets', User = 'users' }\n",
  'server/src/constants.ts': "export const excludePaths = ['/.well-known/immich', '/custom.css'];\n",
  'server/src/controllers/asset.controller.ts':
    "import { Controller, Get, Delete } from '@nestjs/common';\nimport { RouteKey } from 'src/enum.js';\n" +
    "@Controller(RouteKey.Asset)\nexport class AssetController {\n  @Get(':id') get() {}\n  @Delete() remove() {}\n}\n",
  'server/src/controllers/app.controller.ts':
    "import { Controller, Get } from '@nestjs/common';\n@Controller()\nexport class AppController {\n  @Get('.well-known/immich') wellKnown() {}\n  @Get('server/ping') ping() {}\n}\n",
  'server/src/controllers/index.ts':
    "import { AssetController } from 'src/controllers/asset.controller.js';\nimport { AppController } from 'src/controllers/app.controller.js';\n" +
    'export const controllers = [AssetController, AppController];\n',
  'server/src/maintenance/maintenance.controller.ts':
    "import { Controller, Get } from '@nestjs/common';\n@Controller('server')\nexport class MaintenanceController {\n  @Get('ping') ping() {}\n}\n",
  'server/src/app.module.ts':
    "import { Module } from '@nestjs/common';\nimport { APP_GUARD } from '@nestjs/core';\nimport { controllers } from 'src/controllers/index.js';\n" +
    "import { MaintenanceController } from 'src/maintenance/maintenance.controller.js';\nimport { AuthGuard } from 'src/auth.guard.js';\n" +
    'const apiMiddleware = [{ provide: APP_GUARD, useClass: AuthGuard }];\n' +
    '@Module({ controllers: [...controllers], providers: [...apiMiddleware] })\nexport class ApiModule {}\n' +
    '@Module({ controllers: [MaintenanceController] })\nexport class MaintenanceModule {}\n',
  'server/src/workers/api.ts':
    "import { NestFactory } from '@nestjs/core';\nimport { ApiModule } from 'src/app.module.js';\nimport { excludePaths } from 'src/constants.js';\n" +
    "export async function bootstrap() {\n  const app = await NestFactory.create(ApiModule);\n  app.setGlobalPrefix('api', { exclude: excludePaths });\n}\n",
  'server/src/workers/maintenance.ts':
    "import { NestFactory } from '@nestjs/core';\nimport { MaintenanceModule } from 'src/app.module.js';\n" +
    "export async function bootstrap() {\n  const app = await NestFactory.create(MaintenanceModule);\n}\n",
};

describe('Nest applications', () => {
  it('reads enum prefixes, the global prefix and its exclusions, root modules and global guards', async () => {
    const root = await repository(IMMICH);
    const result = await extractNestEndpoints({ root, exclude: [] });
    const rows = result.entries
      .map((entry) => `${entry.method} ${entry.path} ${entry.application ?? '-'} [${entry.middleware.join(',')}]`)
      .sort();
    expect(rows).toEqual([
      'DELETE /api/assets ApiModule [AuthGuard (global)]',
      'GET /.well-known/immich ApiModule [AuthGuard (global)]',
      'GET /api/assets/:id ApiModule [AuthGuard (global)]',
      // Maintenance mode is its own application; the global prefix is the API app's call,
      // but both live in one package, so the prefix applies to both (as in immich).
      'GET /api/server/ping ApiModule [AuthGuard (global)]',
      'GET /api/server/ping MaintenanceModule []',
    ].sort());
    expect(result.gaps).toEqual([]);
    // Different applications never compete.
    const scoped = result.entries.map((entry) => ({ ...entry, application: `server (${entry.application ?? 'server'})` }));
    expect(resolveDuplicates(scoped).duplicateGaps).toEqual([]);
  });

  it('reports a global prefix it cannot evaluate', async () => {
    const root = await repository({
      'package.json': '{"name":"api"}',
      'src/main.ts':
        "import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\n" +
        'async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n  app.setGlobalPrefix(process.env.API_GLOBAL_PREFIX);\n}\n',
      'src/app.module.ts': "import { Module } from '@nestjs/common';\nimport { Items } from './items';\n@Module({ controllers: [Items] })\nexport class AppModule {}\n",
      'src/items.ts': "import { Controller, Get } from '@nestjs/common';\n@Controller('items')\nexport class Items { @Get() list() {} }\n",
    });
    const result = await extractNestEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => [entry.path, entry.finalPathResolved])).toEqual([['/items', false]]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['nest-global-prefix-unresolved']);
  });
});

describe('tsconfig paths in monorepo packages', () => {
  it('applies a package tsconfig alias only to files inside that package', async () => {
    const root = await repository({
      'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./web/*"]}}}',
      'server/tsconfig.json': '{"compilerOptions":{"baseUrl":"./","paths":{"src/*":["./src/*"]}}}',
    });
    const aliases = await loadPathAliases(root);
    expect(aliasCandidates('src/enum.js', aliases, 'server/src/a.ts')).toEqual(['server/src/enum.js']);
    expect(aliasCandidates('src/enum.js', aliases, 'web/src/a.ts')).toEqual([]);
    // server's own baseUrl is tried first (TypeScript would use only that config
    // for server files); the root alias stays a lower-priority candidate.
    expect(aliasCandidates('@/x', aliases, 'server/src/a.ts')).toEqual(['server/@/x', 'web/x']);
  });
});

describe('Nest guards that decide per route from metadata', () => {
  // immich: the global AuthGuard injects a Reflector and lets a route through
  // when it carries `@Authenticated({ public: true })`. Showing only
  // "AuthGuard (global)" on POST /api/auth/login implied a login was required.
  it('labels a metadata-reading global guard and lists each route\'s metadata decorators', async () => {
    const root = await repository({
      'package.json': '{"name":"api","dependencies":{"@nestjs/core":"10"}}',
      'src/main.ts':
        "import { NestFactory } from '@nestjs/core';\nimport { AppModule } from './app.module';\n" +
        'async function bootstrap() {\n  const app = await NestFactory.create(AppModule);\n}\n',
      'src/app.module.ts':
        "import { Module } from '@nestjs/common';\nimport { APP_GUARD } from '@nestjs/core';\nimport { Auth } from './auth';\nimport { AuthGuard, AuditGuard } from './guards';\n" +
        '@Module({ controllers: [Auth], providers: [{ provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_GUARD, useClass: AuditGuard }] })\nexport class AppModule {}\n',
      'src/guards.ts':
        "import { CanActivate, Injectable } from '@nestjs/common';\nimport { Reflector } from '@nestjs/core';\nimport { readOptions } from './options';\n" +
        '@Injectable()\nexport class AuthGuard implements CanActivate {\n  constructor(private reflector: Reflector) {}\n' +
        '  canActivate(context) { return readOptions(this.reflector, context).public === true; }\n}\n' +
        '@Injectable()\nexport class AuditGuard implements CanActivate {\n  canActivate() { return true; }\n}\n',
      'src/decorators.ts':
        "import { SetMetadata, applyDecorators } from '@nestjs/common';\nimport { ApiBearerAuth } from '@nestjs/swagger';\n" +
        "export const Public = () => SetMetadata('isPublic', true);\n" +
        "export function Roles(...roles: string[]) {\n  return applyDecorators(SetMetadata('roles', roles), ApiBearerAuth());\n}\n" +
        "export const Documented = () => ApiBearerAuth();\n",
      'src/auth.ts':
        "import { Controller, Get, Post, SetMetadata } from '@nestjs/common';\nimport { Public, Roles, Documented } from './decorators';\n" +
        "@Controller('auth')\n@Roles('member')\nexport class Auth {\n" +
        "  @Post('login')\n  @Public()\n  login() {}\n" +
        "  @Get('admin')\n  @Roles('admin')\n  @Documented()\n  admin() {}\n" +
        "  @Get('flag')\n  @SetMetadata('feature',\n    'beta')\n  flag() {}\n}\n",
    });
    const result = await extractNestEndpoints({ root, exclude: [] });
    const rows = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(rows).toEqual({
      'POST /auth/login': ['AuditGuard (global)', 'AuthGuard (global, reads route metadata)', "@Public()", "@Roles('member')"],
      'GET /auth/admin': ['AuditGuard (global)', 'AuthGuard (global, reads route metadata)', "@Roles('admin')", "@Roles('member')"],
      // Written across two lines in the source; shown on one.
      'GET /auth/flag': ['AuditGuard (global)', 'AuthGuard (global, reads route metadata)', "@Roles('member')", "@SetMetadata('feature', 'beta')"],
    });
  });
});
