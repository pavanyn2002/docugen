import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { analyseGoFile, analyseGoSupportFile, evaluateGoRoutes } from '../src/extract/endpoints/go-http.js';
import type { EndpointEntry } from '../src/types/entries.js';
import type { Gap } from '../src/types/core.js';

// The Go reader parses with tree-sitter; the grammar loads once, asynchronously.
beforeAll(async () => {
  await loadGrammar('go');
});

/** Evaluate in-memory files the way the extractor does, handler-only files included. */
function evaluate(files: Record<string, string>): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const analyses = Object.entries(files)
    .map(([file, source]) => analyseGoSupportFile(file, source))
    .filter((analysis) => analysis !== undefined);
  return evaluateGoRoutes(analyses);
}

const keys = (entries: readonly EndpointEntry[]): string[] => entries.map((entry) => `${entry.method} ${entry.path}`);
const find = (entries: readonly EndpointEntry[], key: string): EndpointEntry | undefined =>
  entries.find((entry) => `${entry.method} ${entry.path}` === key);

describe('gorilla/mux', () => {
  it('reads HandleFunc(...).Methods(...), one endpoint per listed method', () => {
    // Arrange
    const source = [
      'package main',
      'import (',
      '\t"net/http"',
      '\t"github.com/gorilla/mux"',
      ')',
      'func main() {',
      '\tr := mux.NewRouter()',
      '\tr.HandleFunc("/books/{id}", getBook).Methods(http.MethodGet, "PUT")',
      '\tr.HandleFunc("/health", health)',
      '\thttp.ListenAndServe(":8080", r)',
      '}',
      'func getBook(w http.ResponseWriter, r *http.Request) {}',
      'func health(w http.ResponseWriter, r *http.Request) {}',
    ].join('\n');

    // Act
    const { entries } = evaluate({ 'main.go': source });

    // Assert
    expect(analyseGoFile('main.go', source)?.frameworks).toEqual(['gorilla']);
    expect(keys(entries)).toEqual(['ALL /health', 'GET /books/{id}', 'PUT /books/{id}']);
    expect(find(entries, 'GET /books/{id}')?.params).toEqual(['id']);
    expect(find(entries, 'GET /books/{id}')?.handler).toEqual({ file: 'main.go', line: 12 });
    expect(find(entries, 'GET /books/{id}')?.extractionMethod).toBe('ast');
  });

  it('puts PathPrefix(...).Subrouter() routes under the prefix and applies Use to every route of its router', () => {
    // Arrange
    const source = [
      'package main',
      'import "github.com/gorilla/mux"',
      'func main() {',
      '\tr := mux.NewRouter()',
      '\tapi := r.PathPrefix("/api").Subrouter()',
      '\tapi.HandleFunc("/users", listUsers).Methods("GET")',
      '\tapi.Use(requireAuth)',
      '\tr.Use(logging)',
      '\tr.PathPrefix("/static/").Handler(files)',
      '}',
    ].join('\n');

    // Act
    const { entries } = evaluate({ 'main.go': source });

    // Assert
    expect(keys(entries)).toEqual(['ALL /static/*', 'GET /api/users']);
    // gorilla runs a router's middleware for every match, whenever Use was called.
    expect(find(entries, 'GET /api/users')?.middleware).toEqual(['logging', 'requireAuth']);
    expect(find(entries, 'ALL /static/*')?.middleware).toEqual(['logging']);
  });

  it('marks a route with a host or header matcher as constrained', () => {
    const source = [
      'package main',
      'import "github.com/gorilla/mux"',
      'func main() {',
      '\tr := mux.NewRouter()',
      '\tr.HandleFunc("/admin", admin).Host("admin.example.com").Methods("GET")',
      '}',
    ].join('\n');

    const { entries } = evaluate({ 'main.go': source });

    expect(find(entries, 'GET /admin')?.requestConstrained).toBe(true);
  });

  it('reports a Subrouter whose prefix is computed and keeps its routes, unresolved', () => {
    const source = [
      'package main',
      'import "github.com/gorilla/mux"',
      'func NewHandler(prefix string) *mux.Router {',
      '\tr := mux.NewRouter()',
      '\tsub := r.PathPrefix(prefix).Subrouter()',
      '\tsub.HandleFunc("/items", list).Methods("GET")',
      '\treturn r',
      '}',
    ].join('\n');

    const { entries, gaps } = evaluate({ 'main.go': source });

    expect(find(entries, 'GET /items')?.finalPathResolved).toBe(false);
    expect(gaps.map((gap) => gap.message)).toContainEqual(expect.stringContaining('Subrouter() is computed'));
  });

  it('registers through a router embedded in a struct, without claiming where the struct is served', () => {
    // Arrange: Portainer's pattern — each handler struct embeds *mux.Router.
    const handler = [
      'package auth',
      'import (',
      '\t"net/http"',
      '\t"github.com/gorilla/mux"',
      ')',
      'type Handler struct {',
      '\t*mux.Router',
      '\tbouncer Bouncer',
      '}',
      'func NewHandler(bouncer Bouncer) *Handler {',
      '\th := &Handler{Router: mux.NewRouter(), bouncer: bouncer}',
      '\th.Handle("/auth", bouncer.PublicAccess(httperror.LoggerHandler(h.authenticate))).Methods(http.MethodPost)',
      '\treturn h',
      '}',
    ].join('\n');
    // The handler method lives in a file that imports only net/http.
    const authenticate = [
      'package auth',
      'import "net/http"',
      'type payload struct{ Username string }',
      'func (h *Handler) authenticate(w http.ResponseWriter, r *http.Request) error {',
      '\tvar body payload',
      '\tjson.NewDecoder(r.Body).Decode(&body)',
      '\treturn nil',
      '}',
    ].join('\n');

    // Act
    const { entries, gaps } = evaluate({ 'auth/handler.go': handler, 'auth/authenticate.go': authenticate });

    // Assert
    const route = find(entries, 'POST /auth');
    expect(route?.middleware).toEqual(['bouncer.PublicAccess', 'httperror.LoggerHandler']);
    expect(route?.handler).toEqual({ file: 'auth/authenticate.go', line: 4 });
    expect(route?.finalPathResolved).toBe(false);
    expect(gaps.map((gap) => gap.message)).toContainEqual(expect.stringContaining('embedded in Handler'));
    // The `h.Handle` call is not reported as an unproven registration: the receiver was proven.
    expect(gaps.map((gap) => gap.message)).not.toContainEqual(expect.stringContaining('could not prove'));
  });

  it('keeps a constraint pattern in the path and reads the parameter name', () => {
    const source = [
      'package main',
      'import "github.com/gorilla/mux"',
      'func main() {',
      '\tr := mux.NewRouter()',
      '\tr.HandleFunc("/articles/{category}/{id:[0-9]+}", article).Methods("GET")',
      '}',
    ].join('\n');

    const { entries } = evaluate({ 'main.go': source });

    expect(find(entries, 'GET /articles/{category}/{id:[0-9]+}')?.params).toEqual(['category', 'id']);
  });
});

