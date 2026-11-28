using Microsoft.AspNetCore.Mvc;

namespace Shop.Api.Controllers;

[ApiController]
[Route(Routes.Reports)]
public class ReportsController : ControllerBase
{
    [HttpGet(Routes.Daily)]
    public IActionResult Daily() => Ok();
}
