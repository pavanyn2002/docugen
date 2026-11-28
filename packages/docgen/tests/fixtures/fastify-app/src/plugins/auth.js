const fp = require('fastify-plugin');

module.exports = fp(async function (fastify) {
  fastify.decorate('authenticate', async () => {});
  fastify.addHook('onRequest', rateLimit);
});