describe('julienschmidt/httprouter', () => {
  it('reads verb methods and the method-first Handle, Handler and HandlerFunc', () => {
    // Arrange
    const source = [
      'package main',
      'import (',
      '\t"net/http"',
      '\t"github.com/julienschmidt/httprouter"',
      ')',
      'func main() {',
      '\trouter := httprouter.New()',
      '\trouter.GET("/users/:id", showUser)',
      '\trouter.Handle("DELETE", "/users/:id", deleteUser)',
      '\trouter.Handler(http.MethodPost, "/upload", uploadHandler)',
      '\trouter.HandlerFunc("PATCH", "/users/:id", patchUser)',
      '\thttp.ListenAndServe(":8080", router)',
      '}',
    ].join('\n');

    // Act
    const { entries } = evaluate({ 'main.go': source });

    // Assert
    expect(analyseGoFile('main.go', source)?.frameworks).toContain('httprouter');
    expect(keys(entries)).toEqual(['DELETE /users/:id', 'GET /users/:id', 'PATCH /users/:id', 'POST /upload']);
  });
});

describe('Go framework imports', () => {
  it('does not read a framework subpackage constructor as a new router', () => {
    // `recover.New()` is Fiber middleware from fiber/v2/middleware/recover, not an app.
    const source = [
      'package main',
      'import (',
      '\t"github.com/gofiber/fiber/v2"',
      '\t"github.com/gofiber/fiber/v2/middleware/recover"',
      ')',
      'func main() {',
      '\tapp := fiber.New()',
      '\tapp.Use(recover.New())',
      '\tapp.Get("/ping", ping)',
      '}',
    ].join('\n');

    const { entries } = evaluate({ 'main.go': source });

    expect(find(entries, 'GET /ping')?.middleware).toEqual(['recover.New']);
  });

  it('audits a file that imports only a router subpackage', () => {
    // Gitea's routers/api/v1/api.go imports chi's middleware package and registers on its own wrapper type.
    const source = [
      'package v1',
      'import (',
      '\tchi_middleware "github.com/go-chi/chi/v5/middleware"',
      '\t"example.com/app/modules/web"',
      ')',
      'func Routes() *web.Router {',
      '\tm := web.NewRouter()',
      '\tm.Use(chi_middleware.RealIP)',
      '\tm.Get("/version", misc.Version)',
      '\treturn m',
      '}',
    ].join('\n');

    const { entries, gaps } = evaluate({ 'routers/api/v1/api.go': source });

    expect(entries).toEqual([]);
    expect(gaps.map((gap) => gap.message)).toContainEqual(expect.stringContaining('m.Get("/version", ...) looks like a route registration'));
  });
});

describe('Gin file servers and computed paths', () => {
  it('lists Static and StaticFile as GET and HEAD endpoints', () => {
    const source = [
      'package main',
      'import "github.com/gin-gonic/gin"',
      'func main() {',
      '\tr := gin.Default()',
      '\tr.Static("/assets/", "./public")',
      '\tr.StaticFile("/favicon.ico", "./favicon.ico")',
      '}',
    ].join('\n');

    const { entries } = evaluate({ 'main.go': source });

    expect(keys(entries)).toEqual(['GET /assets/*filepath', 'GET /favicon.ico', 'HEAD /assets/*filepath', 'HEAD /favicon.ico']);
  });

  it('computes path.Join of known strings exactly, as Go cleans it', () => {
    // Arrange: ListMonk builds its admin pages this way.
    const source = [
      'package main',
      'import (',
      '\t"path"',
      '\t"github.com/labstack/echo/v4"',
      ')',
      'const uriAdmin = "/admin"',
      'func main() {',
      '\te := echo.New()',
      '\te.GET(path.Join(uriAdmin, "/lists/"), lists)',
      '\te.GET(path.Join(uriAdmin, "a", "..", "users"), users)',
      '\te.GET(path.Join(base, "/x"), x)',
      '}',
    ].join('\n');

    // Act
    const { entries, gaps } = evaluate({ 'main.go': source });

    // Assert
    expect(keys(entries)).toEqual(['GET /admin/lists', 'GET /admin/users']);
    expect(gaps.map((gap) => gap.message)).toContainEqual(expect.stringContaining('path.Join(base, "/x")'));
    expect(gaps.map((gap) => gap.kind)).not.toContain('go-route-path-helper');
  });
});
