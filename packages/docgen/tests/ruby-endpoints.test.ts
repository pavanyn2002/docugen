import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractRubyEndpoints } from '../src/extract/endpoints/ruby.js';
import type { EndpointEntry } from '../src/types/entries.js';

// Whole-repository Ruby readers: controllers, engines, Grape, Sinatra, ActionCable.

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-ruby-'));
  created.push(dir);
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return dir;
}

async function extract(files: Record<string, string>) {
  return extractRubyEndpoints({ root: await makeRepo(files), exclude: [] });
}

const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;
const routes = (body: string): string => lines('Rails.application.routes.draw do', body, 'end');
const find = (entries: readonly EndpointEntry[], method: string, routePath: string): EndpointEntry | undefined =>
  entries.find((entry) => entry.method === method && entry.path === routePath);
const listed = (entries: readonly EndpointEntry[]): readonly string[] => entries.map((entry) => `${entry.method} ${entry.path}`);

const APPLICATION_CONTROLLER = lines(
  'class ApplicationController < ActionController::Base',
  '  protect_from_forgery with: :exception',
  '  before_action :authenticate_user!',
  '  include Tracking',
  '  prepend_before_action :set_locale',
  '  after_action :verify_authorized',
  '  after_action :log_request',
  '',
  '  def ping',
  '  end',
  'end',
);

const TRACKING = lines('module Tracking', '  extend ActiveSupport::Concern', '  included do', '    before_action :track_visit', '  end', 'end');

