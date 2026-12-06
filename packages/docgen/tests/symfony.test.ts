import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { extractSymfonyEndpoints } from '../src/extract/endpoints/symfony.js';
import { composePaths, normalisePlaceholders } from '../src/extract/endpoints/symfony.js';
import { parseAnnotations } from '../src/extract/endpoints/symfony-annotations.js';
import { securityLabels, readSecurityConfig } from '../src/extract/endpoints/symfony-security.js';

// The Symfony reader (2.0). Fixtures are written to a temporary directory and
// only read, never executed.

const COMPOSER = JSON.stringify({ require: { 'symfony/framework-bundle': '^7.0' }, autoload: { 'psr-4': { 'App\\': 'src/' } } });
const ATTRIBUTE_ROUTES = "controllers:\n  resource:\n    path: ../src/Controller/\n    namespace: App\\Controller\n  type: attribute\n";

const created: string[] = [];
async function repo(files: Record<string, string>): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'docgen-symfony-'));
  created.push(root);
  for (const [relative, contents] of Object.entries({ 'composer.json': COMPOSER, ...files })) {
    const target = path.join(root, relative);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, contents, 'utf8');
  }
  return root;
}
afterAll(async () => {
  await Promise.all(created.map((root) => fsp.rm(root, { recursive: true, force: true })));
});

async function extract(files: Record<string, string>) {
  return extractSymfonyEndpoints({ root: await repo(files), exclude: [] });
}
const listed = (entries: readonly { method: string; path: string }[]): readonly string[] => entries.map((entry) => `${entry.method} ${entry.path}`).sort();
const controller = (name: string, body: string, head = ''): string =>
  `<?php\nnamespace App\\Controller;\n\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nuse Symfony\\Component\\Security\\Http\\Attribute\\IsGranted;\n${head}\n${body.replace('CLASS', name)}\n`;

describe('Symfony detection', () => {
  it('is not found without symfony/framework-bundle', async () => {
    const result = await extractSymfonyEndpoints({ root: await repo({ 'composer.json': JSON.stringify({ require: { php: '>=8' } }) }), exclude: [] });
    expect(result.found).toBe(false);
  });
});

