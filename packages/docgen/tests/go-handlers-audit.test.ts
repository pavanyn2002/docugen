import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { analyseGoSupportFile, evaluateGoRoutes } from '../src/extract/endpoints/go-http.js';
import type { EndpointEntry } from '../src/types/entries.js';
import type { Gap } from '../src/types/core.js';

// The Go reader parses with tree-sitter; the grammar loads once, asynchronously.
beforeAll(async () => {
  await loadGrammar('go');
});

function evaluate(files: Record<string, string>): { entries: readonly EndpointEntry[]; gaps: readonly Gap[] } {
  const analyses = Object.entries(files)
    .map(([file, source]) => analyseGoSupportFile(file, source))
    .filter((analysis) => analysis !== undefined);
  return evaluateGoRoutes(analyses);
}

const keys = (entries: readonly EndpointEntry[]): string[] => entries.map((entry) => `${entry.method} ${entry.path}`);
const find = (entries: readonly EndpointEntry[], key: string): EndpointEntry | undefined =>
  entries.find((entry) => `${entry.method} ${entry.path}` === key);
const messages = (gaps: readonly Gap[]): string[] => gaps.map((gap) => gap.message);

const ginMain = (body: readonly string[], extra: readonly string[] = []): string =>
  ['package main', 'import (', '\t"net/http"', '\t"github.com/gin-gonic/gin"', ')', 'func main() {', '\tr := gin.New()', ...body, '}', ...extra].join('\n');

describe('Go WebSocket endpoints', () => {
  it('lists a gorilla/websocket upgrade in the handler as one WS endpoint', () => {
    // Arrange
    const source = [
      'package main',
      'import (',
      '\t"net/http"',
      '\t"github.com/gorilla/websocket"',
      ')',
      'var upgrader = websocket.Upgrader{}',
      'func main() {',
      '\tmux := http.NewServeMux()',
      '\tmux.HandleFunc("GET /ws", serveWS)',
      '\tmux.HandleFunc("GET /plain", plain)',
      '}',
      'func serveWS(w http.ResponseWriter, r *http.Request) {',
      '\tconn, _ := upgrader.Upgrade(w, r, nil)',
      '\tdefer conn.Close()',
      '}',
      'func plain(w http.ResponseWriter, r *http.Request) {}',
    ].join('\n');

    // Act
    const { entries } = evaluate({ 'main.go': source });

    // Assert
    expect(keys(entries)).toEqual(['GET /plain', 'WS /ws']);
    expect(find(entries, 'WS /ws')?.protocol).toBe('websocket');
  });

  it('recognises nhooyr websocket.Accept and Fiber websocket.New', () => {
    const nhooyr = [
      'package main',
      'import (',
      '\t"net/http"',
      '\t"github.com/go-chi/chi/v5"',
      '\t"nhooyr.io/websocket"',
      ')',
      'func main() {',
      '\tr := chi.NewRouter()',
      '\tr.Get("/live", func(w http.ResponseWriter, req *http.Request) {',
      '\t\tc, _ := websocket.Accept(w, req, nil)',
      '\t\t_ = c',
      '\t})',
      '}',
    ].join('\n');
    const fiberApp = [
      'package app',
      'import (',
      '\t"github.com/gofiber/fiber/v2"',
      '\t"github.com/gofiber/websocket/v2"',
      ')',
      'func Start() {',
      '\tapp := fiber.New()',
      '\tapp.Get("/chat", websocket.New(chat))',
      '}',
      'func chat(c *websocket.Conn) {}',
    ].join('\n');

    expect(keys(evaluate({ 'main.go': nhooyr }).entries)).toEqual(['WS /live']);
    expect(keys(evaluate({ 'app/app.go': fiberApp }).entries)).toEqual(['WS /chat']);
  });

  it('does not call a route WebSocket when the upgrade is only in a function the handler calls', () => {
    const source = [
      'package main',
      'import (',
      '\t"net/http"',
      '\t"github.com/gorilla/websocket"',
      ')',
      'var upgrader = websocket.Upgrader{}',
      'func main() {',
      '\thttp.HandleFunc("/ws", serve)',
      '}',
      'func serve(w http.ResponseWriter, r *http.Request) { upgrade(w, r) }',
      'func upgrade(w http.ResponseWriter, r *http.Request) { upgrader.Upgrade(w, r, nil) }',
    ].join('\n');

    expect(keys(evaluate({ 'main.go': source }).entries)).toEqual(['ALL /ws']);
  });
});

