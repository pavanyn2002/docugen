const Router = require('@koa/router');

const router = new Router();

router.get('/', list);
router.post('/', validate(CreateUser), requireAdmin, create);
router.del('/:id', remove);
// router.get('/commented', handler);

module.exports = router;
