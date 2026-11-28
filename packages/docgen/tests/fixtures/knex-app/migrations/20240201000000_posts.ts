import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('posts', (t) => {
    t.uuid('id').primary();
    t.integer('author_id').notNullable();
    t.foreign('author_id').references('users.id');
    t.text('body');
    t.enu('status', ['draft', 'live']).notNullable().defaultTo('draft');
    t.unique(['author_id', 'body']);
  });

  await knex.schema.alterTable('users', (t) => {
    t.dropColumn('legacy_code');
    t.renameColumn('nickname', 'display_name');
    t.string('phone', 20);
  });

  await knex.schema.dropTable('scratch');
  await knex.schema.renameTable('orgs', 'organisations');
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('posts');
}
