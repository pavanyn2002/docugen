import { beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseAspNetSources, extractAspNetEndpoints, loadAspNetGrammar } from '../src/extract/endpoints/aspnet.js';
import type { AspNetResult } from '../src/extract/endpoints/aspnet.js';
import { readCSharpSource } from '../src/extract/csharp-source.js';

const NL = String.fromCharCode(10);

// The syntax-tree reader is synchronous once the C# grammar is loaded.
beforeAll(() => loadAspNetGrammar());
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'aspnet-app');

const run = (): Promise<AspNetResult> => extractAspNetEndpoints({ root: FIXTURE, exclude: [] });
const routes = (result: { entries: readonly { method: string; path: string }[] }): readonly string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();
const analyse = (files: Record<string, string>): AspNetResult => analyseAspNetSources(new Map(Object.entries(files)));
const find = (result: AspNetResult, method: string, routePath: string) =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);

describe('partial controllers', () => {
  const files = {
    'Api/PartController.cs':
      'namespace Api;\n' +
      '[Route("odata/[controller]")]\n' +
      'public partial class PartController : ControllerBase\n{\n' +
      '    [HttpGet("one")] public IActionResult One() => Ok();\n}\n',
    'Api/PartController.Secure.cs':
      'namespace Api;\n' +
      '[Authorize]\n' +
      'public partial class PartController\n{\n' +
      '    [HttpGet("two")] public IActionResult Two() => Ok();\n' +
      '    [AllowAnonymous, HttpGet("open")] public IActionResult Open() => Ok();\n}\n',
    'Other/PartController.cs':
      'namespace Other;\n' +
      'public partial class PartController\n{\n' +
      '    [HttpGet("elsewhere")] public IActionResult Elsewhere() => Ok();\n}\n',
  };

  it('documents the actions of every part under the shared route', () => {
    const result = analyse(files);
    expect(routes(result)).toEqual(['GET /odata/Part/one', 'GET /odata/Part/open', 'GET /odata/Part/two']);
  });

  // The class is one class: an [Authorize] written on one part guards them all.
  it('applies a class-level [Authorize] from one part to actions in another', () => {
    const result = analyse(files);
    expect(find(result, 'GET', '/odata/Part/one')?.middleware).toEqual(['Authorize']);
    expect(find(result, 'GET', '/odata/Part/two')?.middleware).toEqual(['Authorize']);
    expect(find(result, 'GET', '/odata/Part/open')?.middleware).toEqual(['AllowAnonymous']);
  });

  it('does not merge a same-named partial class from another namespace', () => {
    const result = analyse(files);
    expect(routes(result)).not.toContain('GET /odata/Part/elsewhere');
    const outside = result.gaps.filter((gap) => gap.kind === 'aspnet-route-outside-controller');
    expect(outside.map((gap) => gap.source?.file)).toEqual(['Other/PartController.cs']);
  });
});

describe('minimal API handler attributes', () => {
  const program = (body: string): Record<string, string> => ({
    'Program.cs':
      'var builder = WebApplication.CreateBuilder(args);\nvar app = builder.Build();\n' + body + '\napp.Run();\n',
  });

  it('reads [Authorize] written on the handler lambda', () => {
    const result = analyse(
      program(
        'app.MapGet("/attr", [Authorize] () => 1);\n' +
          'app.MapGet("/attr-policy", [Authorize(Roles = "Admin")] async (HttpContext c) => 1);\n' +
          'app.MapGet("/open", () => 1);\n',
      ),
    );
    expect(find(result, 'GET', '/attr')?.middleware).toEqual(['Authorize']);
    expect(find(result, 'GET', '/attr-policy')?.middleware).toEqual(['Authorize(Roles = "Admin")']);
    expect(find(result, 'GET', '/open')?.middleware).toEqual([]);
  });

  it('lets [AllowAnonymous] on the handler override group authorization', () => {
    const result = analyse(
      program(
        'var api = app.MapGroup("/api").RequireAuthorization();\n' +
          'api.MapGet("/secure", () => 1);\n' +
          'api.MapGet("/public", [AllowAnonymous] () => 1);\n',
      ),
    );
    expect(find(result, 'GET', '/api/secure')?.middleware).toEqual(['RequireAuthorization']);
    expect(find(result, 'GET', '/api/public')?.middleware).toEqual(['AllowAnonymous']);
  });

  it('reads attributes on a method-group handler declared in the repository', () => {
    const result = analyse({
      ...program('app.MapGet("/reports", Handlers.Get);\napp.MapGet("/plain", Handlers.Plain);\n'),
      'Handlers.cs':
        'public static class Handlers\n{\n' +
        '    [Authorize(Policy = "reports")]\n    public static IResult Get() => Results.Ok();\n' +
        '    public static IResult Plain() => Results.Ok();\n}\n',
    });
    expect(find(result, 'GET', '/reports')?.middleware).toEqual(['Authorize(Policy = "reports")']);
    expect(find(result, 'GET', '/plain')?.middleware).toEqual([]);
  });
});

