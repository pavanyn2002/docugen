import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseSpringFile, extractSpringEndpoints } from '../src/extract/endpoints/spring.js';
import type { SpringResult } from '../src/extract/endpoints/spring.js';
import { stripJavaComments } from '../src/extract/java-source.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'spring-app');
const ORDER_CONTROLLER = 'src/main/java/com/example/shop/web/OrderController.java';

const run = (): Promise<SpringResult> => extractSpringEndpoints({ root: FIXTURE, exclude: [] });
const routes = (result: { entries: readonly { method: string; path: string }[] }): readonly string[] =>
  result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();

describe('Spring MVC endpoints', () => {
  it('joins the class-level prefix onto every method mapping', async () => {
    // Arrange / Act
    const result = await run();

    // Assert
    expect(result.found).toBe(true);
    expect(routes(result)).toEqual([
      'ALL /health',
      'DELETE /api/orders/{id}',
      'GET /',
      'GET /api/orders',
      'GET /api/orders/export',
      'GET /api/orders/find',
      'GET /api/orders/search',
      'GET /api/orders/{id}',
      'GET /home',
      'GET /internal/v1/reports/daily',
      'POST /api/orders',
      'POST /api/orders/find',
      'POST /api/orders/search',
      'PUT /api/orders/{id:\\d+}/status',
    ]);
  });

  it('never reads a commented-out or string-quoted mapping as a live route', async () => {
    const result = await run();

    const paths = result.entries.map((entry) => entry.path);
    expect(paths).not.toContain('/api/orders/legacy');
    expect(paths).not.toContain('/api/orders/removed');
    expect(paths).not.toContain('/api/orders/in-a-string');
  });

  it('excludes Feign clients, which call endpoints rather than serve them', async () => {
    const result = await run();

    expect(result.entries.some((entry) => entry.source.file.endsWith('InventoryClient.java'))).toBe(false);
    expect(result.gaps.some((gap) => gap.source?.file.endsWith('InventoryClient.java'))).toBe(false);
  });

  it('records security annotations as middleware, class level first', async () => {
    const result = await run();

    const remove = result.entries.find((entry) => entry.method === 'DELETE');
    const list = result.entries.find((entry) => entry.method === 'GET' && entry.path === '/api/orders');
    expect(remove?.middleware).toEqual(['PreAuthorize(isAuthenticated())', "PreAuthorize(hasRole('ADMIN'))"]);
    expect(list?.middleware).toEqual(['PreAuthorize(isAuthenticated())']);
  });

  it('names the @RequestBody type as the request shape', async () => {
    const result = await run();

    const create = result.entries.find((entry) => entry.method === 'POST' && entry.path === '/api/orders');
    const update = result.entries.find((entry) => entry.method === 'PUT');
    expect(create?.requestShape).toEqual({ name: 'CreateOrderRequest', kind: 'java' });
    expect(update?.requestShape).toEqual({ name: 'Map<String, Object>', kind: 'java' });
  });

  it('links the annotation line and the handler method line', async () => {
    const result = await run();

    const get = result.entries.find((entry) => entry.path === '/api/orders/{id}' && entry.method === 'GET');
    expect(get?.source).toEqual({ file: ORDER_CONTROLLER, line: 18 });
    expect(get?.handler).toEqual({ file: ORDER_CONTROLLER, line: 19 });
    expect(get?.params).toEqual(['id']);
    // 2.0: read from the syntax tree.
    expect(get?.extractionMethod).toBe('ast');
    expect(get?.certainty).toBe('high');
  });

  it('reads regex-constrained path variables as parameters', async () => {
    const result = await run();

    expect(result.entries.find((entry) => entry.method === 'PUT')?.params).toEqual(['id']);
  });

  it('reports a path held in a constant it cannot see instead of guessing it', async () => {
    const result = await run();

    const unresolved = result.gaps.filter((gap) => gap.kind === 'spring-path-unresolved');
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]?.message).toContain('ExternalRoutes.REPORT');
    expect(unresolved[0]?.source).toEqual({ file: ORDER_CONTROLLER, line: 61 });
  });

  it('explains mappings declared on a type that is not itself a controller', async () => {
    const result = await run();

    const gap = result.gaps.find((candidate) => candidate.kind === 'spring-mapping-outside-controller');
    expect(gap?.source?.file).toBe('src/main/java/com/example/shop/web/CatalogApi.java');
    expect(result.entries.some((entry) => entry.path === '/api/catalog')).toBe(false);
  });

  it('is deterministic across runs', async () => {
    expect(await run()).toEqual(await run());
  });

  it('finds nothing in a repository without Spring controllers', async () => {
    const result = await extractSpringEndpoints({ root: path.join(TEST_DIR, 'fixtures', 'plain-node'), exclude: [] });

    expect(result).toEqual({ found: false, entries: [], gaps: [] });
  });
});

