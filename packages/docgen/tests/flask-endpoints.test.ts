import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseFlaskFile, extractFlaskEndpoints } from '../src/extract/endpoints/flask.js';
import type { FlaskResult } from '../src/extract/endpoints/flask.js';
import type { EndpointEntry } from '../src/types/entries.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'flask-app');

const run = (): Promise<FlaskResult> => extractFlaskEndpoints({ root: FIXTURE, exclude: [] });

const route = (result: FlaskResult, method: string, routePath: string): EndpointEntry | undefined =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);

describe('analyseFlaskFile', () => {
  it('reads app and blueprint declarations with their own url_prefix', () => {
    // Arrange
    const source = [
      'from flask import Flask, Blueprint',
      'app = Flask(__name__)',
      "bp = Blueprint('api', __name__, url_prefix='/api')",
      "plain = Blueprint('plain', __name__)",
    ].join('\n');

    // Act
    const analysis = analyseFlaskFile('app.py', source);

    // Assert
    expect(analysis.owners.get('app')).toMatchObject({ isApp: true, ownPrefix: '' });
    expect(analysis.owners.get('bp')).toMatchObject({ isApp: false, ownPrefix: '/api' });
    expect(analysis.owners.get('plain')).toMatchObject({ isApp: false, ownPrefix: '' });
  });

  it('groups stacked decorators with the function they decorate', () => {
    const source = [
      'from flask import Flask',
      'app = Flask(__name__)',
      '',
      "@app.route('/a')",
      "@app.route('/b', methods=['POST'])",
      '@login_required',
      'def handler():',
      '    pass',
    ].join('\n');

    const analysis = analyseFlaskFile('app.py', source);

    expect(analysis.stacks).toHaveLength(1);
    expect(analysis.stacks[0]?.handler).toBe('handler');
    expect(analysis.stacks[0]?.handlerLine).toBe(7);
    expect(analysis.stacks[0]?.decorators.map((item) => [item.name, item.line])).toEqual([
      ['app.route', 4],
      ['app.route', 5],
      ['login_required', 6],
    ]);
  });

  it('does not read a commented-out route', () => {
    const source = [
      'from flask import Flask',
      'app = Flask(__name__)',
      "# @app.route('/gone')",
      '# def gone(): pass',
    ].join('\n');

    expect(analyseFlaskFile('app.py', source).stacks).toHaveLength(0);
  });

  it('is not confused by a parenthesis inside a route string', () => {
    const source = [
      'from flask import Flask',
      'app = Flask(__name__)',
      "@app.route('/a)b', methods=['PUT'])",
      'def handler():',
      '    pass',
    ].join('\n');

    const decorator = analyseFlaskFile('app.py', source).stacks[0]?.decorators[0];

    expect(decorator?.args).toBe("'/a)b', methods=['PUT']");
  });
});

