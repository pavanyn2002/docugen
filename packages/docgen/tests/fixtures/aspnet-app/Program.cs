using Shop.Api.Endpoints;

var builder = WebApplication.CreateBuilder(args);
builder.Services.AddControllers();

var app = builder.Build();

app.UseAuthorization();
app.MapControllers();

app.MapGet("/ping", () => "pong");
app.MapGet("/version", () => "1.0").AllowAnonymous();

// app.MapGet("/commented-out", () => "no");
var banner = "app.MapGet(\"/in-a-string\", () => 1)";

var api = app.MapGroup("/api").RequireAuthorization();
var todos = api.MapGroup("/todos");
todos.MapTodos();

api.MapGroup("/admin")
    .RequireAuthorization("AdminOnly")
    .MapDelete("/cache/{key}", (string key) => Results.NoContent());

api.MapMethods("/probe", new[] { "GET", "HEAD" }, () => Results.Ok());
api.MapPost(dynamicPath, () => Results.Ok());

// Not routers: these must never become endpoints.
mapper.MapGet("/not-a-route", x => x);
cache.MapPost("/also-not", 1);

app.MapHub<ChatHub>("/hubs/chat");

app.Run();
