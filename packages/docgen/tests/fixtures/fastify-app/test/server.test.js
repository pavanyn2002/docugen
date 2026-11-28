const fastify = require('fastify')();

fastify.get('/test-only', async () => ({}));
