import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractNestEndpoints } from '../src/extract/endpoints/nest.js';
import { parseNestMiddleware } from '../src/extract/endpoints/nest-middleware.js';

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-nestmw-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const CONTROLLER = `
import { Controller, Get, Post, Delete } from '@nestjs/common';

@Controller('articles')
export class ArticleController {
  @Get() findAll() {}
  @Get('feed') feed() {}
  @Post() create() {}
  @Delete(':slug') remove() {}
}
`;

const CATS = `
import { Controller, Get } from '@nestjs/common';

@Controller('cats')
export class CatsController {
  @Get() list() {}
}
`;

const MODULE = `
export class ArticleModule {
  configure(consumer) {
    consumer
      .apply(AuthMiddleware)
      .forRoutes(
        { path: 'articles/feed', method: RequestMethod.GET },
        { path: 'articles', method: RequestMethod.POST },
        { path: 'articles/:slug', method: RequestMethod.DELETE },
      );
    consumer.apply(LoggerMiddleware, AuditMiddleware).forRoutes(CatsController);
    consumer.apply(Tracing).forRoutes(routesFromConfig());
  }
}
`;

describe('NestJS middleware bound in a module', () => {
  const files = {
    'src/article/article.controller.ts': CONTROLLER,
    'src/cats/cats.controller.ts': CATS,
    'src/article/article.module.ts': MODULE,
  };

  const middlewareOf = async (method: string, routePath: string): Promise<readonly string[] | undefined> => {
    const result = await extractNestEndpoints({ root: await makeRepo(files), exclude: [] });
    return result.entries.find((entry) => entry.method === method && entry.path === routePath)?.middleware;
  };

  it('marks the endpoints a route object names', async () => {
    expect(await middlewareOf('POST', '/articles')).toEqual(['AuthMiddleware']);
    expect(await middlewareOf('GET', '/articles/feed')).toEqual(['AuthMiddleware']);
    expect(await middlewareOf('DELETE', '/articles/:slug')).toEqual(['AuthMiddleware']);
  });

  it('leaves an endpoint with the same path but another method unmarked', async () => {
    expect(await middlewareOf('GET', '/articles')).toEqual([]);
  });

  it('marks every endpoint of a controller named as the target', async () => {
    expect(await middlewareOf('GET', '/cats')).toEqual(['AuditMiddleware', 'LoggerMiddleware']);
  });

  it('reports a computed target instead of guessing what it covers', async () => {
    const result = await extractNestEndpoints({ root: await makeRepo(files), exclude: [] });
    expect(result.gaps.map((gap) => gap.kind)).toContain('nest-middleware-target-unresolved');
  });

  it('reads wildcard string targets', () => {
    const scan = parseNestMiddleware('app.module.ts', "consumer.apply(Auth).forRoutes('admin/*', '*');");
    expect(scan.bindings.map(({ middleware, path: target }) => ({ middleware, path: target }))).toEqual([
      { middleware: ['Auth'], path: '/admin/*' },
      { middleware: ['Auth'], path: '/*' },
    ]);
  });

  // Marking an excluded login route as protected is the exact error an API
  // reference must not make.
  it('leaves routes carved out with exclude() unmarked', async () => {
    const root = await makeRepo({
      'src/article/article.controller.ts': CONTROLLER,
      'src/app.module.ts': `
        export class AppModule {
          configure(consumer) {
            consumer
              .apply(AuthMiddleware)
              .exclude({ path: 'articles/feed', method: RequestMethod.GET }, 'articles/:slug')
              .forRoutes('*');
          }
        }`,
    });
    const result = await extractNestEndpoints({ root, exclude: [] });
    const guard = (method: string, routePath: string): readonly string[] | undefined =>
      result.entries.find((entry) => entry.method === method && entry.path === routePath)?.middleware;

    expect(guard('GET', '/articles/feed')).toEqual([]);
    expect(guard('DELETE', '/articles/:slug')).toEqual([]);
    expect(guard('POST', '/articles')).toEqual(['AuthMiddleware']);
  });

  it('marks nothing and says so when the exclude list is computed', async () => {
    const root = await makeRepo({
      'src/article/article.controller.ts': CONTROLLER,
      'src/app.module.ts':
        "export class AppModule { configure(c) { c.apply(Auth).exclude(...PUBLIC_ROUTES).forRoutes('*'); } }",
    });
    const result = await extractNestEndpoints({ root, exclude: [] });

    expect(result.entries.every((entry) => entry.middleware.length === 0)).toBe(true);
    expect(result.gaps.map((gap) => gap.kind)).toContain('nest-middleware-target-unresolved');
  });

  it('reports a forRoutes identifier that is not a controller', async () => {
    const root = await makeRepo({
      'src/article/article.controller.ts': CONTROLLER,
      'src/app.module.ts': 'export class AppModule { configure(c) { c.apply(Auth).forRoutes(ADMIN_PATH); } }',
    });
    const result = await extractNestEndpoints({ root, exclude: [] });

    expect(result.gaps.some((gap) => gap.message.includes('ADMIN_PATH'))).toBe(true);
  });
});