describe('#[Route] attributes', () => {
  it('combines the class prefix, method paths, methods and the import prefix', async () => {
    const result = await extract({
      'config/routes.yaml': "controllers:\n  resource: ../src/Controller/\n  type: attribute\n  prefix: /{_locale}\n  requirements:\n    _locale: en|fr\n",
      'src/Controller/BlogController.php': controller(
        'BlogController',
        "#[Route('/blog')]\nfinal class CLASS {\n  #[Route('/', name: 'blog_index', methods: ['GET'])]\n  public function index(): void {}\n" +
          "  #[Route('/posts/{slug:post}', methods: ['GET', 'POST'])]\n  public function show(): void {}\n" +
          "  #[Route('/page/{page<\\d+>?1}', name: 'p')]\n  public function page(): void {}\n  public function helper(): void {}\n}",
      ),
    });
    expect(listed(result.entries)).toEqual([
      'ALL /{_locale}/blog/page/{page}',
      'GET /{_locale}/blog/',
      'GET /{_locale}/blog/posts/{slug}',
      'POST /{_locale}/blog/posts/{slug}',
    ]);
    const show = result.entries.find((entry) => entry.path.endsWith('{slug}'));
    expect(show).toMatchObject({ extractionMethod: 'ast', certainty: 'high', params: ['_locale', 'slug'], handler: { file: 'src/Controller/BlogController.php' } });
  });

  it('reads an invokable controller routed on the class', async () => {
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'src/Controller/HealthController.php': controller('HealthController', "#[Route('/health', methods: ['GET'])]\nfinal class CLASS {\n  public function __invoke(): void {}\n}"),
    });
    expect(listed(result.entries)).toEqual(['GET /health']);
  });

  it('includes routes inherited from a parent controller and skips abstract classes', async () => {
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'src/Controller/BaseController.php': controller('BaseController', "abstract class CLASS {\n  #[Route('/list', methods: ['GET'])]\n  public function list(): void {}\n}"),
      'src/Controller/UserController.php': controller('UserController', "#[Route('/users')]\nfinal class CLASS extends BaseController {}"),
    });
    expect(listed(result.entries)).toEqual(['GET /users/list']);
  });

  it('reads legacy @Route annotations with @Method and @IsGranted', async () => {
    const result = await extract({
      'config/routes.yaml': "app:\n  resource: ../src/Controller/\n  type: annotation\n",
      'src/Controller/AdminController.php':
        "<?php\nnamespace App\\Controller;\n\nuse Sensio\\Bundle\\FrameworkExtraBundle\\Configuration\\Method;\nuse Symfony\\Component\\Routing\\Annotation\\Route;\n\n" +
        '/**\n * @Route("/admin")\n * @IsGranted("ROLE_ADMIN")\n */\nclass AdminController {\n' +
        '  /**\n   * @Route("/posts/{id}", name="admin_post", requirements={"id"="\\d+"})\n   * @Method({"GET", "POST"})\n   */\n  public function edit() {}\n}\n',
    });
    expect(listed(result.entries)).toEqual(['GET /admin/posts/{id}', 'POST /admin/posts/{id}']);
    // @IsGranted is not imported, so it is not SensioFrameworkExtraBundle's: Doctrine would not read it either.
    expect(result.entries[0]?.middleware).toEqual([]);
  });

  it('reads an imported @IsGranted annotation', async () => {
    const result = await extract({
      'config/routes.yaml': "app:\n  resource: ../src/Controller/\n  type: annotation\n",
      'src/Controller/AdminController.php':
        "<?php\nnamespace App\\Controller;\n\nuse Sensio\\Bundle\\FrameworkExtraBundle\\Configuration\\IsGranted;\nuse Symfony\\Component\\Routing\\Annotation\\Route;\n\n" +
        '/**\n * @Route("/admin")\n * @IsGranted("ROLE_ADMIN")\n */\nclass AdminController {\n  /** @Route("/x", methods={"GET"}) */\n  public function x() {}\n}\n',
    });
    expect(result.entries.map((entry) => entry.middleware)).toEqual([['is-granted: ROLE_ADMIN']]);
  });

  it('lets a later route with the same name replace an earlier one, and loads one file under two prefixes', async () => {
    const result = await extract({
      'config/routes.yaml':
        "a:\n  resource: ../src/Controller/\n  type: attribute\n  prefix: /a\n  name_prefix: a_\nb:\n  resource: ../src/Controller/\n  type: attribute\n  prefix: /b\n  name_prefix: b_\n" +
        'override:\n  resource: extra.yaml\n  prefix: /c\n  name_prefix: c_\n',
      'config/extra.yaml': 'ping:\n  path: /one\nping2:\n  path: /two\n',
      'config/routes/zz.yaml': "a_x:\n  path: /replaced\n  methods: GET\n",
      'src/Controller/Pages.php': controller('Pages', "final class CLASS {\n  #[Route('/x', name: 'x', methods: ['GET'])]\n  public function x(): void {}\n}"),
    });
    // config/routes/zz.yaml loads first; config/routes.yaml's a_x then replaces it.
    expect(listed(result.entries)).toEqual(['ALL /c/one', 'ALL /c/two', 'GET /a/x', 'GET /b/x']);
  });

  it('labels #[IsGranted] on the class and method, with the subject', async () => {
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'src/Controller/PostController.php': controller(
        'PostController',
        "#[Route('/posts')]\n#[IsGranted('ROLE_USER')]\nfinal class CLASS {\n  #[Route('/{id}', methods: ['DELETE'])]\n  #[IsGranted('delete', subject: 'post')]\n  public function delete(): void {}\n}",
      ),
    });
    expect(result.entries[0]?.middleware).toEqual(['is-granted: ROLE_USER', 'is-granted: delete (subject: post)']);
  });

  it('skips a route limited to another environment, with a gap', async () => {
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'src/Controller/DebugController.php': controller('DebugController', "final class CLASS {\n  #[Route('/debug', env: 'dev')]\n  public function debug(): void {}\n}"),
    });
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('symfony-route-env-skipped');
  });

  it('reports controllers with routes that no import loads', async () => {
    const result = await extract({
      'config/routes.yaml': "home:\n  path: /\n  controller: App\\Controller\\HomeController::index\n",
      'src/Controller/HomeController.php': controller('HomeController', "final class CLASS {\n  public function index(): void {}\n}"),
      'src/Other/StrayController.php': controller('StrayController', "final class CLASS {\n  #[Route('/stray')]\n  public function stray(): void {}\n}").replace('App\\Controller', 'App\\Other'),
    });
    expect(listed(result.entries)).toEqual(['ALL /']);
    expect(result.entries[0]?.handler).toEqual({ file: 'src/Controller/HomeController.php', line: 8 });
    expect(result.gaps.map((gap) => gap.kind)).toContain('symfony-routes-not-imported');
  });

  it('reports FOSRest route attributes, but not FOSRest parameters beside a Symfony route', async () => {
    const rest = "use FOS\\RestBundle\\Controller\\Annotations as Rest;\n";
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'src/Controller/ApiController.php': controller(
        'ApiController',
        "final class CLASS {\n  #[Rest\\QueryParam(name: 'page')]\n  #[Route('/items', methods: ['GET'])]\n  public function items(): void {}\n}",
        rest,
      ),
      'src/Controller/LegacyController.php': controller('LegacyController', "final class CLASS {\n  #[Rest\\Get('/legacy')]\n  public function legacy(): void {}\n}", rest),
    });
    expect(listed(result.entries)).toEqual(['GET /items']);
    expect(result.gaps.filter((gap) => gap.kind === 'symfony-route-declaration-not-read').map((gap) => gap.source?.file)).toEqual(['src/Controller/LegacyController.php']);
  });

  it('reports API Platform resources as not read', async () => {
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'src/Entity/Book.php': "<?php\nnamespace App\\Entity;\n\nuse ApiPlatform\\Metadata\\ApiResource;\n\n#[ApiResource]\nclass Book {}\n",
    });
    expect(result.gaps.map((gap) => gap.kind)).toContain('symfony-api-platform-not-read');
  });
});

