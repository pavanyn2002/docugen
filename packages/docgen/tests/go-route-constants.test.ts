import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import { analyseGoFile, evaluateGoRoutes } from '../src/extract/endpoints/go-http.js';
import { GoConstantTable, readGoConstants } from '../src/extract/endpoints/go-constants.js';
import type { EndpointEntry } from '../src/types/entries.js';

// The Go reader parses with tree-sitter; the grammar loads once, asynchronously.
beforeAll(async () => {
  await loadGrammar('go');
});

/**
 * Route paths named by constants and wrapped in path helpers, and Gin's
 * `Match`. PhotoPrism writes `router.Group(conf.BaseUri(config.ApiUri))` with
 * `const ApiUri = "/api/v1"` in a package that imports no router, and
 * `router.Match(MethodsGetHead, "/"+fs.SwJsFile, h)` for its service worker.
 */
const go = (...lines: string[]): string => lines.join('\n');
/** Every file contributes constants; only router-importing files are analysed, as on disk. */
const evaluate = (files: Record<string, string>) =>
  evaluateGoRoutes(
    Object.entries(files)
      .map(([file, source]) => analyseGoFile(file, source))
      .filter((analysis) => analysis !== undefined),
    Object.entries(files).map(([file, source]) => readGoConstants(file, source)),
  );
const listed = (entries: readonly EndpointEntry[]): readonly string[] =>
  entries.map((entry) => `${entry.method} ${entry.path}${entry.finalPathResolved === false ? ' (unresolved)' : ''}`);

const CONFIG = go(
  'package config',
  'const ApiUri = "/api/v1"',
  '// DownloadUri builds on ApiUri.',
  'const DownloadUri = ApiUri + "/dl"',
  'const (',
  '\tStaticUri = "/static"',
  '\tTimeout int = 5',
  ')',
  'type Config struct{}',
  'func (c *Config) BaseUri(res string) string { return res }',
);

describe('Go string constants in route paths', () => {
  it('resolves a constant from a package that imports no router, through a one-argument helper', () => {
    const result = evaluate({
      'internal/config/config.go': CONFIG,
      'internal/server/start.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/internal/config"',
        ')',
        'func Start(conf *config.Config) {',
        '\trouter := gin.New()',
        '\tv1 := router.Group(conf.BaseUri(config.ApiUri))',
        '\tv1.GET("/albums", h)',
        '\trouter.GET(config.DownloadUri+"/:hash", h)',
        '\trouter.GET(conf.BaseUri(config.StaticUri + "/app.js"), h)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /api/v1/albums', 'GET /api/v1/dl/:hash', 'GET /static/app.js']);
    // The helper is read as returning its argument, and the gap says so.
    const helperGaps = result.gaps.filter((gap) => gap.kind === 'go-route-path-helper');
    expect(helperGaps.map((gap) => gap.source?.line)).toEqual([8, 11]);
    expect(helperGaps[0]?.message).toContain('conf.BaseUri(...)');
    expect(helperGaps[0]?.message).toContain('"/api/v1"');
    expect(result.gaps.filter((gap) => gap.kind === 'go-route-path-unresolved')).toEqual([]);
  });

  it('resolves a same-package constant and a const block entry', () => {
    const result = evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'const (',
        '\tprefix = "/v2"',
        '\tusers  = prefix + "/users"',
        ')',
        'func main() {',
        '\tr := gin.New()',
        '\tr.GET(users, h)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /v2/users']);
    expect(result.gaps).toEqual([]);
  });

  it('still reports a path built from a variable or a helper with several arguments', () => {
    const result = evaluate({
      'main.go': go(
        'package main',
        'import (',
        '\t"fmt"',
        '\t"github.com/gin-gonic/gin"',
        ')',
        'var base = "/v1"',
        'func main() {',
        '\tr := gin.New()',
        '\tr.GET(base+"/a", h)',
        '\tr.GET(fmt.Sprintf("/b/%d", 1), h)',
        '}',
      ),
    });

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['go-route-path-unresolved', 'go-route-path-unresolved']);
  });

  it('treats two disagreeing build-tag variants of a constant as unknown', () => {
    const table = new GoConstantTable([
      readGoConstants('cfg/a_linux.go', 'package cfg\nconst Root = "/linux"\n'),
      readGoConstants('cfg/a_windows.go', 'package cfg\nconst Root = "/windows"\n'),
    ]);
    expect(table.evaluate('Root', { dir: 'cfg', imports: new Map() }, { helpers: true })).toBeUndefined();
  });
});

describe('Gin Match', () => {
  const HEADER = go(
    'package header',
    'import "net/http"',
    'const (',
    '\tMethodGet  = http.MethodGet',
    '\tMethodHead = http.MethodHead',
    ')',
  );

  it('registers one route per method of a []string literal, a package variable, or a local', () => {
    const result = evaluate({
      'pkg/header/methods.go': HEADER,
      'pkg/fs/const.go': 'package fs\nconst SwJsFile = "sw.js"\n',
      'server/webapp.go': go(
        'package server',
        'import (',
        '\t"net/http"',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/pkg/fs"',
        '\t"example.com/app/pkg/header"',
        ')',
        'var MethodsGetHead = []string{header.MethodGet, header.MethodHead}',
        'func routes() {',
        '\trouter := gin.New()',
        '\trouter.Match([]string{"POST", http.MethodPut}, "/items", h)',
        '\trouter.Match(MethodsGetHead, "/"+fs.SwJsFile, h)',
        '\tmethods := []string{',
        '\t\thttp.MethodDelete,',
        '\t\thttp.MethodTrace,',
        '\t}',
        '\trouter.Match(methods, "/echo", h)',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual([
      'DELETE /echo',
      'GET /sw.js',
      'HEAD /sw.js',
      'POST /items',
      'PUT /items',
    ]);
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([['go-route-method-unlisted', 17]]);
  });

  it('reports a method list it cannot read', () => {
    const result = evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'func routes(methods []string) {',
        '\tr := gin.New()',
        '\tr.Match(methods, "/x", h)',
        '}',
      ),
    });

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['go-route-method-unresolved']);
  });

  it('does not document the helper-built twin of a route registered plainly', () => {
    const result = evaluate({
      'internal/config/config.go': CONFIG,
      'server/webapp.go': go(
        'package server',
        'import (',
        '\t"github.com/gin-gonic/gin"',
        '\t"example.com/app/internal/config"',
        ')',
        'func routes(conf *config.Config) {',
        '\trouter := gin.New()',
        '\trouter.GET("/sw.js", h)',
        '\tif conf.BaseUri("") != "" {',
        '\t\trouter.GET(conf.BaseUri("/sw.js"), h)',
        '\t}',
        '}',
      ),
    });

    expect(listed(result.entries)).toEqual(['GET /sw.js']);
    expect(result.entries[0]?.source.line).toBe(8);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['go-route-path-helper']);
  });

  it('reads a WebDAV method passed to Handle as a method, not a path', () => {
    const result = evaluate({
      'main.go': go(
        'package main',
        'import "github.com/gin-gonic/gin"',
        'const MethodPropfind = "PROPFIND"',
        'func routes() {',
        '\tr := gin.New()',
        '\tr.Handle(MethodPropfind, "/dav", h)',
        '}',
      ),
    });

    expect(result.entries).toEqual([]);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['go-route-method-unlisted']);
  });
});
