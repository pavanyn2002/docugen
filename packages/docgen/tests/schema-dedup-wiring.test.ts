import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { schemaExtractor } from '../src/extract/schema/index.js';
import { loadConfig } from '../src/config/load.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('a Rails app that dumps both schema.rb and structure.sql', () => {
  // Both files describe the same database. Reading both listed every table
  // twice and reported them as having drifted apart.
  it('lists each table once', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-railsdup-'));
    created.push(root);
    await fs.mkdir(path.join(root, 'db'), { recursive: true });
    await fs.mkdir(path.join(root, 'config'), { recursive: true });
    await fs.writeFile(path.join(root, 'config', 'routes.rb'), 'Rails.application.routes.draw do\nend\n');
    await fs.writeFile(
      path.join(root, 'db', 'schema.rb'),
      'ActiveRecord::Schema[7.1].define(version: 2024_01_01_000000) do\n' +
        '  create_table "users", force: :cascade do |t|\n    t.string "email", null: false\n  end\nend\n',
    );
    await fs.writeFile(
      path.join(root, 'db', 'structure.sql'),
      'CREATE TABLE users (id bigint NOT NULL, email character varying NOT NULL);\n',
    );

    const config = await loadConfig({ root });
    const result = await schemaExtractor.run({ root, config, logger: createLogger({ level: 'error' }) } as never);

    expect(result.entries.map((entry) => entry.name)).toEqual(['users']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('duplicate-table-definition');
  });
});
