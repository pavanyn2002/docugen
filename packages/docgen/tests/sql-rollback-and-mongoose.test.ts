import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { sqlDdlProvider } from '../src/extract/schema/sql-ddl.js';
import { mongooseProvider } from '../src/extract/schema/mongoose.js';

const created: string[] = [];

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-sqlroll-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const CREATE_USERS = 'CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(255) NOT NULL);';
const DROP_USERS = 'DROP TABLE users;';

describe('paired SQL migrations', () => {
  // The rollback file sorts right after its migration. Replaying it emptied the schema.
  it.each([
    ['migrations/000001_users.up.sql', 'migrations/000001_users.down.sql'],
    ['migrations/001.do.users.sql', 'migrations/001.undo.users.sql'],
    ['db/migration/V1__users.sql', 'db/migration/U1__users.sql'],
    ['migrations/up/001_users.sql', 'migrations/down/001_users.sql'],
  ])('keeps the table created by %s despite the rollback %s', async (up, down) => {
    const root = await makeRepo({ [up]: CREATE_USERS, [down]: DROP_USERS });
    const result = await sqlDdlProvider.run({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['users']);
  });

  it('still applies a forward migration that drops a table', async () => {
    const root = await makeRepo({
      'migrations/001_users.sql': CREATE_USERS,
      'migrations/002_remove_users.sql': DROP_USERS,
    });
    const result = await sqlDdlProvider.run({ root, exclude: [] });
    expect(result.entries).toEqual([]);
  });
});

describe('Mongoose detection', () => {
  it('does not read a non-Mongoose `new Schema(...)` as a collection', async () => {
    const root = await makeRepo({
      'src/editor.ts':
        "import { Schema } from 'prosemirror-model';\n" +
        'export const documentSchema = new Schema({ nodes: { doc: { content: "block+" } } });\n',
    });
    const result = await mongooseProvider.run({ root, exclude: [] });
    expect(result.entries).toEqual([]);
  });

  it('still reads a Mongoose schema', async () => {
    const root = await makeRepo({
      'src/user.ts':
        "import mongoose, { Schema } from 'mongoose';\n" +
        'const userSchema = new Schema({ email: { type: String, required: true } });\n' +
        "export const User = mongoose.model('User', userSchema);\n",
    });
    const result = await mongooseProvider.run({ root, exclude: [] });
    expect(result.entries).toHaveLength(1);
  });
});
