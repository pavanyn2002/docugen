import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyseGoFile, extractGoEndpoints } from '../src/extract/endpoints/go-http.js';
import { maskGoStrings, stripGoComments } from '../src/extract/go-source.js';
import type { EndpointEntry } from '../src/types/entries.js';

// The Go reader parses with tree-sitter; the grammar loads once, asynchronously.
beforeAll(async () => {
  await loadGrammar('go');
});

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'go-gin-app');

const find = (entries: readonly EndpointEntry[], method: string, routePath: string): EndpointEntry | undefined =>
  entries.find((entry) => entry.method === method && entry.path === routePath);

describe('Go source helpers', () => {
  it('strips comments but keeps strings and line numbers intact', () => {
    // Arrange
    const source = 'a := "http://x" // gone\n/* b\n c */ d := `raw // kept`\n';

    // Act
    const stripped = stripGoComments(source);

    // Assert
    expect(stripped.split('\n')).toHaveLength(source.split('\n').length);
    expect(stripped).toContain('"http://x"');
    expect(stripped).toContain('`raw // kept`');
    expect(stripped).not.toContain('gone');
    expect(stripped).not.toContain(' b');
  });

  it('masks string contents without moving any offset', () => {
    const source = 'x.GET("/a(b", h)';
    const masked = maskGoStrings(source);
    expect(masked).toHaveLength(source.length);
    expect(masked).not.toContain('(b');
  });
});

describe('Gin endpoint extraction', () => {
  it('reports gin as the framework and finds routes', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(result.found).toBe(true);
    expect(result.frameworks).toEqual(['gin']);
  });

  it('registers a route declared directly on the engine', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const health = find(result.entries, 'GET', '/health');
    expect(health?.source).toEqual({ file: 'main.go', line: 13 });
    expect(health?.extractionMethod).toBe('ast');
    expect(health?.certainty).toBe('high');
    expect(health?.id).toBe('endpoint:GET:/health');
  });

  it('never reads a commented-out route', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(result.entries.some((entry) => entry.path.includes('commented'))).toBe(false);
  });

  it('skips test files and vendored code', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(result.entries.some((entry) => entry.path.includes('from-a-test'))).toBe(false);
    expect(result.entries.some((entry) => entry.path.includes('vendored'))).toBe(false);
  });

  it('follows a group into a registration function in another package', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const login = find(result.entries, 'POST', '/api/users/login');
    expect(login?.source).toEqual({ file: 'users/routers.go', line: 8 });
    expect(login?.finalPathResolved).not.toBe(false);
    expect(login?.handler).toEqual({ file: 'users/routers.go', line: 21 });
  });

  it('uses the package qualifier to tell same-named register functions apart', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(find(result.entries, 'GET', '/api/articles/:slug')?.source.file).toBe('articles/routers.go');
    expect(find(result.entries, 'GET', '/api/users/:slug')).toBeUndefined();
    expect(find(result.entries, 'GET', '/api/articles/login')).toBeUndefined();
  });

  it('composes nested group prefixes and reads path parameters', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const comment = find(result.entries, 'POST', '/api/articles/:slug/comments');
    expect(comment?.params).toEqual(['slug']);
    expect(find(result.entries, 'GET', '/api/admin/files/*filepath')?.params).toEqual(['filepath']);
  });

  it('applies Use() only to groups created after it, as Gin does', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(find(result.entries, 'POST', '/api/users/login')?.middleware).toEqual([]);
    expect(find(result.entries, 'GET', '/api/profiles/:username')?.middleware).toEqual(['users.AuthMiddleware(true)']);
    expect(find(result.entries, 'GET', '/api/articles')?.middleware).toEqual([
      'users.AuthMiddleware(true)',
      'articles.RateLimit',
    ]);
  });

  it('records group and inline middleware in the order it runs', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(find(result.entries, 'DELETE', '/api/admin/users/:id')?.middleware).toEqual([
      'users.AuthMiddleware(true)',
      'AdminOnly',
      'AuditLog',
    ]);
  });

  it('reads Handle("METHOD", path, handler)', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(find(result.entries, 'PATCH', '/api/admin/users/:id')).toBeDefined();
  });

  it('collapses a trailing-slash twin into one endpoint instead of a false duplicate', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const registrations = result.entries.filter((entry) => entry.method === 'POST' && entry.path === '/api/users');
    expect(registrations).toHaveLength(1);
    expect(registrations[0]?.source.line).toBe(6);
  });

  it('records Any() as one ALL endpoint rather than inventing methods', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const debug = result.entries.filter((entry) => entry.path === '/api/admin/debug');
    expect(debug.map((entry) => entry.method)).toEqual(['ALL']);
    expect(debug[0]?.source).toEqual({ file: 'main.go', line: 29 });
    expect(result.gaps.some((item) => item.kind === 'go-route-any-method')).toBe(false);
  });

  it('records a computed path as a gap', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const gap = result.gaps.find((item) => item.kind === 'go-route-path-unresolved');
    expect(gap?.source).toEqual({ file: 'main.go', line: 30 });
  });

  it('emits a never-mounted registration function with an unresolved final path', async () => {
    const result = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const orphan = find(result.entries, 'GET', '/orphan');
    expect(orphan?.finalPathResolved).toBe(false);
    const gap = result.gaps.find((item) => item.kind === 'go-route-group-unresolved');
    expect(gap?.message).toContain('RegisterOrphans');
    expect(gap?.source?.file).toBe('users/routers.go');
  });

  it('produces the complete, deterministic endpoint list', async () => {
    const first = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    const second = await extractGoEndpoints({ root: FIXTURE, exclude: [] });
    expect(second).toEqual(first);
    expect(first.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      'ALL /api/admin/debug',
      'DELETE /api/admin/users/:id',
      // `admin.Static("/assets", "./public")`: gin registers GET and HEAD on `/assets/*filepath`.
      'GET /api/admin/assets/*filepath',
      'GET /api/admin/files/*filepath',
      'GET /api/articles',
      'GET /api/articles/:slug',
      'GET /api/profiles/:username',
      'GET /health',
      'GET /orphan',
      'HEAD /api/admin/assets/*filepath',
      'PATCH /api/admin/users/:id',
      'POST /api/articles/:slug/comments',
      'POST /api/users',
      'POST /api/users/login',
    ]);
  });

  it('is not applicable to a repo with no Go router', async () => {
    const result = await extractGoEndpoints({ root: path.join(FIXTURE, '..', 'plain-node'), exclude: [] });
    expect(result).toEqual({ found: false, entries: [], gaps: [], frameworks: [] });
  });
});

