import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { extractLaravelEndpoints } from '../src/extract/endpoints/laravel.js';
import { evaluateLaravelRoutes } from '../src/extract/endpoints/laravel-routes.js';
import { foldLaravelMigrations, laravelMigrationsProvider } from '../src/extract/schema/laravel-migrations.js';
import { extractLaravelJobs } from '../src/extract/jobs/laravel-jobs.js';
import { phpString, readPhpSource } from '../src/extract/php-source.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'laravel-app');

// evaluateLaravelRoutes reads the PHP syntax tree synchronously; the grammar is loaded once up front.
beforeAll(() => loadGrammar('php'));

const routesOf = (body: string): readonly string[] =>
  evaluateLaravelRoutes('routes/web.php', `<?php\n${body}\n`, {})
    .routes.map((route) => `${route.method} ${route.path}`)
    .sort();

describe('PHP source helpers', () => {
  it('blanks comments and heredocs but keeps offsets and lines', () => {
    const raw = "<?php\n// Route::get('/a');\n/* Route::get('/b'); */\n# c\n$x = <<<EOT\nRoute::get('/d');\nEOT;\nRoute::get('/e');\n";
    const source = readPhpSource(raw);
    expect(source.code).toHaveLength(raw.length);
    expect(source.masked).toHaveLength(raw.length);
    expect(source.code.split('\n')).toHaveLength(raw.split('\n').length);
    expect(source.code).not.toMatch(/\/[abcd]'/);
    expect(source.code).toContain("'/e'");
    expect(source.masked).not.toContain('/e');
  });

  it('keeps a PHP 8 attribute, which starts with a hash', () => {
    expect(readPhpSource('#[Route("/x")]\n').code).toContain('#[Route');
  });

  it('refuses to read an interpolated string as a literal', () => {
    expect(phpString("'a\\'b'")).toBe("a'b");
    expect(phpString('"plain"')).toBe('plain');
    expect(phpString('"users/$id"')).toBeUndefined();
    expect(phpString("'a' . $b")).toBeUndefined();
  });
});

describe('Laravel route declarations', () => {
  it('expands a resource into its seven routes and an API resource into five', () => {
    expect(routesOf("Route::resource('photos', PhotoController::class);")).toEqual([
      'DELETE /photos/{photo}',
      'GET /photos',
      'GET /photos/create',
      'GET /photos/{photo}',
      'GET /photos/{photo}/edit',
      'PATCH /photos/{photo}',
      'POST /photos',
      'PUT /photos/{photo}',
    ]);
    expect(routesOf("Route::apiResource('photos', PhotoController::class);")).toHaveLength(6);
  });

  it('honours only and except in both spellings, and nested dot names', () => {
    expect(routesOf("Route::resource('a', A::class, ['only' => ['index']]);")).toEqual(['GET /a']);
    expect(routesOf("Route::resource('a', A::class)->except(['create', 'edit', 'update', 'destroy', 'show']);")).toEqual([
      'GET /a',
      'POST /a',
    ]);
    expect(routesOf("Route::apiResource('photos.comments', C::class)->only('show');")).toEqual([
      'GET /photos/{photo}/comments/{comment}',
    ]);
    expect(routesOf("Route::resource('articles/{article}/comments', C::class, ['only' => ['destroy']]);")).toEqual([
      'DELETE /articles/{article}/comments/{comment}',
    ]);
  });

  it('composes group attributes in any chaining order and nesting', () => {
    const result = evaluateLaravelRoutes(
      'routes/web.php',
      "<?php\nRoute::name('x.')->middleware('auth')->prefix('admin')->group(function () {\n" +
        "  Route::group(['prefix' => 'v1', 'middleware' => ['can:view']], function () {\n" +
        "    Route::get('users', 'UserController@index')->middleware('throttle');\n  });\n});\n",
      {},
    );
    expect(result.routes).toHaveLength(1);
    expect(result.routes[0]).toMatchObject({
      method: 'GET',
      path: '/admin/v1/users',
      middleware: ['auth', 'can:view', 'throttle'],
      line: 4,
    });
  });

  it('reads match and any', () => {
    expect(routesOf("Route::match(['put', 'patch'], 'user', 'U@update');\nRoute::any('hook', 'H@run');")).toEqual([
      'ALL /hook',
      'PATCH /user',
      'PUT /user',
    ]);
  });

  it('records a gap for a computed path and never reads a route out of a string', () => {
    const result = evaluateLaravelRoutes(
      'routes/web.php',
      "<?php\nRoute::get('/reports/' . $name, 'R@show');\n$s = \"Route::get('/nope', 'N@n');\";\n",
      {},
    );
    expect(result.routes).toEqual([]);
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([['laravel-route-path-unresolved', 2]]);
  });

  it('marks routes under a computed prefix as unresolved', () => {
    const result = evaluateLaravelRoutes(
      'routes/web.php',
      "<?php\nRoute::prefix($p)->group(function () {\n  Route::get('/x', 'X@x');\n});\n",
      {},
    );
    expect(result.routes[0]).toMatchObject({ path: '/x', resolved: false });
    expect(result.gaps.map((gap) => gap.kind)).toContain('laravel-route-prefix-unresolved');
  });

  it('does not treat a non-Route static call as a route', () => {
    expect(routesOf("Http::get('/v1/invoices');\nCache::delete('/orders');\n$router->get('/x', 'X@x');")).toEqual([]);
  });
});

describe('Laravel endpoints from a repository', () => {
  it('mounts route files the way the service provider does', async () => {
    const result = await extractLaravelEndpoints({ root: FIXTURE, exclude: [] });
    const find = (method: string, routePath: string) =>
      result.entries.find((entry) => entry.method === method && entry.path === routePath);

    expect(result.found).toBe(true);
    expect(find('GET', '/')?.middleware).toEqual(['web']);
    expect(find('GET', '/about')).toBeDefined();
    expect(find('ALL', '/old-home')).toBeDefined();
    expect(find('GET', '/api/orders')?.middleware).toEqual(['api', 'auth:sanctum']);
    expect(find('GET', '/api/orders/{order}/items')).toBeDefined();
    expect(find('GET', '/api/me')).toBeDefined();
    expect(find('DELETE', '/api/order-notes/{order_note}')?.middleware).toEqual(['api']);
    expect(find('POST', '/logout')).toMatchObject({ middleware: ['web', 'auth'], source: { file: 'routes/auth.php' } });
    expect(find('GET', '/in-a-string')).toBeUndefined();
    expect(find('GET', '/in-block-comment')).toBeUndefined();
    expect(find('GET', '/in-line-comment')).toBeUndefined();
  });

  it('adds controller middleware and links the handler', async () => {
    const result = await extractLaravelEndpoints({ root: FIXTURE, exclude: [] });
    const find = (method: string, routePath: string) =>
      result.entries.find((entry) => entry.method === method && entry.path === routePath);

    expect(find('GET', '/posts')).toMatchObject({
      middleware: ['web', 'log.requests'],
      handler: { file: 'app/Http/Controllers/PostController.php', line: 13 },
    });
    expect(find('POST', '/posts')?.middleware).toEqual(['web', 'auth', 'log.requests']);
    expect(find('DELETE', '/posts/{post}')).toBeUndefined();
    expect(find('POST', '/dashboard/posts/{post}/publish')?.middleware).toEqual([
      'web',
      'auth',
      'can:publish,post',
      'log.requests',
    ]);
    expect(find('GET', '/dashboard/drafts/{post?}')?.params).toEqual(['post']);
    expect(find('GET', '/legacy/search')?.middleware).toEqual(['web', 'throttle:60,1']);
    expect(find('ALL', '/legacy/ping')).toBeDefined();
  });

  it('reports what it could not establish', async () => {
    const result = await extractLaravelEndpoints({ root: FIXTURE, exclude: [] });
    const kinds = result.gaps.map((gap) => gap.kind);

    expect(result.entries.find((entry) => entry.path === '/tenant-home')?.finalPathResolved).toBe(false);
    expect(result.entries.find((entry) => entry.path === '/users')?.finalPathResolved).toBe(false);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'laravel-auth-routes-not-extracted',
        'laravel-route-file-mount-unresolved',
        'laravel-route-path-unresolved',
        'laravel-route-prefix-unresolved',
      ]),
    );
  });

  it('is deterministic and read from the syntax tree', async () => {
    const first = await extractLaravelEndpoints({ root: FIXTURE, exclude: [] });
    const second = await extractLaravelEndpoints({ root: FIXTURE, exclude: [] });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.entries.every((entry) => entry.certainty === 'high' && entry.extractionMethod === 'ast')).toBe(true);
  });

  it('finds nothing outside a Laravel application', async () => {
    const result = await extractLaravelEndpoints({ root: path.join(FIXTURE, 'app'), exclude: [] });
    expect(result).toEqual({ found: false, entries: [], gaps: [] });
  });
});

