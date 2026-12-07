import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { diffSnapshots } from '../src/drift/diff.js';
import { buildSnapshot } from '../src/drift/snapshot.js';
import type { Snapshot } from '../src/drift/snapshot.js';
import { endpointsExtractor } from '../src/extract/endpoints/index.js';
import type { EndpointsResult } from '../src/types/entries.js';
import { createLogger } from '../src/util/logger.js';

/*
 * Types only a field of an endpoint's shape names (a Java record inside a
 * response record, a Go struct inside a struct, ...) reach the snapshot's
 * `shapes` section, so a change inside them is a classified drift change.
 * Ruby has none: a nested `permit` is a dotted field name of the same shape.
 */

const roots: string[] = [];
const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>): Promise<EndpointsResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-nested-'));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  const config = await loadConfig({ root });
  return (await endpointsExtractor.run({ root: config.root, config, logger: silent })) as EndpointsResult;
}

async function snapshotOf(files: Record<string, string>): Promise<Snapshot> {
  return buildSnapshot(new Map([['endpoints' as const, await extract(files)]]));
}

const brief = (before: Snapshot, after: Snapshot): string[] =>
  diffSnapshots(before, after).changes.map((change) => `${change.impact} ${change.category} ${change.change} ${change.subject} .${change.field ?? ''}`);

const JAVA_CONTROLLER = [
  'package app.web;',
  'import app.dto.OrderView;',
  'import org.springframework.web.bind.annotation.*;',
  '@RestController',
  '@RequestMapping("/orders")',
  'class OrderController {',
  '  @GetMapping("/{id}") public OrderView get(@PathVariable long id) { return null; }',
  '}',
].join('\n');

const java = (address: string): Record<string, string> => ({
  'src/main/java/app/web/OrderController.java': JAVA_CONTROLLER,
  'src/main/java/app/dto/OrderView.java': 'package app.dto;\npublic record OrderView(long id, Address address) {}\n',
  'src/main/java/app/dto/Address.java': `package app.dto;\npublic record Address(${address}) {}\n`,
  'src/main/java/app/dto/Country.java': 'package app.dto;\npublic record Country(String code) {}\n',
});

describe('Java/Kotlin nested shapes', () => {
  it('catalogues a record a response record names, and the one it names in turn', async () => {
    const result = await extract(java('String city, String zip, Country country'));
    expect(result.shapes?.map((shape) => shape.name)).toEqual(['Address', 'Country']);
    const snapshot = buildSnapshot(new Map([['endpoints' as const, result]]));
    expect(snapshot.shapes?.['java:OrderView']?.fields).toContainEqual({ name: 'address', type: 'Address', shape: 'java:Address' });
    expect(snapshot.shapes?.['java:Address']).toMatchObject({
      name: 'Address',
      kind: 'java',
      complete: true,
      fields: [
        { name: 'city', type: 'String' },
        { name: 'zip', type: 'String' },
        { name: 'country', type: 'Country', shape: 'java:Country' },
      ],
    });
    expect(snapshot.shapes?.['java:Country']).toMatchObject({ fields: [{ name: 'code', type: 'String' }] });
  });

  it('classifies a required field removed from a nested response record as breaking', async () => {
    const before = await snapshotOf(java('String city, String zip, Country country'));
    const after = await snapshotOf(java('String city, Country country'));
    expect(brief(before, after)).toEqual(['breaking shape removed Address.zip .field']);
  });
});

const goMain = (address: string): Record<string, string> => ({
  'go.mod': 'module example.com/app\n',
  'main.go': [
    'package main',
    'import "github.com/gin-gonic/gin"',
    `type Address struct {${address}}`,
    'type User struct {',
    '  ID      int     `json:"id"`',
    '  Address Address `json:"address"`',
    '}',
    'func get(c *gin.Context) { c.JSON(200, User{}) }',
    'func main() {',
    '  r := gin.Default()',
    '  r.GET("/users", get)',
    '}',
  ].join('\n'),
});