describe('other Go routers', () => {
  const routesOf = async (files: Record<string, string>): Promise<readonly string[]> => {
    const { evaluateGoRoutes } = await import('../src/extract/endpoints/go-http.js');
    const analyses = Object.entries(files)
      .map(([file, source]) => analyseGoFile(file, source))
      .filter((analysis) => analysis !== undefined);
    return evaluateGoRoutes(analyses).entries.map((entry) => `${entry.method} ${entry.path}`);
  };

  it('ignores a file that imports no router', () => {
    expect(analyseGoFile('main.go', 'package main\nimport "net/url"\nfunc main() { u.GET("/x", h) }\n')).toBeUndefined();
  });

  it('reads Echo groups', async () => {
    const source =
      'package main\nimport "github.com/labstack/echo/v4"\nfunc main() {\n\te := echo.New()\n\tg := e.Group("/v1")\n\tg.GET("/pets/:id", getPet)\n}\n';
    expect(analyseGoFile('main.go', source)?.frameworks).toEqual(['echo']);
    expect(await routesOf({ 'main.go': source })).toEqual(['GET /v1/pets/:id']);
  });

  it('reads Fiber title-case verbs', async () => {
    const source =
      'package main\nimport "github.com/gofiber/fiber/v2"\nfunc main() {\n\tapp := fiber.New()\n\tapi := app.Group("/api")\n\tapi.Post("/orders", create)\n\tresp.Header.Get("X-Id")\n}\n';
    expect(await routesOf({ 'main.go': source })).toEqual(['POST /api/orders']);
  });

  it('reads chi Route closures and With() middleware', async () => {
    const source = [
      'package main',
      'import "github.com/go-chi/chi/v5"',
      'func main() {',
      '\tr := chi.NewRouter()',
      '\tr.Route("/articles", func(r chi.Router) {',
      '\t\tr.Get("/", list)',
      '\t\tr.Route("/{articleID}", func(r chi.Router) {',
      '\t\t\tr.With(auth).Delete("/", remove)',
      '\t\t})',
      '\t})',
      '\tr.Get("/ping", ping)',
      '}',
    ].join('\n');
    const { evaluateGoRoutes } = await import('../src/extract/endpoints/go-http.js');
    const analysis = analyseGoFile('main.go', source);
    const result = evaluateGoRoutes(analysis === undefined ? [] : [analysis]);
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      'DELETE /articles/{articleID}',
      'GET /articles',
      'GET /ping',
    ]);
    expect(result.entries[0]?.params).toEqual(['articleID']);
    expect(result.entries[0]?.middleware).toEqual(['auth']);
  });

  it('reads net/http method patterns and documents method-less ones as ALL', async () => {
    const source = [
      'package main',
      'import "net/http"',
      'func main() {',
      '\tmux := http.NewServeMux()',
      '\tmux.HandleFunc("GET /items/{id}", getItem)',
      '\tmux.HandleFunc("/legacy", legacy)',
      '}',
    ].join('\n');
    const { evaluateGoRoutes } = await import('../src/extract/endpoints/go-http.js');
    const analysis = analyseGoFile('main.go', source);
    const result = evaluateGoRoutes(analysis === undefined ? [] : [analysis]);
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`).sort()).toEqual(['ALL /legacy', 'GET /items/{id}']);
    expect(result.gaps).toEqual([]);
  });

  it('reports a registration call it cannot follow', async () => {
    const source =
      'package main\nimport (\n\t"github.com/gin-gonic/gin"\n\t"example.com/elsewhere/billing"\n)\nfunc main() {\n\tr := gin.New()\n\tbilling.Register(r.Group("/billing"))\n}\n';
    const { evaluateGoRoutes } = await import('../src/extract/endpoints/go-http.js');
    const analysis = analyseGoFile('main.go', source);
    const result = evaluateGoRoutes(analysis === undefined ? [] : [analysis]);
    expect(result.entries).toEqual([]);
    expect(result.gaps[0]?.kind).toBe('go-route-group-unresolved');
    expect(result.gaps[0]?.message).toContain('billing.Register');
  });
});

describe('Go routers: what is and is not a route', () => {
  const evaluate = async (files: Record<string, string>) => {
    const { evaluateGoRoutes } = await import('../src/extract/endpoints/go-http.js');
    const analyses = Object.entries(files)
      .map(([file, source]) => analyseGoFile(file, source))
      .filter((analysis) => analysis !== undefined);
    return evaluateGoRoutes(analyses);
  };
  const listed = (entries: readonly EndpointEntry[]): readonly string[] =>
    entries.map((entry) => `${entry.method} ${entry.path}`);
  const go = (...lines: string[]): string => lines.join('\n');

  // Echo's signature is (path, handler, ...middleware) — the reverse of Gin's.
  it('reads the first Echo argument as the handler and the rest as middleware', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/labstack/echo/v4"',
        'func main() {',
        '\te := echo.New()',
        '\te.GET("/users", listUsers, authMiddleware)',
        '\te.POST("/admin", createAdmin, requireAdmin, audit)',
        '}',
        'func listUsers(c echo.Context) error { return nil }',
        'func createAdmin(c echo.Context) error { return nil }',
      ),
    });
    const users = find(result.entries, 'GET', '/users');
    expect(users?.middleware).toEqual(['authMiddleware']);
    expect(users?.handler).toEqual({ file: 'main.go', line: 8 });
    expect(find(result.entries, 'POST', '/admin')?.middleware).toEqual(['requireAdmin', 'audit']);
  });

  it('puts a chi sub-router under the prefix it is mounted at', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/go-chi/chi/v5"',
        'func main() {',
        '\tr := chi.NewRouter()',
        '\tr.Mount("/api/users", usersRouter())',
        '\tsub := chi.NewRouter()',
        '\tsub.Get("/x", x)',
        '\tr.Mount("/v2", sub)',
        '}',
        'func usersRouter() chi.Router {',
        '\tr := chi.NewRouter()',
        '\tr.Get("/", list)',
        '\tr.Get("/{id}", get)',
        '\treturn r',
        '}',
      ),
    });
    expect(listed(result.entries)).toEqual(['GET /api/users', 'GET /api/users/{id}', 'GET /v2/x']);
    expect(result.entries.every((entry) => entry.finalPathResolved === undefined)).toBe(true);
  });

  it('marks a sub-router mounted at a computed prefix as unresolved', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/go-chi/chi/v5"',
        'func main() {',
        '\tr := chi.NewRouter()',
        '\tsub := chi.NewRouter()',
        '\tsub.Get("/x", x)',
        '\tr.Mount(prefix(), sub)',
        '}',
      ),
    });
    expect(find(result.entries, 'GET', '/x')?.finalPathResolved).toBe(false);
    expect(result.gaps.map((gap) => gap.kind)).toContain('go-route-path-unresolved');
  });

  it('follows net/http StripPrefix to the mounted mux', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "net/http"',
        'func main() {',
        '\tapi := http.NewServeMux()',
        '\tapi.HandleFunc("GET /v1/x", x)',
        '\tmux := http.NewServeMux()',
        '\tmux.Handle("/api/", http.StripPrefix("/api", api))',
        '}',
      ),
    });
    expect(listed(result.entries)).toEqual(['GET /api/v1/x']);
    expect(result.gaps).toEqual([]);
  });

  // An HTTP or cache client has the same method names as a router.
  it('does not read a call on something that is not a router as a route', async () => {
    const chi = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/go-chi/chi/v5"',
        'func main() {',
        '\tr := chi.NewRouter()',
        '\tr.Get("/real", real)',
        '\tbilling.Get("/v1/invoices", &out)',
        '\tcache.Delete("/orders/list", nil)',
        '}',
      ),
    });
    expect(listed(chi.entries)).toEqual(['GET /real']);
    expect(chi.gaps).toEqual([]);

    const gin = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'func main() {',
        '\tr := gin.New()',
        '\tr.GET("/real", real)',
        '\tapiClient.GET("/v1/invoices", nil)',
        '}',
      ),
    });
    expect(listed(gin.entries)).toEqual(['GET /real']);

    const fiber = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gofiber/fiber/v2"',
        'func main() {',
        '\tapp := fiber.New()',
        '\tapp.Get("/real", real)',
        '\tsess, _ := store.Get("", c)',
        '}',
      ),
    });
    expect(listed(fiber.entries)).toEqual(['GET /real']);
  });

  it('reports, without publishing, a registration on a router it cannot trace', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'func main() {',
        '\tr := gin.New()',
        '\tr.GET("/real", real)',
        '\tregistry.GET("/hidden", hiddenHandler)',
        '}',
      ),
    });
    expect(listed(result.entries)).toEqual(['GET /real']);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['go-route-group-unresolved']);
  });

  it('follows a router passed as a user-defined interface without listing its routes twice', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'type Router interface { GET(string, ...gin.HandlerFunc) gin.IRoutes }',
        'func main() {',
        '\tr := gin.New()',
        '\tapi := r.Group("/api")',
        '\tRegister(api)',
        '}',
        'func Register(rt Router) {',
        '\trt.GET("/things", list)',
        '}',
      ),
    });
    expect(listed(result.entries)).toEqual(['GET /api/things']);
    expect(result.gaps).toEqual([]);
  });

  it('applies a path-scoped Use only to the routes under that path', async () => {
    const result = await evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gofiber/fiber/v2"',
        'func main() {',
        '\tapp := fiber.New()',
        '\tapp.Use("/admin", adminOnly)',
        '\tapp.Get("/public/health", health)',
        '\tapp.Get("/admin/users", users)',
        '}',
      ),
    });
    expect(find(result.entries, 'GET', '/public/health')?.middleware).toEqual([]);
    expect(find(result.entries, 'GET', '/admin/users')?.middleware).toEqual(['adminOnly']);
  });

  const server = (constructorBody: readonly string[]): string =>
    go(
      'package main',
      'import "github.com/gin-gonic/gin"',
      'type Server struct {',
      '\trouter *gin.Engine',
      '}',
      'func (s *Server) protect() {',
      '\ts.router.Use(AuthRequired())',
      '}',
      'func (s *Server) routes() {',
      '\ts.router.GET("/public/health", health)',
      '}',
      ...constructorBody,
    );

  it('applies Use on a struct-held router in the order the methods are called', async () => {
    const routesFirst = await evaluate({
      'main.go': server(['func New() *Server {', '\ts := &Server{router: gin.New()}', '\ts.routes()', '\ts.protect()', '\treturn s', '}']),
    });
    expect(find(routesFirst.entries, 'GET', '/public/health')?.middleware).toEqual([]);

    const protectFirst = await evaluate({
      'main.go': server(['func New() *Server {', '\ts := &Server{router: gin.New()}', '\ts.protect()', '\ts.routes()', '\treturn s', '}']),
    });
    expect(find(protectFirst.entries, 'GET', '/public/health')?.middleware).toEqual(['AuthRequired']);
    expect(protectFirst.entries).toHaveLength(1);
  });

  it('does not guess the middleware when the call order is not visible', async () => {
    const result = await evaluate({
      'main.go': server(['func New() *Server {', '\treturn &Server{router: gin.New()}', '}']),
    });
    expect(find(result.entries, 'GET', '/public/health')?.middleware).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toContain('go-middleware-order-unresolved');
  });

  it('stays fast on a self-recursive registrar and on a very large route table', async () => {
    const recursive = go(
      'package main',
      'import "github.com/gin-gonic/gin"',
      'func walk(r *gin.Engine) {',
      '\tr.GET("/x", h)',
      '\twalk(r)',
      '\twalk(r)',
      '\twalk(r)',
      '}',
    );
    const large = go(
      'package main',
      'import "github.com/gin-gonic/gin"',
      'func main() {',
      '\tr := gin.New()',
      ...Array.from({ length: 20000 }, (_, index) => `\tr.GET("/r${index}", h)`),
      '}',
    );
    const startedAt = Date.now();
    const small = await evaluate({ 'main.go': recursive });
    const big = await evaluate({ 'main.go': large });
    expect(listed(small.entries)).toEqual(['GET /x']);
    expect(big.entries).toHaveLength(20000);
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });
});
