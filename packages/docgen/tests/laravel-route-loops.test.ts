import { beforeAll, describe, expect, it } from 'vitest';
import { evaluateLaravelRoutes } from '../src/extract/endpoints/laravel-routes.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

beforeAll(() => loadGrammar('php'));

// koel registers its Subsonic API (routes/subsonic.php) from a `foreach` over
// an array literal assigned at the top of the file, with the path interpolated
// from the loop key and the invokable controller taken from the loop value.
// Those routes used to be dropped with a laravel-route-path-unresolved gap.

const evaluate = (body: string) => evaluateLaravelRoutes('routes/subsonic.php', `<?php\n${body}\n`, {});
const listed = (body: string) =>
  evaluate(body).routes.map((route) => `${route.method} ${route.path} ${route.action?.className ?? '-'}@${route.action?.method ?? '-'}`);

describe('Laravel routes declared in a foreach over a literal array', () => {
  it('unrolls the koel Subsonic shape: a variable holding key => X::class, used through a closure', () => {
    const result = evaluate(
      [
        'use App\\Http\\Controllers\\Subsonic\\PingController;',
        'use App\\Http\\Controllers\\Subsonic\\GetLicenseController;',
        'use Illuminate\\Support\\Facades\\Route;',
        '',
        '$endpoints = [',
        "    'ping' => PingController::class,",
        "    'getLicense' => GetLicenseController::class,",
        '];',
        "$featureMiddleware = ['getLicense' => 'license.enabled'];",
        '',
        "Route::prefix('rest')",
        '    ->middleware([AuthenticateSubsonicRequests::class])',
        '    ->group(static function () use ($endpoints, $featureMiddleware): void {',
        '        foreach ($endpoints as $endpoint => $controller) {',
        "            Route::match(['get', 'post'], \"{$endpoint}{format?}\", $controller)",
        "                ->where('format', '\\.view')",
        '                ->middleware(Arr::wrap($featureMiddleware[$endpoint] ?? []));',
        '        }',
        '    });',
        "Route::get('after', 'A@b');",
      ].join('\n'),
    );
    expect(result.routes.map((route) => `${route.method} ${route.path} ${route.action?.className}@${route.action?.method} :${route.line}`)).toEqual([
      'GET /rest/ping{format?} App\\Http\\Controllers\\Subsonic\\PingController@__invoke :16',
      'POST /rest/ping{format?} App\\Http\\Controllers\\Subsonic\\PingController@__invoke :16',
      'GET /rest/getLicense{format?} App\\Http\\Controllers\\Subsonic\\GetLicenseController@__invoke :16',
      'POST /rest/getLicense{format?} App\\Http\\Controllers\\Subsonic\\GetLicenseController@__invoke :16',
      'GET /after A@b :21',
    ]);
    expect(result.routes[0]?.middleware).toEqual(['AuthenticateSubsonicRequests']);
    const kinds = result.gaps.map((gap) => gap.kind);
    expect(kinds).not.toContain('laravel-route-path-unresolved');
    // The computed middleware is still said, once rather than once per element.
    expect(kinds.filter((kind) => kind === 'laravel-middleware-unresolved')).toHaveLength(1);
  });

  it('binds a list element in bare interpolation, concatenation, names and string actions', () => {
    expect(
      listed(
        [
          "foreach (['users', 'teams'] as $i => $thing) {",
          "    Route::get(\"/$thing/export\", 'ExportController@' . $thing);",
          "    Route::post('/' . $thing . '/' . $i, [ImportController::class, $thing]);",
          '}',
        ].join('\n'),
      ),
    ).toEqual([
      'GET /users/export ExportController@users',
      'POST /users/0 ImportController@users',
      'GET /teams/export ExportController@teams',
      'POST /teams/1 ImportController@teams',
    ]);
  });

  it('unrolls nested loops', () => {
    expect(
      listed(
        [
          "foreach (array('v1', 'v2') as $version) {",
          "    foreach (['a', 'b'] as $name) { Route::get(\"{$version}/{$name}\", 'X@y'); }",
          '}',
        ].join('\n'),
      ).map((line) => line.split(' ').slice(0, 2).join(' ')),
    ).toEqual(['GET /v1/a', 'GET /v1/b', 'GET /v2/a', 'GET /v2/b']);
  });

  it('keeps the gap when the subject is not a literal', () => {
    for (const body of [
      "foreach (config('routes') as $path) { Route::get($path, 'X@y'); }",
      // Written again after the literal assignment: its value at the loop is not known.
      "$paths = ['a'];\n$paths[] = 'b';\nforeach ($paths as $path) { Route::get($path, 'X@y'); }",
      // Assigned only after the loop.
      "foreach ($paths as $path) { Route::get($path, 'X@y'); }\n$paths = ['a'];",
      // An element that is not a literal.
      "foreach (['a', $other] as $path) { Route::get($path, 'X@y'); }",
    ]) {
      const result = evaluate(body);
      expect(result.routes, body).toEqual([]);
      expect(result.gaps.map((gap) => gap.kind), body).toEqual(['laravel-route-path-unresolved']);
    }
  });

  it('does not unroll past the iteration bound', () => {
    const elements = Array.from({ length: 501 }, (_, index) => `'p${index}'`).join(', ');
    const result = evaluate(`foreach ([${elements}] as $path) { Route::get($path, 'X@y'); }`);
    expect(result.routes).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['laravel-route-path-unresolved']);
  });

  it('leaves a loop that declares no routes alone', () => {
    expect(listed("foreach (['a'] as $x) { $y = $x; }\nRoute::get('/z', 'Z@z');")).toEqual(['GET /z Z@z']);
  });
});