describe('analyseSpringFile', () => {
  it('resolves constants concatenated into a path', async () => {
    const source = `
      @RestController
      @RequestMapping(Api.V1 + "/users")
      public class UserController {
        static final class Api { static final String V1 = "/api/v1"; }
        private static final String ME = "/me";
        @GetMapping(ME + "/profile") public User me() { return null; }
      }`;

    const analysis = await analyseSpringFile('UserController.java', source);

    expect(routes(analysis)).toEqual(['GET /api/v1/users/me/profile']);
  });

  it('reads RequestMapping with a single RequestMethod', async () => {
    const source = `
      @Controller
      public class LegacyController {
        @RequestMapping(value = "/old", method = RequestMethod.PATCH)
        public String old() { return "old"; }
      }`;

    const analysis = await analyseSpringFile('LegacyController.java', source);

    expect(routes(analysis)).toEqual(['PATCH /old']);
  });

  it('reads Kotlin controllers, including expression-bodied handlers', async () => {
    const source = `
      @RestController
      @RequestMapping("/api/pets")
      class PetController(private val service: PetService) {
          @GetMapping("/{id}")
          fun get(@PathVariable id: Long): PetDto = service.get(id)

          @PostMapping
          fun create(@RequestBody request: CreatePetRequest): PetDto {
              return service.create(request)
          }
      }`;

    const analysis = await analyseSpringFile('PetController.kt', source);

    expect(routes(analysis)).toEqual(['GET /api/pets/{id}', 'POST /api/pets']);
    expect(analysis.entries.find((entry) => entry.method === 'POST')?.requestShape?.name).toBe('CreatePetRequest');
  });

  // 2.0: functional routes and JAX-RS are read rather than reported as gaps.
  it('reads functional routes and JAX-RS resources instead of reporting them', async () => {
    const functional = await analyseSpringFile(
      'Routes.java',
      'class Routes { RouterFunction<ServerResponse> routes() { return RouterFunctions.route().GET("/x", h).build(); } }',
    );
    const jaxrs = await analyseSpringFile(
      'Res.java',
      'import jakarta.ws.rs.Path;\nimport jakarta.ws.rs.GET;\n@Path("/things")\npublic class Res { @GET public String all() { return ""; } }',
    );

    expect(routes(functional)).toEqual(['GET /x']);
    expect(functional.gaps).toEqual([]);
    expect(routes(jaxrs)).toEqual(['GET /things']);
    expect(jaxrs.gaps).toEqual([]);
  });
});

describe('stripJavaComments', async () => {
  it('keeps line numbers and leaves comment markers inside strings alone', () => {
    const source = 'String a = "http://x"; // gone\n/* a\n b */ int c;';

    const stripped = stripJavaComments(source);

    expect(stripped.split('\n')).toHaveLength(3);
    expect(stripped).toContain('"http://x"');
    expect(stripped).not.toContain('gone');
    expect(stripped).toContain('int c;');
  });
});

describe('Spring review regressions', () => {
  // A stub @RestController inside the test tree is not part of the application.
  it('does not document controllers declared in test sources', async () => {
    const result = await run();

    expect(result.entries.map((entry) => entry.path)).not.toContain('/test-only-stub');
  });

  it('inherits a type-level @RequestMapping from a base controller', async () => {
    const source = `
      @RequestMapping("/api/v2")
      abstract class BaseController {}

      @RestController
      class UserController extends BaseController {
          @GetMapping("/users/{id}")
          User get(@PathVariable Long id) { return null; }
      }

      @RestController
      @RequestMapping("/own")
      class OwnController extends BaseController {
          @GetMapping("/x")
          String x() { return ""; }
      }`;

    const analysis = await analyseSpringFile('UserController.java', source);

    expect(routes(analysis)).toEqual(['GET /api/v2/users/{id}', 'GET /own/x']);
    expect(analysis.gaps.map((gap) => gap.kind)).not.toContain('spring-base-controller-unresolved');
  });

  it('follows the base controller through an intermediate class and across files', async () => {
    const result = await run();

    expect(routes(result)).toContain('GET /internal/v1/reports/daily');
  });

  it('says so when the base controller is not in the repository', async () => {
    const analysis = await analyseSpringFile(
      'UserController.java',
      '@RestController\nclass UserController extends VendorBaseController {\n  @GetMapping("/users")\n  String all() { return ""; }\n}',
    );

    expect(routes(analysis)).toEqual(['GET /users']);
    const gap = analysis.gaps.find((candidate) => candidate.kind === 'spring-base-controller-unresolved');
    expect(gap?.message).toContain('VendorBaseController');
  });

  it('marks a path built from a property placeholder as unresolved', async () => {
    const analysis = await analyseSpringFile(
      'UserController.java',
      '@RestController\n@RequestMapping("${api.prefix:/api}/users")\nclass UserController {\n' +
        '  @GetMapping("/{id}")\n  String get() { return ""; }\n' +
        '  @GetMapping("${paths.export}")\n  String export() { return ""; }\n}',
    );

    const byId = analysis.entries.find((entry) => entry.path === '/${api.prefix:/api}/users/{id}');
    expect(byId?.finalPathResolved).toBe(false);
    expect(byId?.params).toEqual(['id']);
    const gaps = analysis.gaps.filter((gap) => gap.kind === 'spring-path-from-property');
    expect(gaps).toHaveLength(2);
    expect(gaps[0]?.message).toContain('/api');
    expect(analysis.entries.every((entry) => entry.finalPathResolved === false)).toBe(true);
  });

  it('leaves finalPathResolved unset on an ordinary literal path', async () => {
    const analysis = await analyseSpringFile(
      'A.java',
      '@RestController\nclass A {\n  @GetMapping("/a")\n  String a() { return ""; }\n}',
    );

    expect(analysis.entries[0]?.finalPathResolved).toBeUndefined();
  });
});
