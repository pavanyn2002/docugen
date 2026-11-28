exports.up = function (knex) {
  return knex.schema.createTable('test_only', (t) => {
    t.increments('id');
  });
};
