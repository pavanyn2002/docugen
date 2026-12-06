import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { analyseGoSupportFile, evaluateGoRoutes, extractGoEndpoints } from '../src/extract/endpoints/go-http.js';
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

/** Write the files into a fresh directory, run the full Go extractor on it, remove the directory. */
async function extract(files: Record<string, string>): Promise<{ entries: readonly EndpointEntry[]; gaps: readonly Gap[] }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-go-wrappers-'));
  try {
    for (const [file, source] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), source);
    }
    return await extractGoEndpoints({ root, exclude: [] });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const keys = (entries: readonly EndpointEntry[]): string[] => entries.map((entry) => `${entry.method} ${entry.path}`);
const find = (entries: readonly EndpointEntry[], key: string): EndpointEntry | undefined => entries.find((entry) => `${entry.method} ${entry.path}` === key);
const lines = (...items: string[]): string => items.join('\n');

/** A wrapper shaped like Gitea's `web.Router`: a prefix stack, middleware lists, `Methods`, `Mount`, `Any`, `Combo`. */
const STACK_ROUTER = lines(
  'package web',
  'import (',
  '\t"net/http"',
  '\t"strings"',
  '\t"github.com/go-chi/chi/v5"',
  ')',
  'type Router struct {',
  '\tchiRouter      *chi.Mux',
  '\tafterRouting   []any',
  '\tcurGroupPrefix string',
  '\tcurMiddlewares []any',
  '}',
  'func NewRouter() *Router {',
  '\tr := chi.NewRouter()',
  '\treturn &Router{chiRouter: r}',
  '}',
  'func (r *Router) BeforeRouting(middlewares ...any) {',
  '\tfor _, m := range middlewares {',
  '\t\tr.chiRouter.Use(toHandler(m))',
  '\t}',
  '}',
  'func (r *Router) AfterRouting(middlewares ...any) {',
  '\tr.afterRouting = append(r.afterRouting, middlewares...)',
  '}',
  'func (r *Router) Group(pattern string, fn func(), middlewares ...any) {',
  '\tpreviousGroupPrefix := r.curGroupPrefix',
  '\tpreviousMiddlewares := r.curMiddlewares',
  '\tr.curGroupPrefix += pattern',
  '\tr.curMiddlewares = append(r.curMiddlewares, middlewares...)',
  '\tfn()',
  '\tr.curGroupPrefix = previousGroupPrefix',
  '\tr.curMiddlewares = previousMiddlewares',
  '}',
  'func (r *Router) getPattern(pattern string) string {',
  '\tnewPattern := r.curGroupPrefix + pattern',
  '\tif !strings.HasPrefix(newPattern, "/") {',
  '\t\tnewPattern = "/" + newPattern',
  '\t}',
  '\tif newPattern == "/" {',
  '\t\treturn newPattern',
  '\t}',
  '\treturn strings.TrimSuffix(newPattern, "/")',
  '}',
  'func wrap(use, cur, h []any) ([]func(http.Handler) http.Handler, http.HandlerFunc) { return nil, nil }',
  'func (r *Router) Methods(methods, pattern string, h ...any) {',
  '\tmiddlewares, handlerFunc := wrap(r.afterRouting, r.curMiddlewares, h)',
  '\tfullPattern := r.getPattern(pattern)',
  '\tif strings.Contains(methods, ",") {',
  '\t\tmethods := strings.SplitSeq(methods, ",")',
  '\t\tfor method := range methods {',
  '\t\t\tr.chiRouter.With(middlewares...).Method(strings.TrimSpace(method), fullPattern, handlerFunc)',
  '\t\t}',
  '\t} else {',
  '\t\tr.chiRouter.With(middlewares...).Method(methods, fullPattern, handlerFunc)',
  '\t}',
  '}',
  'func (r *Router) Mount(pattern string, subRouter *Router) {',
  '\tmw, _ := wrap(r.afterRouting, r.curMiddlewares, nil)',
  '\tr.chiRouter.With(mw...).Mount(r.getPattern(pattern), subRouter.chiRouter)',
  '}',
  'func (r *Router) Any(pattern string, h ...any) {',
  '\tmiddlewares, handlerFunc := wrap(r.afterRouting, r.curMiddlewares, h)',
  '\tr.chiRouter.With(middlewares...).HandleFunc(r.getPattern(pattern), handlerFunc)',
  '}',
  'func (r *Router) Get(pattern string, h ...any) { r.Methods("GET", pattern, h...) }',
  'func (r *Router) Post(pattern string, h ...any) { r.Methods("POST", pattern, h...) }',
  'func (r *Router) Delete(pattern string, h ...any) { r.Methods("DELETE", pattern, h...) }',
  'func (r *Router) Combo(pattern string, h ...any) *Combo { return &Combo{r, pattern, h} }',
);

