import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractExpressEndpoints } from '../src/extract/endpoints/express.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-express-factory-'));
  created.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  return root;
}

const describeEntries = (result: Awaited<ReturnType<typeof extractExpressEndpoints>>): string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}${entry.finalPathResolved ? '' : ' (unresolved)'}`).sort();

// Modelled on directus: api/src/app.ts mounts api/src/controllers/auth.ts,
// which mounts routers built by the factories in api/src/auth/drivers/*.ts.
const authRepo = {
  'src/app.ts': `import express from 'express';
import authRouter from './controllers/auth.js';
const app = express();
app.use('/auth', authRouter);
export default app;
`,
  'src/auth/drivers/index.ts': `export * from './local.js';
export * from './oauth2.js';
`,
  'src/auth/drivers/local.ts': `import { Router } from 'express';
export function createLocalAuthRouter(provider: string): Router {
  const router = Router();
  router.use(checkLocalAuthDisabled);
  router.post('/', loginHandler, respond);
  return router;
}
`,
  'src/auth/drivers/oauth2.ts': `import { Router } from 'express';
export function createOAuth2AuthRouter(providerName: string): Router {
  const router = Router();
  router.get('/', redirectHandler);
  router.post('/callback', callbackHandler);
  return router;
}
`,
  'src/controllers/auth.ts': `import { Router } from 'express';
import { createLocalAuthRouter, createOAuth2AuthRouter } from '../auth/drivers/index.js';
const router = Router();
for (const authProvider of getAuthProviders()) {
  let authRouter: Router | undefined;
  switch (authProvider.driver) {
    case 'local':
      authRouter = createLocalAuthRouter(authProvider.name);
      break;
    case 'oauth2':
      authRouter = createOAuth2AuthRouter(authProvider.name);
      break;
  }
  if (!authRouter) continue;
  router.use(\`/login/\${authProvider.name}\`, authRouter);
}
router.use('/login', createLocalAuthRouter(DEFAULT_AUTH_PROVIDER));
router.post('/refresh', refreshHandler);
export default router;
`,
};

describe('Express routers built by factory functions', () => {
  it('mounts every router a switch may assign, under the unresolved template prefix', async () => {
    const result = await extractExpressEndpoints({ root: await repo(authRepo), exclude: [] });
    expect(describeEntries(result)).toEqual([
      'GET /auth/login/{authProvider.name} (unresolved)',
      'POST /auth/login',
      'POST /auth/login/{authProvider.name} (unresolved)',
      'POST /auth/login/{authProvider.name}/callback (unresolved)',
      'POST /auth/refresh',
    ]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['mount-prefix-unresolved']);
  });

  it('links a router returned by a factory declared in the same file', async () => {
    const root = await repo({
      'src/app.ts': `import express from 'express';
const app = express();
const buildHealth = () => {
  const health = express.Router();
  health.get('/live', liveHandler);
  return health;
};
const healthRouter = buildHealth();
app.use('/health', healthRouter);
`,
    });
    const result = await extractExpressEndpoints({ root, exclude: [] });
    expect(describeEntries(result)).toEqual(['GET /health/live']);
    expect(result.gaps).toEqual([]);
  });
});

// Modelled on directus api/src/controllers/graphql.ts, mounted at /graphql.
const graphqlRepo = (controller: string, extra: Record<string, string> = {}): Record<string, string> => ({
  'src/app.ts': `import express from 'express';
import graphqlRouter from './controllers/graphql.js';
const app = express();
app.use('/graphql', graphqlRouter);
`,
  'src/middleware/graphql.ts': `import asyncHandler from '../utils/async-handler.js';
export const parseGraphQL = asyncHandler(async (req, res, next) => { res.locals.params = req.body; return next(); });
`,
  'src/middleware/respond.ts': `import asyncHandler from '../utils/async-handler.js';
export const respond = asyncHandler(async (req, res) => { res.json(res.locals.payload); });
`,
  'src/utils/async-handler.ts': `const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
export default asyncHandler;
`,
  'src/controllers/graphql.ts': controller,
  ...extra,
});

describe('Express use() calls that end the request', () => {
  it('documents use(path, ..., terminalHandler) as an ALL endpoint instead of a mount', async () => {
    const result = await extractExpressEndpoints({
      root: await repo(graphqlRepo(`import { Router } from 'express';
import { parseGraphQL } from '../middleware/graphql.js';
import { respond } from '../middleware/respond.js';
import asyncHandler from '../utils/async-handler.js';
const router = Router();
router.use(checkIsLocked('graphql'));
router.use('/system', parseGraphQL, asyncHandler(async (req, res, next) => { res.locals.payload = 1; return next(); }), respond);
router.use('/', parseGraphQL, asyncHandler(async (req, res, next) => next()), respond);
export default router;
`)),
      exclude: [],
    });
    expect(describeEntries(result)).toEqual(['ALL /graphql', 'ALL /graphql/system']);
    // `router.use(checkIsLocked('graphql'))` comes first in the file, so Express
    // runs it before /system too; it was left out before use() middleware was read.
    expect(result.entries.find((entry) => entry.path === '/graphql/system')?.middleware).toEqual(['checkIsLocked()', 'parseGraphQL', 'asyncHandler()']);
    expect(result.gaps).toEqual([]);
  });

  it('keeps path-scoped middleware that can call next() out of the endpoints', async () => {
    const result = await extractExpressEndpoints({
      root: await repo(graphqlRepo(`import express, { Router } from 'express';
import { parseGraphQL } from '../middleware/graphql.js';
const router = Router();
router.use(cors());
router.use('/system', parseGraphQL);
router.use('/system', (req, res, next) => next());
router.use('/static', express.static('public'));
router.post('/system', handler);
export default router;
`)),
      exclude: [],
    });
    expect(describeEntries(result)).toEqual(['POST /graphql/system']);
  });
});