describe('C# source lexing', () => {
  it('blanks comments and string contents without moving any offset', () => {
    const text = 'var a = "x // y"; // gone\n/* [HttpGet] */ var b = @"multi\n""line";\nvar c = $"{a}";';
    const source = readCSharpSource('a.cs', text);

    expect(source.code.length).toBe(text.length);
    expect(source.masked.length).toBe(text.length);
    expect(source.code).not.toContain('gone');
    expect(source.code).not.toContain('HttpGet');
    expect(source.code).toContain('x // y');
    expect(source.masked).not.toContain('x // y');
    expect(source.lineAt(text.indexOf('var c'))).toBe(4);
  });

  it('reads attribute lists but not indexers or collection expressions', () => {
    const source = readCSharpSource(
      'a.cs',
      'class A {\n  [HttpGet("x"), Authorize]\n  public int M(int[] xs) { var y = xs[0]; int[] z = [1, 2]; return y; }\n}',
    );
    expect(source.attributes.map((attribute) => attribute.name)).toEqual(['HttpGet', 'Authorize']);
    expect(source.attributes[0]?.args).toBe('"x"');
  });

  it('survives a raw string literal that contains quotes and brackets', () => {
    const source = readCSharpSource('a.cs', 'var s = """\n  [HttpGet("no")] "quoted"\n  """;\n[Route("yes")] class A {}');
    expect(source.attributes.map((attribute) => attribute.name)).toEqual(['Route']);
  });
});