/** The combo type lives in a file that imports nothing, as Gitea's router_combo.go. */
const COMBO = lines(
  'package web',
  'type Combo struct {',
  '\tr       *Router',
  '\tpattern string',
  '\th       []any',
  '}',
  'func (c *Combo) Get(h ...any) *Combo {',
  '\tc.r.Get(c.pattern, append(c.h, h...)...)',
  '\treturn c',
  '}',
  'func (c *Combo) Post(h ...any) *Combo {',
  '\tc.r.Post(c.pattern, append(c.h, h...)...)',
  '\treturn c',
  '}',
);

/** Routes in another package, in a file that imports only the wrapper's package. */
const API_ROUTES = lines(
  'package api',
  'import "example.com/app/modules/web"',
  'func reqToken() func() { return nil }',
  'func reqAdmin() func() { return nil }',
  'func apiContext() func() { return nil }',
  'func Routes() *web.Router {',
  '\tm := web.NewRouter()',
  '\tm.AfterRouting(apiContext())',
  '\tm.Get("/version", Version)',
  '\tm.Group("/repos/{owner}/{repo}", func() {',
  '\t\tm.Get("", GetRepo)',
  '\t\tm.Get(".diff", Diff)',
  '\t\tm.Group("/issues", func() {',
  '\t\t\tm.Post("", reqToken(), CreateIssue)',
  '\t\t\tm.Combo("/{index}").Get(GetIssue).Post(reqToken(), EditIssue)',
  '\t\t}, reqAdmin())',
  '\t\tm.Methods("GET, HEAD", "/archive/*", Archive)',
  '\t}, reqToken())',
  '\taddExtra(m)',
  '\treturn m',
  '}',
  'func addExtra(m *web.Router) { m.Any("/extra/*", Extra) }',
  'func Version()     {}',
  'func GetRepo()     {}',
  'func Diff()        {}',
  'func CreateIssue() {}',
  'func GetIssue()    {}',
  'func EditIssue()   {}',
  'func Archive()     {}',
  'func Extra()       {}',
);

const MAIN = lines(
  'package main',
  'import (',
  '\t"net/http"',
  '\t"example.com/app/modules/web"',
  '\t"example.com/app/routers/api"',
  ')',
  'func main() {',
  '\tr := web.NewRouter()',
  '\tr.Mount("/api/v1", api.Routes())',
  '\thttp.ListenAndServe(":3000", r)',
  '}',
);

