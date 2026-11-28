[ApiController]
[Route("generated")]
public class GeneratedController : ControllerBase
{
    [HttpGet("x")]
    public IActionResult X() => Ok();
}
