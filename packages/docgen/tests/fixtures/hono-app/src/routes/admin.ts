import { Hono } from 'hono';

const admin = new Hono();

admin.use(audit);
admin.delete('/users/:id', removeUser);

export default admin;
