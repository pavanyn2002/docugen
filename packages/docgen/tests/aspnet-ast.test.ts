import { beforeAll, describe, expect, it } from 'vitest';
import { analyseAspNetSources, loadAspNetGrammar } from '../src/extract/endpoints/aspnet.js';
import type { AspNetResult } from '../src/extract/endpoints/aspnet.js';

/**
 * Behaviour the syntax-tree reader adds over the old text reader: SignalR,
 * gRPC, authorization policies, spec exclusion, response shapes, inherited
 * actions, conventional areas, preprocessor directives and the audit gaps.
 */

beforeAll(() => loadAspNetGrammar());

const NL = String.fromCharCode(10);
const PROGRAM = 'var builder = WebApplication.CreateBuilder(args);' + NL + 'var app = builder.Build();' + NL;
const analyse = (files: Record<string, string>): AspNetResult => analyseAspNetSources(new Map(Object.entries(files)));
const routes = (result: AspNetResult): readonly string[] => result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();
const find = (result: AspNetResult, method: string, routePath: string) =>
  result.entries.find((entry) => entry.method === method && entry.path === routePath);
const gapKinds = (result: AspNetResult): readonly string[] => result.gaps.map((gap) => gap.kind);

describe('SignalR hubs', () => {
  const hub =
    'public class ChatHub : Hub {\n' +
    '  public async Task Send(string message) { }\n' +
    '  [HubMethodName("join")] public Task JoinRoom(string room) => Task.CompletedTask;\n' +
    '  [Authorize(Roles = "admin")] public Task Kick(string user) => Task.CompletedTask;\n' +
    '  public override Task OnConnectedAsync() => base.OnConnectedAsync();\n' +
    '  public static void Helper() { }\n' +
    '  private void Hidden() { }\n' +
    '}\n';

  it('lists the connection and one event per invocable hub method', () => {
    const result = analyse({ 'Program.cs': PROGRAM + 'app.MapHub<ChatHub>("/hubs/chat");' + NL, 'Hubs/ChatHub.cs': hub });
    expect(routes(result)).toEqual(['EVENT /hubs/chat#Kick', 'EVENT /hubs/chat#Send', 'EVENT /hubs/chat#join', 'WS /hubs/chat']);
    expect(result.entries.every((entry) => entry.protocol === 'signalr')).toBe(true);
    expect(find(result, 'EVENT', '/hubs/chat#Kick')?.middleware).toEqual(['Authorize(Roles = "admin")']);
    expect(find(result, 'EVENT', '/hubs/chat#Send')?.middleware).toEqual([]);
  });

  it('guards the connection and every method with [Authorize] on the hub', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapHub<SecureHub>("/secure");' + NL,
      'SecureHub.cs': '[Authorize]\npublic class SecureHub : Hub<IClient> {\n  public Task Ping() => Task.CompletedTask;\n}\n',
    });
    expect(find(result, 'WS', '/secure')?.middleware).toEqual(['Authorize']);
    expect(find(result, 'EVENT', '/secure#Ping')?.middleware).toEqual(['Authorize']);
  });

  it('includes methods inherited from an in-repo base hub', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapHub<RoomHub>("/rooms");' + NL,
      'BaseHub.cs': 'public abstract class BaseHub : Hub {\n  public Task Leave() => Task.CompletedTask;\n}\n',
      'RoomHub.cs': 'public class RoomHub : BaseHub {\n  public Task Enter() => Task.CompletedTask;\n}\n',
    });
    expect(routes(result)).toEqual(['EVENT /rooms#Enter', 'EVENT /rooms#Leave', 'WS /rooms']);
  });

  it('lists the connection and reports a hub that is not in the repository', () => {
    const result = analyse({ 'Program.cs': PROGRAM + 'app.MapHub<ExternalHub>("/ext");' + NL });
    expect(routes(result)).toEqual(['WS /ext']);
    expect(gapKinds(result)).toContain('aspnet-hub-not-extracted');
  });

  it('reports a hub declared in the repository that nothing maps', () => {
    const result = analyse({ 'Program.cs': PROGRAM + 'app.MapGet("/", () => 1);' + NL, 'Lonely.cs': 'public class LonelyHub : Hub { public Task A() => Task.CompletedTask; }\n' });
    expect(gapKinds(result)).toContain('aspnet-hub-unmapped');
  });
});

