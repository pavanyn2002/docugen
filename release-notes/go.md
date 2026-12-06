# Go endpoints on tree-sitter: release notes

Branch `v2/go`. The Go endpoint readers now use the tree-sitter Go grammar
instead of pattern matching over comment-stripped text. Every Go endpoint is
`extractionMethod: 'ast'`, `certainty: 'high'`.

## Proposed CHANGELOG entries

### Added

- **Go endpoints are read from syntax trees.** Gin, Echo, Fiber, chi and
  `net/http` routes come from the tree-sitter Go grammar, so they are no longer
  `~heuristic` rows. The reader walks each function in source order and follows
  routers into the functions, methods and packages they are passed to:
  - a router is proven by its constructor (`gin.New/Default`, `echo.New`,
    `fiber.New`, `chi.NewRouter`, `http.NewServeMux`, `mux.NewRouter`,
    `httprouter.New`) or by its type (a parameter, a struct field or a package
    variable typed as a router);
  - groups and prefixes are composed through `Group`, chi `Route` closures and
    function references (`r.Route("/x", users.Routes)`), `Mount`, `With`,
    `http.StripPrefix` and Fiber v3 `app.Use("/x", subApp)`;
  - `Use` follows each framework's order: Gin, Fiber, chi and `net/http` apply
    it to later routes only; Echo's root `Use` and `Pre` and gorilla/mux `Use`
    apply to every route of the router.
- **gorilla/mux and httprouter are read.** gorilla/mux:
  - `HandleFunc(...).Methods(...)`, `Path`, `PathPrefix(...).Subrouter()`,
    `PathPrefix(...).Handler(...)`, and `Use`;
  - host, header, query and scheme matchers mark the route as constrained;
  - a router embedded in a struct (`type Handler struct{ *mux.Router }`) is
    followed through promoted calls such as `h.Handle(...)`.

  httprouter: verb methods plus the method-first `Handle`, `Handler` and
  `HandlerFunc`. gorilla/mux is no longer listed as "recognised, not read".
- **WebSocket endpoints in Go.** A handler whose own body calls
  `websocket.Upgrader.Upgrade` (gorilla/websocket) or `websocket.Accept`
  (nhooyr / coder), or that is built with Fiber's `websocket.New(fn)` or
  x/net's `websocket.Handler(fn)`, is listed once with method `WS` and protocol
  `websocket`.
- **Handler facts for Go routes:**
  - the handler's location;
  - single-argument handler wrappers (`auth(h)`, `bouncer.AdminAccess(h)`)
    listed as middleware, outermost first;
  - request and response shape names, only when they are unambiguous
    (`c.ShouldBindJSON(&req)`, `json.NewDecoder(r.Body).Decode(&req)`, Fiber
    `BodyParser`, one type across the 2xx `c.JSON(...)` responses).
- **Gin `Static`, `StaticFS`, `StaticFile` and `StaticFileFS`** are listed as GET
  and HEAD endpoints (`prefix/*filepath` for directories).
- **`path.Join` of known strings** is computed exactly in route paths.
  ListMonk's 52 admin pages, such as `path.Join(uriAdmin, "/lists")`, were gaps
  and are now listed.
- **Go completeness audit.** A call shaped like a route registration on a
  receiver that docgen could not prove is a router is reported as a
  `go-route-group-unresolved` gap instead of disappearing. Such a receiver can
  be a wrapper type of the repository, an unsupported library, or a router lost
  in a map. The audit covers files that import a router package or one of its
  subpackages. HTTP clients and request objects are not reported.

### Changed

- Go endpoint rows are `ast` / high certainty instead of `regex` / low.
- Echo's root `e.Pre(...)` and `e.Use(...)` now appear on every route,
  including those registered before them. Echo runs root middleware for every
  request whatever the call order. For example, ListMonk's
  `RemoveTrailingSlashWithConfig` now appears on its 140 routes.
- Files that import only `net/http` are read for the handlers they declare,
  such as Portainer's one-method-per-file handlers. They are evaluated as entry
  points only when they touch a shared router, and they are not audited.
