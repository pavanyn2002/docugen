import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractLaravelEndpoints } from '../src/extract/endpoints/laravel.js';
import { extractSymfonyEndpoints } from '../src/extract/endpoints/symfony.js';
import type { EndpointEntry } from '../src/types/entries.js';

const created: string[] = [];
async function repo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-php-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, contents, 'utf8');
  }
  return root;
}
afterAll(async () => {
  await Promise.all(created.map((root) => fsp.rm(root, { recursive: true, force: true })));
});

function find(entries: readonly EndpointEntry[], method: string, routePath: string): EndpointEntry {
  const entry = entries.find((item) => item.method === method && item.path === routePath);
  if (entry === undefined) throw new Error(`no ${method} ${routePath} in ${entries.map((item) => `${item.method} ${item.path}`).join(', ')}`);
  return entry;
}

const REQ = '<?php\nnamespace App\\Http\\Requests;\nuse Illuminate\\Foundation\\Http\\FormRequest;\nuse Illuminate\\Validation\\Rule;\n';
const RES = '<?php\nnamespace App\\Http\\Resources;\nuse Illuminate\\Http\\Resources\\Json\\JsonResource;\n';

async function laravel(files: Record<string, string>): Promise<readonly EndpointEntry[]> {
  const root = await repo({
    artisan: '',
    'routes/api.php':
      "<?php\nuse App\\Http\\Controllers\\C;\nRoute::post('/users', [C::class, 'store']);\nRoute::put('/users', [C::class, 'update']);\n" +
      "Route::get('/users', [C::class, 'index']);\n",
    'app/Http/Controllers/C.php':
      '<?php\nnamespace App\\Http\\Controllers;\nuse App\\Http\\Requests\\StoreUser;\nuse App\\Http\\Requests\\UpdateUser;\nuse App\\Http\\Resources\\UserResource;\n' +
      'class C {\n  public function store(StoreUser $r) { return new UserResource($u); }\n' +
      '  public function update(UpdateUser $r) { return UserResource::make($u); }\n' +
      '  public function index() { return UserResource::collection($us); }\n}\n',
    ...files,
  });
  return (await extractLaravelEndpoints({ root, exclude: [] })).entries;
}

