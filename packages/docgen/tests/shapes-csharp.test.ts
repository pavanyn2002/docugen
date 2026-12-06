import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractAspNetEndpoints } from '../src/extract/endpoints/aspnet.js';
import type { EndpointEntry } from '../src/types/entries.js';

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function endpoints(files: Record<string, string>): Promise<readonly EndpointEntry[]> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-cs-'));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return (await extractAspNetEndpoints({ root, exclude: [] })).entries;
}

function find(entries: readonly EndpointEntry[], method: string, routePath: string): EndpointEntry {
  const entry = entries.find((item) => item.method === method && item.path === routePath);
  if (entry === undefined) throw new Error(`no ${method} ${routePath} in ${entries.map((item) => `${item.method} ${item.path}`).join(', ')}`);
  return entry;
}

const CONTROLLER = [
  'using Microsoft.AspNetCore.Mvc;',
  'using Shop.Contracts;',
  'namespace Shop.Api.Controllers;',
  '[ApiController]',
  '[Route("items")]',
  'public class ItemsController : ControllerBase',
  '{',
  '    [HttpPost] public ActionResult<ItemView> Create([FromBody] CreateItem body) => Ok();',
  '    [HttpGet] public ActionResult<List<ItemView>> List() => Ok();',
  '    [HttpPut("{id}")] public Task<Order> Put(int id, [FromBody] External x) => null!;',
  '}',
].join('\n');

const CONTRACTS = [
  'using System.Text.Json.Serialization;',
  'using System.ComponentModel.DataAnnotations;',
  'namespace Shop.Contracts;',
  'public record CreateItem(string Name, [property: JsonPropertyName("price_eur")] decimal? Price, List<string> Tags);',
  'public partial class ItemView : EntityBase, IAuditable',
  '{',
  '    [JsonPropertyName("item_name")] [Required] public required string Name { get; set; }',
  '    public int Count { get; init; }',
  '    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public ItemView? Parent { get; set; }',
  '    public static int Shared { get; set; }',
  '    public string Computed => Name;',
  '    private string Secret { get; set; } = "";',
  '    [JsonIgnore] public string Hidden { get; set; } = "";',
  '    public byte[] Blob { get; set; } = [];',
  '    public Kind Kind { get; set; }',
  '    public IEnumerable<Tag> Tags { get; set; } = [];',
  '}',
  'public partial class ItemView { public string? Note { get; set; } }',
  'public abstract class EntityBase { public Guid Id { get; set; } }',
  'public enum Kind { A, B }',
  'public class Tag { public string Label { get; set; } = ""; }',
].join('\n');