describe('Go nested shapes', () => {
  it('catalogues a struct a response struct names, keyed so the field links to it', async () => {
    const snapshot = await snapshotOf(goMain('City string `json:"city"`; Zip string `json:"zip"`'));
    expect(snapshot.shapes?.['go:User']?.fields).toContainEqual({ name: 'address', type: 'Address', shape: 'go:Address' });
    expect(snapshot.shapes?.['go:Address']).toMatchObject({
      name: 'Address',
      kind: 'go',
      file: 'main.go',
      complete: true,
      fields: [
        { name: 'city', type: 'string' },
        { name: 'zip', type: 'string' },
      ],
    });
  });

  it('classifies a required field removed from a nested response struct as breaking', async () => {
    const before = await snapshotOf(goMain('City string `json:"city"`; Zip string `json:"zip"`'));
    const after = await snapshotOf(goMain('City string `json:"city"`'));
    expect(brief(before, after)).toEqual(['breaking shape removed Address.zip .field']);
  });

  it('ends on a cycle: each struct of the loop is catalogued once', async () => {
    const result = await extract({
      'go.mod': 'module example.com/app\n',
      'main.go': [
        'package main',
        'import "github.com/gin-gonic/gin"',
        'type Node struct {',
        '  Name     string  `json:"name"`',
        '  Parent   *Node   `json:"parent"`',
        '  Children []Child `json:"children"`',
        '}',
        'type Child struct {',
        '  Owner *Node `json:"owner"`',
        '  Next  *Child `json:"next"`',
        '}',
        'func get(c *gin.Context) { c.JSON(200, Node{}) }',
        'func main() {',
        '  r := gin.Default()',
        '  r.GET("/nodes", get)',
        '}',
      ].join('\n'),
    });
    expect(result.shapes?.map((shape) => shape.name)).toEqual(['Child', 'Node']);
    const snapshot = buildSnapshot(new Map([['endpoints' as const, result]]));
    expect(Object.keys(snapshot.shapes ?? {})).toEqual(['go:Child', 'go:Node']);
    expect(snapshot.shapes?.['go:Child']?.fields).toEqual([
      { name: 'owner', type: '*Node', nullable: true, shape: 'go:Node' },
      { name: 'next', type: '*Child', nullable: true, shape: 'go:Child' },
    ]);
  });
});

const csharp = (price: string): Record<string, string> => ({
  'src/Api/Api.csproj': '<Project><PropertyGroup><Nullable>enable</Nullable></PropertyGroup></Project>',
  'src/Api/Controllers/ItemsController.cs': [
    'using Microsoft.AspNetCore.Mvc;',
    'using Shop.Contracts;',
    'namespace Shop.Api.Controllers;',
    '[ApiController]',
    '[Route("items")]',
    'public class ItemsController : ControllerBase',
    '{',
    '    [HttpGet] public ActionResult<ItemView> Get() => Ok();',
    '}',
  ].join('\n'),
  'src/Api/Contracts.cs': `namespace Shop.Contracts;\npublic record ItemView(string Name, Price Price);\npublic record Price(${price});\n`,
});

describe('C# nested shapes', () => {
  it('catalogues a type a response type names', async () => {
    const snapshot = await snapshotOf(csharp('decimal Amount, string Currency'));
    expect(snapshot.shapes?.['csharp:ItemView']?.fields).toContainEqual({ name: 'Price', type: 'Price', shape: 'csharp:Price' });
    expect(snapshot.shapes?.['csharp:Price']).toMatchObject({
      name: 'Price',
      kind: 'csharp',
      complete: true,
      fields: [
        { name: 'Amount', type: 'decimal' },
        { name: 'Currency', type: 'string' },
      ],
    });
  });

  it('classifies a required field removed from a nested response type as breaking', async () => {
    const before = await snapshotOf(csharp('decimal Amount, string Currency'));
    const after = await snapshotOf(csharp('decimal Amount'));
    expect(brief(before, after)).toEqual(['breaking shape removed Price.Currency .field']);
  });
});