- A framework subpackage (`fiber/v2/middleware/recover`, `chi/v5/middleware`)
  no longer makes its `New` a router constructor.
- `json.Unmarshal(b, &x)` is no longer read as the request body: nothing proves
  `b` is the body.

### Benchmarks

- New accuracy-suite entries: photoprism (Gin, against its generated
  `swagger.json`) and portainer (gorilla/mux, against its swag `@router`
  comments). There is a new check kind, `go-swag-routes`.

## Proposed text for `docs/supported-stacks.md`

In the **API endpoints** row, replace

> **Go:** Gin, Echo, Fiber, chi, `net/http` method patterns.

with

> **Go:** Gin, Echo, Fiber, chi, gorilla/mux, httprouter, `net/http` (including Go 1.22 method patterns); WebSocket upgrades are listed as `WS`.

In **How each language is read**, replace the heuristic row

> | Python, Java, Kotlin, Go, Ruby, PHP, C# | Pattern matching over comment-stripped source | `regex`, low certainty, shown as `~heuristic` |

with

> | Go endpoints | The tree-sitter Go grammar's syntax tree | `ast`, high certainty |
> | Python, Java, Kotlin, Ruby, PHP, C#, Go schema (GORM) | Pattern matching over comment-stripped source | `regex`, low certainty, shown as `~heuristic` |

In **Recognised, not yet read**, remove `gorilla/mux, ` from the Web and API
list.

In **Known limits of the readers**, replace the first two sentences of the Go
bullet

> **Go:** a call is treated as a route only when its receiver is proven to be a router. Routes registered in a loop, or through a router the reader cannot follow, are listed with a gap and without their mount prefix.

with