describe('gRPC services', () => {
  const service =
    'public class GreeterService : Greeter.GreeterBase {\n' +
    '  public override Task<HelloReply> SayHello(HelloRequest request, ServerCallContext context) => Task.FromResult(new HelloReply());\n' +
    '  public override async Task SayHellos(HelloRequest request, IServerStreamWriter<HelloReply> stream, ServerCallContext context) { }\n' +
    '  public override async Task<HelloReply> Collect(IAsyncStreamReader<HelloRequest> requests, ServerCallContext context) => new HelloReply();\n' +
    '  public override async Task Chat(IAsyncStreamReader<HelloRequest> requests, IServerStreamWriter<HelloReply> responses, ServerCallContext context) { }\n' +
    '  public void NotAnRpc() { }\n' +
    '}\n';
  const proto = 'syntax = "proto3";\n// service Commented {\npackage greet;\nservice Greeter {\n  rpc SayHello (HelloRequest) returns (HelloReply);\n}\n';

  it('lists one RPC per override at /<package>.<Service>/<Method>, with streaming and shapes', () => {
    const result = analyse({
      'Server/Program.cs': PROGRAM + 'app.MapGrpcService<GreeterService>();' + NL,
      'Server/Services/GreeterService.cs': service,
      'Server/Protos/greet.proto': proto,
    });
    expect(routes(result)).toEqual(['RPC /greet.Greeter/Chat', 'RPC /greet.Greeter/Collect', 'RPC /greet.Greeter/SayHello', 'RPC /greet.Greeter/SayHellos']);
    expect(find(result, 'RPC', '/greet.Greeter/SayHello')).toMatchObject({
      protocol: 'grpc',
      requestShape: { name: 'HelloRequest', kind: 'protobuf' },
      responseShape: { name: 'HelloReply', kind: 'protobuf' },
    });
    expect(find(result, 'RPC', '/greet.Greeter/SayHello')?.streaming).toBeUndefined();
    expect(find(result, 'RPC', '/greet.Greeter/SayHellos')?.streaming).toBe('server');
    expect(find(result, 'RPC', '/greet.Greeter/Collect')?.streaming).toBe('client');
    expect(find(result, 'RPC', '/greet.Greeter/Chat')?.streaming).toBe('bidi');
    expect(result.gaps).toEqual([]);
  });

  it('lists RPCs without a package, with a gap, when no .proto declares the service', () => {
    const result = analyse({ 'Program.cs': PROGRAM + 'app.MapGrpcService<GreeterService>();' + NL, 'GreeterService.cs': service });
    expect(routes(result)).toContain('RPC /Greeter/SayHello');
    expect(gapKinds(result)).toEqual(['aspnet-grpc-package-unknown']);
  });

  it('takes the package of the nearest .proto when several declare the service', () => {
    const result = analyse({
      'A/A.csproj': '',
      'A/Program.cs': PROGRAM + 'app.MapGrpcService<GreeterService>();' + NL,
      'A/GreeterService.cs': service,
      'A/greet.proto': 'package alpha;\nservice Greeter {}\n',
      'B/B.csproj': '',
      'B/greet.proto': 'package beta;\nservice Greeter {}\n',
    });
    expect(routes(result)).toContain('RPC /alpha.Greeter/SayHello');
  });

  it('reports a service whose package is ambiguous', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGrpcService<GreeterService>();' + NL,
      'GreeterService.cs': service,
      'v1/greet.proto': 'package greet.v1;\nservice Greeter {}\n',
      'v2/greet.proto': 'package greet.v2;\nservice Greeter {}\n',
    });
    expect(routes(result)).toContain('RPC /Greeter/SayHello');
    expect(result.gaps[0]?.message).toContain('greet.v1, greet.v2');
  });

  it('reports code-first services and services nothing maps', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGrpcService<CodeFirst>();' + NL,
      'CodeFirst.cs': 'public class CodeFirst : ICodeFirst { public Task<R> Do(Q q) => null; }\n',
      'Unmapped.cs': 'public class Unmapped : Other.OtherBase { public override Task<R> Do(Q q, ServerCallContext c) => null; }\n',
    });
    expect(result.entries).toEqual([]);
    expect(gapKinds(result)).toEqual(['aspnet-grpc-service-unmapped', 'aspnet-grpc-service-unresolved']);
  });
});

