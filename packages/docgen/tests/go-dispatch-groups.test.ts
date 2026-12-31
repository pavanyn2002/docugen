import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { extractGoEndpoints, goParams } from '../src/extract/endpoints/go-http.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';
import type { Gap } from '../src/types/core.js';
import type { EndpointEntry } from '../src/types/entries.js';

/**
 * Dispatch groups: a wrapper method that registers one catch-all and serves it
 * by trying matchers a callback adds to a group object (Gitea's
 * `m.PathGroup("/commits/*", func(g *web.RouterPathGroup) {...})`).
 */

beforeAll(async () => {
  await loadGrammar('go');
});

interface Extracted {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

async function extract(files: Record<string, string>): Promise<Extracted> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-go-dispatch-'));
  try {
    for (const [file, source] of Object.entries({ 'go.mod': 'module example.com/app\n', ...files })) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), source);
    }
    return await extractGoEndpoints({ root, exclude: [] });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const keys = (result: Extracted): string[] => result.entries.map((entry) => `${entry.method} ${entry.path}`);
const find = (result: Extracted, key: string): EndpointEntry => {
  const entry = result.entries.find((item) => `${item.method} ${item.path}` === key);
  if (entry === undefined) throw new Error(`${key} not in ${keys(result).join(', ')}`);
  return entry;
};

/** A chi wrapper with a prefix stack, as in go-wrappers.test.ts, reduced to what these tests call. */
const ROUTER = `package web

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

type Router struct {
	mux    *chi.Mux
	prefix string
	mws    []any
}

func NewRouter() *Router {
	r := chi.NewRouter()
	return &Router{mux: r}
}

func wrap(use, h []any) ([]func(http.Handler) http.Handler, http.HandlerFunc) { return nil, nil }

func (r *Router) Group(pattern string, fn func(), mws ...any) {
	savedPrefix, savedMws := r.prefix, r.mws
	r.prefix += pattern
	r.mws = append(r.mws, mws...)
	fn()
	r.prefix, r.mws = savedPrefix, savedMws
}

func (r *Router) Any(pattern string, h ...any) {
	mws, handler := wrap(r.mws, h)
	r.mux.With(mws...).HandleFunc(r.prefix+pattern, handler)
}

func (r *Router) Get(pattern string, h ...any) {
	mws, handler := wrap(r.mws, h)
	r.mux.With(mws...).Method("GET", r.prefix+pattern, handler)
}
`;