describe('extractFlaskEndpoints', () => {
  it('reports nothing for a repository without Flask', async () => {
    const result = await extractFlaskEndpoints({
      root: path.join(TEST_DIR, 'fixtures', 'fastapi-service'),
      exclude: [],
    });

    expect(result).toEqual({ found: false, entries: [], gaps: [] });
  });

  it('defaults a route with no methods argument to GET', async () => {
    const result = await run();

    expect(route(result, 'GET', '/explore')).toBeDefined();
    expect(route(result, 'POST', '/explore')).toBeUndefined();
  });

  it('emits one endpoint per method for every stacked route decorator', async () => {
    const result = await run();

    for (const routePath of ['/', '/index']) {
      expect(route(result, 'GET', routePath)).toBeDefined();
      expect(route(result, 'POST', routePath)).toBeDefined();
    }
  });

  it('links each endpoint to its decorator line and its handler', async () => {
    const result = await run();

    const index = route(result, 'GET', '/index');
    expect(index?.source).toEqual({ file: 'app/main/routes.py', line: 7 });
    expect(index?.handler).toEqual({ file: 'app/main/routes.py', line: 9 });
    expect(index?.extractionMethod).toBe('regex');
    expect(index?.certainty).toBe('low');
    expect(index?.id).toBe('endpoint:GET:/index');
  });

  it('records the non-route decorators on a view as middleware', async () => {
    const result = await run();

    expect(route(result, 'GET', '/index')?.middleware).toEqual(['login_required']);
    expect(route(result, 'GET', '/api/users/<int:id>')?.middleware).toEqual([
      'token_auth.login_required',
    ]);
    expect(route(result, 'GET', '/explore')?.middleware).toEqual([]);
  });

  it('replaces the blueprint url_prefix with the one given at registration', async () => {
    const result = await run();

    expect(route(result, 'GET', '/api/users/<int:id>')).toBeDefined();
    expect(result.entries.some((entry) => entry.path.startsWith('/ignored'))).toBe(false);
  });

  it('resolves a blueprint imported with a relative import', async () => {
    const result = await run();

    expect(route(result, 'GET', '/api/users/<int:id>')?.source.file).toBe('app/api/users.py');
  });

  it('reads a methods list that spans lines', async () => {
    const result = await run();

    expect(route(result, 'GET', '/api/users')?.source.line).toBe(14);
    expect(route(result, 'POST', '/api/users')).toBeDefined();
  });

  it('reads the verb shortcut decorators', async () => {
    const result = await run();

    expect(route(result, 'PUT', '/api/users/<int:id>')).toBeDefined();
    expect(route(result, 'DELETE', '/api/users/<int:id>')?.handler?.line).toBe(32);
  });

  it('extracts converter parameters by name', async () => {
    const result = await run();

    expect(route(result, 'PUT', '/api/users/<int:id>')?.params).toEqual(['id']);
  });

  it('keeps the blueprint own url_prefix when registration gives none', async () => {
    const result = await run();

    expect(route(result, 'GET', '/admin/dashboard')).toBeDefined();
  });

  it('composes the parent prefix onto a nested blueprint', async () => {
    const result = await run();

    expect(route(result, 'GET', '/admin/reports/daily')).toBeDefined();
    expect(route(result, 'GET', '/reports/daily')).toBeUndefined();
  });

  it('never documents a commented-out route', async () => {
    const result = await run();

    expect(result.entries.some((entry) => entry.path.includes('retired'))).toBe(false);
  });

  it('records a computed route path as a gap instead of guessing it', async () => {
    const result = await run();

    const gap = result.gaps.find((item) => item.kind === 'flask-route-path-unresolved');
    expect(gap?.source).toEqual({ file: 'app/api/users.py', line: 36 });
    expect(result.entries.some((entry) => entry.path.includes('export'))).toBe(false);
  });

  it('records a register_blueprint whose target cannot be followed', async () => {
    const result = await run();

    const gap = result.gaps.find((item) => item.kind === 'register-blueprint-unresolved');
    expect(gap?.source).toEqual({ file: 'app/__init__.py', line: 21 });
  });

  it('explains add_url_rule registrations it does not extract', async () => {
    const result = await run();

    const gap = result.gaps.find((item) => item.kind === 'flask-dynamic-registration-not-extracted');
    expect(gap?.source).toEqual({ file: 'app/__init__.py', line: 23 });
    expect(result.entries.some((entry) => entry.path === '/health')).toBe(false);
  });

  it('produces the same ordered output on every run', async () => {
    const first = await run();
    const second = await run();

    expect(second).toEqual(first);
    // 4 (/, /index) + 1 (/explore) + 5 (api users) + 2 (admin) = 12
    expect(first.entries).toHaveLength(12);
  });
});

// ── review findings ──────────────────────────────────────────────────────────

const createdRepos: string[] = [];

async function makeFlaskRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-flask-'));
  createdRepos.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(createdRepos.map((root) => fs.rm(root, { recursive: true, force: true })));
});