describe('Laravel migrations', () => {
  it('folds create, alter, rename and drop into the final schema', async () => {
    const result = await laravelMigrationsProvider.run({ root: FIXTURE, exclude: [] });
    const table = (name: string) => result.entries.find((entry) => entry.name === name);
    const names = (name: string) => table(name)?.fields.map((field) => field.name);

    expect(result.entries.map((entry) => entry.name)).toEqual(['groups', 'posts', 'users']);
    expect(names('users')).toEqual(['created_at', 'email', 'id', 'name', 'nickname', 'remember_token', 'updated_at']);
    expect(table('users')?.fields).toContainEqual({ name: 'id', type: 'id', nullable: false, isPrimaryKey: true });
    expect(table('users')?.fields).toContainEqual({ name: 'email', type: 'string', nullable: false, isUnique: true });
    expect(table('users')?.fields).toContainEqual({
      name: 'nickname',
      type: 'string',
      nullable: true,
      defaultValue: "'anon'",
    });
    expect(table('groups')?.fields).toContainEqual({ name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true });
    expect(names('groups')).toContain('deleted_at');
    expect(names('posts')).toEqual([
      'body',
      'created_at',
      'editor_id',
      'id',
      'permalink',
      'subject_id',
      'subject_type',
      'team_ref',
      'updated_at',
      'user_id',
    ]);
  });

  it('reads foreign keys in both spellings and follows a table rename', async () => {
    const result = await laravelMigrationsProvider.run({ root: FIXTURE, exclude: [] });
    const posts = result.entries.find((entry) => entry.name === 'posts');

    expect(posts?.relations).toEqual([
      { field: 'editor_id', targetModel: 'users', cardinality: 'many-to-one' },
      { field: 'team_ref', targetModel: 'groups', cardinality: 'many-to-one' },
      { field: 'user_id', targetModel: 'users', cardinality: 'many-to-one' },
    ]);
    expect(posts?.indexes).toContainEqual({ fields: ['user_id', 'permalink'], unique: true });
    expect(posts?.fields.find((field) => field.name === 'editor_id')?.nullable).toBe(true);
  });

  it('reports statements it could not fold', async () => {
    const result = await laravelMigrationsProvider.run({ root: FIXTURE, exclude: [] });
    const kinds = result.gaps.map((gap) => gap.kind);

    expect(kinds).toContain('laravel-migration-raw-sql');
    expect(kinds).toContain('laravel-migration-statement-not-folded');
    // Read from the syntax tree since 2.0: no heuristic-reader notice.
    expect(kinds).not.toContain('php-parsed-heuristically');
  });

  it('ignores down() and a computed table name', () => {
    const folded = foldLaravelMigrations([
      {
        file: 'database/migrations/1_a.php',
        contents:
          "<?php\nclass A { public function up() {\n  Schema::create($name, function ($table) { $table->id(); });\n" +
          "  Schema::create('kept', function (Blueprint $table) { $table->increments('id'); });\n}\n" +
          "public function down() { Schema::drop('kept'); } }\n",
      },
    ]);
    expect(folded.entries.map((entry) => entry.name)).toEqual(['kept']);
    expect(folded.entries[0]?.fields).toEqual([{ name: 'id', type: 'increments', nullable: false, isPrimaryKey: true }]);
    expect(folded.gaps.map((gap) => gap.kind)).toContain('laravel-migration-table-unresolved');
  });
});

