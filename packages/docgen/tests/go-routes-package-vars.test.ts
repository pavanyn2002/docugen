import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { analyseGoFile, evaluateGoRoutes } from '../src/extract/endpoints/go-http.js';
import type { EndpointEntry } from '../src/types/entries.js';

// The Go reader parses with tree-sitter; the grammar loads once, asynchronously.
beforeAll(async () => {
  await loadGrammar('go');
});

/**
 * Routers that reach their routes through a package variable, and calls that
 * only look like route registrations. Both shapes come from PhotoPrism, whose
 * REST API is a `var APIv1 *gin.RouterGroup` filled in start.go and handed to
 * `api.GetAlbums(APIv1)`, `api.Options(APIv1)` and ~150 more in routes.go.
 */
const go = (...lines: string[]): string => lines.join('\n');
const evaluate = (files: Record<string, string>) =>
  evaluateGoRoutes(
    Object.entries(files)
      .map(([file, source]) => analyseGoFile(file, source))
      .filter((analysis) => analysis !== undefined),
  );
const listed = (entries: readonly EndpointEntry[]): readonly string[] =>
  entries.map((entry) => `${entry.method} ${entry.path}${entry.finalPathResolved === false ? ' (unresolved)' : ''}`);

const ALBUMS = go(
  'package api',
  'import "github.com/gin-gonic/gin"',
  'func GetAlbums(router *gin.RouterGroup) {',
  '\trouter.GET("/albums", func(c *gin.Context) {})',
  '}',
);

describe('a router held in a package variable declared with only a type', () => {
  it('follows `var APIv1 *gin.RouterGroup` from its assignment to the functions it is passed to', () => {
    const result = evaluate({
      'api/albums.go': ALBUMS,
      'server/routes.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/api"',
        ')',
        'var APIv1 *gin.RouterGroup',
        'func registerRoutes(router *gin.Engine) {',
        '\tapi.GetAlbums(APIv1)',
        '}',
      ),
      'server/start.go': go(
        'package server',
        'import "github.com/gin-gonic/gin"',
        'func newRouter() *gin.Engine {',
        '\trouter := gin.New()',
        '\tAPIv1 = router.Group("/api/v1", apiMiddleware())',
        '\tregisterRoutes(router)',
        '\treturn router',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /api/v1/albums']);
    expect(result.entries[0]?.middleware).toEqual(['apiMiddleware']);
    expect(result.gaps.filter((gap) => gap.kind === 'go-route-group-unresolved')).toEqual([]);
  });

  it('reads the variable inside a `var ( ... )` block', () => {
    const result = evaluate({
      'api/albums.go': ALBUMS,
      'server/server.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/api"',
        ')',
        'var (',
        '\tAPIv1 *gin.RouterGroup',
        '\tverbose bool',
        ')',
        'func Start() {',
        '\trouter := gin.New()',
        '\tAPIv1 = router.Group("/api/v1")',
        '\tregister()',
        '}',
        'func register() {',
        '\tapi.GetAlbums(APIv1)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /api/v1/albums']);
  });

  it('says the variable was never traced when nothing assigns it', () => {
    const result = evaluate({
      'api/albums.go': ALBUMS,
      'server/routes.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/api"',
        ')',
        'var APIv1 *gin.RouterGroup',
        'func Register() {',
        '\tapi.GetAlbums(APIv1)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /albums (unresolved)']);
    expect(result.gaps.map((gap) => gap.message).join('\n')).toContain("package variable 'APIv1'");
  });

  it('does not let a local `:=` of the same name replace the package variable', () => {
    const result = evaluate({
      'api/albums.go': ALBUMS,
      'server/server.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/api"',
        ')',
        'var APIv1 *gin.RouterGroup',
        'func Start() {',
        '\trouter := gin.New()',
        '\tAPIv1 = router.Group("/api/v1")',
        '\tregister()',
        '}',
        'func scratch() {',
        '\tother := gin.New()',
        '\tAPIv1 := other.Group("/scratch")',
        '\tAPIv1.GET("/local", h)',
        '}',
        'func register() {',
        '\tapi.GetAlbums(APIv1)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /api/v1/albums', 'GET /scratch/local']);
  });
});

describe('a function of another package named like an HTTP verb', () => {
  it('follows `api.Options(APIv1)` instead of reading it as a route', () => {
    const result = evaluate({
      'api/options.go': go(
        'package api',
        'import "github.com/gin-gonic/gin"',
        'func Options(router *gin.RouterGroup) {',
        '\trouter.OPTIONS("/*any", func(c *gin.Context) {})',
        '}',
      ),
      'server/server.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/api"',
        ')',
        'func Start() {',
        '\trouter := gin.New()',
        '\tv1 := router.Group("/api/v1")',
        '\tapi.Options(v1)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['OPTIONS /api/v1/*any']);
  });
});

describe('Go route gaps', () => {
  it('reports a computed path once when its function is evaluated for two routers', () => {
    const result = evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'func main() {',
        '\tr := gin.New()',
        '\tregister(r.Group("/a"))',
        '\tregister(r.Group("/b"))',
        '}',
        'func register(g *gin.RouterGroup) {',
        '\tg.GET(prefix+"/x", h)',
        '}',
      ),
    });

    expect(result.gaps.filter((gap) => gap.kind === 'go-route-path-unresolved')).toHaveLength(1);
  });
});