describe('ASP.NET controllers', () => {
  it('composes class and method templates across the whole fixture', async () => {
    const result = await run();

    expect(result.found).toBe(true);
    expect(routes(result).filter((route) => !route.includes('/todos') && !route.includes('/ping'))).toEqual(
      expect.arrayContaining([
        'DELETE /api/Orders/{id}',
        'GET /Billing/Invoices/{id?}',
        'GET /api/Orders',
        'GET /api/Orders/Export',
        'GET /api/Orders/search',
        'GET /api/Orders/{id:int}',
        'GET /files/{*path}',
        'GET /internal/v1/reports/daily',
        'GET /status',
        'PATCH /api/Orders/bulk',
        'POST /api/Orders',
        'POST /api/Orders/search',
        'PUT /api/Orders/bulk',
        'PUT /api/Orders/{id}/status',
      ]),
    );
  });

  it('never reads a commented-out, doc-comment or string-quoted attribute as a route', async () => {
    const paths = (await run()).entries.map((entry) => entry.path).join(' ');

    expect(paths).not.toContain('legacy');
    expect(paths).not.toContain('in-a-doc-comment');
    expect(paths).not.toContain('in-a-string');
    expect(paths).not.toContain('commented-out');
  });

  it('skips test projects and build output', async () => {
    const result = await run();

    expect(result.entries.some((entry) => entry.path.includes('test-only'))).toBe(false);
    expect(result.entries.some((entry) => entry.path.includes('generated'))).toBe(false);
  });

  it('does not document an HTTP client or a conventionally routed controller as endpoints', async () => {
    const result = await run();

    expect(result.entries.some((entry) => entry.path.includes('inventory'))).toBe(false);
    expect(result.entries.some((entry) => entry.source.file.endsWith('HomeController.cs') && entry.path === '/')).toBe(
      false,
    );
  });

  it('records authorization, with AllowAnonymous overriding an inherited Authorize', async () => {
    const result = await run();

    expect(find(result, 'GET', '/api/Orders')?.middleware).toEqual(['Authorize']);
    expect(find(result, 'PUT', '/api/Orders/{id}/status')?.middleware).toEqual(['Authorize', 'Authorize(Roles = "Admin")']);
    expect(find(result, 'DELETE', '/api/Orders/{id}')?.middleware).toEqual([
      'Authorize',
      'Authorize(Policy = "CanDelete")',
    ]);
    expect(find(result, 'GET', '/status')?.middleware).toEqual(['AllowAnonymous']);
    expect(find(result, 'GET', '/internal/v1/reports/daily')?.middleware).toEqual([]);
  });

  it('extracts parameter names from constrained, optional and catch-all segments', async () => {
    const result = await run();

    expect(find(result, 'GET', '/api/Orders/{id:int}')?.params).toEqual(['id']);
    expect(find(result, 'GET', '/Billing/Invoices/{id?}')?.params).toEqual(['id']);
    expect(find(result, 'GET', '/files/{*path}')?.params).toEqual(['path']);
  });

  it('names the request body type only when it is unambiguous', async () => {
    const result = await run();

    expect(find(result, 'POST', '/api/Orders')?.requestShape).toEqual({ name: 'CreateOrderRequest', kind: 'csharp' });
    expect(find(result, 'PUT', '/api/Orders/{id}/status')?.requestShape).toEqual({
      name: 'UpdateStatusRequest',
      kind: 'csharp',
    });
    expect(find(result, 'GET', '/api/Orders/search')?.requestShape).toBeUndefined();
  });

  // 2.0: the reader works on syntax trees, so entries are `ast` / high certainty (was `regex` / low).
  it('marks every entry as read from the syntax tree and points at the attribute line', async () => {
    const result = await run();
    const create = find(result, 'POST', '/api/Orders');

    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
    expect(create?.source).toEqual({ file: 'Controllers/OrdersController.cs', line: 23 });
    expect(create?.handler).toEqual({ file: 'Controllers/OrdersController.cs', line: 24 });
  });

  it('reports a route template it cannot resolve instead of guessing', async () => {
    const result = await run();
    const gap = result.gaps.find((candidate) => candidate.kind === 'aspnet-route-unresolved');

    expect(gap?.message).toContain('RuntimeRoutes.Computed');
    expect(gap?.source?.file).toBe('Controllers/OrdersController.cs');
    expect(result.entries.some((entry) => entry.path.includes('Computed'))).toBe(false);
  });

  // 2.0: conventional patterns are expanded for controllers without attribute routes.
  it('expands a conventional route pattern for a controller without attribute routes', () => {
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);' + NL + 'var app = builder.Build();\napp.MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}");\n',
      'HomeController.cs': 'public class HomeController : Controller { public IActionResult Index() => View(); }',
    });

    expect(routes(result)).toEqual(['ALL /Home/Index/{id?}']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('aspnet-conventional-routes-not-extracted');
  });

  it('still reports actions reachable only by a conventional pattern when none is mapped', () => {
    const result = analyse({
      'HomeController.cs': 'public class HomeController : Controller { public IActionResult Index() => View(); }',
    });

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('aspnet-conventional-routes-not-extracted');
  });

  it('gives a verb-less [Route] method the ALL method', () => {
    const result = analyse({
      'A.cs': '[ApiController]\n[Route("a")]\npublic class AController : ControllerBase {\n  [Route("any")]\n  public IActionResult Any() => Ok();\n}',
    });
    expect(routes(result)).toEqual(['ALL /a/any']);
  });

  it('reports an unknown [area] token and an unresolved base controller', () => {
    const result = analyse({
      'A.cs':
        '[Route("[area]/[controller]")]\npublic class AController : Controller {\n  [HttpGet] public IActionResult G() => Ok();\n}\n' +
        'public class BController : SharedLibraryController {\n  [HttpGet("b")] public IActionResult G() => Ok();\n}',
    });

    expect(result.gaps.map((gap) => gap.kind)).toEqual(
      expect.arrayContaining(['aspnet-route-unresolved', 'aspnet-base-controller-unresolved']),
    );
    expect(result.entries.some((entry) => entry.path.includes('[area]'))).toBe(false);
    expect(find(result, 'GET', '/b')?.finalPathResolved).toBe(false);
  });

  it('does not treat an attribute-carrying class that is not a controller as one', () => {
    const result = analyse({
      'A.cs': 'public interface IOrdersApi {\n  [HttpGet("orders")] Task<string> Get();\n}\npublic class Dto { [HttpGet("x")] public int M() => 1; }',
    });
    expect(result.entries).toEqual([]);
  });
});