describe('Laravel shape fields', () => {
  it('reads FormRequest rules: pipe and list forms, presence, nullable, types, lists and nested keys', async () => {
    const entries = await laravel({
      'app/Http/Requests/StoreUser.php':
        REQ +
        'class StoreUser extends FormRequest {\n  public function rules(): array {\n    return [\n' +
        "      'email' => 'required|email|max:255',\n" +
        "      'name' => ['sometimes', 'required', 'string'],\n" +
        "      'age' => [Rule::requiredIf(fn () => true), 'integer'],\n" +
        "      'nick' => ['nullable', 'string', Rule::unique('users')->ignore(1)],\n" +
        "      'role' => sprintf('required|in:%s', implode(',', $roles)),\n" +
        "      'tags' => 'array',\n" +
        "      'tags.*' => 'string',\n" +
        "      'ids.*' => 'integer',\n" +
        "      'address.city' => 'required_with:address|string',\n" +
        "      'password' => [Rule::required(), new StrongPassword()],\n" +
        "      'agree' => 'accepted',\n" +
        '    ];\n  }\n}\n',
      'app/Http/Requests/UpdateUser.php': REQ + "class UpdateUser extends StoreUser {}\n",
      'app/Http/Resources/UserResource.php': RES + 'class UserResource extends JsonResource {}\n',
    });
    const store = find(entries, 'POST', '/api/users');
    expect(store.requestShape).toMatchObject({ name: 'StoreUser', kind: 'form-request', fieldsComplete: true });
    expect(store.requestShape?.fields).toEqual([
      { name: 'email', type: 'string' },
      { name: 'name', type: 'string', optional: true },
      { name: 'age', type: 'integer', optional: true },
      { name: 'nick', type: 'string', optional: true, nullable: true },
      { name: 'role', type: 'mixed' },
      { name: 'tags', type: 'array', optional: true, list: true },
      { name: 'ids', type: 'array', optional: true, list: true },
      { name: 'address.city', type: 'string', optional: true },
      { name: 'password', type: 'mixed' },
      { name: 'agree', type: 'mixed' },
    ]);
    // A FormRequest without rules() of its own uses its parent's.
    expect(find(entries, 'PUT', '/api/users').requestShape?.fields).toEqual(store.requestShape?.fields);
    // A resource with no toArray() sends the model's attributes: not read.
    expect(store.responseShape?.fields).toBeUndefined();
  });

  it('follows a rules variable, array_merge with parent::rules(), and marks unread rules incomplete', async () => {
    const entries = await laravel({
      'app/Http/Requests/Base.php': REQ + "abstract class Base extends FormRequest {\n  public function rules(): array { return ['id' => 'required|integer']; }\n}\n",
      'app/Http/Requests/StoreUser.php':
        REQ +
        'class StoreUser extends Base {\n  public function rules(): array {\n' +
        "    $rules = array_merge(parent::rules(), ['name' => 'required']);\n" +
        "    $rules['note'] = 'nullable|string';\n" +
        "    if ($this->isMethod('POST')) {\n      $rules['email'] = 'required|email';\n      $rules['name'] = 'required|string';\n    }\n" +
        '    return $rules;\n  }\n}\n',
      'app/Http/Requests/UpdateUser.php':
        REQ +
        'class UpdateUser extends FormRequest {\n  public function rules(): array {\n' +
        "    $rules = ['name' => $this->nameRules(), 'x' => 'required'];\n" +
        '    return Location::requestRules($rules);\n  }\n}\n',
      'app/Http/Resources/UserResource.php': RES + 'class UserResource extends JsonResource {}\n',
    });
    const store = find(entries, 'POST', '/api/users').requestShape;
    expect(store?.fieldsComplete).toBe(true);
    expect(store?.fields).toEqual([
      { name: 'id', type: 'integer' },
      // Set again inside the `if`, required on both paths: still required.
      { name: 'name', type: 'string' },
      { name: 'note', type: 'string', optional: true, nullable: true },
      // Validated on some requests only.
      { name: 'email', type: 'string', optional: true },
    ]);
    const update = find(entries, 'PUT', '/api/users').requestShape;
    expect(update?.fieldsComplete).toBe(false);
    expect(update?.fields).toEqual([
      { name: 'name', type: 'mixed', optional: true },
      { name: 'x', type: 'mixed' },
    ]);
  });

  it('reads JsonResource toArray keys: conditional helpers, casts, literals, nested resources, merges', async () => {
    const entries = await laravel({
      'app/Http/Requests/StoreUser.php': REQ + 'class StoreUser extends FormRequest {}\n',
      'app/Http/Requests/UpdateUser.php': REQ + 'class UpdateUser extends FormRequest {}\n',
      'app/Http/Resources/UserResource.php':
        RES +
        'class UserResource extends JsonResource {\n  public function toArray($request): array {\n    $data = [\n' +
        "      'type' => 'users',\n" +
        "      'id' => $this->id,\n" +
        "      'age' => (int) $this->age,\n" +
        "      'email' => $this->when($this->isAdmin(), $this->email),\n" +
        "      'posts' => PostResource::collection($this->whenLoaded('posts')),\n" +
        "      'team' => new TeamResource($this->team),\n" +
        "      'avatar' => $this->whenLoaded('avatar'),\n" +
        "      $this->mergeWhen($this->isAdmin(), ['secret' => $this->secret]),\n" +
        '    ];\n' +
        "    if ($this->extra) {\n      $data += ['id' => 0, 'extra' => (bool) $this->extra];\n    }\n" +
        '    return $data;\n  }\n}\n',
      'app/Http/Resources/PostResource.php': RES + "class PostResource extends JsonResource {\n  public function toArray($r) { return ['title' => $this->title, ...parent::toArray($r)]; }\n}\n",
      'app/Http/Resources/TeamResource.php': RES + 'class TeamResource extends JsonResource {}\n',
    });
    const store = find(entries, 'POST', '/api/users');
    expect(store.responseShape).toMatchObject({ name: 'UserResource', kind: 'json-resource', fieldsComplete: true });
    expect(store.responseShape?.fields).toEqual([
      { name: 'type', type: 'string' },
      { name: 'id', type: 'mixed' },
      { name: 'age', type: 'int' },
      { name: 'email', type: 'mixed', optional: true },
      { name: 'posts', type: 'PostResource', list: true, shape: 'PostResource' },
      { name: 'team', type: 'TeamResource', shape: 'TeamResource' },
      { name: 'avatar', type: 'mixed', optional: true },
      { name: 'secret', type: 'mixed', optional: true },
      // Added by `+=` inside an `if`: after the others, optional; `id` keeps its first value.
      { name: 'extra', type: 'bool', optional: true },
    ]);
    // A collection keeps its name only.
    expect(find(entries, 'GET', '/api/users').responseShape?.fields).toBeUndefined();
    // A FormRequest without rules() anywhere is not read.
    expect(store.requestShape?.fields).toBeUndefined();
  });
});