const RES = '<?php\nnamespace App\\Http\\Resources;\nuse Illuminate\\Http\\Resources\\Json\\JsonResource;\n';

const laravel = (team: string): Record<string, string> => ({
  artisan: '',
  'routes/api.php': "<?php\nuse App\\Http\\Controllers\\C;\nRoute::get('/users', [C::class, 'show']);\n",
  'app/Http/Controllers/C.php':
    '<?php\nnamespace App\\Http\\Controllers;\nuse App\\Http\\Resources\\UserResource;\n' +
    'class C {\n  public function show() { return new UserResource($u); }\n}\n',
  'app/Http/Resources/UserResource.php':
    RES + "class UserResource extends JsonResource {\n  public function toArray($r): array { return ['id' => (int) $this->id, 'team' => new TeamResource($this->team)]; }\n}\n",
  'app/Http/Resources/TeamResource.php': RES + `class TeamResource extends JsonResource {\n  public function toArray($r): array { return [${team}]; }\n}\n`,
});

const COMPOSER = JSON.stringify({ require: { 'symfony/framework-bundle': '^7.0' }, autoload: { 'psr-4': { 'App\\': 'src/' } } });

const symfony = (address: string): Record<string, string> => ({
  'composer.json': COMPOSER,
  'config/routes.yaml': 'controllers:\n  resource: ../src/Controller/\n  type: attribute\n',
  'src/Controller/UserController.php':
    '<?php\nnamespace App\\Controller;\nuse App\\Dto\\CreateUser;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n' +
    'use Symfony\\Component\\HttpKernel\\Attribute\\MapRequestPayload;\n' +
    "final class UserController {\n  #[Route('/users', methods: ['POST'])]\n  public function create(#[MapRequestPayload] CreateUser $dto): void {}\n}\n",
  'src/Dto/CreateUser.php': '<?php\nnamespace App\\Dto;\nfinal class CreateUser { public function __construct(public readonly string $name, public readonly Address $address) {} }\n',
  'src/Dto/Address.php': `<?php\nnamespace App\\Dto;\nfinal class Address { public function __construct(${address}) {} }\n`,
});

describe('PHP nested shapes', () => {
  it('catalogues a JsonResource a resource names', async () => {
    const snapshot = await snapshotOf(laravel("'name' => $this->name, 'slug' => $this->slug"));
    expect(snapshot.shapes?.['json-resource:UserResource']?.fields).toContainEqual({ name: 'team', type: 'TeamResource', shape: 'json-resource:TeamResource' });
    expect(snapshot.shapes?.['json-resource:TeamResource']).toMatchObject({
      name: 'TeamResource',
      kind: 'json-resource',
      file: 'app/Http/Resources/TeamResource.php',
      complete: true,
      fields: [
        { name: 'name', type: 'mixed' },
        { name: 'slug', type: 'mixed' },
      ],
    });
  });

  it('classifies a key removed from a nested resource as breaking', async () => {
    const before = await snapshotOf(laravel("'name' => $this->name, 'slug' => $this->slug"));
    const after = await snapshotOf(laravel("'name' => $this->name"));
    expect(brief(before, after)).toEqual(['breaking shape removed TeamResource.slug .field']);
  });

  it('catalogues a Symfony payload class a payload names, read as a request', async () => {
    const before = await snapshotOf(symfony('public readonly string $city'));
    expect(before.shapes?.['symfony-request-payload:Address']).toMatchObject({
      name: 'Address',
      kind: 'symfony-request-payload',
      file: 'src/Dto/Address.php',
      fields: [{ name: 'city', type: 'string' }],
    });
    // A new required constructor parameter of the nested class rejects old requests.
    const after = await snapshotOf(symfony('public readonly string $city, public readonly string $zip'));
    expect(brief(before, after)).toEqual(['breaking shape added Address.zip .field']);
  });
});