describe('Rails controllers', () => {
  it('builds the filter chain across files, concerns, prepend, skip and authorization macros', async () => {
    const result = await extract({
      'config/routes.rb': routes(
        "  resources :users, only: [:index, :show, :create]\n  get 'ping', to: 'users#ping'\n  get 'stats', to: 'reports#stats'",
      ),
      'app/controllers/application_controller.rb': APPLICATION_CONTROLLER,
      'app/controllers/concerns/tracking.rb': TRACKING,
      'app/controllers/users_controller.rb': lines(
        'class UsersController < ApplicationController',
        '  before_action -> { doorkeeper_authorize! :read }',
        '  load_and_authorize_resource',
        "  http_basic_authenticate_with name: 'a', password: 'b', only: :index",
        '  skip_before_action :authenticate_user!, only: :show',
        '',
        '  def index',
        '    authorize User',
        '  end',
        '',
        '  def show',
        '  end',
        '',
        '  def create',
        '    User.create!(user_params)',
        '  end',
        '',
        '  private',
        '',
        '  def user_params',
        '    params.require(:user).permit(:name, :email)',
        '  end',
        'end',
      ),
      'app/controllers/reports_controller.rb': lines(
        'class ReportsController < ApplicationController',
        '  with_options unless: :admin? do',
        '    before_action :require_staff',
        '  end',
        '',
        '  def stats',
        '    render json: Report.where(params.permit(:from, :to))',
        '  end',
        'end',
      ),
    });
    const entries = result.entries;

    expect(find(entries, 'GET', '/users')?.middleware).toEqual([
      'set_locale',
      'authenticate_user!',
      'track_visit',
      'verify_authorized',
      'doorkeeper_authorize! :read',
      'load_and_authorize_resource',
      'http_basic_authenticate_with',
      'authorize',
    ]);
    // skip_before_action removes the inherited filter for show only; protect_from_forgery is not a guard.
    expect(find(entries, 'GET', '/users/:id')?.middleware).toEqual([
      'set_locale',
      'track_visit',
      'verify_authorized',
      'doorkeeper_authorize! :read',
      'load_and_authorize_resource',
    ]);
    expect(find(entries, 'POST', '/users')?.requestShape).toEqual({
      kind: 'strong-params',
      name: 'user_params',
      source: { file: 'app/controllers/users_controller.rb', line: 21 },
      // Read from the permit call at the source line (shapes, 2.0).
      fields: [
        { name: 'name', type: 'unknown', optional: true },
        { name: 'email', type: 'unknown', optional: true },
      ],
      fieldsComplete: true,
    });
    expect(find(entries, 'GET', '/stats')?.requestShape?.name).toBe('params.permit');
    expect(find(entries, 'GET', '/stats')?.middleware).toContain('require_staff (conditional)');
    // An action inherited from the parent class is handled there.
    expect(find(entries, 'GET', '/ping')?.handler).toEqual({ file: 'app/controllers/application_controller.rb', line: 9 });
    expect(entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('keeps a named filter when a subclass adds a block filter that calls the same method', async () => {
    const result = await extract({
      'config/routes.rb': routes('  resources :users, only: [:destroy] do\n    post :login, on: :member\n  end'),
      'app/controllers/platform_controller.rb': lines(
        'class PlatformController < ActionController::API',
        '  before_action :set_resource, only: [:destroy]',
        'end',
      ),
      'app/controllers/users_controller.rb': lines(
        'class UsersController < PlatformController',
        '  before_action(only: [:login]) { set_resource }',
        '  def destroy',
        '  end',
        '  def login',
        '  end',
        'end',
      ),
    });
    expect(find(result.entries, 'DELETE', '/users/:id')?.middleware).toEqual(['set_resource']);
    expect(find(result.entries, 'POST', '/users/:id/login')?.middleware).toEqual(['set_resource']);
  });

  it('does not list a private method as the handler of a route', async () => {
    const result = await extract({
      'config/routes.rb': routes("  get 'secret', to: 'pages#secret'"),
      'app/controllers/pages_controller.rb': lines('class PagesController < ActionController::Base', '  private', '  def secret', '  end', 'end'),
    });
    expect(find(result.entries, 'GET', '/secret')?.handler).toBeUndefined();
  });
});

describe('Rails engines and mounts', () => {
  it('follows an engine in the repository through its mount, with its namespace', async () => {
    const result = await extract({
      'config/routes.rb': routes("  authenticate :user do\n    mount Blog::Engine => '/blog'\n  end"),
      'engines/blog/lib/blog/engine.rb': lines('module Blog', '  class Engine < ::Rails::Engine', '    isolate_namespace Blog', '  end', 'end'),
      'engines/blog/config/routes.rb': lines('Blog::Engine.routes.draw do', '  resources :posts, only: [:index]', 'end'),
      'engines/blog/app/controllers/blog/posts_controller.rb': lines(
        'module Blog',
        '  class PostsController < ActionController::Base',
        '    before_action :require_author',
        '    def index',
        '    end',
        '  end',
        'end',
      ),
    });
    expect(listed(result.entries)).toEqual(['GET /blog/posts']);
    expect(result.entries[0]).toMatchObject({
      middleware: ['authenticate :user', 'require_author'],
      handler: { file: 'engines/blog/app/controllers/blog/posts_controller.rb', line: 4 },
    });
    expect(result.gaps).toEqual([]);
  });

  it('reads a plugin that appends to the application routes and mounts its own engine', async () => {
    const result = await extract({
      'config/routes.rb': routes("  get 'home', to: 'home#show'"),
      'plugins/chat/plugin.rb': lines(
        'after_initialize do',
        '  module ::Chat',
        '    class Engine < ::Rails::Engine',
        '      isolate_namespace Chat',
        '    end',
        '  end',
        '  Discourse::Application.routes.append do',
        "    mount ::Chat::Engine, at: '/chat'",
        '  end',
        'end',
      ),
      'plugins/chat/config/routes.rb': lines('Chat::Engine.routes.draw do', "  get '/channels' => 'channels#index'", 'end'),
    });
    expect(listed(result.entries)).toEqual(['GET /chat/channels', 'GET /home']);
  });

  it('follows routes passed as a proc constant, run with instance_exec, mounting an engine by its relative name', async () => {
    const result = await extract({
      'config/routes.rb': routes("  get 'home', to: 'home#show'"),
      'plugins/blog/plugin.rb': lines('after_initialize do', '  Discourse::Application.routes.prepend(&Blog::Routes::DRAW)', 'end'),
      'plugins/blog/lib/blog/configuration.rb': lines('module Blog', '  module Configuration', "    PATH_PREFIX = '/blog'", '  end', 'end'),
      'plugins/blog/lib/blog/engine.rb': lines('module Blog', '  class Engine < ::Rails::Engine', '  end', 'end'),
      'plugins/blog/lib/blog/routes.rb': lines(
        'module Blog',
        '  module Routes',
        '    ARTICLES = proc do',
        "      get '/about' => 'articles#about'",
        '    end',
        '    DRAW =',
        '      proc do',
        '        scope Configuration::PATH_PREFIX do',
        '          instance_exec(&ARTICLES)',
        '        end',
        "        mount Engine, at: '/'",
        '      end',
        '  end',
        'end',
      ),
      'plugins/blog/config/routes.rb': lines('Blog::Engine.routes.draw do', "  get '/admin/plugins/blog' => 'admin#index'", 'end'),
    });
    expect(listed(result.entries)).toEqual(['GET /admin/plugins/blog', 'GET /blog/about', 'GET /home']);
    expect(find(result.entries, 'GET', '/blog/about')?.source).toEqual({ file: 'plugins/blog/lib/blog/routes.rb', line: 4 });
    expect(result.gaps).toEqual([]);
  });

  it('matches an engine drawn by its name inside its module to the mount of its full name', async () => {
    const result = await extract({
      'config/routes.rb': routes("  mount Chat::AdminEngine, at: '/admin/chat'"),
      'plugins/chat/lib/engines.rb': lines('module Chat', '  class AdminEngine < ::Rails::Engine', '  end', 'end'),
      'plugins/chat/app/routes/chat.rb': lines('module Chat', '  AdminEngine.routes.draw do', "    get '/providers' => 'chat#providers'", '  end', 'end'),
    });
    expect(listed(result.entries)).toEqual(['GET /admin/chat/providers']);
    expect(result.gaps).toEqual([]);
  });

  it('reports routes passed as a value it cannot follow', async () => {
    const result = await extract({ 'config/routes.rb': 'Rails.application.routes.draw(&ROUTES_FROM_GEM)\n' });
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['rails-routes-block-not-followed']);
  });

  it('lists a gem mount as one route and says what it serves is not read', async () => {
    const result = await extract({ 'config/routes.rb': routes("  mount Sidekiq::Web => '/sidekiq'") });
    expect(listed(result.entries)).toEqual(['ALL /sidekiq']);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['rails-mounted-engine-not-extracted']);
  });

  it('reports an engine whose routes nothing mounts, at its own paths', async () => {
    const result = await extract({
      'config/routes.rb': routes("  get 'home', to: 'home#show'"),
      'lib/admin/engine.rb': lines('module Admin', '  class Engine < ::Rails::Engine', '  end', 'end'),
      'lib/admin/config/routes.rb': lines('Admin::Engine.routes.draw do', "  get 'dash', to: 'dash#show'", 'end'),
    });
    expect(find(result.entries, 'GET', '/dash')?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind)).toContain('rails-engine-routes-mount-unknown');
  });
});

