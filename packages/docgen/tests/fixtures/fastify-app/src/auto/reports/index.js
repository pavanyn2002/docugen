module.exports = async function (fastify) {
  fastify.get('/daily', dailyReport);
};
