import { beforeAll, describe, expect, it } from 'vitest';
import { evaluateRailsRoutes } from '../src/extract/endpoints/rails.js';
import { loadRubyGrammar } from '../src/extract/ruby-ast.js';

// Rails route semantics on the syntax tree (actionpack's Mapper is the reference).
beforeAll(() => loadRubyGrammar());

const draw = (body: string): string => `Rails.application.routes.draw do\n${body}\nend\n`;
const evaluate = (body: string) => evaluateRailsRoutes('config/routes.rb', draw(body), { apiOnly: false });
const routesOf = (body: string): readonly string[] =>
  evaluate(body)
    .routes.map((route) => `${route.method} ${route.path}`)
    .sort();
const gapsOf = (body: string): readonly string[] => evaluate(body).gaps.map((gap) => gap.kind);

describe('Rails routes on the syntax tree', () => {
  it('puts shallow member routes at the top level and keeps collection routes nested', () => {
    expect(routesOf("resources :articles, only: [] do\n  resources :comments, shallow: true\nend")).toEqual([
      'DELETE /comments/:id',
      'GET /articles/:article_id/comments',
      'GET /articles/:article_id/comments/new',
      'GET /comments/:id',
      'GET /comments/:id/edit',
      'PATCH /comments/:id',
      'POST /articles/:article_id/comments',
      'PUT /comments/:id',
    ]);
  });

  it('keeps the namespace in shallow paths', () => {
    expect(
      routesOf("namespace :admin do\n  resources :posts, only: [], shallow: true do\n    resources :notes, only: [:index, :show]\n  end\nend"),
    ).toEqual(['GET /admin/notes/:id', 'GET /admin/posts/:post_id/notes']);
  });

  it('applies scope only: to resources inside unless they state their own only: or except:', () => {
    // actionpack's apply_action_options: a resource's own only/except replaces the scope's.
    expect(routesOf("scope only: [:index, :show] do\n  resources :a\n  resources :b, except: [:index, :show, :new, :edit]\nend")).toEqual([
      'DELETE /b/:id',
      'GET /a',
      'GET /a/:id',
      'PATCH /b/:id',
      'POST /b',
      'PUT /b/:id',
    ]);
  });

  it('applies scope path, module and as to the routes inside', () => {
    const { routes } = evaluate("scope path: 'v2', module: 'api', as: 'api' do\n  get 'ping', to: 'health#ping'\nend");
    expect(routes.map((route) => `${route.path} ${route.controller}#${route.action}`)).toEqual(['/v2/ping api/health#ping']);
  });

  it('honours a draw-level method that silences a verb, as Discourse does with patch', () => {
    expect(routesOf('def patch(*)\nend\nresources :posts, only: [:update]\npatch "x", to: "x#y"')).toEqual(['PUT /posts/:id']);
  });

  it('reports a draw-level helper method it does not follow', () => {
    expect(gapsOf("def api_routes\n  get 'a', to: 'a#b'\nend\napi_routes")).toContain('rails-routes-helper-method-not-followed');
  });

  it('unrolls loops over literal arrays and hashes', () => {
    const body = [
      '%w[about faq].each { |page| get page, to: "pages##{page}" }',
      "{ 'terms' => 'legal#terms', 'privacy' => 'legal#privacy' }.each do |path, target|",
      '  get path, to: target',
      'end',
    ].join('\n');
    expect(routesOf(body)).toEqual(['GET /about', 'GET /faq', 'GET /privacy', 'GET /terms']);
    expect(evaluate(body).routes.find((route) => route.path === '/terms')).toMatchObject({ controller: 'legal', action: 'terms' });
  });

  it('reports a loop over values it cannot read instead of guessing', () => {
    const body = "Filter.names.each do |name|\n  get name, to: 'filters#show'\nend";
    expect(routesOf(body)).toEqual([]);
    expect(gapsOf(body)).toEqual(['rails-dynamic-routes-not-extracted']);
  });

  it('reports a routing call it does not understand', () => {
    expect(gapsOf("frobnicate :widgets\nget 'ok', to: 'ok#show'")).toEqual(['rails-route-call-not-understood']);
  });

  it('keeps routes declared under a conditional and notes it only when routes were added', () => {
    const body = "if Rails.env.development?\n  get 'dev', to: 'dev#show'\nend\nif ENV['X']\n  x = 1\nend";
    expect(routesOf(body)).toEqual(['GET /dev']);
    expect(gapsOf(body)).toEqual(['rails-conditional-routes']);
  });

  it('ignores direct and resolve, which build URLs but declare no route', () => {
    const body = "direct(:homepage) { 'https://example.com' }\nresolve('Basket') { [:basket] }\nget 'a', to: 'a#b'";
    expect(routesOf(body)).toEqual(['GET /a']);
    expect(gapsOf(body)).toEqual([]);
  });

  it('reads one-line brace blocks for member and collection', () => {
    expect(routesOf('resources :media, only: [] do\n  member { get :player }\n  collection { post :batch }\nend')).toEqual([
      'GET /media/:id/player',
      'POST /media/batch',
    ]);
  });

  it('applies a concern defined with a collection block to each resource that names it', () => {
    const body = 'concern :batch do\n  collection { post :batch }\nend\nresources :a, only: [], concerns: :batch\nresources :b, only: [], concerns: [:batch]';
    expect(routesOf(body)).toEqual(['POST /a/batch', 'POST /b/batch']);
  });

  it('adds with_options to calls made through the block variable', () => {
    const body = "with_options only: [:index] do |o|\n  o.resources :a\n  o.resources :b, only: [:show]\nend";
    expect(routesOf(body)).toEqual(['GET /a', 'GET /b/:id']);
  });

  it('marks routes under Devise authenticate with the guard and keeps the mount as a route', () => {
    const { routes } = evaluate("authenticate :user, ->(u) { u.admin? } do\n  mount Sidekiq::Web, at: 'sidekiq'\nend");
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ method: 'ALL', path: '/sidekiq', mount: 'Sidekiq::Web', routeGuards: ['authenticate :user'] });
  });

  it('treats scope path: nil as no prefix', () => {
    const { routes, gaps } = evaluate("scope path: nil, constraints: { format: /json/ } do\n  get 'latest', to: 'list#latest'\nend");
    expect(routes.map((route) => `${route.path} ${route.resolved} ${route.constrained === true}`)).toEqual(['/latest true true']);
    expect(gaps).toEqual([]);
  });

  it('unrolls each_with_index over a literal list', () => {
    const body = "%w[users u].each_with_index do |root, index|\n  get \"#{root}/random\" => 'users#random'\nend";
    expect(routesOf(body)).toEqual(['GET /u/random', 'GET /users/random']);
  });

  it('reads a literal options hash passed with ** even when merged with name-only options', () => {
    const body = [
      '%w[users u].each_with_index do |root, index|',
      '  post(**{ "#{root}/confirm" => "users#confirm" }.merge(index == 1 ? { as: :confirm } : {}))',
      'end',
      "get(**{ 'plain' => 'plain#show' })",
      "get(**{ 'other' => 'other#show' }.merge(options))",
    ].join('\n');
    expect(routesOf(body)).toEqual(['GET /plain', 'POST /u/confirm', 'POST /users/confirm']);
    expect(gapsOf(body)).toEqual(['rails-route-path-unresolved']);
  });

  it('reports a mount whose path is not a literal', () => {
    expect(gapsOf('mount Sidekiq::Web => SIDEKIQ_PATH')).toEqual(['rails-mounted-engine-not-extracted']);
  });
});
