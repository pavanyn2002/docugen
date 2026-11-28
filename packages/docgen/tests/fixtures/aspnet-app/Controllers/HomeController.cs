using Microsoft.AspNetCore.Mvc;

namespace Shop.Api.Controllers;

// Conventionally routed: no attribute routes at all.
public class HomeController : Controller
{
    public IActionResult Index() => View();
}

[Area("Billing")]
[Route("[area]/[controller]")]
public class InvoicesController : Controller
{
    [HttpGet("{id?}")]
    public IActionResult Show(int? id) => View();
}

// A typed HTTP client: it calls endpoints, it does not serve them.
public class InventoryClient
{
    private readonly HttpClient _http;

    public Task<HttpResponseMessage> Get() => _http.GetAsync("/inventory/items");
}