describe('ASP.NET minimal APIs', () => {
  it('follows groups, chained calls and an extension-method registrar in another file', async () => {
    const minimal = routes(await run()).filter((route) => /todos|ping|version|admin|probe|orphan/.test(route));

    expect(minimal).toEqual([
      'DELETE /api/admin/cache/{key}',
      'GET /api/probe',
      'GET /api/todos',
      'GET /api/todos/{id:int}',
      'GET /orphan',
      'GET /ping',
      'GET /version',
      'HEAD /api/probe',
      'POST /api/todos',
      'PUT /api/todos/{id:int}',
    ]);
  });

  it('applies group and route authorization as middleware', async () => {
    const result = await run();

    expect(find(result, 'GET', '/ping')?.middleware).toEqual([]);
    expect(find(result, 'GET', '/version')?.middleware).toEqual(['AllowAnonymous']);
    expect(find(result, 'GET', '/api/todos')?.middleware).toEqual(['RequireAuthorization']);
    expect(find(result, 'POST', '/api/todos')?.middleware).toEqual([
      'RequireAuthorization',
      'AddEndpointFilter<ValidationFilter>',
    ]);
    expect(find(result, 'DELETE', '/api/admin/cache/{key}')?.middleware).toEqual([
      'RequireAuthorization',
      'RequireAuthorization("AdminOnly")',
    ]);
  });

  it('never emits a route from a receiver that is not proven to be a route builder', async () => {
    const paths = (await run()).entries.map((entry) => entry.path);

    expect(paths).not.toContain('/not-a-route');
    expect(paths).not.toContain('/also-not');
  });

  it('marks a registrar that is never called as unresolved', async () => {
    const result = await run();

    expect(find(result, 'GET', '/orphan')?.finalPathResolved).toBe(false);
    expect(result.gaps.some((gap) => gap.kind === 'aspnet-route-group-unresolved' && gap.message.includes('MapOrphans'))).toBe(
      true,
    );
    expect(find(result, 'GET', '/api/todos')?.finalPathResolved).toBeUndefined();
  });

  it('reports a computed path and unsupported endpoint kinds', async () => {
    const kinds = (await run()).gaps.map((gap) => gap.kind);

    expect(kinds).toContain('aspnet-route-unresolved');
    expect(kinds).toContain('aspnet-hub-not-extracted');
  });

  it('does not evaluate a registrar twice when it is called once', async () => {
    const result = await run();
    expect(result.entries.filter((entry) => entry.path.endsWith('/todos') && entry.method === 'GET')).toHaveLength(1);
  });

  it('reads endpoints registered inside UseEndpoints', () => {
    const result = analyse({
      'Startup.cs':
        'public class Startup {\n  public void Configure(IApplicationBuilder app) {\n    app.UseEndpoints(endpoints =>\n    {\n      endpoints.MapGet("/health", () => "ok");\n      endpoints.MapControllers();\n    });\n  }\n}',
    });
    expect(routes(result)).toEqual(['GET /health']);
  });

  it('treats a group mutated after its routes were added as protected', () => {
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);' + NL + 'var app = builder.Build();\nvar g = app.MapGroup("/g");\ng.MapGet("/a", () => 1);\ng.RequireAuthorization();\n',
    });
    expect(find(result, 'GET', '/g/a')?.middleware).toEqual(['RequireAuthorization']);
  });

  it('tells overloaded registrars apart by argument count and follows expression-bodied helpers', () => {
    // bitwarden PAM: `WithPamDefaults(this g) => g.WithPamDefaults(policy, flag)` overloads
    // `WithPamDefaults(this g, string policy, string flag) { ...; return g; }`. Both were
    // "declared 2 times", so every PAM endpoint lost its `/leases`-style prefix.
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);' + NL + 'var app = builder.Build();\n' +
        'app.MapGroup("/leases").WithDefaults().MapLeases();\n' +
        'app.MapGroup("/admin").WithAdmin().MapLeases();\n' +
        'app.MapGroup("/mapped").Mapped().MapLeases();\n',
      'Ext.cs':
        'public static class Ext {\n' +
        '  private static RouteGroupBuilder WithDefaults(this RouteGroupBuilder group) =>\n' +
        '      group.WithDefaults("app", "flag");\n' +
        '  private static RouteGroupBuilder WithDefaults(this RouteGroupBuilder group, string policy, string flag, int order = 0)\n' +
        '  {\n    group.RequireAuthorization(policy);\n    return group;\n  }\n' +
        '  private static RouteGroupBuilder WithAdmin(this RouteGroupBuilder group) =>\n' +
        '      group.WithDefaults("admin", "flag").AddEndpointFilter<Filter>();\n' +
        '  private static RouteGroupBuilder Mapped(this RouteGroupBuilder group) => group.MapGroup("/inner");\n' +
        '  public static void MapLeases(this RouteGroupBuilder g) { g.MapGet("/", () => 1); }\n' +
        '}',
    });
    expect(routes(result)).toEqual(expect.arrayContaining(['GET /leases', 'GET /admin']));
    expect(result.gaps.filter((gap) => gap.kind === 'aspnet-route-group-unresolved' && gap.message.includes('declared'))).toEqual([]);
    // A helper that returns a mapped child group is not taken to return its receiver.
    expect(routes(result)).not.toContain('GET /mapped');
  });

  it('reports ambiguous registrars, Carter modules and FastEndpoints', () => {
    const result = analyse({
      'Program.cs': 'var builder = WebApplication.CreateBuilder(args);' + NL + 'var app = builder.Build();\napp.MapGroup("/x").MapThings();\napp.MapCarter();\n',
      'A.cs': 'public static class A { public static void MapThings(this RouteGroupBuilder g) { g.MapGet("/a", () => 1); } }',
      'B.cs': 'public static class B { public static void MapThings(this RouteGroupBuilder g) { g.MapGet("/b", () => 1); } }',
      'C.cs':
        'public class Mod : ICarterModule {\n  public void AddRoutes(IEndpointRouteBuilder app) { app.MapGet("/carter", () => 1); }\n}',
      'D.cs': 'public class Ep : Endpoint<Req, Res> {\n  public override void Configure() { Get("/fast"); }\n}',
    });

    const kinds = result.gaps.map((gap) => gap.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'aspnet-route-group-unresolved',
        'aspnet-carter-not-extracted',
        'aspnet-fastendpoints-not-extracted',
      ]),
    );
    expect(result.entries.every((entry) => entry.finalPathResolved === false)).toBe(true);
    expect(result.entries.some((entry) => entry.path.includes('carter') || entry.path.includes('fast'))).toBe(false);
  });

  const PROGRAM = 'var builder = WebApplication.CreateBuilder(args);' + NL + 'var app = builder.Build();' + NL;

  // `orders.MapOrders().RequireAuthorization()` protects the group the registrar
  // returns. Reading it as protecting the builder it was called on would mark
  // every other endpoint of the application as protected too.
  it('attributes a convention chained on a registrar to the group it returns', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGet("/open", () => 1);' + NL + 'app.MapOrders().RequireAuthorization();' + NL,
      'Orders.cs':
        'public static class Orders {\n  public static RouteGroupBuilder MapOrders(this IEndpointRouteBuilder app) {\n' +
        '    var api = app.MapGroup("api/orders").HasApiVersion(1.0);\n    api.MapGet("/", () => 1);\n    return api;\n  }\n}',
    });

    expect(find(result, 'GET', '/api/orders')?.middleware).toEqual(['RequireAuthorization']);
    expect(find(result, 'GET', '/open')?.middleware).toEqual([]);
  });

  // 2.0: the registrar's return value is evaluated, so the endpoint builder it returns is followed.
  it('applies a convention to the endpoint builder a registrar returns', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapOrders().RequireAuthorization();' + NL,
      'Orders.cs':
        'public static class Orders {\n  public static IEndpointConventionBuilder MapOrders(this IEndpointRouteBuilder app) {\n' +
        '    return app.MapGet("/orders", () => 1);\n  }\n}',
    });

    expect(find(result, 'GET', '/orders')?.middleware).toEqual(['RequireAuthorization']);
    expect(result.gaps.map((gap) => gap.kind)).not.toContain('aspnet-convention-target-unresolved');
  });

  it('says so when a convention follows a registrar that returns nothing it can follow', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapOrders().RequireAuthorization();' + NL,
      'Orders.cs':
        'public static class Orders {\n  public static IEndpointConventionBuilder MapOrders(this IEndpointRouteBuilder app) {\n' +
        '    app.MapGet("/orders", () => 1);\n    return Registry.Builder;\n  }\n}',
    });

    expect(find(result, 'GET', '/orders')?.middleware).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('aspnet-convention-target-unresolved');
  });

  it('does not let MapControllers().RequireAuthorization() mark minimal endpoints', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGet("/open", () => 1);' + NL + 'app.MapControllers().RequireAuthorization();' + NL,
    });
    expect(find(result, 'GET', '/open')?.middleware).toEqual([]);
  });

  it('follows a versioned API builder and a static registrar call', () => {
    const result = analyse({
      'Program.cs':
        PROGRAM + 'var v = app.NewVersionedApi("Catalog");' + NL + 'CatalogApi.Map(v.MapGroup("/api/catalog"));' + NL,
      'CatalogApi.cs':
        'public static class CatalogApi {\n  public static void Map(RouteGroupBuilder group) {\n    group.MapGet("/items", () => 1);\n  }\n}',
    });
    expect(routes(result)).toEqual(['GET /api/catalog/items']);
    expect(result.entries[0]?.finalPathResolved).toBeUndefined();
  });

  it('picks the same-named registrar in the calling project', () => {
    const registrar = (route: string): string =>
      `public static class Api {\n  public static void MapTodos(this IEndpointRouteBuilder routes) {\n    routes.MapGet("${route}", () => 1);\n  }\n}`;
    const result = analyse({
      'Api/Program.cs': PROGRAM + 'app.MapGroup("/v1").MapTodos();' + NL,
      'Api/Todos/TodoApi.cs': registrar('/api-todos'),
      'Web/Server/TodoApi.cs': registrar('/web-todos'),
    });

    expect(find(result, 'GET', '/v1/api-todos')?.finalPathResolved).toBeUndefined();
    expect(find(result, 'GET', '/web-todos')?.finalPathResolved).toBe(false);
  });

  it('reads Map(pattern, handler) as every method, but not a pipeline branch', () => {
    const result = analyse({
      'Program.cs':
        PROGRAM + 'app.Map("/any", () => Results.Ok());' + NL + 'app.Map("/branch", branch => { branch.UseRouting(); });' + NL,
    });
    expect(routes(result)).toEqual(['ALL /any']);
  });

  it('reads MapMethods with HttpMethods constants', () => {
    const result = analyse({ 'Program.cs': PROGRAM + 'app.MapMethods("/check", [HttpMethods.Options], () => 1);' + NL });
    expect(routes(result)).toEqual(['OPTIONS /check']);
  });

  it('does not treat an unrelated Build() as an application', () => {
    const result = analyse({
      'Program.cs': 'var config = new ConfigurationBuilder().Build();\nvar app = host.Build();\napp.MapGet("/x", () => 1);\n',
    });
    expect(result.entries).toEqual([]);
  });

  it('is deterministic', async () => {
    expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
  });
});
