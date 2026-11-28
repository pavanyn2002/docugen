import { Hono } from 'hono';

const app = new Hono();
app.get('/test-only', (c) => c.text('x'));
