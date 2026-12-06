import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { evaluateRailsRoutes, extractRailsEndpoints } from '../src/extract/endpoints/rails.js';
import { resolveDuplicates } from '../src/extract/endpoints/index.js';
import { parseRailsSchema, railsSchemaProvider } from '../src/extract/schema/rails-schema.js';
import { extractRailsJobs } from '../src/extract/jobs/rails-jobs.js';
import { readRubySource, rubyLiteral, rubyLiteralList } from '../src/extract/ruby-source.js';
import { pluralize, singularize } from '../src/extract/inflect.js';
import { loadRubyGrammar } from '../src/extract/ruby-ast.js';

// The routes evaluator parses synchronously once the Ruby grammar is loaded.
beforeAll(() => loadRubyGrammar());

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'rails-app');

const draw = (body: string): string => `Rails.application.routes.draw do\n${body}\nend\n`;
const routesOf = (body: string, apiOnly = false): readonly string[] =>
  evaluateRailsRoutes('config/routes.rb', draw(body), { apiOnly })
    .routes.map((route) => `${route.method} ${route.path}`)
    .sort();

describe('Ruby source helpers', () => {
  it('blanks comments and heredoc bodies but keeps line count', () => {
    const source = readRubySource("get 'a' # get 'b'\nx = <<~TEXT\n  get 'c'\nTEXT\nget 'd'\n");
    expect(source.code.split('\n')).toHaveLength(6);
    expect(source.code).not.toContain("'b'");
    expect(source.code).not.toContain("'c'");
    expect(source.code).toContain("'d'");
  });

  it('does not treat a hash inside a string as a comment', () => {
    expect(readRubySource("get 'a#b', to: 'c#d'").code).toContain("'c#d'");
  });

  it('refuses to read an interpolated string as a literal', () => {
    expect(rubyLiteral('"webhooks/#{env}"')).toBeUndefined();
    expect(rubyLiteral(':feed')).toBe('feed');
    expect(rubyLiteralList('%i[index show]')).toEqual(['index', 'show']);
    expect(rubyLiteralList('[:a, compute]')).toBeUndefined();
  });

  it('inflects the way Rails does for ordinary nouns', () => {
    expect(['articles', 'categories', 'addresses', 'statuses', 'people', 'news'].map(singularize)).toEqual([
      'article',
      'category',
      'address',
      'status',
      'person',
      'news',
    ]);
    expect(['profile', 'category', 'box', 'user_address'].map(pluralize)).toEqual([
      'profiles',
      'categories',
      'boxes',
      'user_addresses',
    ]);
  });
});