describe('authorization policies', () => {
  it('appends the requirement of a policy registered with AddAuthorization', () => {
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);\n' +
        'builder.Services.AddAuthorization(o => o.AddPolicy("admin", p => p.RequireRole("Admin", "Root")));\n' +
        'var app = builder.Build();\n' +
        'app.MapGet("/a", () => 1).RequireAuthorization("admin");\n',
      'AdminController.cs':
        '[ApiController, Route("c")]\npublic class AdminController : ControllerBase {\n  [Authorize(Policy = "admin"), HttpGet] public IActionResult Get() => Ok();\n}\n',
    });
    expect(find(result, 'GET', '/a')?.middleware).toEqual(['RequireAuthorization("admin") [RequireRole Admin Root]']);
    expect(find(result, 'GET', '/c')?.middleware).toEqual(['Authorize(Policy = "admin") [RequireRole Admin Root]']);
  });

  it('reads AddAuthorizationBuilder policies and framework constants as written', () => {
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);\n' +
        'builder.Services.AddAuthorizationBuilder().AddPolicy(Policies.Staff, p => p.RequireClaim(ClaimTypes.Role, Roles.Staff));\n' +
        'var app = builder.Build();\n' +
        'app.MapGet("/s", () => 1).RequireAuthorization(Policies.Staff);\n',
      'Policies.cs': 'public static class Policies { public const string Staff = "staff"; }\npublic static class Roles { public const string Staff = "Staff"; }\n',
    });
    expect(find(result, 'GET', '/s')?.middleware).toEqual(['RequireAuthorization(Policies.Staff) [RequireClaim ClaimTypes.Role Staff]']);
  });

  it('labels endpoints without authorization with the fallback policy', () => {
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);\n' +
        'builder.Services.AddAuthorization(o => { o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build(); });\n' +
        'var app = builder.Build();\n' +
        'app.UseAuthorization();\n' +
        'app.MapGet("/closed", () => 1);\n' +
        'app.MapGet("/open", () => 1).AllowAnonymous();\n',
    });
    expect(find(result, 'GET', '/closed')?.middleware).toEqual(['FallbackPolicy [RequireAuthenticatedUser]']);
    expect(find(result, 'GET', '/open')?.middleware).toEqual(['AllowAnonymous']);
  });

  it('applies RequireAuthorization on MapControllers to every controller action', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapControllers().RequireAuthorization();' + NL,
      'ItemsController.cs':
        '[ApiController, Route("items")]\npublic class ItemsController : ControllerBase {\n' +
        '  [HttpGet] public IActionResult List() => Ok();\n' +
        '  [AllowAnonymous, HttpGet("public")] public IActionResult Open() => Ok();\n}\n',
    });
    expect(find(result, 'GET', '/items')?.middleware).toEqual(['RequireAuthorization']);
    expect(find(result, 'GET', '/items/public')?.middleware).toEqual(['AllowAnonymous']);
  });
});

describe('spec exclusion', () => {
  it('marks [ApiExplorerSettings(IgnoreApi = true)] and ExcludeFromDescription()', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGet("/hidden", () => 1).ExcludeFromDescription();' + NL + 'app.MapGet("/shown", () => 1);' + NL,
      'HooksController.cs':
        '[ApiController, Route("hooks"), ApiExplorerSettings(IgnoreApi = true)]\npublic class HooksController : ControllerBase {\n  [HttpPost] public IActionResult Post() => Ok();\n}\n',
      'MixedController.cs':
        '[ApiController, Route("mixed")]\npublic class MixedController : ControllerBase {\n' +
        '  [HttpGet, ApiExplorerSettings(IgnoreApi = true)] public IActionResult A() => Ok();\n' +
        '  [HttpPost] public IActionResult B() => Ok();\n}\n',
    });
    expect(find(result, 'GET', '/hidden')?.specExcluded).toBe(true);
    expect(find(result, 'GET', '/shown')?.specExcluded).toBeUndefined();
    expect(find(result, 'POST', '/hooks')?.specExcluded).toBe(true);
    expect(find(result, 'GET', '/mixed')?.specExcluded).toBe(true);
    expect(find(result, 'POST', '/mixed')?.specExcluded).toBeUndefined();
  });
});