describe('Grape', () => {
  const API = {
    'app/api/api/root.rb': lines(
      'module API',
      '  class Root < Grape::API',
      '    prefix :api',
      "    version 'v1', using: :path",
      '    format :json',
      '    before { authenticate! }',
      '    mount API::Users',
      '  end',
      'end',
    ),
    'app/api/api/users.rb': lines(
      'module API',
      '  class Users < Grape::API',
      '    resource :users do',
      '      get do',
      '      end',
      '      route_param :id do',
      '        get do',
      '        end',
      '      end',
      '      namespace :admin do',
      '        http_basic do |user, password|',
      '          true',
      '        end',
      "        delete ':id' do",
      '        end',
      '      end',
      '    end',
      '  end',
      'end',
    ),
  };

  it('joins mount, prefix, version, namespaces and route params, with before filters', async () => {
    const result = await extract({ ...API, 'config.ru': "require_relative 'app/api/api/root'\nrun API::Root\n" });
    expect(result.frameworks).toEqual(['grape']);
    expect(listed(result.entries)).toEqual(['GET /api/v1/users', 'GET /api/v1/users/:id', 'DELETE /api/v1/users/admin/:id']);
    expect(find(result.entries, 'GET', '/api/v1/users')?.middleware).toEqual(['authenticate!']);
    expect(find(result.entries, 'DELETE', '/api/v1/users/admin/:id')?.middleware).toEqual(['authenticate!', 'http_basic']);
    expect(result.gaps).toEqual([]);
  });

  it('reads a Grape API mounted in Rails routes under the mount path', async () => {
    const result = await extract({ ...API, 'config/routes.rb': routes("  mount API::Root => '/'") });
    expect(result.frameworks).toEqual(['grape', 'rails']);
    expect(find(result.entries, 'GET', '/api/v1/users/:id')).toBeDefined();
  });

  it('says grape-swagger documentation routes are not read', async () => {
    const result = await extract({
      'app/api/docs.rb': lines('class Docs < Grape::API', "  add_swagger_documentation mount_path: '/swagger'", 'end'),
      'config.ru': 'run Docs\n',
    });
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['grape-swagger-routes-not-extracted']);
  });

  it('lists an API nothing mounts at its own paths, marked unresolved', async () => {
    const result = await extract(API);
    expect(find(result.entries, 'GET', '/api/v1/users')?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['grape-api-mount-unknown']);
  });
});