describe('Laravel background work', () => {
  it('reads queued jobs and the schedule as written', async () => {
    const result = await extractLaravelJobs({ root: FIXTURE, exclude: [] });

    expect(result.entries.map((entry) => [entry.name, entry.kind, entry.schedule ?? entry.channel, entry.runtime])).toEqual([
      ['SendInvoice', 'queue-consumer', 'billing', 'laravel-queue'],
      ['SendInvoice', 'scheduled-task', 'everyFiveMinutes()', 'laravel-scheduler'],
      ['queue:prune', 'cron', '*/15 * * * *', 'laravel-scheduler'],
      ['reports:daily', 'scheduled-task', "dailyAt('02:30')", 'laravel-scheduler'],
    ]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['laravel-schedule-target-unresolved']);
  });
});

// ── second review ────────────────────────────────────────────────────────────

import fsp from 'node:fs/promises';
import os from 'node:os';
import { afterAll } from 'vitest';

const createdRepos: string[] = [];

async function makeLaravelRepo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'docgen-laravel-'));
  createdRepos.push(root);
  for (const [relative, contents] of Object.entries({ artisan: '', ...files })) {
    const target = path.join(root, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, contents, 'utf8');
  }
  return root;
}

afterAll(async () => {
  await Promise.all(createdRepos.map((root) => fsp.rm(root, { recursive: true, force: true })));
});

