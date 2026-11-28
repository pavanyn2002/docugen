using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

[ApiController]
[Route("test-only")]
public class FakeController : ControllerBase
{
    [HttpGet("stub")]
    public IActionResult Stub() => Ok();
}

public class TestOnlyThing
{
    public int Id { get; set; }
}

public class TestContext : DbContext
{
    public DbSet<TestOnlyThing> TestOnlyThings { get; set; }
}