describe('Go router wrapper types', () => {
  it('reads routes registered through a proven prefix-stack wrapper defined in another package', async () => {
    // Arrange
    const files = {
      'go.mod': 'module example.com/app\n',
      'modules/web/router.go': STACK_ROUTER,
      'modules/web/combo.go': COMBO,
      'routers/api/api.go': API_ROUTES,
      'cmd/main.go': MAIN,
    };

    // Act
    const { entries, gaps } = await extract(files);

    // Assert
    expect(keys(entries)).toEqual([
      'ALL /api/v1/extra/*',
      'GET /api/v1/repos/{owner}/{repo}',
      'GET /api/v1/repos/{owner}/{repo}.diff',
      'GET /api/v1/repos/{owner}/{repo}/archive/*',
      'GET /api/v1/repos/{owner}/{repo}/issues/{index}',
      'GET /api/v1/version',
      'HEAD /api/v1/repos/{owner}/{repo}/archive/*',
      'POST /api/v1/repos/{owner}/{repo}/issues',
      'POST /api/v1/repos/{owner}/{repo}/issues/{index}',
    ]);
    expect(entries.every((entry) => entry.finalPathResolved !== false)).toBe(true);
    expect(gaps).toEqual([]);
  });

  it('turns group, use and inline middleware into guards in registration order', async () => {
    const { entries } = await extract({
      'modules/web/router.go': STACK_ROUTER,
      'modules/web/combo.go': COMBO,
      'routers/api/api.go': API_ROUTES,
      'cmd/main.go': MAIN,
    });

    expect(find(entries, 'GET /api/v1/version')?.middleware).toEqual(['apiContext']);
    expect(find(entries, 'GET /api/v1/repos/{owner}/{repo}')?.middleware).toEqual(['apiContext', 'reqToken']);
    expect(find(entries, 'POST /api/v1/repos/{owner}/{repo}/issues')?.middleware).toEqual(['apiContext', 'reqToken', 'reqAdmin', 'reqToken']);
    expect(find(entries, 'GET /api/v1/repos/{owner}/{repo}/issues/{index}')?.middleware).toEqual(['apiContext', 'reqToken', 'reqAdmin']);
    expect(find(entries, 'POST /api/v1/repos/{owner}/{repo}/issues/{index}')?.middleware).toEqual(['apiContext', 'reqToken', 'reqAdmin', 'reqToken']);
    expect(find(entries, 'ALL /api/v1/extra/*')?.middleware).toEqual(['apiContext']);
    expect(find(entries, 'POST /api/v1/repos/{owner}/{repo}/issues')?.handler?.file).toBe('routers/api/api.go');
  });

  it('keeps a gap and documents nothing for a wrapper method that does not pass its path through', () => {
    const source = lines(
      'package web',
      'import "github.com/go-chi/chi/v5"',
      'type Router struct{ mux *chi.Mux }',
      'func New() *Router { return &Router{mux: chi.NewRouter()} }',
      'func (r *Router) Get(pattern string, h any)  { r.mux.Get("/fixed"+pattern, h) }',
      'func (r *Router) Post(pattern string, h any) { r.mux.Post(pattern, h) }',
      'func Routes() {',
      '\tr := New()',
      '\tr.Get("/a", handler)',
      '\tr.Post("/b", handler)',
      '}',
      'func handler() {}',
    );

    const { entries, gaps } = evaluate({ 'web/router.go': source });

    expect(keys(entries)).toEqual(['POST /b']);
    expect(gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([['go-route-group-unresolved', 9]]);
    expect(gaps[0]?.message).toContain('the path it passes to Get is not its path parameter');
  });

  it('does not prove a group that never restores its prefix, and marks what it registers unresolved', () => {
    const source = lines(
      'package web',
      'import "github.com/go-chi/chi/v5"',
      'type Router struct {',
      '\tmux    *chi.Mux',
      '\tprefix string',
      '}',
      'func New() *Router { return &Router{mux: chi.NewRouter()} }',
      'func (r *Router) Group(pattern string, fn func()) {',
      '\tr.prefix += pattern',
      '\tfn()',
      '}',
      'func (r *Router) Get(pattern string, h any) { r.mux.Get(pattern, h) }',
      'func Routes() {',
      '\tr := New()',
      '\tr.Group("/admin", func() {',
      '\t\tr.Get("/users", handler)',
      '\t})',
      '}',
      'func handler() {}',
    );

    const { entries, gaps } = evaluate({ 'web/router.go': source });

    expect(keys(entries)).toEqual(['GET /users']);
    expect(entries[0]?.finalPathResolved).toBe(false);
    expect(gaps.map((gap) => gap.kind)).toEqual(['go-route-group-unresolved']);
  });

  it('runs a group body kept in a local where the group calls it, under the group prefix', () => {
    const source = lines(
      STACK_ROUTER,
      'func toHandler(m any) func(http.Handler) http.Handler { return nil }',
      'func Routes() *Router {',
      '\tm := NewRouter()',
      '\tadminRoutes := func() {',
      '\t\tm.Get("/runners", handler)',
      '\t}',
      '\tm.Group("/{username}/-/actions", adminRoutes)',
      '\tm.Group("/org/{org}/actions", adminRoutes)',
      '\treturn m',
      '}',
      'func handler() {}',
    );

    const { entries, gaps } = evaluate({ 'web/router.go': source });

    expect(keys(entries)).toEqual(['GET /org/{org}/actions/runners', 'GET /{username}/-/actions/runners']);
    expect(gaps).toEqual([]);
  });

  it('reads a child-group wrapper over Gin with its middleware', () => {
    const source = lines(
      'package api',
      'import "github.com/gin-gonic/gin"',
      'type API struct{ g gin.IRouter }',
      'func New() *API { return &API{g: gin.New()} }',
      'func (a *API) Group(p string, mw ...gin.HandlerFunc) *API { return &API{g: a.g.Group(p, mw...)} }',
      'func (a *API) GET(p string, h gin.HandlerFunc) { a.g.GET(p, h) }',
      'func Routes() {',
      '\tv1 := New().Group("/v1", auth)',
      '\tv1.GET("/users", list)',
      '\tv1.Group("/admin").GET("/stats", stats)',
      '}',
      'func auth(c *gin.Context)  {}',
      'func list(c *gin.Context)  {}',
      'func stats(c *gin.Context) {}',
    );

    const { entries, gaps } = evaluate({ 'api/api.go': source });

    expect(keys(entries)).toEqual(['GET /v1/admin/stats', 'GET /v1/users']);
    expect(find(entries, 'GET /v1/users')?.middleware).toEqual(['auth']);
    expect(find(entries, 'GET /v1/admin/stats')?.middleware).toEqual(['auth']);
    expect(gaps).toEqual([]);
  });

  it('reports group middleware it cannot prove reaches the routes', () => {
    const source = lines(
      'package web',
      'import "github.com/go-chi/chi/v5"',
      'type Router struct {',
      '\tmux    *chi.Mux',
      '\tprefix string',
      '}',
      'func New() *Router { return &Router{mux: chi.NewRouter()} }',
      'func (r *Router) Group(pattern string, fn func(), mw ...any) {',
      '\tsaved := r.prefix',
      '\tr.prefix += pattern',
      '\tfn()',
      '\tr.prefix = saved',
      '}',
      'func (r *Router) Get(pattern string, h any) { r.mux.Get(r.prefix+pattern, h) }',
      'func Routes() {',
      '\tr := New()',
      '\tr.Group("/admin", func() {',
      '\t\tr.Get("/users", handler)',
      '\t}, requireAdmin)',
      '}',
      'func handler() {}',
      'func requireAdmin() {}',
    );

    const { entries, gaps } = evaluate({ 'web/router.go': source });

    expect(keys(entries)).toEqual(['GET /admin/users']);
    expect(find(entries, 'GET /admin/users')?.middleware).toEqual([]);
    expect(gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([['go-route-middleware-unproven', 17]]);
  });

  it('does not prove a prefix field that another method also assigns', () => {
    const source = lines(
      'package web',
      'import "github.com/go-chi/chi/v5"',
      'type Router struct {',
      '\tmux    *chi.Mux',
      '\tprefix string',
      '}',
      'func New() *Router { return &Router{mux: chi.NewRouter()} }',
      'func (r *Router) Group(pattern string, fn func()) {',
      '\tsaved := r.prefix',
      '\tr.prefix += pattern',
      '\tfn()',
      '\tr.prefix = saved',
      '}',
      'func (r *Router) SetPrefix(p string) { r.prefix = p }',
      'func (r *Router) Get(pattern string, h any) { r.mux.Get(r.prefix+pattern, h) }',
      'func Routes() {',
      '\tr := New()',
      '\tr.Get("/users", handler)',
      '}',
      'func handler() {}',
    );

    const { entries, gaps } = evaluate({ 'web/router.go': source });

    // Nothing about the type is proven, so it is read as before: the wrapper's own `Get` reports its
    // computed path and the call site is a completeness-audit gap.
    expect(entries).toEqual([]);
    expect(gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([
      ['go-route-path-unresolved', 15],
      ['go-route-group-unresolved', 18],
    ]);
  });

  it('leaves repositories without wrapper types unchanged', () => {
    const source = lines(
      'package main',
      'import "github.com/go-chi/chi/v5"',
      'type Server struct{ router *chi.Mux }',
      'func main() {',
      '\tr := chi.NewRouter()',
      '\tr.Get("/health", health)',
      '}',
      'func health() {}',
    );

    const { entries, gaps } = evaluate({ 'main.go': source });

    expect(keys(entries)).toEqual(['GET /health']);
    expect(gaps).toEqual([]);
  });
});
