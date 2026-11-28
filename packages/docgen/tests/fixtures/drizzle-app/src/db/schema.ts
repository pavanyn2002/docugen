import { relations, sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgSchema,
  pgTable,
  pgTableCreator,
  pgView,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';
import { orgs } from './orgs';
import { tenantTable } from './helpers';

export const roleEnum = pgEnum('user_role', ['admin', 'member']);

const timestamps = {
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at'),
};

export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    displayName: text('display_name'),
    role: roleEnum('role').notNull().default('member'),
    isActive: boolean('is_active').notNull().default(true),
    orgId: integer('org_id').references(() => orgs.id),
    managerId: integer('manager_id').references(() => missingTable.id),
    ...timestamps,
  },
  (t) => [index('users_org_idx').on(t.orgId), uniqueIndex('users_email_org_key').on(t.email, t.orgId)],
);

export const posts = pgTable('posts', {
  id: serial('id').primaryKey(),
  authorId: integer('author_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text().notNull(),
  slug: slugColumn(),
});

export const postTags = pgTable(
  'post_tags',
  {
    postId: integer('post_id').notNull(),
    tag: varchar('tag', { length: 40 }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.postId, table.tag] }),
  }),
);

export const usersRelations = relations(users, ({ one, many }) => ({
  posts: many(posts),
  org: one(orgs, { fields: [users.orgId], references: [orgs.id] }),
}));

const auth = pgSchema('auth');

export const sessions = auth.table('sessions', {
  token: text('token').primaryKey(),
});

const createTable = pgTableCreator((name) => `app_${name}`);

export const audits = createTable('audits', {
  id: serial('id').primaryKey(),
});

const dynamicTable = pgTableCreator(prefixFromEnv);

export const dynamicRows = dynamicTable('rows', {
  id: serial('id').primaryKey(),
});

export const computedName = pgTable(TABLE_NAME, {
  id: serial('id').primaryKey(),
});

// A helper with the same shape that is not Drizzle's must not become a table.
export const tenants = tenantTable('tenants', {
  id: serial('id').primaryKey(),
});

export const activeUsers = pgView('active_users', {
  id: integer('id'),
  email: varchar('email', { length: 255 }),
}).as(sql`select id, email from users where is_active`);

// export const commentedOut = pgTable('commented_out', { id: serial('id') });