describe('request and response shapes', () => {
  it('reads controller shapes from ActionResult<T> and ProducesResponseType', () => {
    const result = analyse({
      'OrdersController.cs':
        '[ApiController, Route("orders")]\npublic class OrdersController : ControllerBase {\n' +
        '  [HttpGet("{id}")] public async Task<ActionResult<OrderDto>> Get(int id) => Ok();\n' +
        '  [HttpGet] [ProducesResponseType(typeof(List<OrderDto>), StatusCodes.Status200OK)] public async Task<IActionResult> List() => Ok();\n' +
        '  [HttpPost] public IActionResult Create([FromBody] NewOrder order) => Ok();\n' +
        '  [HttpDelete("{id}")] public async Task<IActionResult> Delete(int id) => Ok();\n}\n',
    });
    expect(find(result, 'GET', '/orders/{id}')?.responseShape?.name).toBe('OrderDto');
    expect(find(result, 'GET', '/orders')?.responseShape?.name).toBe('List<OrderDto>');
    expect(find(result, 'POST', '/orders')?.requestShape?.name).toBe('NewOrder');
    expect(find(result, 'DELETE', '/orders/{id}')?.responseShape).toBeUndefined();
  });

  it('reads minimal-API shapes from typed results and the implicit body', () => {
    const result = analyse({
      'Program.cs':
        'var builder = WebApplication.CreateBuilder(args);\n' +
        'builder.Services.AddScoped<OrderService>();\n' +
        'var app = builder.Build();\n' +
        'app.MapGet("/typed", Results<Ok<OrderDto>, NotFound> (int id) => TypedResults.NotFound());\n' +
        'app.MapGet("/created", () => TypedResults.Ok(new OrderDto()));\n' +
        'app.MapPost("/orders", (NewOrder order, OrderService service, CancellationToken token) => Results.Ok());\n' +
        'app.MapGet("/query", (OrderFilter filter) => 1);\n',
    });
    expect(find(result, 'GET', '/typed')?.responseShape?.name).toBe('OrderDto');
    expect(find(result, 'GET', '/created')?.responseShape?.name).toBe('OrderDto');
    expect(find(result, 'POST', '/orders')?.requestShape?.name).toBe('NewOrder');
    expect(find(result, 'GET', '/query')?.requestShape).toBeUndefined();
  });
});

describe('API versioning', () => {
  it('marks routes of a group selected by API version as request-constrained', () => {
    const result = analyse({
      'Program.cs':
        PROGRAM +
        'var api = app.NewVersionedApi("Catalog");\n' +
        'var v1 = api.MapGroup("api/catalog").HasApiVersion(1, 0);\n' +
        'var v2 = api.MapGroup("api/catalog").HasApiVersion(2, 0);\n' +
        'v1.MapGet("/items", () => 1);\n' +
        'v2.MapGet("/items", () => 2);\n' +
        'app.MapGet("/plain", () => 3);\n',
    });
    const items = result.entries.filter((entry) => entry.path === '/api/catalog/items');
    expect(items.map((entry) => entry.requestConstrained)).toEqual([true, true]);
    expect(find(result, 'GET', '/plain')?.requestConstrained).toBeUndefined();
  });
});

describe('controllers', () => {
  it('lists actions an abstract base in another file gives each derived controller', () => {
    const result = analyse({
      'Base/CrudController.cs':
        'public abstract class CrudController<T> : ControllerBase {\n  [HttpGet] public IActionResult List() => Ok();\n  [HttpGet("{id}")] public virtual IActionResult One(int id) => Ok();\n}\n',
      'Api/UsersController.cs': '[ApiController, Route("api/[controller]")]\npublic class UsersController : CrudController<User> {\n  public override IActionResult One(int id) => Ok();\n}\n',
      'Api/TeamsController.cs': '[ApiController, Route("api/[controller]")]\npublic class TeamsController : CrudController<Team> { }\n',
    });
    expect(routes(result)).toEqual(['GET /api/Teams', 'GET /api/Teams/{id}', 'GET /api/Users', 'GET /api/Users/{id}']);
    expect(find(result, 'GET', '/api/Users/{id}')?.handler?.file).toBe('Api/UsersController.cs');
  });

  it('skips [NonAction] and resolves nameof and the [action] token', () => {
    const result = analyse({
      'ReportsController.cs':
        '[ApiController, Route("reports/[action]")]\npublic class ReportsController : ControllerBase {\n' +
        '  [HttpGet] public IActionResult Daily() => Ok();\n' +
        '  [HttpGet("/" + nameof(Weekly))] public IActionResult Weekly() => Ok();\n' +
        '  [NonAction, HttpGet] public IActionResult Helper() => Ok();\n}\n',
    });
    expect(routes(result)).toEqual(['GET /Weekly', 'GET /reports/Daily']);
  });

  it('expands an area conventional route only for controllers in that area', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapControllerRoute("areas", "{area:exists}/{controller=Home}/{action=Index}/{id?}");' + NL,
      'Areas/Admin/UsersController.cs': '[Area("Admin")]\npublic class UsersController : Controller {\n  public IActionResult Index() => View();\n}\n',
      'HomeController.cs': 'public class HomeController : Controller {\n  public IActionResult Index() => View();\n}\n',
    });
    expect(routes(result)).toEqual(['ALL /Admin/Users/Index/{id?}']);
  });
});

