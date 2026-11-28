import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';

export const books = new Hono()
  .get('/', listBooks)
  .post('/', zValidator('json', CreateBook), createBook)
  .get('/:id{[0-9]+}', readBook);
