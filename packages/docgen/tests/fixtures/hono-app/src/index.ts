import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { books } from './routes/books';
import admin from './routes/admin';

const app = new Hono().basePath('/api');

app.get('/health', (c) => c.text('ok'));
app.use('/admin/*', requireAdmin);
app.use(logger());
app.route('/books', books);
app.route('/admin', admin);
app.on(['GET', 'POST'], '/echo', echo);
app.get(computedPath, handler);
// app.get('/commented', handler);

const cache = new Map<string, string>();
cache.get('/not-a-route');

export default app;
