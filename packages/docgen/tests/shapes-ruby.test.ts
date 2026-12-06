import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractRubyEndpoints } from '../src/extract/endpoints/ruby.js';
import type { EndpointEntry } from '../src/types/entries.js';

const created: string[] = [];
afterAll(async () => {
  await Promise.all(created.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function entries(controller: string): Promise<readonly EndpointEntry[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-rb-'));
  created.push(dir);
  const files: Record<string, string> = {
    'config/routes.rb': 'Rails.application.routes.draw do\n  resources :users, only: [:create, :update]\n  post "/search", to: "users#search"\n  post "/bulk", to: "users#bulk"\nend\n',
    'app/controllers/users_controller.rb': controller,
  };
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), contents, 'utf8');
  }
  return (await extractRubyEndpoints({ root: dir, exclude: [] })).entries;
}

function shapeOf(list: readonly EndpointEntry[], method: string, routePath: string) {
  const entry = list.find((item) => item.method === method && item.path === routePath);
  if (entry === undefined) throw new Error(`no ${method} ${routePath} in ${list.map((item) => `${item.method} ${item.path}`).join(', ')}`);
  return entry.requestShape;
}

describe('Rails strong-params shape fields', () => {
  it('reads permitted keys: scalars, lists, nested hashes, any-key hashes, expect and unreadable keys', async () => {
    const list = await entries(
      [
        'class UsersController < ApplicationController',
        '  def create',
        '    User.create!(user_params)',
        '  end',
        '  def update',
        '    User.update!(params.expect(user: [:name, :email, tags: [], address: [:city, { geo: [:lat] }]]))',
        '  end',
        '  def search',
        '    Search.run(params.permit(:q, "page", meta: {}, filters: [[:field, :value]]))',
        '  end',
        '  def bulk',
        '    Bulk.run(params.require(:bulk).permit(:mode, *EXTRA, ids: [], alerts: TYPES))',
        '  end',
        '  private',
        '  def user_params',
        '    params.require(:user).permit(:name, :email, role_ids: [], profile: [:bio])',
        '  end',
        'end',
      ].join('\n'),
    );
    expect(shapeOf(list, 'POST', '/users')).toEqual({
      name: 'user_params',
      kind: 'strong-params',
      source: { file: 'app/controllers/users_controller.rb', line: 16 },
      fields: [
        { name: 'name', type: 'unknown', optional: true },
        { name: 'email', type: 'unknown', optional: true },
        { name: 'role_ids', type: 'unknown', optional: true, list: true },
        { name: 'profile', type: 'unknown', optional: true },
        { name: 'profile.bio', type: 'unknown', optional: true },
      ],
      fieldsComplete: true,
    });
    const update = shapeOf(list, 'PATCH', '/users/:id');
    expect(update?.fieldsComplete).toBe(true);
    expect(update?.fields).toEqual([
      { name: 'name', type: 'unknown', optional: true },
      { name: 'email', type: 'unknown', optional: true },
      { name: 'tags', type: 'unknown', optional: true, list: true },
      { name: 'address', type: 'unknown', optional: true },
      { name: 'address.city', type: 'unknown', optional: true },
      { name: 'address.geo', type: 'unknown', optional: true },
      { name: 'address.geo.lat', type: 'unknown', optional: true },
    ]);
    expect(shapeOf(list, 'POST', '/search')?.fields).toEqual([
      { name: 'q', type: 'unknown', optional: true },
      { name: 'page', type: 'unknown', optional: true },
      { name: 'meta', type: 'unknown', optional: true },
      // `[[...]]`: a list of hashes with these keys.
      { name: 'filters', type: 'unknown', optional: true, list: true },
      { name: 'filters.field', type: 'unknown', optional: true },
      { name: 'filters.value', type: 'unknown', optional: true },
    ]);
    // A splat hides keys: the listed ones are a subset.
    expect(shapeOf(list, 'POST', '/bulk')).toMatchObject({
      fieldsComplete: false,
      fields: [
        { name: 'mode', type: 'unknown', optional: true },
        { name: 'ids', type: 'unknown', optional: true, list: true },
        // Permitted, holding what a constant lists.
        { name: 'alerts', type: 'unknown', optional: true },
      ],
    });
  });
});