describe('Sinatra', () => {
  it('reads a classic application with before filters matched by pattern', async () => {
    const result = await extract({
      'app.rb': lines(
        "require 'sinatra'",
        "before '/admin/*' do",
        '  authenticate!',
        'end',
        "get '/hi' do",
        "  'hello'",
        'end',
        "post '/admin/reset' do",
        'end',
      ),
    });
    expect(result.frameworks).toEqual(['sinatra']);
    expect(listed(result.entries)).toEqual(['POST /admin/reset', 'GET /hi']);
    // The label names the pattern, since a Sinatra filter applies by path match, not by position.
    expect(find(result.entries, 'POST', '/admin/reset')?.middleware).toEqual(['authenticate! (before /admin/*)']);
    expect(find(result.entries, 'GET', '/hi')?.middleware).toEqual([]);
  });

  it('reads a modular application with a namespace under its config.ru map', async () => {
    const result = await extract({
      'lib/app.rb': lines(
        "require 'sinatra/base'",
        "require 'sinatra/namespace'",
        'class App < Sinatra::Base',
        '  register Sinatra::Namespace',
        "  namespace '/api' do",
        '    before do',
        '      require_token!',
        '    end',
        "    get '/items' do",
        '    end',
        '  end',
        "  get '/' do",
        '  end',
        'end',
      ),
      'config.ru': "require_relative 'lib/app'\nmap '/app' do\n  run App\nend\n",
    });
    expect(listed(result.entries)).toEqual(['GET /app', 'GET /app/api/items']);
    expect(find(result.entries, 'GET', '/app/api/items')?.middleware).toEqual(['require_token!']);
    expect(find(result.entries, 'GET', '/app')?.middleware).toEqual([]);
    expect(result.gaps).toEqual([]);
  });

  it('reads the prefix a WEBrick server mounts an application at through the Rack handler', async () => {
    const result = await extract({
      'lib/admin/server.rb': lines('module Admin', '  class Server < Sinatra::Base', "    get '/pages' do", '    end', '  end', 'end'),
      'lib/commands/serve.rb': lines(
        'def start(opts)',
        '  @server = WEBrick::HTTPServer.new(opts)',
        "  @server.mount '/_api', Rackup::Handler::WEBrick, Admin::Server",
        'end',
      ),
    });
    expect(listed(result.entries)).toEqual(['GET /_api/pages']);
    expect(result.gaps).toEqual([]);
  });

  it('reports a modular application nothing mounts', async () => {
    const result = await extract({
      'lib/app.rb': lines("require 'sinatra/base'", 'class App < Sinatra::Base', "  get '/x' do", '  end', 'end'),
    });
    expect(find(result.entries, 'GET', '/x')?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['sinatra-app-mount-unknown']);
  });
});

describe('ActionCable', () => {
  it('lists the cable mount and each public channel action as an event', async () => {
    const result = await extract({
      'config/routes.rb': routes("  mount ActionCable.server => '/cable'"),
      'app/channels/application_cable/connection.rb': lines(
        'module ApplicationCable',
        '  class Connection < ActionCable::Connection::Base',
        '    identified_by :current_user',
        '    def connect',
        '      self.current_user = User.find_by(id: cookies.encrypted[:user_id]) || reject_unauthorized_connection',
        '    end',
        '  end',
        'end',
      ),
      'app/channels/application_cable/channel.rb': lines('module ApplicationCable', '  class Channel < ActionCable::Channel::Base', '  end', 'end'),
      'app/channels/chat_channel.rb': lines(
        'class ChatChannel < ApplicationCable::Channel',
        '  def subscribed',
        '    reject unless current_user.member?',
        '    stream_from "chat"',
        '  end',
        '',
        '  def speak(data)',
        '  end',
        '',
        '  def unsubscribed',
        '  end',
        '',
        '  private',
        '',
        '  def helper',
        '  end',
        'end',
      ),
    });
    expect(result.frameworks).toEqual(['actioncable', 'rails']);
    expect(listed(result.entries)).toEqual(['WS /cable', 'EVENT /cable#ChatChannel.speak']);
    expect(find(result.entries, 'WS', '/cable')).toMatchObject({ protocol: 'actioncable', middleware: ['reject_unauthorized_connection'] });
    expect(find(result.entries, 'EVENT', '/cable#ChatChannel.speak')).toMatchObject({
      protocol: 'actioncable',
      params: [],
      middleware: ['reject_unauthorized_connection', 'reject (subscribed)'],
      handler: { file: 'app/channels/chat_channel.rb', line: 7 },
    });
  });

  it('does not assume the default /cable mount when the code does not state one', async () => {
    const result = await extract({
      'app/channels/application_cable/channel.rb': lines('module ApplicationCable', '  class Channel < ActionCable::Channel::Base', '  end', 'end'),
      'app/channels/feed_channel.rb': lines('class FeedChannel < ApplicationCable::Channel', '  def refresh', '  end', 'end'),
    });
    expect(listed(result.entries)).toEqual(['EVENT #FeedChannel.refresh']);
  });
});