describe('route configuration files', () => {
  it('reads explicit YAML routes, imports with prefixes and bundle imports as gaps', async () => {
    const result = await extract({
      'config/routes.yaml': "api:\n  resource: routes/api.yaml\n  prefix: /api/\nlogout:\n  path: /logout\n  methods: GET\n",
      'config/routes/api.yaml': "ping:\n  path: /ping\n  controller: App\\Controller\\PingController\n  methods: [GET, HEAD]\n",
      'config/routes/framework.yaml': "when@dev:\n  _errors:\n    resource: '@FrameworkBundle/Resources/config/routing/errors.xml'\n    prefix: /_error\n",
      'config/routes/bundles.yaml': "bundle:\n  resource: '@AcmeBundle/config/routes.php'\n",
    });
    expect(listed(result.entries)).toEqual(['GET /api/ping', 'GET /logout', 'HEAD /api/ping']);
    expect(result.gaps.filter((gap) => gap.kind === 'symfony-route-import-not-read').map((gap) => gap.source?.file)).toEqual(['config/routes/bundles.yaml']);
  });

  it('reads XML routes and imports', async () => {
    const result = await extract({
      'config/routes.xml':
        '<?xml version="1.0"?>\n<routes xmlns="http://symfony.com/schema/routing">\n' +
        '  <route id="about" path="/about" controller="App\\Controller\\Pages::about" methods="GET"/>\n' +
        '  <import resource="../src/Controller/" type="attribute" prefix="/x"/>\n</routes>\n',
      'src/Controller/Pages.php': controller('Pages', "final class CLASS {\n  public function about(): void {}\n  #[Route('/y', methods: ['PUT'])]\n  public function y(): void {}\n}"),
    });
    expect(listed(result.entries)).toEqual(['GET /about', 'PUT /x/y']);
  });

  it('reads PHP RoutingConfigurator routes and imports', async () => {
    const result = await extract({
      'config/routes.php':
        "<?php\nuse Symfony\\Component\\Routing\\Loader\\Configurator\\RoutingConfigurator;\n\nreturn function (RoutingConfigurator $routes): void {\n" +
        "  $routes->add('home', '/home')->controller('App\\\\Controller\\\\Pages::home')->methods(['GET']);\n" +
        "  $routes->import('../src/Controller/', 'attribute')->prefix('/admin');\n};\n",
      'src/Controller/Pages.php': controller('Pages', "final class CLASS {\n  public function home(): void {}\n  #[Route('/dash', methods: ['GET'])]\n  public function dash(): void {}\n}"),
    });
    expect(listed(result.entries)).toEqual(['GET /admin/dash', 'GET /home']);
  });

  it('gaps a Symfony app with controllers but no route configuration', async () => {
    const result = await extract({
      'src/Controller/Pages.php': controller('Pages', "final class CLASS {\n  #[Route('/dash')]\n  public function dash(): void {}\n}"),
    });
    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('symfony-routes-not-imported');
  });
});