describe('Rails route DSL', () => {
  it('expands resources into the seven standard routes', () => {
    expect(routesOf('resources :posts')).toEqual([
      'DELETE /posts/:id',
      'GET /posts',
      'GET /posts/:id',
      'GET /posts/:id/edit',
      'GET /posts/new',
      'PATCH /posts/:id',
      'POST /posts',
      'PUT /posts/:id',
    ]);
  });

  it('leaves out the form routes in an API-only application', () => {
    expect(routesOf('resources :posts', true)).not.toContain('GET /posts/new');
    expect(routesOf('resources :posts', true)).not.toContain('GET /posts/:id/edit');
  });

  it('honours only, except, param and path', () => {
    expect(routesOf("resources :articles, param: :slug, only: [:show], path: 'stories'")).toEqual([
      'GET /stories/:slug',
    ]);
    expect(routesOf('resources :tags, except: %i[new edit update destroy show]')).toEqual(['GET /tags', 'POST /tags']);
  });

  it('expands a singular resource without an id or an index', () => {
    expect(routesOf('resource :profile, only: [:show, :update, :destroy]')).toEqual([
      'DELETE /profile',
      'GET /profile',
      'PATCH /profile',
      'PUT /profile',
    ]);
  });

  it('nests resources under the parent key', () => {
    const body =
      'resources :articles, param: :slug, only: [] do\n' +
      '  resources :comments, only: [:index, :destroy]\n' +
      '  resource :favorite, only: [:create]\n' +
      '  get :feed, on: :collection\n' +
      '  member do\n    post :publish\n  end\n' +
      'end';
    expect(routesOf(body)).toEqual([
      'DELETE /articles/:article_slug/comments/:id',
      'GET /articles/:article_slug/comments',
      'GET /articles/feed',
      'POST /articles/:article_slug/favorite',
      'POST /articles/:slug/publish',
    ]);
  });

  it('composes namespace and scope prefixes', () => {
    const body =
      "namespace :admin do\n  get 'stats', to: 'stats#show'\nend\n" +
      "scope '/api', module: 'api' do\n  scope path: 'v1' do\n    resources :tags, only: :index\n  end\nend";
    const result = evaluateRailsRoutes('config/routes.rb', draw(body), { apiOnly: false });
    const byPath = new Map(result.routes.map((route) => [route.path, route]));

    expect(byPath.get('/admin/stats')?.controller).toBe('admin/stats');
    expect(byPath.get('/api/v1/tags')?.controller).toBe('api/tags');
  });

  it('reads match with via and reports match without it', () => {
    const result = evaluateRailsRoutes(
      'config/routes.rb',
      draw("match 'search', to: 'search#run', via: [:get, :post]\nmatch 'open', to: 'x#y'"),
      { apiOnly: false },
    );
    expect(result.routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(['GET /search', 'POST /search']);
    expect(result.gaps.map((gap) => gap.kind)).toContain('rails-match-without-via');
  });

  it('records a gap for a computed path instead of a route', () => {
    const result = evaluateRailsRoutes(
      'config/routes.rb',
      draw('post "webhooks/#{Rails.env}", to: \'webhooks#create\''),
      { apiOnly: false },
    );
    expect(result.routes).toEqual([]);
    expect(result.gaps[0]).toMatchObject({ kind: 'rails-route-path-unresolved', source: { line: 2 } });
  });

  it('marks routes under a computed scope as unresolved', () => {
    const result = evaluateRailsRoutes(
      'config/routes.rb',
      draw("scope PREFIX do\n  get 'dynamic', to: 'dynamic#show'\nend"),
      { apiOnly: false },
    );
    expect(result.routes[0]).toMatchObject({ path: '/dynamic', resolved: false });
    expect(result.gaps.map((gap) => gap.kind)).toContain('rails-scope-prefix-unresolved');
  });

  it('reports mounted engines and devise instead of inventing their routes', () => {
    const result = evaluateRailsRoutes(
      'config/routes.rb',
      draw("mount Sidekiq::Web => '/sidekiq'\ndevise_for :users"),
      { apiOnly: false },
    );
    // The mount point is a real route (Rails matches every verb); what the gem serves under it
    // is reported as a gap by the repository reader, which knows whether the engine is in the repo.
    expect(result.routes.map((route) => `${route.method} ${route.path} ${route.mount}`)).toEqual(['ALL /sidekiq Sidekiq::Web']);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['rails-devise-routes-not-extracted']);
  });

  it('ignores a route that only appears in a comment', () => {
    expect(routesOf("# get 'old', to: 'old#show'\nget 'live', to: 'live#show'")).toEqual(['GET /live']);
  });

  it('marks routes gated by a constraint so they are not reported as competing', () => {
    // Mastodon's layout: a constrained JSON route before an unconstrained HTML one.
    const body = [
      "get '/invite/:code', constraints: ->(req) { req.format == :json }, to: 'api/invites#show'",
      "get '/invite/:code', to: 'registrations#new'",
      'with_options constraints: ->(req) { req.format.html? } do',
      "  get '/users/:username', to: 'redirects#user'",
      'end',
      "resources :accounts, path: 'users', only: [:show], param: :username",
      'constraints(SubdomainConstraint) do',
      "  get '/admin', to: 'admin#index'",
      'end',
      "get '/plain', to: 'plain#show'",
      "get '/plain', to: 'plain#other'",
      "get '/reversed', to: 'reversed#show'",
      "get '/reversed', constraints: { format: :json }, to: 'reversed#json'",
    ].join('\n');
    const { routes } = evaluateRailsRoutes('config/routes.rb', draw(body), { apiOnly: false });
    expect(routes.map((route) => `${route.method} ${route.path} ${route.constrained === true}`)).toEqual([
      'GET /invite/:code true',
      'GET /invite/:code false',
      'GET /users/:username true',
      'GET /users/:username false',
      'GET /admin true',
      'GET /plain false',
      'GET /plain false',
      'GET /reversed false',
      'GET /reversed true',
    ]);

    const entries = routes.map((route) => ({
      id: `endpoint:${route.method}:${route.path}`,
      source: { file: route.file, line: route.line },
      extractionMethod: 'regex' as const,
      certainty: 'low' as const,
      method: route.method,
      path: route.path,
      params: [],
      middleware: [],
      application: 'repo root',
      ...(route.constrained === true ? { requestConstrained: true } : {}),
    }));
    const flagged = resolveDuplicates(entries).duplicateGaps.map((gap) => gap.message.split(' is ')[0]);
    // Only the genuinely competing pairs remain: an unconstrained route first shadows the next.
    expect(flagged).toEqual(['GET /plain', 'GET /reversed']);
  });
});