const guardsOf = async (root: string): Promise<Record<string, readonly string[]>> => {
  const result = await extractLaravelEndpoints({ root, exclude: [] });
  return Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
};

const CONTROLLER_NS = 'namespace App\\Http\\Controllers;';

describe('Laravel controller middleware', () => {
  it('applies constructor middleware to every route of a resource', async () => {
    const root = await makeLaravelRepo({
      'routes/api.php':
        "<?php\nuse App\\Http\\Controllers\\UserController;\nRoute::apiResource('users', UserController::class);\n",
      'app/Http/Controllers/UserController.php':
        `<?php\n${CONTROLLER_NS}\nclass UserController extends Controller {\n` +
        "  public function __construct() { $this->middleware('auth:api'); $this->middleware('admin')->only(['destroy']); }\n}\n",
    });
    const guards = await guardsOf(root);

    expect(guards['GET /api/users']).toEqual(['api', 'auth:api']);
    expect(guards['DELETE /api/users/{user}']).toEqual(['api', 'auth:api', 'admin']);
  });

  it('reads the static middleware() of a HasMiddleware controller', async () => {
    const root = await makeLaravelRepo({
      'routes/web.php':
        "<?php\nuse App\\Http\\Controllers\\PostController;\n" +
        "Route::get('/posts', [PostController::class, 'index']);\nRoute::post('/posts', [PostController::class, 'store']);\n",
      'app/Http/Controllers/PostController.php':
        `<?php\n${CONTROLLER_NS}\nclass PostController extends Controller implements HasMiddleware {\n` +
        '  public static function middleware(): array {\n' +
        "    return ['auth', new Middleware('log', only: ['index']), new Middleware('subscribed', except: ['store'])];\n" +
        '  }\n  public function index() {}\n  public function store() {}\n}\n',
    });
    const guards = await guardsOf(root);

    expect(guards['GET /posts']).toEqual(['web', 'auth', 'log', 'subscribed']);
    expect(guards['POST /posts']).toEqual(['web', 'auth']);
  });

  it('reports controller middleware it cannot read instead of leaving the route looking public', async () => {
    const root = await makeLaravelRepo({
      'routes/web.php':
        "<?php\nuse App\\Http\\Controllers\\PostController;\nRoute::get('/posts', [PostController::class, 'index']);\n",
      'app/Http/Controllers/PostController.php':
        `<?php\n${CONTROLLER_NS}\nclass PostController extends Controller implements HasMiddleware {\n` +
        '  public static function middleware(): array { return self::guards(); }\n  public function index() {}\n}\n',
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    expect(result.gaps.map((gap) => gap.kind)).toContain('laravel-controller-middleware-unresolved');
  });
});

describe('Laravel route files outside routes/', () => {
  it('reads module route files with the prefix their provider declares', async () => {
    const root = await makeLaravelRepo({
      'composer.json': '{"require":{"laravel/framework":"^11","nwidart/laravel-modules":"^11"}}',
      'routes/web.php': "<?php Route::get('/', fn () => 1);",
      'Modules/Blog/module.json': '{"name":"Blog"}',
      'Modules/Blog/routes/web.php': "<?php Route::get('/blog', fn () => 1);",
      'Modules/Blog/routes/api.php': "<?php Route::get('/blog-api', fn () => 1);",
      'Modules/Blog/app/Providers/RouteServiceProvider.php':
        "<?php\nclass RouteServiceProvider {\n  protected string $name = 'Blog';\n  public function map(): void {\n" +
        "    Route::middleware('api')->prefix('api')->group(module_path($this->name, '/routes/api.php'));\n" +
        "    Route::middleware('web')->group(module_path($this->name, '/routes/web.php'));\n  }\n}\n",
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    const listed = result.entries.map(
      (entry) => `${entry.method} ${entry.path} ${entry.finalPathResolved === false ? '?' : 'ok'}`,
    );

    expect(listed).toContain('GET /api/blog-api ok');
    expect(listed).toContain('GET /blog ok');
  });

  it('lists an unmounted module route file as unresolved, with a gap', async () => {
    const root = await makeLaravelRepo({
      'composer.json': '{"require":{"nwidart/laravel-modules":"^11"}}',
      'routes/web.php': "<?php Route::get('/', fn () => 1);",
      'Modules/Shop/routes/api.php': "<?php Route::get('/orders', fn () => 1);",
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    const orders = result.entries.find((entry) => entry.path.endsWith('/orders'));

    expect(orders?.finalPathResolved).toBe(false);
    expect(
      result.gaps.some(
        (gap) => gap.kind === 'laravel-route-file-mount-unresolved' && gap.source?.file === 'Modules/Shop/routes/api.php',
      ),
    ).toBe(true);
  });

  it('follows a literal loadRoutesFrom and reports a computed one', async () => {
    const root = await makeLaravelRepo({
      'routes/web.php': "<?php Route::get('/', fn () => 1);",
      'packages/acme/src/routes.php': "<?php Route::get('/pkg', fn () => 1);",
      'app/Providers/AppServiceProvider.php':
        '<?php class AppServiceProvider { public function boot() {\n' +
        "  $this->loadRoutesFrom(__DIR__.'/../../packages/acme/src/routes.php');\n" +
        '  $this->loadRoutesFrom($this->routesPath());\n} }\n',
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });

    expect(result.entries.map((entry) => entry.path)).toContain('/pkg');
    expect(result.gaps.map((gap) => gap.kind)).toContain('laravel-route-file-unresolved');
    // A package provider says nothing about how the application's own routes are mounted.
    expect(result.entries.find((entry) => entry.path === '/')?.finalPathResolved).toBeUndefined();
  });
});

describe('Laravel jobs that inherit ShouldQueue', () => {
  it('lists a job whose in-repo base class is the one implementing ShouldQueue', async () => {
    const root = await makeLaravelRepo({
      'app/Jobs/Base.php': '<?php\nnamespace App\\Jobs;\nabstract class Base implements ShouldQueue {}\n',
      'app/Jobs/SendReport.php':
        '<?php\nnamespace App\\Jobs;\nclass SendReport extends Base { public function handle() {} }\n',
      'app/Support/Plain.php':
        '<?php\nnamespace App\\Support;\nclass Plain extends Helper { public function handle() {} }\n',
    });
    const result = await extractLaravelJobs({ root, exclude: [] });
    expect(result.entries.map((entry) => entry.name)).toEqual(['SendReport']);
  });
});

describe('Laravel route file size', () => {
  // Line numbers were recounted from the top of the file for every route.
  it('reads five thousand routes in well under two seconds', () => {
    const groups: string[] = [];
    for (let group = 0; group < 200; group += 1) {
      const routes = Array.from({ length: 25 }, (_, index) => `    Route::get('/r${group}_${index}', [C::class, 'm']);`);
      groups.push(`Route::prefix('g${group}')->middleware('auth')->group(function () {\n${routes.join('\n')}\n});`);
    }
    const started = Date.now();
    const result = evaluateLaravelRoutes('routes/web.php', `<?php\n${groups.join('\n')}\n`, {});
    const elapsed = Date.now() - started;

    expect(result.routes).toHaveLength(5000);
    expect(result.routes[4999]?.line).toBe(5400);
    expect(elapsed).toBeLessThan(1500);
  });
});
