import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractLaravelEndpoints } from '../src/extract/endpoints/laravel.js';
import { evaluateLaravelRoutes } from '../src/extract/endpoints/laravel-routes.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

// Behaviour added when the Laravel reader moved onto the PHP syntax tree (2.0).

beforeAll(() => loadGrammar('php'));

const evaluate = (body: string, file = 'routes/web.php') => evaluateLaravelRoutes(file, `<?php\n${body}\n`, {});
const listed = (body: string): readonly string[] =>
  evaluate(body)
    .routes.map((route) => `${route.method} ${route.path}`)
    .sort();
const kinds = (body: string): readonly string[] => evaluate(body).gaps.map((gap) => gap.kind);

const created: string[] = [];
async function repo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'docgen-laravel-tree-'));
  created.push(root);
  for (const [relative, contents] of Object.entries({ artisan: '', ...files })) {
    const target = path.join(root, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, contents, 'utf8');
  }
  return root;
}
afterAll(async () => {
  await Promise.all(created.map((root) => fsp.rm(root, { recursive: true, force: true })));
});

describe('Laravel route declarations on the syntax tree', () => {
  it('reads an action array with uses, as and middleware', () => {
    const [route] = evaluate("Route::get('accounts', ['uses' => 'AccountController@index', 'as' => 'a', 'middleware' => ['auth']]);").routes;
    expect(route).toMatchObject({ path: '/accounts', middleware: ['auth'], action: { className: 'AccountController', method: 'index' } });
  });

  it('reads a bare class string as an invokable controller', () => {
    const [route] = evaluate("Route::namespace('App\\\\Http')->group(function () { Route::get('/x', 'ShowController'); });").routes;
    expect(route?.action).toEqual({ className: 'App\\Http\\ShowController', method: '__invoke' });
  });

  it('registers Route::fallback as GET {fallbackPlaceholder} under the group prefix', () => {
    expect(listed("Route::prefix('app')->group(function () { Route::fallback(fn () => 1); });")).toEqual(['GET /app/{fallbackPlaceholder}']);
  });

  it('expands singletons, creatable and destroyable', () => {
    expect(listed("Route::singleton('profile', P::class);")).toEqual(['GET /profile', 'GET /profile/edit', 'PATCH /profile', 'PUT /profile']);
    expect(listed("Route::apiSingleton('photos.thumbnail', T::class)->creatable();")).toEqual([
      'DELETE /photos/{photo}/thumbnail',
      'GET /photos/{photo}/thumbnail',
      'PATCH /photos/{photo}/thumbnail',
      'POST /photos/{photo}/thumbnail',
      'PUT /photos/{photo}/thumbnail',
    ]);
    expect(listed("Route::apiSingleton('avatar', A::class)->destroyable();")).toContain('DELETE /avatar');
  });

  it('computes shallow nesting and renamed parameters', () => {
    expect(listed("Route::resource('photos.comments', C::class)->shallow()->only(['index', 'show']);")).toEqual([
      'GET /comments/{comment}',
      'GET /photos/{photo}/comments',
    ]);
    expect(listed("Route::apiResource('users', U::class)->parameters(['users' => 'admin_user'])->only('show');")).toEqual(['GET /users/{admin_user}']);
    expect(kinds("Route::resource('photos.comments', C::class)->shallow();")).not.toContain('laravel-shallow-routes-not-expanded');
  });

  it('applies middlewareFor and withoutMiddlewareFor to the named actions only', () => {
    const routes = evaluate(
      "Route::middleware('auth')->group(function () {\n" +
        "  Route::apiResource('posts', P::class)->middlewareFor(['store', 'update'], 'verified')->withoutMiddlewareFor('index', 'auth');\n});",
    ).routes;
    const guards = Object.fromEntries(routes.map((route) => [`${route.method} ${route.path}`, route.middleware]));
    expect(guards['GET /posts']).toEqual([]);
    expect(guards['POST /posts']).toEqual(['auth', 'verified']);
    expect(guards['DELETE /posts/{post}']).toEqual(['auth']);
  });

  it('turns ->can() into a can: middleware, before and after the declaration', () => {
    const routes = evaluate("Route::can('admin')->group(function () { Route::put('/posts/{post}', 'P@u')->can('update', 'post'); });").routes;
    expect(routes[0]?.middleware).toEqual(['can:admin', 'can:update,post']);
  });

  it('registers the field-bound parameter by its name, as Laravel does', () => {
    expect(listed("Route::get('/posts/{post:slug}/{comment:id?}', 'P@s');")).toEqual(['GET /posts/{post}/{comment?}']);
  });

  it('resolves a variable assigned a literal once, and not one written twice', () => {
    const once = evaluate("$m = ['auth', 'verified'];\nRoute::middleware($m)->get('/a', 'A@a');");
    expect(once.routes[0]?.middleware).toEqual(['auth', 'verified']);
    const twice = evaluate("$m = ['auth'];\n$m[] = 'x';\nRoute::middleware($m)->get('/a', 'A@a');");
    expect(twice.routes[0]?.middleware).toEqual([]);
    expect(twice.gaps.map((gap) => gap.kind)).toEqual(['laravel-middleware-unresolved']);
  });

  it('reports a Route:: link it does not know, and a route on a router variable', () => {
    const result = evaluate("Route::livewire('/dash', Dashboard::class);\n$router->get('/x', 'X@x');\nRoute::pattern('id', '[0-9]+');");
    expect(result.routes).toEqual([]);
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([
      ['laravel-route-call-not-read', 2],
      ['laravel-route-call-not-read', 3],
    ]);
  });

  it('reads a route file that starts with HTML, and reports code lost to a syntax error', () => {
    expect(listed("?><p>hi</p><?php Route::get('/html', 'H@h');")).toEqual(['GET /html']);
    const broken = evaluate("Route::get('/ok', 'A@a');\nRoute::get('/bad', function () { if ( });\n");
    expect(broken.routes.map((route) => route.path)).toContain('/ok');
    expect(broken.gaps.map((gap) => gap.kind)).toContain('source-syntax-error');
  });

  it('reads conditional routes and routes inside functions, never routes inside strings or heredocs', () => {
    expect(
      listed(
        "if (config('x')) { Route::get('/flag', 'F@f'); }\n$s = <<<EOT\nRoute::get('/heredoc', 'H@h');\nEOT;\nfunction r() { Route::get('/fn', 'F@g'); }",
      ),
    ).toEqual(['GET /flag', 'GET /fn']);
  });
});

