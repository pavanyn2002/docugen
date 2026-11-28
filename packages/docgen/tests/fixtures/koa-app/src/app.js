const Koa = require('koa');
const Router = require('@koa/router');
const users = require('./routes/users');
const { articles } = require('./routes/articles');

const app = new Koa();
const api = new Router({ prefix: '/api' });

api.get('/public', publicInfo);
api.use(auth);
api.get('/me', me);
api.get('health', '/health', health);
api.use('/users', users.routes(), users.allowedMethods());
api.use(articles.routes());
api.get(computedPath, handler);

const cache = new Map();
cache.get('/not-a-route');

app.use(bodyParser());
app.use(api.routes()).use(api.allowedMethods());

module.exports = app;
