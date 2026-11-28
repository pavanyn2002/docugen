exports.up = async function (knex) {
  await knex.raw('CREATE EXTENSION IF NOT EXISTS pgcrypto');
  for (const name of ['a', 'b']) {
    await knex.schema.createTable(`shard_${name}`, (t) => {
      t.increments('id');
    });
  }
  await knex.schema.withSchema('audit').createTable('events', (t) => {
    t.bigIncrements('id');
    t.string(columnName());
    t.jsonb('payload');
  });
};

exports.down = async function () {};
