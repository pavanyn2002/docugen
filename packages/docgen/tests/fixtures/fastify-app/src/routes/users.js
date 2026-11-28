module.exports = async function (fastify, opts) {
  fastify.addHook('preHandler', fastify.authenticate);

  fastify.get('/', listUsers);
  fastify.get('/:id', { preValidation: [checkId] }, getUser);
  fastify.post('/', { schema: { body: CreateUser }, onRequest: fastify.csrf }, createUser);

  fastify.register(
    async function (child) {
      child.delete('/:id', removeUser);
    },
    { prefix: '/danger' },
  );
};