describe('robustness', () => {
  it('reads members and statements inside preprocessor directives', () => {
    const result = analyse({
      'Program.cs':
        PROGRAM + '#if DEBUG\napp.MapGet("/debug", () => 1);\n#else\napp.MapGet("/release", () => 1);\n#endif\n',
      'FlagsController.cs':
        '[ApiController, Route("flags")]\npublic class FlagsController : ControllerBase {\n#if FEATURE\n  [HttpGet("on")] public IActionResult On() => Ok();\n#endif\n}\n',
    });
    expect(routes(result)).toEqual(['GET /debug', 'GET /flags/on', 'GET /release']);
  });

  it('finds a mapped gRPC service in a file the pre-filter would skip', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGrpcService<Impl>();' + NL,
      'Impl.cs': 'public class Impl : IImpl { }\n',
      'Real/Impl.cs': 'public class Impl : Base { }\n',
      'Real/Base.cs': 'public abstract class Base : Greeter.GreeterBase { public override Task<R> SayHello(Q q, ServerCallContext c) => null; }\n',
    });
    // Two declarations of Impl, neither nearer the program: ambiguous, so reported rather than guessed.
    expect(gapKinds(result)).toContain('aspnet-grpc-service-unresolved');
    expect(result.gaps.find((gap) => gap.kind === 'aspnet-grpc-service-unresolved')?.message).toContain('declared 2 times');
  });

  it('follows an application obtained from an in-repo factory', () => {
    const result = analyse({
      'Runner.cs':
        'public static class Runner {\n' +
        '  public static void Start() {\n    var app = BuildApp();\n    app.MapGet("/ping", () => 1);\n  }\n' +
        '  private static WebApplication BuildApp() {\n    var builder = WebApplication.CreateBuilder();\n    return builder.Build();\n  }\n}\n',
    });
    expect(routes(result)).toEqual(['GET /ping']);
    expect(result.gaps).toEqual([]);
  });

  it('reports a Map call on a receiver it cannot follow', () => {
    const result = analyse({ 'Mapper.cs': 'public class Mapper {\n  public void Go(object thing) {\n    thing.MapGet("/x", () => 1);\n  }\n}\n' });
    expect(result.entries).toEqual([]);
    expect(gapKinds(result)).toEqual(['aspnet-route-receiver-unresolved']);
  });

  it('does not follow a repository\'s own definitions of framework mapping methods', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGrpcService<GreeterService>();' + NL,
      'GreeterService.cs': 'public class GreeterService : Greeter.GreeterBase { public override Task<R> SayHello(Q q, ServerCallContext c) => null; }\n',
      'greet.proto': 'package greet;\nservice Greeter {}\n',
      'Extensions.cs':
        'public static class GrpcEndpointRouteBuilderExtensions {\n' +
        '  public static IEndpointConventionBuilder MapGrpcService<T>(this IEndpointRouteBuilder builder) {\n    return builder.MapMethods("/x", new[] { "POST" }, null);\n  }\n}\n',
    });
    expect(routes(result)).toEqual(['RPC /greet.Greeter/SayHello']);
    expect(result.gaps).toEqual([]);
  });

  it('treats a service a framework definition maps as served by the framework, not unmapped', () => {
    const result = analyse({
      'Program.cs': PROGRAM + 'app.MapGrpcReflectionService();' + NL,
      'Extensions.cs':
        'public static class GrpcReflectionEndpointRouteBuilderExtensions {\n' +
        '  public static GrpcServiceEndpointConventionBuilder MapGrpcReflectionService(this IEndpointRouteBuilder builder) {\n' +
        '    return builder.MapGrpcService<ReflectionServiceImpl>();\n  }\n}\n',
      'ReflectionServiceImpl.cs':
        'public class ReflectionServiceImpl : ServerReflection.ServerReflectionBase { public override Task Info(IAsyncStreamReader<Q> r, IServerStreamWriter<R> w, ServerCallContext c) => null; }\n',
    });
    expect(result.entries).toEqual([]);
    expect(gapKinds(result)).toEqual(['aspnet-framework-endpoints-not-listed']);
  });

  it('reports a file that does not parse completely', () => {
    const result = analyse({
      'BrokenController.cs': '[ApiController, Route("b")]\npublic class BrokenController : ControllerBase {\n  [HttpGet] public IActionResult Get() => Ok(\n}\n',
    });
    expect(gapKinds(result)).toContain('source-syntax-error');
  });
});
