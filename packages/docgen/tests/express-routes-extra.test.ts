import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractExpressEndpoints } from '../src/extract/endpoints/express.js';
import { stripParamPatterns } from '../src/extract/endpoints/paths.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-express-extra-'));
  created.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  return root;
}

const routes = async (root: string): Promise<string[]> =>
  (await extractExpressEndpoints({ root, exclude: [] })).entries.map((entry) => `${entry.method} ${entry.path}`).sort();

// Modelled on directus' api/src/controllers, mounted from api/src/app.ts.
const app = `import express from 'express';
import itemsRouter from './controllers/items.js';
const app = express();
app.use('/items', itemsRouter);
export default app;
`;

describe('Express routes directus exposed', () => {
  it('documents router.search() as SEARCH', async () => {
    const root = await repo({
      'src/app.ts': app,
      'src/controllers/items.ts': `import express from 'express';
const router = express.Router();
router.search('/', validateBatch('read'), readHandler, respond);
router.get('/', readHandler, respond);
export default router;
`,
    });
    expect(await routes(root)).toEqual(['GET /items', 'SEARCH /items']);
  });

  it('evaluates template-literal paths through imported constants and drops parameter patterns', async () => {
    const root = await repo({
      'src/constants.ts': `export const UUID_REGEX = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';\n`,
      'src/app.ts': app,
      'src/controllers/items.ts': `import express from 'express';
import { UUID_REGEX } from '../constants.js';
const router = express.Router();
const BASE = '/registry';
router.get(\`/trigger/:pk(\${UUID_REGEX})\`, handler, respond);
router.patch(
  \`\${BASE}/account/:pk(\${UUID_REGEX})\`,
  handler,
);
router.delete('/:id(\\\\d+)', handler);
export default router;
`,
    });
    const result = await extractExpressEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`).sort()).toEqual([
      'DELETE /items/:id',
      'GET /items/trigger/:pk',
      'PATCH /items/registry/account/:pk',
    ]);
    expect(result.entries.find((entry) => entry.method === 'GET')?.params).toEqual(['pk']);
    expect(result.gaps.filter((gap) => gap.kind === 'route-path-unresolved')).toEqual([]);
  });

  it('keeps the path when only a parameter pattern is unknown', async () => {
    const root = await repo({
      'src/app.ts': app,
      'src/controllers/items.ts': `import express from 'express';
const router = express.Router();
router.get(\`/:pk(\${process.env.PATTERN})\`, handler);
export default router;
`,
    });
    expect(await routes(root)).toEqual(['GET /items/:pk']);
  });

  it('reports a path it cannot evaluate instead of dropping it silently', async () => {
    const root = await repo({
      'src/app.ts': app,
      'src/controllers/items.ts': `import express from 'express';
const router = express.Router();
export function register(pathCopied: string) {
  router.get(pathCopied, handler);
  router.post(\`/\${pathCopied}/run\`, handler);
}
router.get('/', handler);
export default router;
`,
    });
    const result = await extractExpressEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['GET /items']);
    const unresolved = result.gaps.filter((gap) => gap.kind === 'route-path-unresolved');
    expect(unresolved.map((gap) => gap.source?.line).sort()).toEqual([4, 5]);
    expect(unresolved[0]?.message).toContain('pathCopied');
  });

  it('still reads app.get(setting) as a setting, not a route', async () => {
    const root = await repo({
      'src/app.ts': `import express from 'express';
const app = express();
const mode = app.get(SETTING);
app.get('/health', handler);
`,
    });
    const result = await extractExpressEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['GET /health']);
    expect(result.gaps.filter((gap) => gap.kind === 'route-path-unresolved')).toEqual([]);
  });

  it('ignores routers built in test files', async () => {
    const root = await repo({
      'src/app.ts': app,
      'src/controllers/items.ts': `import express from 'express';
const router = express.Router();
router.get('/', handler);
export default router;
`,
      // directus' assets.test.ts mounts the real router on a throwaway app.
      'src/controllers/items.test.ts': `import express from 'express';
const app = express();
app.get('/:pk', handler);
`,
      'src/__tests__/server.ts': `import express from 'express';
const app = express();
app.get('/fake', handler);
`,
    });
    expect(await routes(root)).toEqual(['GET /items']);
  });
});

describe('stripParamPatterns', () => {
  it('removes nested and escaped patterns but keeps optional markers', () => {
    expect(stripParamPatterns('/:pk([0-9a-f]{8}-(?:x|y))/next')).toBe('/:pk/next');
    expect(stripParamPatterns('/:id(\\d+)?')).toBe('/:id?');
    expect(stripParamPatterns('/a/:b/c')).toBe('/a/:b/c');
    expect(stripParamPatterns('/:x(\\))')).toBe('/:x');
    expect(stripParamPatterns('/:broken(abc')).toBe('/:broken(abc');
  });
});