/** The group, its matcher type and its pattern compiler, structured as Gitea's router_path.go. */
const PATH_GROUP = `package web

import (
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
)

type PathGroup struct {
	r        *Router
	param    string
	matchers []*pathMatcher
	unescape bool
	mws      []any
}

func (r *Router) PathGroup(pattern string, fn func(g *PathGroup), h ...any) {
	g := &PathGroup{r: r, param: "*", mws: h}
	fn(g)
	r.Any(pattern, g.ServeHTTP)
}

func (g *PathGroup) ServeHTTP(resp http.ResponseWriter, req *http.Request) {
	ctx := chi.RouteContext(req.Context())
	path := ctx.URLParam(g.param)
	if g.unescape {
		path, _ = url.PathUnescape(path)
	}
	for _, m := range g.matchers {
		if m.match(ctx, path) {
			run(resp, req, m.middlewares, m.handler)
			return
		}
	}
	g.r.mux.NotFoundHandler().ServeHTTP(resp, req)
}

type Pattern struct {
	text string
	re   *regexp.Regexp
	mws  []any
}

func (g *PathGroup) MatchPath(methods, pattern string, h ...any) {
	g.MatchPattern(methods, g.Compile(pattern), h...)
}

func (g *PathGroup) MatchPattern(methods string, pattern *Pattern, h ...any) {
	g.matchers = append(g.matchers, newMatcher(methods, pattern, g.mws, h...))
}

func (g *PathGroup) Unescape() { g.unescape = true }

type pathMatcher struct {
	methods     Set[string]
	text        string
	re          *regexp.Regexp
	middlewares []func(http.Handler) http.Handler
	handler     http.HandlerFunc
}

func (p *pathMatcher) match(ctx *chi.Context, path string) bool {
	if !p.methods.Contains(ctx.RouteMethod) {
		return false
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	return p.re.FindStringSubmatchIndex(path) != nil
}

func newMatcher(methods string, pattern *Pattern, uses []any, h ...any) *pathMatcher {
	middlewares, handler := wrap(append(uses, pattern.mws...), h)
	p := &pathMatcher{methods: make(Set[string]), middlewares: middlewares, handler: handler}
	for method := range strings.SplitSeq(methods, ",") {
		method = strings.TrimSpace(method)
		p.methods.Add(method)
	}
	p.text, p.re = pattern.text, pattern.re
	return p
}

func compile(pattern string, h ...any) *Pattern {
	p := &Pattern{mws: slices.Clone(h)}
	re := []byte{'^'}
	last := 0
	for last < len(pattern) {
		start := strings.IndexByte(pattern[last:], '<')
		if start == -1 {
			re = append(re, regexp.QuoteMeta(pattern[last:])...)
			break
		}
		end := strings.IndexByte(pattern[last+start:], '>')
		_, expr, _ := strings.Cut(pattern[last+start+1:last+start+end], ":")
		last += start + end + 1
		if expr == "*" {
			expr = ".*?"
			if last < len(pattern) && pattern[last] == '/' {
				expr += "/"
				last++
			}
			re = append(re, '(')
			re = append(re, expr...)
			re = append(re, ')', '?')
		} else {
			expr = IfZero(expr, "[^/]+")
			re = append(re, '(')
			re = append(re, expr...)
			re = append(re, ')')
		}
	}
	re = append(re, '$')
	p.text, p.re = pattern, regexp.MustCompile(string(re))
	return p
}

func (g *PathGroup) Compile(pattern string, h ...any) *Pattern {
	return compile(pattern, h...)
}
`;

/** Routes of one body `Routes() *web.Router { m := web.NewRouter() ... }`, in a file importing only the wrapper. */
const routes = (body: string, extra = '', imports = ''): string => `package api

import (
	"example.com/app/web"
${imports})

${extra}
func Routes() *web.Router {
	m := web.NewRouter()
${body}
	return m
}
`;
const app = (body: string, extra = '', imports = ''): Record<string, string> => ({
  'web/router.go': ROUTER,
  'web/path.go': PATH_GROUP,
  'api/api.go': routes(body, extra, imports),
});

