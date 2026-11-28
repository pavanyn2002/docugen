namespace Shop.Api.Endpoints;

public static class TodoEndpoints
{
    public const string ById = "/{id:int}";

    public static RouteGroupBuilder MapTodos(this RouteGroupBuilder group)
    {
        group.MapGet("/", (TodoDb db) => db.Todos.ToListAsync());
        group.MapGet(ById, (int id, TodoDb db) => db.Todos.FindAsync(id));
        group.MapPost("/", (Todo todo, TodoDb db) => Results.Created())
            .AddEndpointFilter<ValidationFilter>();
        group.MapPut(ById, (int id, Todo todo) => Results.NoContent());
        return group;
    }

    // Never called from anywhere: its mount point is unknown.
    public static void MapOrphans(this IEndpointRouteBuilder routes)
    {
        routes.MapGet("/orphan", () => "x");
    }
}
