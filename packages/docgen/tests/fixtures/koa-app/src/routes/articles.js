const Router = require('@koa/router');

const router = new Router();
router.prefix('/articles');

router.get('/:slug', read);
router.all('/:slug/ping', ping);

module.exports = { articles: router };