const labels = (result: FlaskResult): readonly string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}`);

describe('a blueprint whose url_prefix is computed', () => {
  const appSource = [
    'from flask import Flask, Blueprint',
    'from config import API',
    'app = Flask(__name__)',
    "bp = Blueprint('api', __name__, url_prefix=API)",
    '',
    "@bp.route('/users')",
    'def users():',
    '    return []',
    '',
    'app.register_blueprint(bp)',
  ].join('\n');

  // Documenting `/users` as the final URL states a path the code never serves.
  it('marks the route as not finally resolved and says why', async () => {
    const result = await extractFlaskEndpoints({
      root: await makeFlaskRepo({ 'app.py': appSource }),
      exclude: [],
    });

    expect(route(result, 'GET', '/users')?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind)).toContain('flask-blueprint-prefix-unresolved');
  });

  it('is resolved again when register_blueprint supplies a literal prefix', async () => {
    const root = await makeFlaskRepo({
      'app.py': appSource.replace('app.register_blueprint(bp)', "app.register_blueprint(bp, url_prefix='/v2')"),
    });
    const result = await extractFlaskEndpoints({ root, exclude: [] });

    expect(route(result, 'GET', '/v2/users')).toBeDefined();
    expect(route(result, 'GET', '/v2/users')?.finalPathResolved).toBeUndefined();
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('flask-blueprint-prefix-unresolved');
  });
});

describe('class-based views under a route decorator', () => {
  it('reads a flask-smorest MethodView, one endpoint per verb method', async () => {
    const root = await makeFlaskRepo({
      'pets.py': [
        'from flask.views import MethodView',
        'from flask_smorest import Blueprint',
        "blp = Blueprint('pets', 'pets', url_prefix='/pets')",
        '',
        "@blp.route('/')",
        'class Pets(MethodView):',
        '    @blp.response(200)',
        '    def get(self):',
        '        return []',
        '',
        '    def post(self):',
        '        return {}',
        '',
        '    def helper(self):',
        '        return None',
        '',
        "@blp.route('/<int:pet_id>')",
        'class PetById(MethodView):',
        '    def delete(self, pet_id):',
        '        return ""',
      ].join('\n'),
    });
    const result = await extractFlaskEndpoints({ root, exclude: [] });

    expect(labels(result)).toEqual(['GET /pets', 'POST /pets', 'DELETE /pets/<int:pet_id>']);
    expect(route(result, 'POST', '/pets')?.source.line).toBe(5);
    expect(route(result, 'POST', '/pets')?.handler?.line).toBe(11);
  });

  it('reads flask-restx namespaces with their path and add_namespace override', async () => {
    const root = await makeFlaskRepo({
      'api.py': [
        'from flask import Flask',
        'from flask_restx import Api, Namespace, Resource',
        'app = Flask(__name__)',
        "api = Api(app, prefix='/v1')",
        "todos = Namespace('todos')",
        "users = Namespace('users', path='/people')",
        "admin = Namespace('admin')",
        'api.add_namespace(todos)',
        'api.add_namespace(users)',
        "api.add_namespace(admin, path='/staff')",
        '',
        "@todos.route('/')",
        'class TodoList(Resource):',
        '    def get(self):',
        '        return []',
        '',
        "@users.route('/<int:id>')",
        'class User(Resource):',
        '    def put(self, id):',
        '        return {}',
        '',
        "@admin.route('/audit')",
        'class Audit(Resource):',
        '    def get(self):',
        '        return []',
        '',
        "@api.route('/ping')",
        'class Ping(Resource):',
        '    def get(self):',
        '        return "pong"',
      ].join('\n'),
    });
    const result = await extractFlaskEndpoints({ root, exclude: [] });

    expect(labels(result)).toEqual([
      'PUT /v1/people/<int:id>',
      'GET /v1/ping',
      'GET /v1/staff/audit',
      'GET /v1/todos',
    ]);
  });

  it('records a gap for a routed class that defines no verb method', async () => {
    const root = await makeFlaskRepo({
      'app.py': [
        'from flask import Flask',
        'from flask.views import MethodView',
        'app = Flask(__name__)',
        '',
        "@app.route('/thing')",
        'class Thing(Base):',
        '    pass',
      ].join('\n'),
    });
    const result = await extractFlaskEndpoints({ root, exclude: [] });

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('flask-class-view-methods-unresolved');
  });

  it('records a gap for a namespace whose path is computed', async () => {
    const root = await makeFlaskRepo({
      'api.py': [
        'from flask import Flask',
        'from flask_restx import Api, Namespace, Resource',
        'app = Flask(__name__)',
        'api = Api(app)',
        "ns = Namespace('x', path=PREFIX)",
        'api.add_namespace(ns)',
        '',
        "@ns.route('/a')",
        'class A(Resource):',
        '    def get(self):',
        '        return 1',
      ].join('\n'),
    });
    const result = await extractFlaskEndpoints({ root, exclude: [] });

    expect(route(result, 'GET', '/a')?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind)).toContain('flask-blueprint-prefix-unresolved');
  });
});
