async function adminRoutes(app) {
  app.all('/stats', stats);
}

module.exports = { adminRoutes };
