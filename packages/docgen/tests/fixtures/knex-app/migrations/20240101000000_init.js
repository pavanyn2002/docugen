exports.up = function (knex) {
  return knex.schema
    .createTable('orgs', function (table) {
      table.increments('id');
      table.string('name', 120).notNullable();
    })
    .createTable('users', (table) => {
      table.increments('id');
      table.string('email', 255).notNullable().unique();
      table.string('nickname');
      table.integer('org_id').unsigned().references('id').inTable('orgs').onDelete('CASCADE');
      table.boolean('is_active').notNullable().defaultTo(true);
      table.string('legacy_code');
      table.timestamps(true, true);
      table.index(['org_id', 'email'], 'users_org_email_idx');
    })
    .createTable('scratch', (table) => {
      table.increments('id');
    });
};

exports.down = function (knex) {
  return knex.schema.dropTable('scratch').dropTable('users').dropTable('orgs').createTable('never', (t) => {
    t.increments('id');
  });
};