describe('Go dispatch groups', () => {
  it('documents the matchers of a group, not the catch-all that carries them', async () => {
    const result = await extract(
      app(`	m.Group("/repos/{owner}", func() {
		shared := []any{token(), repo()}
		m.Get("/raw/*", raw)
		m.PathGroup("/commits/*", func(g *web.PathGroup) {
			g.Unescape()
			g.MatchPath("GET", "/<ref:*>/status", status)
			g.MatchPath("GET", "/<ref:*>/statuses", limit(), statuses)
		}, shared...)
	}, auth())`),
    );
    expect(keys(result)).toEqual([
      'GET /repos/{owner}/commits/{ref...}/status',
      'GET /repos/{owner}/commits/{ref...}/statuses',
      // An ordinary catch-all stays one.
      'GET /repos/{owner}/raw/*',
    ]);
    const statuses = find(result, 'GET /repos/{owner}/commits/{ref...}/statuses');
    // Outer group, group registration (its slice read), then the matcher's own.
    expect(statuses.middleware).toEqual(['auth', 'token', 'repo', 'limit']);
    expect(statuses.params).toEqual(['owner', 'ref']);
    expect(statuses.source).toEqual({ file: 'api/api.go', line: 16 });
    expect(find(result, 'GET /repos/{owner}/commits/{ref...}/status').source.line).toBe(15);
    expect(result.gaps).toEqual([]);
  });

  it('reads method lists, constraints, constants and patterns compiled ahead', async () => {
    const result = await extract(
      app(
        `	m.PathGroup("/v2/*", func(g *web.PathGroup) {
		item := "/<name:(@" + part + "/)?" + part + ">"
		g.MatchPath("HEAD, GET", item+"/<version>.zip", download)
		upload := g.Compile(\`/<image:*>/uploads/<uuid:[-.=\\w]{2,4}>\`, write())
		g.MatchPattern("PATCH", upload, patch)
		g.MatchPattern("PUT", upload, verify(), put)
	}, auth())`,
        'const part = "[a-z]+"\n',
      ),
    );
    expect(keys(result)).toEqual([
      'GET /v2/{name:(@[a-z]+/)?[a-z]+}/{version}.zip',
      'HEAD /v2/{name:(@[a-z]+/)?[a-z]+}/{version}.zip',
      'PATCH /v2/{image...}/uploads/{uuid:[-.=\\w]{2,4}}',
      'PUT /v2/{image...}/uploads/{uuid:[-.=\\w]{2,4}}',
    ]);
    expect(find(result, 'GET /v2/{name:(@[a-z]+/)?[a-z]+}/{version}.zip').params).toEqual(['name', 'version']);
    expect(find(result, 'PUT /v2/{image...}/uploads/{uuid:[-.=\\w]{2,4}}').middleware).toEqual(['auth', 'write', 'verify']);
    expect(result.gaps).toEqual([]);
  });

  it('follows a group through nested groups, closures, helper functions and named callbacks', async () => {
    const result = await extract({
      ...app(`	m.Group("/a", func() {
		m.Group("/{id}", func() {
			m.PathGroup("/x/*", func(g *web.PathGroup) {
				func() { g.MatchPath("GET", "/<n>", one) }()
				if enabled {
					addMore(g)
				}
			}, inner())
		}, middle())
		m.PathGroup("/y/*", files)
	}, outer())`),
      'api/more.go': `package api

import "example.com/app/web"

func addMore(g *web.PathGroup) {
	g.MatchPath("DELETE", "/<n>", remove)
}

func files(g *web.PathGroup) {
	g.MatchPath("GET", "/<rest:*>", file)
}
`,
    });
    expect(keys(result)).toEqual(['DELETE /a/{id}/x/{n}', 'GET /a/y/{rest...}', 'GET /a/{id}/x/{n}']);
    expect(find(result, 'DELETE /a/{id}/x/{n}').middleware).toEqual(['outer', 'middle', 'inner']);
    expect(find(result, 'DELETE /a/{id}/x/{n}').source).toEqual({ file: 'api/more.go', line: 6 });
    expect(find(result, 'GET /a/y/{rest...}').middleware).toEqual(['outer']);
    expect(result.gaps).toEqual([]);
  });

  it('keeps the catch-all and reports each matcher it cannot read, without inventing its route', async () => {
    const result = await extract(
      app(`	m.PathGroup("/files/*", func(g *web.PathGroup) {
		g.MatchPath("GET", "/<name>", show)
		g.MatchPath("GET", patternFor(kind), byKind)
		g.MatchPath(verb, "/<name>/edit", edit)
		for _, ext := range extensions {
			g.MatchPath("GET", "/<name>."+ext, raw)
		}
		p := g.Compile("/one")
		if flag {
			p = g.Compile("/two")
		}
		g.MatchPattern("GET", p, either)
	})`),
    );
    expect(keys(result)).toEqual(['ALL /files/*', 'GET /files/{name}']);
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line, gap.expression, gap.affects])).toEqual([
      ['go-route-path-unresolved', 12, 'patternFor(kind)', ['byKind']],
      ['go-route-method-unresolved', 13, 'verb', ['edit']],
      ['go-route-path-unresolved', 15, '"/<name>."+ext', ['raw']],
      ['go-route-path-unresolved', 21, 'p', ['either']],
    ]);
  });

  it('keeps the catch-all when the group is handed to code it cannot follow, or gains nothing', async () => {
    const result = await extract(
      app(
        `	m.PathGroup("/a/*", func(g *web.PathGroup) {
		g.MatchPath("GET", "/<name>", show)
		plugin.Register(g)
	})
	m.PathGroup("/b/*", callbackFrom(config))
	m.PathGroup("/c/*", func(g *web.PathGroup) {})`,
        '',
        '\t"github.com/vendor/plugin"\n',
      ),
    );
    expect(keys(result)).toEqual(['ALL /a/*', 'ALL /b/*', 'ALL /c/*', 'GET /a/{name}']);
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line, gap.expression])).toEqual([
      ['go-route-group-unresolved', 13, 'plugin.Register(g)'],
      ['go-route-group-unresolved', 15, 'callbackFrom(config)'],
      ['go-route-group-unresolved', 16, 'func(...) {...}'],
    ]);
  });

  it("applies a group's Use to later matchers, reads package-level pattern compilers, and does not guess at other changes", async () => {
    const extras = `
func (g *PathGroup) Use(h ...any) { g.mws = append(g.mws, h...) }
func (g *PathGroup) Reset()       { g.mws = nil }
func NewPattern(pattern string, h ...any) *Pattern { return compile(pattern, h...) }
`;
    const body = (last: string): Record<string, string> => ({
      ...app(`	m.PathGroup("/f/*", func(g *web.PathGroup) {
		g.MatchPath("GET", "/<a>", first)
		g.Use(late())
		g.MatchPattern("GET", web.NewPattern("/b/<b>", own()), second)
${last}	}, base())`),
      'web/path.go': PATH_GROUP + extras,
    });
    const result = await extract(body(''));
    expect(result.entries.map((entry) => [entry.path, entry.middleware])).toEqual([
      ['/f/b/{b}', ['base', 'late', 'own']],
      ['/f/{a}', ['base']],
    ]);
    expect(result.gaps).toEqual([]);
    const changed = await extract(body('\t\tg.Reset()\n'));
    expect(keys(changed)).toEqual(['ALL /f/*', 'GET /f/b/{b}', 'GET /f/{a}']);
    expect(changed.gaps).toMatchObject([{ kind: 'go-route-group-unresolved', source: { line: 14 }, expression: 'g.Reset()' }]);
  });

  it('reports matchers of a registrar nothing calls', async () => {
    const result = await extract(app('\tm.Get("/ok", ok)', `func orphan(g *web.PathGroup) {\n\tg.MatchPath("GET", "/<x>", lost)\n}\n`));
    expect(keys(result)).toEqual(['GET /ok']);
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line])).toEqual([['go-route-group-unresolved', 8]]);
  });

  it('is decided by the source, not by names, framework or pattern syntax', async () => {
    const result = await extract({
      'http/engine.go': `package http

import (
	"regexp"
	"strings"

	"github.com/gin-gonic/gin"
)

type Engine struct {
	inner *gin.Engine
}

func New() *Engine { return &Engine{inner: gin.New()} }

type rule struct {
	verb string
	expr *regexp.Regexp
	run  gin.HandlerFunc
}

type Table struct {
	scope string
	chain []gin.HandlerFunc
	rules []rule
}

func (e *Engine) Dispatch(at string, fill func(t *Table)) {
	t := &Table{}
	fill(t)
	e.inner.Any(at, t.serve)
}

func (t *Table) serve(c *gin.Context) {
	rest := c.Param("tail")
	for _, r := range t.rules {
		if r.verb == c.Request.Method && r.expr.MatchString(rest) {
			r.run(c)
			return
		}
	}
}

func (t *Table) Within(scope string, body func()) {
	before := t.scope
	t.scope = t.scope + scope
	body()
	t.scope = before
}

func (t *Table) On(verb, shape string, run gin.HandlerFunc) {
	t.rules = append(t.rules, rule{verb: verb, expr: toRegexp(t.scope + shape), run: run})
}

func (t *Table) Fetch(shape string, run gin.HandlerFunc) { t.On("GET", shape, run) }

func toRegexp(shape string) *regexp.Regexp {
	out := "^"
	for {
		before, after, found := strings.Cut(shape, "{")
		out += regexp.QuoteMeta(before)
		if !found {
			break
		}
		end := strings.Index(after, "}")
		name, kind, _ := strings.Cut(after[:end], "=")
		_ = name
		if kind == "any" {
			out += "(.*)"
		} else {
			out += "([^/]+)"
		}
		shape = after[end+1:]
	}
	return regexp.MustCompile(out + "$")
}
`,
      'main.go': `package main

import srv "example.com/app/http"

func main() {
	e := srv.New()
	e.Dispatch("/store/*tail", func(t *srv.Table) {
		t.On("PUT", "/{key=any}", put)
		t.Within("/meta/{key}", func() {
			t.Fetch("/tags", tags)
		})
	})
	e.Dispatch("/other/*path", func(t *srv.Table) {
		t.Fetch("/x", x)
	})
}
`,
    });
    expect(keys(result)).toEqual(['ALL /other/*path', 'GET /store/meta/{key}/tags', 'PUT /store/{key...}']);
    // The matchers are tried on the parameter `tail`, which `/other/*path` does not have.
    expect(result.gaps.map((gap) => [gap.kind, gap.source?.line, gap.expression])).toEqual([['go-route-path-unresolved', 14, '"/x"']]);
  });

  it.each([
    // The group is not followed at all: the gap is at its registration.
    ['matches the whole request path', 'path := ctx.URLParam(g.param)', 'path := req.URL.Path', 10],
    ['matches changed text', 'path := ctx.URLParam(g.param)', 'path := strings.TrimPrefix(ctx.URLParam(g.param), "v1/")', 10],
    // Matchers with a pattern compiled ahead could be read; `MatchPath` could not, and the gap is at its call.
    ['compiles more than the pattern it is given', 'return compile(pattern, h...)', 'return compile("/v1"+pattern, h...)', 11],
    ['compiles a pattern language docgen cannot tell', `strings.IndexByte(pattern[last:], '<')`, 'nextParam(pattern[last:])', 11],
    ['never checks the method', 'if !p.methods.Contains(ctx.RouteMethod) {', 'if len(p.methods) == 0 {', 10],
    ['adds the method it is given to another', 'p.methods.Add(method)', 'p.methods.Add("X-" + method)', 10],
  ])('keeps the catch-all with a gap when the group %s', async (_name, from, to, line) => {
    expect(PATH_GROUP).toContain(from);
    const result = await extract({
      ...app('\tm.PathGroup("/files/*", func(g *web.PathGroup) {\n\t\tg.MatchPath("GET", "/<name>", show)\n\t})'),
      'web/path.go': PATH_GROUP.replace(from, to),
    });
    expect(keys(result)).toEqual(['ALL /files/*']);
    expect(result.gaps).toMatchObject([{ kind: 'go-route-group-unresolved', source: { file: 'api/api.go', line } }]);
  });

  it('reads a spread slice of middleware only when the function assigns it once', async () => {
    const result = await extract(
      app(`	guards := []any{token(), scope("repo")}
	m.Group("/a", func() { m.Get("/x", x) }, guards...)
	m.Any("/b", append(guards, y)...)
	open := []any{token()}
	if strict {
		open = append(open, admin())
	}
	m.Group("/c", func() { m.Get("/z", z) }, open...)`),
    );
    expect(find(result, 'GET /a/x').middleware).toEqual(['token', 'scope("repo")']);
    // What the slice holds here depends on a condition, so it keeps its name.
    expect(find(result, 'GET /c/z').middleware).toEqual(['open']);
  });

  it('gives the same result twice', async () => {
    const files = app('\tm.PathGroup("/f/*", func(g *web.PathGroup) {\n\t\tg.MatchPath("POST,GET", "/<a:*>/<b>", h)\n\t\tg.MatchPath("GET", other, h)\n\t})');
    expect(JSON.stringify(await extract(files))).toBe(JSON.stringify(await extract(files)));
  });
});

describe('Go path parameters', () => {
  it('names parameters that share a segment, take slashes, or have braces and slashes in their expression', () => {
    expect(goParams('/pool/{name}_{version}.deb')).toEqual(['name', 'version']);
    expect(goParams('/{id:(@[a-z]{1,3}/)?[a-z]+}/{rest...}/x/{tag}')).toEqual(['id', 'rest', 'tag']);
    expect(goParams('/users/:id/files/*path')).toEqual(['id', 'path']);
    expect(goParams('/time/12:30/{$}')).toEqual([]);
  });
});
