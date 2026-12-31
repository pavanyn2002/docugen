import { beforeAll, describe, expect, it } from 'vitest';
import { analyseAspNetSources, loadAspNetGrammar } from '../src/extract/endpoints/aspnet.js';

beforeAll(() => loadAspNetGrammar());
const analyse = (files: Record<string, string>) => analyseAspNetSources(new Map(Object.entries(files)));
const routes = (files: Record<string, string>): readonly string[] => analyse(files).entries.map((entry) => `${entry.method} ${entry.path}`).sort();

const VERSIONED = `namespace Shop.Http;
public class VersionedControllerAttribute : Attribute, IRouteTemplateProvider, IApiBehaviorMetadata
{
    public VersionedControllerAttribute(int version, string resource = "[controller]")
    {
        Version = version;
        Template = $"api/v{Version}/{resource}";
    }
    public string Template { get; private set; }
    public int Version { get; private set; }
    public int? Order => 2;
    public string Name { get; set; }
}
public class V2ControllerAttribute : VersionedControllerAttribute
{
    public V2ControllerAttribute(string resource = "[controller]") : base(2, resource) { }
}
`;
const BY_ID = `namespace Shop.Http;
public class GetByIdAttribute : Attribute, IActionHttpMethodProvider, IRouteTemplateProvider
{
    public IEnumerable<string> HttpMethods => new[] { "GET" };
    public string Template => "{id:int}";
    public int? Order => 0;
    public string Name { get; }
}
public class PostHereAttribute : HttpPostAttribute { }
public class DeleteByIdAttribute : HttpDeleteAttribute { public DeleteByIdAttribute() : base("{id:int}") { } }
`;
const controller = (attribute: string, body: string, name = 'OrderController', base = 'ControllerBase'): string =>
  `using Microsoft.AspNetCore.Mvc;\nnamespace Shop.Api;\n${attribute}\npublic class ${name} : ${base}\n{\n${body}\n}\n`;

describe('routing attributes a project defines', () => {
  it('computes the class route from the attribute, its base class and its defaults', () => {
    const files = { 'V.cs': VERSIONED, 'A.cs': controller('[V2Controller]', '[HttpGet] public Order All() => null;'), 'B.cs': controller('[V2Controller("config/ui")]', '[HttpGet("x")] public Order X() => null;', 'UiController') };
    expect(routes(files)).toEqual(['GET /api/v2/Order', 'GET /api/v2/config/ui/x']);
    expect(analyse(files).gaps).toEqual([]);
  });

  it('reads the method and template of action attributes', () => {
    const body = '[GetById] public Order One(int id) => null;\n[PostHere] public Order Add(Order o) => null;\n[DeleteById] public void Drop(int id) { }';
    expect(routes({ 'V.cs': VERSIONED, 'I.cs': BY_ID, 'A.cs': controller('[V2Controller]', body) }))
      .toEqual(['DELETE /api/v2/Order/{id:int}', 'GET /api/v2/Order/{id:int}', 'POST /api/v2/Order']);
  });

  it('finds actions declared by a generic base controller in a file nothing else points to', () => {
    const base = 'namespace Shop.Http;\npublic abstract class RestController<T> : Controller\n{\n    [GetById] public virtual T One(int id) => default;\n}\n';
    const middle = 'namespace Shop.Api;\npublic abstract class SignalController<T> : RestController<T> { }\n';
    const files = { 'V.cs': VERSIONED, 'I.cs': BY_ID, 'R.cs': base, 'S.cs': middle, 'A.cs': controller('[V2Controller]', '', 'OrderController', 'SignalController<Order>') };
    expect(routes(files)).toEqual(['GET /api/v2/Order/{id:int}']);
    expect(analyse(files).gaps).toEqual([]);
  });

  it('reports a template it cannot compute instead of guessing one', () => {
    const attribute = VERSIONED.replace('$"api/v{Version}/{resource}"', 'Settings.Prefix + resource');
    const result = analyse({ 'V.cs': attribute, 'A.cs': controller('[V2Controller]', '[HttpGet] public Order All() => null;') });
    expect(result.entries).toEqual([]);
    expect(result.gaps).toEqual([expect.objectContaining({ kind: 'aspnet-route-unresolved' })]);
  });

  it('does not take a value set under a condition for the only one', () => {
    const attribute = VERSIONED.replace('Template = $', 'if (version > 1) Template = "x"; else Template = $');
    expect(analyse({ 'V.cs': attribute, 'A.cs': controller('[V2Controller]', '[HttpGet] public Order All() => null;') }).entries).toEqual([]);
  });

  it('leaves attributes that have nothing to do with routing alone', () => {
    const audit = 'public class AuditAttribute : ActionFilterAttribute { public string Template { get; } = "x"; }\n';
    expect(routes({ 'X.cs': audit, 'A.cs': controller('[Route("orders")]\n[Audit]', '[Audit, HttpGet] public Order All() => null;') })).toEqual(['GET /orders']);
  });
});