const COMPOSER = JSON.stringify({ require: { 'symfony/framework-bundle': '^7.0' }, autoload: { 'psr-4': { 'App\\': 'src/' } } });

describe('Symfony #[MapRequestPayload] shape fields', () => {
  it('reads constructor parameters, public properties, setters, serializer and validation attributes, and a parent', async () => {
    const root = await repo({
      'composer.json': COMPOSER,
      'config/routes.yaml': 'controllers:\n  resource: ../src/Controller/\n  type: attribute\n',
      'src/Controller/UserController.php':
        '<?php\nnamespace App\\Controller;\nuse App\\Dto\\CreateUser;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\n' +
        'use Symfony\\Component\\HttpKernel\\Attribute\\MapRequestPayload;\n' +
        "final class UserController {\n  #[Route('/users', methods: ['POST'])]\n  public function create(#[MapRequestPayload] CreateUser $dto): void {}\n}\n",
      'src/Dto/BaseDto.php': '<?php\nnamespace App\\Dto;\nabstract class BaseDto { public ?string $traceId = null; }\n',
      'src/Dto/Address.php': '<?php\nnamespace App\\Dto;\nfinal class Address { public string $city = ""; }\n',
      'src/Dto/Kind.php': '<?php\nnamespace App\\Dto;\nenum Kind: string { case A = "a"; }\n',
      'src/Dto/CreateUser.php':
        '<?php\nnamespace App\\Dto;\nuse Symfony\\Component\\Validator\\Constraints as Assert;\n' +
        'use Symfony\\Component\\Serializer\\Attribute\\SerializedName;\nuse Symfony\\Component\\Serializer\\Attribute\\Ignore;\n' +
        'final class CreateUser extends BaseDto {\n  public function __construct(\n' +
        "    #[SerializedName('user_name')] public readonly string $name,\n" +
        '    public readonly ?int $age,\n' +
        '    #[Assert\\NotBlank] public readonly ?string $email = null,\n' +
        '    public readonly array $tags = [],\n' +
        '    public readonly ?Address $address = null,\n' +
        '    public readonly Kind $kind = Kind::A,\n' +
        '  ) {}\n' +
        '  public string|null $note = null;\n' +
        '  #[Ignore] public string $internal = "";\n' +
        '  private string $secret = "";\n' +
        '  public static int $count = 0;\n' +
        '  #[SerializedName("display")] private string $label = "";\n' +
        '  public function setLabel(string $label): void { $this->label = $label; }\n' +
        '}\n',
    });
    const entries = (await extractSymfonyEndpoints({ root, exclude: [] })).entries;
    const create = find(entries, 'POST', '/users');
    expect(create.requestShape).toMatchObject({ name: 'CreateUser', kind: 'symfony-request-payload', fieldsComplete: true });
    expect(create.requestShape?.fields).toEqual([
      { name: 'traceId', type: '?string', optional: true, nullable: true },
      { name: 'user_name', type: 'string' },
      { name: 'age', type: '?int', optional: true, nullable: true },
      { name: 'email', type: '?string' },
      { name: 'tags', type: 'array', optional: true, list: true },
      { name: 'address', type: '?Address', optional: true, nullable: true, shape: 'Address' },
      { name: 'kind', type: 'Kind', optional: true },
      { name: 'note', type: 'string|null', optional: true, nullable: true },
      { name: 'display', type: 'string', optional: true },
    ]);
  });
});