describe('C# shape fields', () => {
  it('reads records, properties, wire names, required, nullability, lists, partial parts and bases', async () => {
    const entries = await endpoints({
      'src/Api/Api.csproj': '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>',
      'src/Api/Controllers/ItemsController.cs': CONTROLLER,
      'src/Api/Contracts.cs': CONTRACTS,
      'src/Api/Order.cs': 'namespace Shop.Contracts;\npublic class Order : ExternalBase { public string Ref { get; set; } = ""; }\n',
    });
    const create = find(entries, 'POST', '/items');
    expect(create.requestShape).toMatchObject({ name: 'CreateItem', kind: 'csharp', fieldsComplete: true });
    expect(create.requestShape?.fields).toEqual([
      { name: 'Name', type: 'string', optional: true },
      { name: 'price_eur', type: 'decimal?', optional: true, nullable: true },
      { name: 'Tags', type: 'List<string>', optional: true, list: true },
    ]);
    expect(create.responseShape).toMatchObject({ name: 'ItemView', fieldsComplete: true });
    expect(create.responseShape?.fields).toEqual([
      { name: 'Id', type: 'Guid' },
      { name: 'item_name', type: 'string' },
      { name: 'Count', type: 'int' },
      { name: 'Parent', type: 'ItemView?', optional: true, nullable: true, shape: 'ItemView' },
      { name: 'Computed', type: 'string' },
      { name: 'Blob', type: 'byte[]' },
      { name: 'Kind', type: 'Kind' },
      { name: 'Tags', type: 'IEnumerable<Tag>', list: true, shape: 'Tag' },
      { name: 'Note', type: 'string?', nullable: true },
    ]);
    // A collection keeps its name only; a base class outside the repository makes a shape incomplete.
    expect(find(entries, 'GET', '/items').responseShape?.fields).toBeUndefined();
    const put = find(entries, 'PUT', '/items/{id}');
    expect(put.requestShape).toEqual({ name: 'External', kind: 'csharp' });
    expect(put.responseShape).toMatchObject({ name: 'Order', fieldsComplete: false, fields: [{ name: 'Ref', type: 'string' }] });
  });

  it('treats reference types as nullable where nullable reference types are off, and honours #nullable', async () => {
    const entries = await endpoints({
      'Legacy/Legacy.csproj': '<Project></Project>',
      'Legacy/C.cs': [
        'namespace Legacy;',
        '[ApiController] public class C : ControllerBase {',
        '  [HttpPost("/l")] public IActionResult L([FromBody] Body b) => Ok();',
        '}',
        'public class Body {',
        '  public string Name { get; set; }',
        '  [Required] public string Must { get; set; }',
        '  [Newtonsoft.Json.JsonProperty("n", Required = Required.Always)] public int Count { get; set; }',
        '#nullable enable',
        '  public string Strict { get; set; } = "";',
        '}',
      ].join('\n'),
    });
    expect(find(entries, 'POST', '/l').requestShape?.fields).toEqual([
      { name: 'Name', type: 'string', optional: true, nullable: true },
      // [Required] rejects null even where reference types are nullable.
      { name: 'Must', type: 'string' },
      { name: 'n', type: 'int' },
      { name: 'Strict', type: 'string', optional: true },
    ]);
  });

  it('evaluates a conditional <Nullable> in Directory.Build.props for an application project', async () => {
    const entries = await endpoints({
      'Directory.Build.props': [
        '<Project><PropertyGroup>',
        '<Nullable Condition="\'$(Nullable)\' == \'\' and \'$(IsTestProject)\' == \'true\'">annotations</Nullable>',
        '<Nullable Condition="\'$(Nullable)\' == \'\' and \'$(IsTestProject)\' != \'true\'">enable</Nullable>',
        '</PropertyGroup></Project>',
      ].join('\n'),
      'src/App/App.csproj': '<Project></Project>',
      'src/App/C.cs': 'namespace App;\n[ApiController] public class C : ControllerBase { [HttpPost("/c")] public IActionResult P([FromBody] Body b) => Ok(); }\npublic class Body { public string Name { get; set; } = ""; public string? Note { get; set; } }\n',
    });
    expect(find(entries, 'POST', '/c').requestShape?.fields).toEqual([
      { name: 'Name', type: 'string', optional: true },
      { name: 'Note', type: 'string?', optional: true, nullable: true },
    ]);
  });

  it('resolves a name declared in two namespaces through the handler file usings', async () => {
    const entries = await endpoints({
      'A/A.csproj': '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>',
      'A/C.cs': 'using One;\nnamespace Web;\n[ApiController] public class C : ControllerBase { [HttpPost("/x")] public IActionResult X([FromBody] Dto d) => Ok(); }\n',
      'A/One.cs': 'namespace One;\npublic class Dto { public int A { get; set; } }\n',
      'A/Two.cs': 'namespace Two;\npublic class Dto { public int B { get; set; } }\n',
    });
    expect(find(entries, 'POST', '/x').requestShape?.fields).toEqual([{ name: 'A', type: 'int', optional: true }]);
  });

  it('prefers a declaration in the handler file and follows a using alias', async () => {
    const entries = await endpoints({
      'A/A.csproj': '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>',
      'A/Api.cs': [
        'using Order = Two.Order;',
        'public static class Api {',
        '  public static void Map(WebApplication app) {',
        '    app.MapPost("/orders", (CreateOrder body) => TypedResults.Ok(new Order()));',
        '  }',
        '}',
        'public record CreateOrder(string Ref);',
      ].join('\n'),
      'A/Other.cs': 'namespace Elsewhere;\npublic record CreateOrder(int Wrong);\n',
      'A/One.cs': 'namespace One;\npublic class Order { public int A { get; set; } }\n',
      'A/Two.cs': 'namespace Two;\npublic class Order { public int B { get; set; } }\n',
    });
    const entry = find(entries, 'POST', '/orders');
    expect(entry.requestShape?.fields).toEqual([{ name: 'Ref', type: 'string', optional: true }]);
    expect(entry.responseShape?.fields).toEqual([{ name: 'B', type: 'int' }]);
  });
});