describe('Rails endpoints from a repository', () => {
  it('reads routes, drawn files, handlers and filters', async () => {
    const result = await extractRailsEndpoints({ root: FIXTURE, exclude: [] });
    const find = (method: string, routePath: string) =>
      result.entries.find((entry) => entry.method === method && entry.path === routePath);

    expect(result.found).toBe(true);
    expect(find('GET', '/')).toBeDefined();
    expect(find('GET', '/admin/audit')?.source.file).toBe('config/routes/admin.rb');
    expect(find('GET', '/api/v1/labels')).toBeDefined();
    expect(find('GET', '/articles/:article_slug/comments')).toBeDefined();
    expect(find('GET', '/articles/:slug/preview')).toBeDefined();
    expect(find('POST', '/articles/:article_slug/favorite')).toBeDefined();
    expect(find('GET', '/inside-heredoc')).toBeUndefined();
    expect(find('GET', '/retired')).toBeUndefined();

    expect(find('POST', '/articles/:slug/publish')?.handler).toEqual({
      file: 'app/controllers/articles_controller.rb',
      line: 14,
    });
    expect(find('POST', '/articles/:slug/publish')?.middleware).toEqual([
      'authenticate_user!',
      'track_visit',
      'set_article',
      'require_editor',
    ]);
    // skip_before_action removes the inherited filter for these two actions.
    expect(find('GET', '/articles')?.middleware).toEqual(['track_visit']);
    expect(find('GET', '/admin/reports')?.middleware).toEqual(['authenticate_user!', 'require_admin']);
    expect(find('GET', '/dynamic')?.finalPathResolved).toBe(false);
  });

  it('is deterministic and marks everything as read from the syntax tree', async () => {
    const first = await extractRailsEndpoints({ root: FIXTURE, exclude: [] });
    const second = await extractRailsEndpoints({ root: FIXTURE, exclude: [] });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.entries.every((entry) => entry.certainty === 'high' && entry.extractionMethod === 'ast')).toBe(true);
  });

  it('finds nothing in a repository without Rails routes', async () => {
    const result = await extractRailsEndpoints({ root: path.join(FIXTURE, 'app'), exclude: [] });
    expect(result).toEqual({ found: false, entries: [], gaps: [] });
  });
});

