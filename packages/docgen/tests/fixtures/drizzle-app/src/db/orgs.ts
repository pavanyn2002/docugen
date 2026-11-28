import { pgTable, serial, varchar } from 'drizzle-orm/pg-core';

export const orgs = pgTable('organisations', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 120 }).notNull(),
});