describe('Go request and response shapes', () => {
  it('names the bound request type and the 2xx response type when there is exactly one', () => {
    // Arrange
    const source = ginMain(
      ['\tr.POST("/users", createUser)', '\tr.GET("/users/:id", getUser)'],
      [
        'type CreateUserRequest struct{ Name string }',
        'type UserResponse struct{ ID string }',
        'func createUser(c *gin.Context) {',
        '\tvar req CreateUserRequest',
        '\tif err := c.ShouldBindJSON(&req); err != nil {',
        '\t\tc.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})',
        '\t\treturn',
        '\t}',
        '\tresp := UserResponse{ID: "1"}',
        '\tc.JSON(http.StatusCreated, resp)',
        '}',
        'func getUser(c *gin.Context) {',
        '\tif c.Param("id") == "" {',
        '\t\tc.JSON(http.StatusOK, UserResponse{})',
        '\t\treturn',
        '\t}',
        '\tc.JSON(200, gin.H{"id": c.Param("id")})',
        '}',
      ],
    );

    // Act
    const { entries } = evaluate({ 'main.go': source });

    // Assert
    expect(find(entries, 'POST /users')?.requestShape?.name).toBe('CreateUserRequest');
    expect(find(entries, 'POST /users')?.responseShape?.name).toBe('UserResponse');
    // Two different success bodies: ambiguous, so no name.
    expect(find(entries, 'GET /users/:id')?.responseShape).toBeUndefined();
  });

  it('does not read json.Unmarshal of an unknown byte slice as the request body', () => {
    const source = ginMain(
      ['\tr.GET("/dashboard", dashboard)'],
      ['type counts struct{ N int }', 'func dashboard(c *gin.Context) {', '\tvar cnt counts', '\tjson.Unmarshal(load(), &cnt)', '}'],
    );

    expect(find(evaluate({ 'main.go': source }).entries, 'GET /dashboard')?.requestShape).toBeUndefined();
  });
});

describe('Go handler wrappers and middleware order', () => {
  it('lists single-argument handler wrappers as middleware, outermost first, and skips http.HandlerFunc', () => {
    const source = [
      'package main',
      'import (',
      '\t"net/http"',
      '\t"github.com/go-chi/chi/v5"',
      ')',
      'func main() {',
      '\tr := chi.NewRouter()',
      '\tr.Method("GET", "/admin", requireAdmin(audit(http.HandlerFunc(admin))))',
      '}',
      'func admin(w http.ResponseWriter, r *http.Request) {}',
    ].join('\n');

    expect(find(evaluate({ 'main.go': source }).entries, 'GET /admin')?.middleware).toEqual(['requireAdmin', 'audit']);
  });

  it('applies Echo root Use and Pre to every route, and a group Use only to later routes', () => {
    // Arrange
    const source = [
      'package main',
      'import (',
      '\t"github.com/labstack/echo/v4"',
      '\t"github.com/labstack/echo/v4/middleware"',
      ')',
      'func main() {',
      '\te := echo.New()',
      '\te.GET("/early", early)',
      '\te.Pre(middleware.RemoveTrailingSlash())',
      '\te.Use(middleware.Logger())',
      '\tg := e.Group("/api")',
      '\tg.GET("/open", open)',
      '\tg.Use(auth)',
      '\tg.GET("/closed", closed)',
      '}',
    ].join('\n');

    // Act
    const { entries } = evaluate({ 'main.go': source });

    // Assert
    expect(find(entries, 'GET /early')?.middleware).toEqual(['middleware.RemoveTrailingSlash', 'middleware.Logger']);
    expect(find(entries, 'GET /api/open')?.middleware).toEqual(['middleware.RemoveTrailingSlash', 'middleware.Logger']);
    expect(find(entries, 'GET /api/closed')?.middleware).toEqual(['middleware.RemoveTrailingSlash', 'middleware.Logger', 'auth']);
  });
});

