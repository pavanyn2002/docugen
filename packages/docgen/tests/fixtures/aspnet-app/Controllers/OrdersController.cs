using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Shop.Api.Controllers;

/// <summary>
/// [HttpGet("in-a-doc-comment")] is documentation, not a route.
/// </summary>
public class OrdersController : BaseApiController
{
    private const string Search = "search";

    [HttpGet]
    public async Task<ActionResult<IEnumerable<OrderDto>>> GetAll(CancellationToken ct) => Ok();

    [HttpGet("{id:int}")]
    public async Task<ActionResult<OrderDto>> GetById(int id) => Ok();

    [HttpGet(Search)]
    [HttpPost(Search)]
    public IActionResult Find([FromQuery] string q) => Ok();

    [HttpPost]
    public async Task<IActionResult> Create([FromBody] CreateOrderRequest request)
    {
        var template = "[HttpDelete(\"in-a-string\")]";
        return Ok();
    }

    [HttpPut("{id}/status")]
    [Authorize(Roles = "Admin")]
    public IActionResult SetStatus(int id, UpdateStatusRequest body, [FromServices] IClock clock) => Ok();

    // [HttpDelete("legacy")]
    [HttpDelete("{id}")]
    [Authorize(Policy = "CanDelete")]
    public IActionResult Remove(int id) => NoContent();

    [AllowAnonymous]
    [HttpGet("~/status")]
    public IActionResult Status() => Ok();

    [HttpGet("/files/{*path}")]
    public IActionResult Files(string path) => Ok();

    [HttpGet("[action]")]
    public Task<IActionResult> ExportAsync() => Task.FromResult<IActionResult>(Ok());

    [Route("bulk")]
    [AcceptVerbs("PUT", "PATCH")]
    public IActionResult Bulk() => Ok();

    [HttpGet(RuntimeRoutes.Computed)]
    public IActionResult Computed() => Ok();
}