describe('Rails schema.rb', () => {
  // parseRailsSchema reads the Ruby syntax tree synchronously.
  beforeAll(() => loadGrammar('ruby'));

  it('reads tables, columns, keys and indexes', async () => {
    const result = await railsSchemaProvider.run({ root: FIXTURE, exclude: [] });
    const articles = result.entries.find((entry) => entry.name === 'articles');

    expect(result.entries.map((entry) => entry.name)).toEqual(['articles', 'articles_tags', 'users']);
    expect(articles?.fields).toContainEqual({ name: 'id', type: 'bigint', nullable: false, isPrimaryKey: true });
    expect(articles?.fields).toContainEqual({
      name: 'slug',
      type: 'string',
      nullable: false,
      isUnique: true,
      defaultValue: '""',
    });
    expect(articles?.fields).toContainEqual({ name: 'body', type: 'text', nullable: true });
    expect(articles?.indexes).toContainEqual({
      name: 'index_articles_on_user_and_created',
      fields: ['user_id', 'created_at'],
    });
    expect(articles?.relations).toEqual([{ field: 'user_id', targetModel: 'users', cardinality: 'many-to-one' }]);
  });

  it('respects id: false and id: :uuid, and expands references', () => {
    const parsed = parseRailsSchema(
      'db/schema.rb',
      'create_table "a", id: false do |t|\n  t.bigint "x"\nend\n' +
        'create_table "b", id: :uuid do |t|\n  t.references "team", null: false\n  t.timestamps\nend\n',
    );
    const [a, b] = parsed.entries;
    expect(a?.fields.map((field) => field.name)).toEqual(['x']);
    expect(b?.fields).toContainEqual({ name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true });
    expect(b?.fields.map((field) => field.name)).toEqual(['created_at', 'id', 'team_id', 'updated_at']);
  });

  it('says so when a Rails app has migrations but no schema file', async () => {
    const parsed = await railsSchemaProvider.run({ root: path.join(FIXTURE, 'config'), exclude: [] });
    expect(parsed.entries).toEqual([]);
  });
});

describe('Rails background jobs', () => {
  it('reads Active Job and Sidekiq classes with their queues, skipping specs', async () => {
    const result = await extractRailsJobs({ root: FIXTURE, exclude: [] });
    const consumers = result.entries.filter((entry) => entry.kind === 'queue-consumer');

    expect(consumers.map((entry) => [entry.name, entry.channel, entry.runtime])).toEqual([
      ['CleanupJob', 'maintenance', 'active-job'],
      ['MailerWorker', 'mailers', 'sidekiq'],
    ]);
    expect(consumers[0]?.handler).toEqual({ file: 'app/jobs/cleanup_job.rb', line: 4 });
  });

  it('reads whenever schedules as written', async () => {
    const result = await extractRailsJobs({ root: FIXTURE, exclude: [] });
    const scheduled = result.entries.filter((entry) => entry.runtime === 'whenever');

    expect(scheduled.map((entry) => [entry.name, entry.kind, entry.schedule])).toEqual([
      ['Billing.close_month', 'cron', '0 0 1 * *'],
      ['reports:daily', 'scheduled-task', "every 1.day, at: '4:30 am'"],
    ]);
  });
});

// ── second review ────────────────────────────────────────────────────────────

import fsp from 'node:fs/promises';
import os from 'node:os';
import { afterAll } from 'vitest';
import { railsStructureSqlGlobs } from '../src/extract/schema/rails-schema.js';

const createdRepos: string[] = [];

async function makeRailsRepo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'docgen-rails-'));
  createdRepos.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(createdRepos.map((root) => fsp.rm(root, { recursive: true, force: true })));
});

describe('Rails callbacks re-declared in a subclass', () => {
  // Rails replaces a callback declared again under the same name, so the
  // subclass's `except:` is what decides — the inherited blanket guard is gone.
  it('lets the subclass declaration replace the inherited one', async () => {
    const root = await makeRailsRepo({
      'config/routes.rb': draw('resources :posts, only: [:index, :show, :create]'),
      'app/controllers/application_controller.rb':
        'class ApplicationController < ActionController::Base\n  before_action :authenticate_user!\nend\n',
      'app/controllers/posts_controller.rb':
        'class PostsController < ApplicationController\n' +
        '  before_action :authenticate_user!, except: [:index, :show]\n' +
        '  def index; end\n  def show; end\n  def create; end\nend\n',
    });
    const result = await extractRailsEndpoints({ root, exclude: [] });
    const guards = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));

    expect(guards['GET /posts']).toEqual([]);
    expect(guards['GET /posts/:id']).toEqual([]);
    expect(guards['POST /posts']).toEqual(['authenticate_user!']);
  });

  it('still applies an inherited callback the subclass does not re-declare', async () => {
    const root = await makeRailsRepo({
      'config/routes.rb': draw('resources :posts, only: [:index]'),
      'app/controllers/application_controller.rb':
        'class ApplicationController < ActionController::Base\n  before_action :authenticate_user!\nend\n',
      'app/controllers/posts_controller.rb':
        'class PostsController < ApplicationController\n  before_action :set_post, only: [:show]\n  def index; end\nend\n',
    });
    const result = await extractRailsEndpoints({ root, exclude: [] });
    expect(result.entries[0]?.middleware).toEqual(['authenticate_user!']);
  });
});

