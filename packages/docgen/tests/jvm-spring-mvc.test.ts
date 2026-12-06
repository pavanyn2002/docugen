import { afterAll, describe, expect, it } from 'vitest';
import { cleanRepos, extract, gapKinds, guarded, routes, src } from './helpers/jvm.js';

afterAll(cleanRepos);

const WEB = 'import org.springframework.web.bind.annotation.*;';

describe('Spring MVC on syntax trees', () => {
  it('reads method arrays, path and value arrays, and class prefixes', async () => {
    const result = await extract({
      'src/main/java/app/A.java': src(
        'package app;',
        WEB,
        '@RestController',
        '@RequestMapping({"/a", "/b"})',
        'class A {',
        '  @RequestMapping(method = {RequestMethod.GET, RequestMethod.POST}, path = "/x")',
        '  String x() { return ""; }',
        '  @PutMapping(value = {"/y", "/z"})',
        '  String y() { return ""; }',
        '}',
      ),
    });
    expect(routes(result)).toEqual([
      'GET /a/x', 'GET /b/x', 'POST /a/x', 'POST /b/x', 'PUT /a/y', 'PUT /a/z', 'PUT /b/y', 'PUT /b/z',
    ]);
    expect(result.entries.every((entry) => entry.extractionMethod === 'ast' && entry.certainty === 'high')).toBe(true);
  });

  it('inherits mappings from an interface in the repository, and says when the interface is not there', async () => {
    const result = await extract({
      'src/main/java/app/OrdersApi.java': src(
        'package app;',
        WEB,
        '@RequestMapping("/orders")',
        'public interface OrdersApi {',
        '  @GetMapping("/{id}")',
        '  Order get(@PathVariable("id") long id);',
        '}',
      ),
      'src/main/java/app/OrdersController.java': src(
        'package app;',
        WEB,
        '@RestController',
        'class OrdersController implements OrdersApi {',
        '  public Order get(long id) { return null; }',
        '}',
      ),
      'src/main/java/app/PetsController.java': src(
        'package app;',
        WEB,
        'import org.example.generated.PetsApi;',
        '@RestController',
        'class PetsController implements PetsApi {',
        '  @Override public Pet get(long id) { return null; }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /orders/{id}']);
    expect(result.entries[0]?.handler?.file).toBe('src/main/java/app/OrdersController.java');
    expect(gapKinds(result)).toContain('spring-interface-not-in-repository');
  });

  it('inherits mappings from an abstract base controller, the closest declaration winning', async () => {
    const result = await extract({
      'src/main/java/app/Base.java': src(
        'package app;',
        WEB,
        'abstract class Base {',
        '  @GetMapping("/list") String list() { return ""; }',
        '  @GetMapping("/count") String count() { return ""; }',
        '}',
      ),
      'src/main/java/app/Users.java': src(
        'package app;',
        WEB,
        '@RestController @RequestMapping("/users")',
        'class Users extends Base {',
        '  @GetMapping("/all") String list() { return ""; }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /users/all', 'GET /users/count']);
  });

  it('excludes HTTP clients: @FeignClient and @HttpExchange interfaces', async () => {
    const result = await extract({
      'src/main/java/app/Client.java': src(
        'package app;',
        WEB,
        'import org.springframework.cloud.openfeign.FeignClient;',
        '@FeignClient("users")',
        'interface Client { @GetMapping("/users") String list(); }',
      ),
      'src/main/java/app/Exchange.java': src(
        'package app;',
        'import org.springframework.web.service.annotation.*;',
        '@HttpExchange("/remote")',
        'interface Exchange { @GetExchange("/x") String x(); }',
      ),
    });
    expect(routes(result)).toEqual([]);
  });

  it('resolves constants and keeps ${...} placeholders with a gap', async () => {
    const result = await extract({
      'src/main/java/app/Paths.java': src('package app;', 'public final class Paths { public static final String API = "/api"; }'),
      'src/main/java/app/C.java': src(
        'package app;',
        WEB,
        '@RestController @RequestMapping(Paths.API + "/v1")',
        'class C {',
        '  @GetMapping("${app.items}") String items() { return ""; }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /api/v1/${app.items}']);
    expect(gapKinds(result)).toContain('spring-path-from-property');
  });

  it('reads request and response shapes, unwrapping ResponseEntity', async () => {
    const result = await extract({
      'src/main/java/app/C.java': src(
        'package app;',
        WEB,
        'import org.springframework.http.ResponseEntity;',
        '@RestController @RequestMapping("/orders")',
        'class C {',
        '  @PostMapping ResponseEntity<OrderDto> create(@RequestBody @Valid CreateOrder body) { return null; }',
        '  @GetMapping ResponseEntity<?> any() { return null; }',
        '}',
      ),
    });
    const create = result.entries.find((entry) => entry.method === 'POST');
    expect(create?.requestShape?.name).toBe('CreateOrder');
    expect(create?.responseShape?.name).toBe('OrderDto');
    expect(result.entries.find((entry) => entry.method === 'GET')?.responseShape).toBeUndefined();
  });

  it('labels method security annotations, class first', async () => {
    const result = await extract({
      'src/main/java/app/C.java': src(
        'package app;',
        WEB,
        '@RestController @RequestMapping("/admin") @PreAuthorize("hasRole(\'ADMIN\')")',
        'class C {',
        '  @GetMapping("/a") @Secured("ROLE_X") String a() { return ""; }',
        '  @GetMapping("/b") @RolesAllowed({"A", "B"}) String b() { return ""; }',
        '  @GetMapping("/c") @PermitAll String c() { return ""; }',
        '  @GetMapping("/d") @DenyAll String d() { return ""; }',
        '}',
      ),
    });
    const labels = guarded(result);
    expect(labels).toHaveLength(4);
    for (const label of labels) expect(label).toContain("PreAuthorize(hasRole('ADMIN'))");
    expect(labels[0]).toContain('Secured(ROLE_X)');
    expect(labels[1]).toContain('RolesAllowed(A, B)');
    expect(labels[2]).toContain('PermitAll');
    expect(labels[3]).toContain('DenyAll');
  });

  it('marks endpoints hidden from the spec: @Hidden, @Operation(hidden = true), @ApiIgnore', async () => {
    const result = await extract({
      'src/main/java/app/C.java': src(
        'package app;',
        WEB,
        '@RestController',
        'class C {',
        '  @GetMapping("/a") @Hidden String a() { return ""; }',
        '  @GetMapping("/b") @Operation(summary = "b", hidden = true) String b() { return ""; }',
        '  @GetMapping("/c") @ApiIgnore String c() { return ""; }',
        '  @GetMapping("/d") @Operation(summary = "d") String d() { return ""; }',
        '}',
      ),
    });
    const hidden = result.entries.filter((entry) => entry.specExcluded === true).map((entry) => entry.path).sort();
    expect(hidden).toEqual(['/a', '/b', '/c']);
  });

  it('reads Kotlin controllers, including companion constants and string templates', async () => {
    const result = await extract({
      'src/main/kotlin/app/Users.kt': src(
        'package app',
        'import org.springframework.web.bind.annotation.*',
        '@RestController',
        '@RequestMapping(Users.BASE)',
        'class Users {',
        '  companion object {',
        '    const val BASE = "/users"',
        '  }',
        '  @GetMapping("/{id}")',
        '  fun get(@PathVariable id: Long): ResponseEntity<UserDto> = TODO()',
        '  @PostMapping',
        '  fun create(@RequestBody body: NewUser): UserDto = TODO()',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /users/{id}', 'POST /users']);
    const post = result.entries.find((entry) => entry.method === 'POST');
    expect(post?.requestShape?.name).toBe('NewUser');
    expect(post?.responseShape?.name).toBe('UserDto');
    expect(result.entries.find((entry) => entry.method === 'GET')?.params).toEqual(['id']);
  });

  it('reports a mapping annotation outside any controller', async () => {
    const result = await extract({
      'src/main/java/app/Stray.java': src('package app;', WEB, 'class Stray {', '  @GetMapping("/stray") String s() { return ""; }', '}'),
    });
    expect(routes(result)).toEqual([]);
    expect(gapKinds(result)).toContain('spring-mapping-outside-controller');
  });

  it('recovers a class the grammar misreads because of a one-line companion object', async () => {
    const result = await extract({
      'src/main/kotlin/app/Users.kt': src(
        'package app',
        'import org.springframework.web.bind.annotation.*',
        '@RestController',
        '@RequestMapping(Users.BASE)',
        'class Users {',
        '  companion object { const val BASE = "/users" }',
        '  @GetMapping("/{id}")',
        '  fun get(@PathVariable id: Long): String = TODO()',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /users/{id}']);
    expect(gapKinds(result)).toEqual([]);
  });

  it('reports a Kotlin file whose declarations the grammar misreads as expressions', async () => {
    // A known tree-sitter-kotlin quirk: this file is valid Kotlin, but the
    // grammar reads the class as an expression without any ERROR node.
    const result = await extract({
      'src/main/kotlin/app/Users.kt': src(
        'package app',
        'import org.springframework.web.bind.annotation.*',
        '@RestController',
        '@RequestMapping(Users.BASE)',
        'class Users {',
        '  object Holder { const val BASE = "/users" }',
        '  @GetMapping("/{id}")',
        '  fun get(@PathVariable id: Long): ResponseEntity<UserDto> = TODO()',
        '  @PostMapping',
        '  fun create(@RequestBody body: NewUser): UserDto = TODO()',
        '}',
      ),
    });
    expect(routes(result)).toEqual([]);
    expect(result.gaps.find((gap) => gap.kind === 'source-syntax-error')?.message).toContain('a declaration read as an expression');
  });

  it('reports a file that does not parse completely', async () => {
    const result = await extract({
      'src/main/java/app/Broken.java': src('package app;', WEB, '@RestController class Broken {', '  @GetMapping("/ok") String ok() { return ""; }', '  void broken( {', '}'),
    });
    expect(gapKinds(result)).toContain('source-syntax-error');
  });
});
