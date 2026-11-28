const fastify = require('fastify')({ logger: true });
const autoload = require('@fastify/autoload');
const cors = require('@fastify/cors');
const path = require('node:path');
const usersRoutes = require('./routes/users');
const { adminRoutes } = require('./routes/admin');
const client = require('./client');

fastify.register(cors);
fastify.register(require('./plugins/auth'));
fastify.register(usersRoutes, { prefix: '/api/users' });
fastify.register(adminRoutes, { prefix: '/admin' });
fastify.register(require('./routes/dynamic'), { prefix: computePrefix() });
fastify.register(autoload, { dir: path.join(__dirname, 'auto') });

fastify.get('/health', async () => ({ ok: true }));
// fastify.get('/commented', handler);
client.get('/not-a-route');
fastify.get(dynamicPath, handler);
fastify.route({
  method: ['GET', 'POST'],
  url: '/search',
  preHandler: [fastify.authenticate, audit],
  schema: { body: SearchBody },
  handler: search,
});

fastify.listen({ port: 3000 });