const NS = 'namespace App\\Http\\Controllers;';

describe('Laravel controllers on the syntax tree', () => {
  it('reads authorizeResource as can: middleware per action', async () => {
    const root = await repo({
      'routes/web.php': "<?php\nuse App\\Http\\Controllers\\PostController;\nRoute::resource('posts', PostController::class)->only(['index', 'update']);\n",
      'app/Http/Controllers/PostController.php':
        `<?php\n${NS}\nuse App\\Models\\Post;\nclass PostController {\n  public function __construct() { $this->authorizeResource(Post::class, 'post'); }\n` +
        '  public function index() {}\n  public function update() {}\n}\n',
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    const guards = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(guards['GET /posts']).toEqual(['web', 'can:viewAny,App\\Models\\Post']);
    expect(guards['PUT /posts/{post}']).toEqual(['web', 'can:update,post']);
  });

  it('reads #[Middleware] on the class and the action, and an action inherited from a parent', async () => {
    const root = await repo({
      'routes/web.php':
        "<?php\nuse App\\Http\\Controllers\\Child;\nRoute::get('/a', [Child::class, 'show']);\nRoute::get('/b', [Child::class, 'list']);\n",
      'app/Http/Controllers/Base.php': `<?php\n${NS}\nclass Base {\n  public function show() {}\n}\n`,
      'app/Http/Controllers/Child.php':
        `<?php\n${NS}\nuse Illuminate\\Routing\\Attributes\\Controllers\\Middleware;\n#[Middleware('auth', except: ['list'])]\n` +
        "class Child extends Base {\n  #[Middleware('throttle:5,1')]\n  public function list() {}\n}\n",
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    const find = (routePath: string) => result.entries.find((entry) => entry.path === routePath);
    expect(find('/a')).toMatchObject({ middleware: ['web', 'auth'], handler: { file: 'app/Http/Controllers/Base.php', line: 4 } });
    expect(find('/b')?.middleware).toEqual(['web', 'throttle:5,1']);
  });

  it('names the FormRequest an action type-hints and the API Resource it returns', async () => {
    const root = await repo({
      'routes/api.php':
        "<?php\nuse App\\Http\\Controllers\\UserController;\nRoute::post('/users', [UserController::class, 'store']);\nRoute::get('/users', [UserController::class, 'index']);\n",
      'app/Http/Controllers/UserController.php':
        `<?php\n${NS}\nuse App\\Http\\Requests\\StoreUserRequest;\nuse App\\Http\\Resources\\UserResource;\nuse Illuminate\\Http\\Request;\n` +
        'class UserController {\n  public function store(StoreUserRequest $request) { return new UserResource($u); }\n' +
        '  public function index(Request $request) { return UserResource::collection($users); }\n}\n',
      'app/Http/Requests/StoreUserRequest.php':
        '<?php\nnamespace App\\Http\\Requests;\nuse Illuminate\\Foundation\\Http\\FormRequest;\nclass StoreUserRequest extends FormRequest {}\n',
      'app/Http/Resources/UserResource.php':
        '<?php\nnamespace App\\Http\\Resources;\nuse Illuminate\\Http\\Resources\\Json\\JsonResource;\nclass UserResource extends JsonResource {}\n',
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    const store = result.entries.find((entry) => entry.method === 'POST');
    const index = result.entries.find((entry) => entry.method === 'GET');
    expect(store?.requestShape).toEqual({ name: 'StoreUserRequest', kind: 'form-request', source: { file: 'app/Http/Requests/StoreUserRequest.php' } });
    expect(store?.responseShape).toMatchObject({ name: 'UserResource', kind: 'json-resource' });
    // Illuminate\Http\Request is not a FormRequest.
    expect(index?.requestShape).toBeUndefined();
    expect(index?.responseShape).toMatchObject({ name: 'UserResource', kind: 'json-resource-collection' });
  });

  it('reports closure middleware in a controller with its own gap kind', async () => {
    const root = await repo({
      'routes/web.php': "<?php\nRoute::get('/a', [\\App\\Http\\Controllers\\A::class, 'x']);\n",
      'app/Http/Controllers/A.php': `<?php\n${NS}\nclass A {\n  public function __construct() { $this->middleware(function ($r, $next) { return $next($r); }); }\n  public function x() {}\n}\n`,
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    expect(result.gaps.map((gap) => gap.kind)).toContain('laravel-controller-closure-middleware');
  });
});

describe('Laravel mounting on the syntax tree', () => {
  it('follows withRouting(using:) into a provider method called with a literal, and evaluates it once', async () => {
    const root = await repo({
      'bootstrap/app.php':
        "<?php\nuse App\\Providers\\RouteServiceProvider;\nreturn Application::configure(basePath: dirname(__DIR__))\n" +
        "  ->withRouting(using: static function (): void {\n    RouteServiceProvider::loadRoutes('web');\n  }, health: '/up')->create();\n",
      'app/Providers/RouteServiceProvider.php':
        "<?php\nnamespace App\\Providers;\nuse Illuminate\\Support\\Facades\\Route;\nclass RouteServiceProvider {\n" +
        "  public static function loadRoutes(string $type): void {\n    Route::middleware($type)->group(base_path(sprintf('routes/%s.base.php', $type)));\n  }\n}\n",
      'routes/web.base.php': "<?php\nRoute::get('/home', 'H@h');\n",
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path} ${entry.middleware.join(',')} ${entry.finalPathResolved ?? 'ok'}`)).toEqual([
      'GET /home web ok',
    ]);
    // `using:` replaces the default callback, so health: registers nothing.
    expect(result.gaps.map((gap) => gap.kind)).toEqual([]);
  });

  it('registers the health route and the broadcasting auth route once', async () => {
    const root = await repo({
      'bootstrap/app.php':
        "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withRouting(web: __DIR__.'/../routes/web.php', " +
        "channels: __DIR__.'/../routes/channels.php', health: '/up')->create();\n",
      'app/Providers/BroadcastServiceProvider.php':
        "<?php\nnamespace App\\Providers;\nuse Illuminate\\Support\\Facades\\Broadcast;\nclass BroadcastServiceProvider {\n  public function boot() { Broadcast::routes(); }\n}\n",
      'routes/web.php': "<?php\nRoute::get('/', fn () => 1);\n",
      'routes/channels.php': "<?php\nBroadcast::channel('orders.{id}', fn ($user, $id) => true);\n",
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path} ${entry.middleware.join(',')}`)).toEqual([
      'GET / web',
      'GET /broadcasting/auth web',
      'POST /broadcasting/auth web',
      'GET /up ',
    ]);
  });

  it('applies Broadcast::routes() attributes', async () => {
    const root = await repo({
      'app/Providers/BroadcastServiceProvider.php':
        "<?php\nclass BroadcastServiceProvider {\n  public function boot() { Broadcast::routes(['prefix' => 'api', 'middleware' => ['auth:sanctum']]); }\n}\n",
      'routes/web.php': "<?php\nRoute::get('/', fn () => 1);\n",
    });
    const result = await extractLaravelEndpoints({ root, exclude: [] });
    expect(result.entries.find((entry) => entry.method === 'POST')).toMatchObject({ path: '/api/broadcasting/auth', middleware: ['auth:sanctum'] });
  });
});