describe('Ruby regex literals', () => {
  // A quote or a hash inside a regex used to open a string or a comment that
  // swallowed every route after it.
  it.each([
    ["constraints: { q: /'/ }"],
    ['constraints: { q: /[a-z"]+/ }'],
    ['constraints: { q: /a#b/ }'],
    ["constraints: { q: %r{it's/x} }"],
  ])('keeps reading routes after %s', (constraint) => {
    expect(routesOf(`get '/q', to: 'a#b', ${constraint}\nget '/after', to: 'a#c'\nget '/after2', to: 'a#d'`)).toEqual([
      'GET /after',
      'GET /after2',
      'GET /q',
    ]);
  });

  it('does not read a division as a regex', () => {
    const source = readRubySource("x = total / 2 # half\ny = a/b\nget '/z', to: 'a#b'\n");
    expect(source.code).not.toContain('half');
    expect(source.masked).toContain('total / 2');
    expect(source.code).toContain("'/z'");
  });
});

describe('Rails routes declared in loops and with_options', () => {
  it('expands a loop over a literal list', () => {
    expect(
      routesOf("%w[one two].each do |n|\n  get n, to: \"pages#\#{n}\"\nend\n[:alpha, :beta].each { |n| get \"/each/\#{n}\", to: 'a#b' }"),
    ).toEqual(['GET /each/alpha', 'GET /each/beta', 'GET /one', 'GET /two']);
  });

  it('carries the loop value into the controller action', () => {
    const evaluation = evaluateRailsRoutes(
      'config/routes.rb',
      draw('%w[one two].each do |n|\n  get n, to: "pages#\#{n}"\nend'),
      { apiOnly: false },
    );
    expect(evaluation.routes.map((route) => `${route.controller}#${route.action}`).sort()).toEqual([
      'pages#one',
      'pages#two',
    ]);
  });

  it('reports a loop over a computed list instead of dropping it silently', () => {
    const evaluation = evaluateRailsRoutes(
      'config/routes.rb',
      draw("Page.slugs.each do |slug|\n  get slug, to: 'pages#show'\nend\nget '/after', to: 'a#b'"),
      { apiOnly: false },
    );
    expect(evaluation.routes.map((route) => route.path)).toEqual(['/after']);
    expect(evaluation.gaps.map((gap) => gap.kind)).toEqual(['rails-dynamic-routes-not-extracted']);
    expect(evaluation.gaps[0]?.source?.line).toBe(2);
  });

  it('applies with_options to the calls made on its block variable', () => {
    expect(routesOf('with_options only: [:index] do |o|\n  o.resources :wo\n  o.resources :both, only: [:show]\nend')).toEqual([
      'GET /both/:id',
      'GET /wo',
    ]);
  });
});

describe('Rails structure.sql alongside schema.rb', () => {
  it('names the SQL dumps to skip only when a schema.rb was read', async () => {
    const withSchema = await makeRailsRepo({
      'db/schema.rb': 'ActiveRecord::Schema[7.1].define(version: 1) do\n  create_table "users" do |t|\n    t.string "email"\n  end\nend\n',
      'db/structure.sql': 'CREATE TABLE users (id bigint);',
    });
    const withoutSchema = await makeRailsRepo({ 'db/structure.sql': 'CREATE TABLE users (id bigint);' });

    expect(await railsStructureSqlGlobs({ root: withSchema, exclude: [] })).toEqual([
      'db/structure.sql',
      'db/*_structure.sql',
    ]);
    expect(await railsStructureSqlGlobs({ root: withoutSchema, exclude: [] })).toEqual([]);
  });
});