> **Go:** a call is treated as a route only when its receiver is proven to be a router, by its constructor or its type. A registration-shaped call on any other receiver, in a file that imports a router package, is a `go-route-group-unresolved` gap. Routes whose path is built in a loop or at run time, and routes on a router the reader cannot follow (a repository wrapper type such as Gitea's `web.Router`, a router kept in a map, a struct served from a hand-written `ServeHTTP`), are gaps or are listed without their mount prefix and marked unresolved. A WebSocket upgrade is detected only in the handler's own body, not in a function it calls.

## Proposed text for `docs/engineering/KNOWN-LIMITATIONS.md`

Replace the row

> | **Heuristic readers for Python, Java, Kotlin, Go, Ruby, PHP and C#.** They are pattern matchers over comment-stripped source, not parsers, so unusual formatting can be missed. | Rows are marked `~heuristic` (low certainty). A missed declaration is not reported. |

with

> | **Heuristic readers for Python, Java, Kotlin, Ruby, PHP and C#, and for GORM schemas.** They are pattern matchers over comment-stripped source, not parsers, so unusual formatting can be missed. Go endpoints are read from a tree-sitter syntax tree. | Rows are marked `~heuristic` (low certainty). A missed declaration is not reported. For Go endpoints, a registration-shaped call on a receiver not proven to be a router is a gap. |

In the row that begins **gRPC, WebSocket and SignalR APIs are not read.**, add
after its first sentence:

> Go is the exception for WebSocket: a handler that upgrades the connection in its own body (gorilla/websocket, nhooyr/coder `websocket.Accept`, Fiber `websocket.New`, x/net `websocket.Handler`) is listed once as method `WS`.

Add a row:

> | **Go routers served through hand-written dispatch.** A struct that embeds a router and is served from a `ServeHTTP` that switches on the path (Portainer), or a repository type that wraps a router (Gitea's `web.Router`), has no visible mount point. | Yes. Routes on an embedded router are listed at the router's own paths, marked unresolved, with one `go-route-group-unresolved` gap per struct. Calls on a wrapper type are audit gaps (Gitea: 1,021 of them). |

## Benchmark results

### Differential: old build (`master` at the branch point) vs new

`docgen extract --only endpoints`, run on the same machine one after the
other. Wall time is the whole command.

| Repository (framework, commit) | Endpoints old → new | Go gaps old → new | Wall time old → new |
|---|---|---|---|
| knadh/listmonk (Echo, `185b0a6`) | 140 → 192 | 53 → 1 | 6.5 s → 6.1 s |
| JioTV-Go/jiotv_go (Fiber, `829fa52`) | 33 → 33 | 0 → 0 | 5.4 s → 6.9 s |
| photoprism/photoprism (Gin, `ce4c32c`) | 187 (169 unresolved) → 202 (0 unresolved in `/api/v1`) | 45 → 41 | 16.4 s → 20.7 s |
| portainer/portainer (gorilla/mux, `2c373df`) | 0 → 297 | 0 → 30 | 39.9 s → 45.0 s |
| go-gitea/gitea (chi + its own wrapper, `26c17d2`) | 7 → 7 | 718 → 1,027 | 18.6 s → 22.8 s |

The extra time is tree-sitter parsing of every Go file that imports `net/http`
or a router. Every difference is explained below.

**listmonk.**
- +52 endpoints (fix). `g.GET(path.Join(uriAdmin, "/lists"), ...)` and its 51
  siblings in `cmd/handlers.go` were `go-route-path-unresolved` gaps. Their
  path is a `path.Join` of a constant and a literal, which is now computed. The
  remaining gap, `path.Join(publicURL, "/:filepath")` at `cmd/init.go:1149`, is
  built at run time.
- 140 changed guards (fix). `e.Pre(middleware.RemoveTrailingSlashWithConfig(...))`
  at `cmd/handlers.go:35` is root middleware, which Echo runs for every route,
  so it is now on all of them.
  - `GET /admin/static/*`, registered on `srv` at `cmd/init.go:1110`, gains
    `RemoveTrailingSlashWithConfig` and `CORSWithConfig`. `srv` is the same
    engine handed to `initHTTPHandlers(srv, app)` at `cmd/init.go:1153`.
  - Handlers wrapped as `hasID(a.GetList)` and `a.adminPage(a.ViewDashboard)`
    list the wrapper as middleware.
- One regression found and fixed before the final run. `GET /admin` briefly got
  request shape `dashboardCounts` from `json.Unmarshal(counts, &cnt)` in
  `cmd/dashboard.go:94`, where `counts` is a database row. `json.Unmarshal` is
  no longer read as a request bind.

**jiotv_go.**
- Two changed: `POST /login/sendOTP` and `POST /login/verifyOTP` gain request
  shapes `LoginSendOTPRequestBodyData` and `LoginVerifyOTPRequestBodyData`.
  Both come from `formBody := new(LoginSendOTPRequestBodyData)` followed by
  `c.BodyParser(&formBody)` in `internal/handlers/auth.go:115-116` (fix).
- One regression found and fixed before the final run. `recover.New` and
  `logger.New` (`cmd/jiotv_go.go:83,89`) disappeared from the guards. The
  import `github.com/gofiber/fiber/v2/middleware/recover` was prefix-matched as
  Fiber, so `recover.New()` was taken for a new app and "mounted". Framework
  imports now match the package itself or a `/vN` major version.

**photoprism.**
- 169 routes moved from `/albums/...` (unresolved) to `/api/v1/albums/...`
  (resolved) (fix). The old reader could not read the prefix of
  `APIv1 = router.Group(conf.BaseUri(config.ApiUri), APIMiddleware(conf))` at
  `internal/server/start.go:174`. It is now read through the one-argument
  helper, with the usual `go-route-path-helper` gap.
- `GET /ws` became `WS /api/v1/ws` (fix). The handler at
  `internal/api/websocket_create.go:32` calls the upgrader in its own body.
- `GET /*filepath` and `HEAD /*filepath` (twice each, unresolved) became
  `/static/*filepath` and `/c/static/*filepath` (fix). Their group prefixes,
  `conf.BaseUri(config.StaticUri)` and `conf.BaseUri(config.CustomStaticUri)`
  at `internal/server/routes_static.go:132,140`, are now read through the
  helper.
- +2 `GET`/`HEAD /favicon.ico` (fix, new): `router.StaticFile(...)` at
  `internal/server/routes_static.go:125`.
- +8 GET/HEAD on `/`, `/sw.js`, `/sw-scope-cleanup.js` and `/workbox-:hash`
  (fix). `router.Match(MethodsGetHead, ...)` takes the package variable
  `var MethodsGetHead = []string{header.MethodGet, header.MethodHead}` from
  `internal/server/routes_webapp.go:18`. The old reader reported "methods could
  not be read" seven times.
- +1 `ALL /manifest.json` (fix). `conf.BaseUri("/"+fs.ManifestJsonFile)` at
  `internal/server/routes_webapp.go:63` concatenates constants.
- +4 `/api/v1/folders/{import,originals}` and their `/*path` twins (fix).
  `SearchFolders(router, "originals", ...)` at
  `internal/api/folders_search.go:39` passes the string that
  `router.GET("/folders/"+urlPath, ...)` uses. String arguments now follow the
  router into the callee.
- Gaps:
  - `go-route-method-unlisted` 1 → 8: WebDAV `COPY`, `LOCK`, `MKCOL`, `MOVE`,
    `PROPFIND`, `PROPPATCH` and `UNLOCK` are now named methods. Their path is a
    closure parameter set in a loop, so they were "pattern computed" before.
  - `go-route-path-unresolved` 23 → 8.
  - `go-route-path-helper` 12 → 23: each helper-built path that is now read
    says so.

**portainer.**
- 0 → 297 (new: gorilla/mux). Every route is registered on the `*mux.Router`
  embedded in a handler struct. Each package's `Handler` is served by
  `api/http/handler/handler.go:205`, a `ServeHTTP` that switches on
  `r.URL.Path` and calls `http.StripPrefix("/api", h.AuthHandler)`. That mount
  point is invisible, so the routes are listed at their router's own paths,
  marked unresolved, with one `go-route-group-unresolved` gap per struct (26).
- Guards come from the handler wrappers, for example
  `bouncer.AuthenticatedAccess(httperror.LoggerHandler(h.customTemplateList))`.
  Handlers are located in their own files, such as
  `api/http/handler/auth/authenticate.go`.
- 4 `go-route-path-unresolved` gaps. Two are `h.PathPrefix(routePrefix)` in
  `docker/containers` and `docker/images`, where the prefix is a constructor
  parameter. The other two are the matching `...Subrouter()` gaps: the routes
  below are listed without that prefix and unresolved.

**gitea.**
- The same 7 endpoints (pprof, fgprof and a test mock).
- Gitea registers every route through its own wrapper, `web.Router` in
  `modules/web/router.go`. Its `Group(pattern, fn func(), mw...)` pushes onto a
  `curGroupPrefix` stack and its `Get` calls
  `chiRouter.With(...).Method(m, r.getPattern(p), h)`. Following that would
  mean interpreting string state across closures, which is not done.
- Audit gaps 712 → 1,021 (fix: superset; no call reported before is missing
  now). `m.Group("/repos", ...)`, `m.Any(...)` and `m.Mount(...)` are now
  audited as well as the verbs: `routers/api/v1/api.go` 198 → 333 and
  `routers/web/web.go` 514 → 688.
- `router.go:183,186`: "pattern computed" became "method computed". The method
  argument is evaluated first; the route is still not documented.

### Ground truth

| Repository | Truth | Precision | Recall | Old build |
|---|---|---|---|---|
| photoprism (`ce4c32c`) | `internal/api/swagger.json`, generated by swag from handler comments; 150 operations; endpoints under `internal/api/` | 0.840 | 0.980 | 0.029 / 0.033 |
| portainer (`2c373df`) | swag `// @router` comments in `api/`; 290 operations; endpoints under `api/http/` | 0.861 | 0.855 | 0 / 0 |
| gitea (`26c17d2`) | `templates/swagger/v1-swagger.generated.json`; 564 operations under `/api/v1` | 0 of 7 | 0 of 564 | 0 / 0 |

- photoprism misses three truth operations:
  - `GET /api/v1/svg/{icon}`: the code registers 13 literal `/svg/<icon>`
    routes;
  - `POST /api/v1/import/`: the code registers `/import/*path`;
  - `GET /ws`: the spec drops `/api/v1`, and docgen lists `WS`.

  The 28 extra rows are forms the spec folds into one: `Match`/`Any` methods,
  `*path` catch-alls, `/geo/:format`, `/docs`.
- portainer's swag comments disagree with the code in places:
  - the comments drop the `/api` that the code keeps in `endpointedge`;
  - `clusterrolebindings` against `cluster_role_bindings`;
  - `PUT` against `DELETE` on `/endpoints/{id}/association`;
  - one entry per value where the code has `{method}`;
  - `http.StripPrefix("/api/endpoints", ...)` handlers are documented at their
    own paths;
  - `PathPrefix(...).Handler(...)` forwards are `ALL` catch-alls.

  The websocket routes are not `WS` because their upgrade happens in a helper
  the handler calls.
- gitea: recall is 0, and every one of the 564 operations is behind a
  `web.Router` call that is reported as a gap. The brief named
  `templates/swagger/v1_json.tmpl`. At the pinned commit the generated document
  is `templates/swagger/v1-swagger.generated.json`, with `basePath`
  `/GITEA-API-APP-SUBURL/api/v1`, and that is the file evaluated.
  - The caveat stands: the operations come from `// swagger:operation`
    comments next to the handlers, while registration lives in
    `routers/api/v1/api.go`. So the document is independent of the code docgen
    reads, but it says nothing about middleware.
  - Gitea is not in `bench/manifest.json`: a check pinned at 0 would guard
    nothing.

photoprism and portainer were added to `bench/manifest.json` and pass
`node bench/run.mjs --only <name>` at the recorded minimums: photoprism full
extract 26 s, portainer 93 s.

## Test changes (old expectations)

- `tests/go-endpoints.test.ts`, `go-any-method.test.ts`,
  `go-route-constants.test.ts` and `go-routes-package-vars.test.ts` gained a
  `beforeAll(loadGrammar('go'))`. `analyseGoFile` parses with tree-sitter,
  whose grammar loads asynchronously once. No expectation changed for this.
- `go-endpoints.test.ts`: the extraction method `'regex'` → `'ast'` and the
  certainty `'low'` → `'high'`. This is the point of the change.
- `go-endpoints.test.ts`, "produces the complete, deterministic endpoint list":
  added `GET /api/admin/assets/*filepath` and `HEAD /api/admin/assets/*filepath`.
  The fixture calls `admin.Static("/assets", "./public")` (`main.go:31`), and
  Gin's `StaticFS` registers `GET` and `HEAD` on `path.Join(relativePath,
  "/*filepath")`. The old list was a silent miss.

New tests: `tests/go-gorilla-httprouter.test.ts` (11) and
`tests/go-handlers-audit.test.ts` (13).

## Integrator notes

- **Files outside the area:**
  - `packages/docgen/src/detect/signatures.ts`: gorilla/mux now
    `covers: ['endpoints']` without its "not extracted" note; a new
    `httprouter` signature (`github.com/julienschmidt/httprouter`, Go).
  - `bench/run.mjs`: the path normaliser also erases `{name:pattern}` and
    `*name` parameters. Existing checks are unaffected: mealie and immich have
    no such paths in their truth.
  - `bench/manifest.json`, `bench/README.md` and the new
    `bench/truth/go_swag_routes.py`.
- `src/extract/endpoints/index.ts`, `src/types/*`, `src/drift/*` and
  `src/render/*` are untouched. The entry fields used (`protocol`,
  `requestShape`, `responseShape`, `requestConstrained`, `finalPathResolved`)
  already exist.
- `src/extract/go-source.ts` is unchanged and no longer imported by the
  endpoint readers. The GORM schema reader still uses it.
- `extractGoEndpoints` now awaits `loadGrammar('go')`. `analyseGoFile` (sync)
  requires the grammar to be loaded. The new `analyseGoSupportFile` also
  returns handler-only files (`support: true`).
- The worktree has an untracked `.go-old/` directory, which is the old build
  used for the differential. Do not commit it; delete it after review.
