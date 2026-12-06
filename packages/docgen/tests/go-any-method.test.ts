import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { analyseGoFile, evaluateGoRoutes } from '../src/extract/endpoints/go-http.js';

// The Go reader parses with tree-sitter; the grammar loads once, asynchronously.
beforeAll(async () => {
  await loadGrammar('go');
});

function routes(source: string): { routes: string[]; gaps: string[] } {
  const analysis = analyseGoFile('routes.go', source);
  const result = evaluateGoRoutes(analysis === undefined ? [] : [analysis]);
  return {
    routes: result.entries.map((entry) => `${entry.method} ${entry.path}`).sort(),
    gaps: result.gaps.map((gap) => gap.kind),
  };
}

describe('Go routes that answer every HTTP method', () => {
  // PhotoPrism (internal/server/routes_*.go) registers its health checks,
  // robots.txt and .well-known documents with gin's `router.Any`; they were
  // reported as gaps and vanished from the docs.
  it('documents gin Any() as one ALL endpoint', () => {
    const result = routes(
      [
        'package server',
        'import "github.com/gin-gonic/gin"',
        'func registerRoutes(router *gin.Engine) {',
        '\trouter.Any("/livez", livez)',
        '\trouter.Any("/.well-known/oauth-authorization-server", wellKnown)',
        '\tapi := router.Group("/api/v1")',
        '\tapi.Any("/echo", echo)',
        '\tapi.GET("/photos", photos)',
        '}',
      ].join('\n'),
    );
    expect(result.routes).toEqual([
      'ALL /.well-known/oauth-authorization-server',
      'ALL /api/v1/echo',
      'ALL /livez',
      'GET /api/v1/photos',
    ]);
    expect(result.gaps).not.toContain('go-route-any-method');
  });

  it('documents echo Any() and a chi HandleFunc without a method as ALL', () => {
    const echo = routes(
      'package main\nimport "github.com/labstack/echo/v4"\nfunc main() {\n\te := echo.New()\n\te.Any("/health", health)\n}\n',
    );
    expect(echo.routes).toEqual(['ALL /health']);
    const chi = routes(
      'package main\nimport "github.com/go-chi/chi/v5"\nfunc main() {\n\tr := chi.NewRouter()\n\tr.HandleFunc("/ping", ping)\n\tr.Get("/items", items)\n}\n',
    );
    expect(chi.routes).toEqual(['ALL /ping', 'GET /items']);
    expect([...echo.gaps, ...chi.gaps]).not.toContain('go-route-any-method');
  });
});