describe('security.yaml', () => {
  const security =
    'security:\n  firewalls:\n    dev:\n      pattern: ^/(_(profiler|wdt)|css|images|js)/\n      security: false\n    main:\n      lazy: true\n' +
    '  access_control:\n    - { path: ^/admin, roles: ROLE_ADMIN }\n    - { path: ^/login, roles: PUBLIC_ACCESS }\n    - { path: ^/api, roles: ROLE_API, methods: [POST] }\n';

  it('labels each route with the first matching access_control rule and the firewall', async () => {
    const result = await extract({
      'config/routes.yaml': ATTRIBUTE_ROUTES,
      'config/packages/security.yaml': security,
      'src/Controller/Pages.php': controller(
        'Pages',
        "final class CLASS {\n  #[Route('/admin/users', methods: ['GET'])]\n  public function a(): void {}\n" +
          "  #[Route('/login', methods: ['GET'])]\n  public function b(): void {}\n" +
          "  #[Route('/css/app', methods: ['GET'])]\n  public function c(): void {}\n" +
          "  #[Route('/api/items')]\n  public function d(): void {}\n" +
          "  #[Route('/about', methods: ['GET'])]\n  public function e(): void {}\n}",
      ),
    });
    const labels = Object.fromEntries(result.entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));
    expect(labels).toEqual({
      'GET /admin/users': ['symfony-security: ROLE_ADMIN'],
      'GET /login': ['symfony-security: PUBLIC_ACCESS'],
      'GET /css/app': ['firewall: dev (security disabled)'],
      'ALL /api/items': ['symfony-security: ROLE_API (for POST)'],
      'GET /about': [],
    });
  });

  it('samples placeholders with their requirements before matching', async () => {
    const result = await extract({
      'config/routes.yaml': "controllers:\n  resource: ../src/Controller/\n  type: attribute\n  prefix: /{_locale}\n  requirements:\n    _locale: en|fr\n",
      'config/packages/security.yaml': 'security:\n  firewalls:\n    main: ~\n  access_control:\n    - { path: ^/en/admin, roles: ROLE_ADMIN }\n',
      'src/Controller/Pages.php': controller('Pages', "final class CLASS {\n  #[Route('/admin', methods: ['GET'])]\n  public function a(): void {}\n}"),
    });
    expect(result.entries[0]?.middleware).toEqual(['symfony-security: depends on {_locale} (symfony-security: ROLE_ADMIN | no rule)']);
  });

  it('does not enforce access_control outside every firewall', () => {
    const { config } = readSecurityConfig(
      'config/packages/security.yaml',
      'security:\n  firewalls:\n    api:\n      pattern: ^/api\n  access_control:\n    - { path: ^/, roles: ROLE_USER }\n',
      { parameter: () => undefined },
    );
    expect(securityLabels(config!, 'GET', '/web')).toEqual(['firewall: none (access_control not enforced)']);
    expect(securityLabels(config!, 'GET', '/api/x')).toEqual(['symfony-security: ROLE_USER']);
  });

  it('shows a conditional rule with its condition and keeps looking', () => {
    const { config } = readSecurityConfig(
      'config/packages/security.yaml',
      'security:\n  access_control:\n    - { path: ^/internal, roles: PUBLIC_ACCESS, ips: [127.0.0.1] }\n    - { path: ^/internal, roles: ROLE_ADMIN }\n',
      { parameter: () => undefined },
    );
    expect(securityLabels(config!, 'GET', '/internal/x')).toEqual(['symfony-security: PUBLIC_ACCESS (if ips: 127.0.0.1)', 'symfony-security: ROLE_ADMIN']);
  });

  it('matches unanchored patterns anywhere in the path, as preg_match does', () => {
    const { config } = readSecurityConfig('s.yaml', 'security:\n  access_control:\n    - { path: /admin, roles: ROLE_ADMIN }\n', { parameter: () => undefined });
    expect(securityLabels(config!, 'GET', '/en/admin/x')).toEqual(['symfony-security: ROLE_ADMIN']);
  });
});

describe('path helpers', () => {
  it('normalises inline requirements, defaults and entity mapping in placeholders', () => {
    const { path: normalised, requirements, defaults } = normalisePlaceholders('/a/{id<\\d+>}/{page?1}/{slug:post}/{!b}');
    expect(normalised).toBe('/a/{id}/{page}/{slug}/{b}');
    expect(requirements.get('id')).toBe('\\d+');
    expect(defaults.get('page')).toBe('1');
  });

  it('applies prefixes innermost first and honours trailing_slash_on_root: false', () => {
    const context = { prefixes: [new Map([['', '/inner/']]), new Map([['', 'outer']])], trailingSlashOnRoot: false, namePrefix: '', requirements: new Map(), defaults: new Map() };
    expect(composePaths(new Map([['', '/x']]), context)).toEqual(['/outer/inner/x']);
    expect(composePaths(new Map([['', '/']]), { ...context, prefixes: [new Map([['', '/inner']])] })).toEqual(['/inner']);
  });

  it('expands localized paths and prefixes', () => {
    const context = { prefixes: [new Map([['en', '/en'], ['fr', '/fr']])], trailingSlashOnRoot: true, namePrefix: '', requirements: new Map(), defaults: new Map() };
    expect(composePaths(new Map([['', '/about']]), context)).toEqual(['/en/about', '/fr/about']);
    expect(composePaths(new Map([['en', '/about'], ['fr', '/a-propos']]), context)).toEqual(['/en/about', '/fr/a-propos']);
  });

  it('parses doc-comment annotations with nested lists', () => {
    const [route] = parseAnnotations('/**\n * @Route("/x", methods={"GET","POST"}, requirements={"id"="\\d+"})\n */');
    expect(route).toMatchObject({ name: 'Route', lineOffset: 1 });
    expect(route?.args?.length).toBe(3);
  });
});