describe('Go routers followed through the call graph', () => {
  it('follows a router into another package, a method on a typed receiver, and a chi Route function reference', () => {
    // Arrange
    const main = [
      'package main',
      'import (',
      '\t"github.com/go-chi/chi/v5"',
      '\t"example.com/app/users"',
      ')',
      'func main() {',
      '\tr := chi.NewRouter()',
      '\th := users.NewHandler()',
      '\th.Mount(r)',
      '\tr.Route("/orders", users.OrderRoutes)',
      '}',
    ].join('\n');
    const usersPkg = [
      'package users',
      'import (',
      '\t"net/http"',
      '\t"github.com/go-chi/chi/v5"',
      ')',
      'type Handler struct{}',
      'func NewHandler() *Handler { return &Handler{} }',
      'func (h *Handler) Mount(r chi.Router) {',
      '\tprefix := "/users"',
      '\tr.Get(prefix+"/{id}", h.show)',
      '}',
      'func (h *Handler) show(w http.ResponseWriter, r *http.Request) {}',
      'func OrderRoutes(r chi.Router) {',
      '\tr.Post("/", create)',
      '}',
      'func create(w http.ResponseWriter, r *http.Request) {}',
    ].join('\n');

    // Act
    const { entries, gaps } = evaluate({ 'main.go': main, 'users/users.go': usersPkg });

    // Assert
    expect(keys(entries)).toEqual(['GET /users/{id}', 'POST /orders']);
    expect(find(entries, 'GET /users/{id}')?.handler).toEqual({ file: 'users/users.go', line: 12 });
    expect(entries.every((entry) => entry.finalPathResolved !== false)).toBe(true);
    expect(gaps).toEqual([]);
  });

  it('does not read a local assigned twice as a constant prefix', () => {
    const source = ginMain(['\tprefix := "/a"', '\tif cond() {', '\t\tprefix = "/b"', '\t}', '\tr.GET(prefix+"/x", h)']);

    const { entries, gaps } = evaluate({ 'main.go': source });

    expect(entries).toEqual([]);
    expect(messages(gaps)).toContainEqual(expect.stringContaining('is computed'));
  });

  it('mounts a Fiber v3 sub-app given to Use with a prefix', () => {
    const source = [
      'package main',
      'import "github.com/gofiber/fiber/v3"',
      'func main() {',
      '\tapp := fiber.New()',
      '\tapi := fiber.New()',
      '\tapi.Get("/items", items)',
      '\tapp.Use("/api", api)',
      '}',
    ].join('\n');

    expect(keys(evaluate({ 'main.go': source }).entries)).toEqual(['GET /api/items']);
  });
});

describe('Go completeness audit', () => {
  it('reports registration-shaped calls on receivers it cannot prove are routers', () => {
    // Arrange: a wrapper type of the repository, as Gitea's web.Router.
    const source = [
      'package routes',
      'import (',
      '\t"net/http"',
      '\t"github.com/go-chi/chi/v5"',
      '\t"example.com/app/web"',
      ')',
      'func Register(m *web.Router) {',
      '\tm.Group("/repos", func() {',
      '\t\tm.Get("/{id}", show)',
      '\t})',
      '\tm.Handle("/raw", raw)',
      '\treq, _ := http.NewRequest("GET", "/x", nil)',
      '\treq.Header.Get("/not-a-route")',
      '\t_ = chi.NewRouter',
      '}',
    ].join('\n');

    // Act
    const { entries, gaps } = evaluate({ 'routes/routes.go': source });

    // Assert
    expect(entries).toEqual([]);
    const audit = messages(gaps).filter((message) => message.includes('could not prove'));
    expect(audit).toEqual([
      expect.stringContaining('m.Group("/repos", ...)'),
      expect.stringContaining('m.Get("/{id}", ...)'),
      expect.stringContaining('m.Handle("/raw", ...)'),
    ]);
  });

  it('does not audit a handler-only file that imports just net/http', () => {
    const source = ['package util', 'import "net/http"', 'func Fetch(c *Client) {', '\tc.Get("/remote", nil)', '}'].join('\n');

    expect(evaluate({ 'util/fetch.go': source }).gaps).toEqual([]);
  });
});

describe('Go syntax errors', () => {
  it('reports a file that does not parse completely and still reads what it can', () => {
    const source = ginMain(['\tr.GET("/ok", ok)'], ['func broken( {', '\treturn']);

    const { entries, gaps } = evaluate({ 'main.go': source });

    expect(keys(entries)).toContain('GET /ok');
    expect(gaps.map((gap) => gap.kind)).toContain('source-syntax-error');
  });
});
