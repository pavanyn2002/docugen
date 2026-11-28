import { pgTable, serial } from 'drizzle-orm/pg-core';

export const fakeForTest = pgTable('fake_for_test', {
  id: serial('id').primaryKey(),
});
