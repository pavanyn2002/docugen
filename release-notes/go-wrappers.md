# Go router wrapper types: release notes

Branch `v2/go-wrappers`, from `release/2.0.0` at `1e39e08`. The Go HTTP endpoint
reader now follows routes registered through a repository's own router wrapper
type, such as Gitea's `web.Router`, when the wrapper's source proves what each
method does. It does not special-case Gitea: method names are irrelevant, and
every rule below is checked against the wrapper's own syntax tree.

## Proposed CHANGELOG entries

### Added

- **Go router wrapper types are read.** A struct of the repository that holds
  one router in a named field (`chiRouter *chi.Mux`, `g gin.IRouter`, ...) is a
  wrapper when its methods are proven, from their own source, to forward to
  that router. Calls on a wrapper value are then replayed on the router with
  the call's own arguments: the path behind the wrapper's group prefix, the
  HTTP method the wrapper forwards, and the handler and middleware arguments.
  This covers prefix-stack groups (`m.Group("/repos", func() {...}, reqToken())`),
  child groups (`api.Group("/v1")` returning a new wrapper), `Mount`, `Any`,
  `Methods("GET, HEAD", ...)`, combos (`m.Combo("/x").Get(h).Post(h)`), and
  `Use`-style methods. Gitea goes from 7 endpoints to 1,634, and from 1,027 Go
  gaps to 7.
- **Files that use a wrapper are read.** A file that imports a proven wrapper's
  package registers routes through it without importing any router. Such files
  are now read and audited like router files. Files in the wrapper's own
  package that import nothing (Gitea's `router_combo.go`) are read for lookups.
- **New gap kind `go-route-middleware-unproven`.** A group method that takes
  middleware arguments but is not proven to apply them reports the call. Its
  routes are still listed, without those guards.

### Changed

- A function literal that takes no arguments, is assigned to a local, and is
  later passed as an argument (`f := func() {...}; m.Group("/x", f)`) is now
  walked where it is called. It used to be walked where it was written. If
  nothing visible calls it, it is still walked at the end of the enclosing
  function, as before. On listmonk, jiotv_go, photoprism and portainer the
  output is byte-identical.

## The proof rules

A **candidate** is a struct with exactly one named (not embedded) field typed as
a known router (Gin, Echo, Fiber, chi, `net/http`, gorilla/mux, httprouter) and
at least one method. The files are `go-wrappers.ts` (orchestration and the
whole-type check), `go-wrapper-routes.ts`, `go-wrapper-structure.ts`,
`go-wrapper-combo.ts`, `go-wrapper-forms.ts` (expression forms) and
`go-wrapper-types.ts`. Each method of a candidate is proven to be one of the
following, or it is not proven.

1. **Path form.** A path argument qualifies when it is a `string` parameter `p`,
   optionally behind one string field `F` of the receiver. The accepted forms
   are:
   - `r.F + p` (exact concatenation), `r.F + "/" + p` or `path.Join(r.F, p)`
     (joined with a slash);
   - a **joiner** method `func (r *T) m(p string) string` all of whose returns
     have that form.

   The path may be normalised with slashes only: `"/" + x`,
   `strings.TrimSuffix(x, "/")`, `strings.TrimRight(x, "/")` and `path.Clean`.
   A local qualifies only when every assignment to it has the same form, and a
   self-reference qualifies only through a normaliser. Gitea's `getPattern` is
   such a joiner.
2. **Route method.** Every registration in the body agrees on the path form,
   the method source and the handler parameters. A registration is either of:
   - a call on the router field, optionally through chi `With(...)`, whose
     layout is known for that framework: verbs, `Any`/`All`, chi
     `Method`/`MethodFunc`, Echo/Fiber `Add`, Gin/httprouter
     `Handle(method, path, h)`, chi/`net/http` `Handle`/`HandleFunc`;
   - a call of another proven route method of the type, with the arguments
     mapped (`r.Methods("GET", pattern, h...)`).

   Calls inside function literals are not counted.
   - **HTTP method source:** a constant, a `string` parameter, or
     `strings.TrimSpace`/`ToUpper` of a loop variable ranging over
     `strings.Split`/`SplitSeq(param, sep)`. A parameter shadowed by
     `p := strings.SplitSeq(p, ",")` still counts as the parameter where a
     string is required, because the shadow is not a string. When both the
     direct and the split form occur, a call-site value is split on the
     separator. Without the separator both forms agree. With it, the unsplit
     registration would be a method chi rejects.
   - **Handlers:** the variadic parameter whose arguments reach the
     registration (directly or through locals and helper calls) supplies the
     handler. Its last argument is the handler and the earlier ones are
     middleware, the convention of chi `With(...).Get`, Gin and Fiber. A single
     handler parameter plus a variadic one (Echo) gives the handler and the
     middleware.
3. **Mount method.** It calls `Mount(pathForm, sub.F)` on the router field,
   where `sub` is a parameter holding another value of the type, or it
   forwards to such a method.
4. **Prefix-stack group.** The method has the signature
   `G(p string, fn func(), mw ...X)`. The body changes a string field with
   `r.F += p` (or `r.F = r.F + p`) before the statement `fn()`, and after it
   restores `r.F` from a local saved from `r.F` before the change. The same
   save, `r.M = append(r.M, mw...)`, call and restore makes `mw` middleware of
   every route inside. When a variadic parameter exists but this is not proven,
   the routes are still listed and each call with such arguments gets
   `go-route-middleware-unproven`.
5. **Child group.** The method returns `&T{...}` in one of two forms:
   - the router field is `r.F.Group(p[, mw...])`;
   - the router field is copied (`r.F`) and a string field is `r.P + p`.

   Every other field is copied from the receiver, or is
   `append(r.list, mw...)`.
6. **Use.** `U(mw ...X)` either appends `mw` to a list field, or hands an
   element of it to the router field's `Use`. It applies to routes registered
   after it on that value.
7. **Combo.** A method `K(p string, h ...X) *C` returns `&C{...}`, keyed or
   positional, holding the receiver, `p` and `h`. Each method of `C` makes
   exactly one call `c.r.V(c.p, h2...)` or `c.r.V(c.p, append(c.h, h2...)...)`
   to a proven route method `V`, whose HTTP method must be constant. A combo
   method that returns `c` chains.
8. **Constructor.** A function of the wrapper's package returns `&T{F: x}`,
   where `x` is a framework constructor or a local assigned once from one, and
   sets no other field. Every call gives a new, served root, like
   `chi.NewRouter()`.

**Whole-type checks.**
- The type has at most one prefix field, maintained by the group or child
  methods, and no other method assigns it. A route joined to any other field
  is not proven, because the field's value is unknown.
- A route or mount shows the wrapper's middleware (group lists and `Use`) only
  when it reads every list field those methods fill, directly or through the
  methods it forwards to. Otherwise it shows none of the wrapper's middleware.
- A type with no proven route or combo method is not a wrapper, and is read
  exactly as before.

**At call sites.**
- A proven method is replayed on the wrapped router.
- A prefix-stack group pushes the prefix and middleware onto the wrapper
  value, walks the function literal, and restores both. Every route registered
  on that value meanwhile gets them, whether through an alias, a callee such as
  `addProjectRoutes(m)`, or a closure, just as the wrapper's own fields would.
- A method of a wrapper that is not proven keeps a `go-route-group-unresolved`
  gap that names the reason, for example "the path it passes to Get is not its
  path parameter". Anything its function-literal arguments register is marked
  unresolved.
- Methods of proven wrapper and combo types are not evaluated as entry points:
  they are the wrapper's code, replayed at each call.

## Gitea (`go-gitea/gitea`, `26c17d2`)

| | Before (`release/2.0.0`) | After |
|---|---|---|
| Endpoints | 7 | 1,634 |
| Go gaps | 1,027 | 7 |
| Go extractor time (direct call) | 5.1 s | 4.8 s |
| Full `extract` in the bench | n/a | 28.9 s |

Endpoints by file after the change:

| File | Endpoints |
|---|---|
| `routers/web/web.go` | 777 |
| `routers/api/v1/api.go` | 577 |
| `routers/api/packages/api.go` | 182 |
| `routers/web/githttp.go` | 24 |
| `routers/private/internal.go` | 21 |
| `routers/common/lfs.go` | 20 |
| `routers/install/routes.go` | 8 |
| `routers/api/actions/artifacts.go` and `artifactsv4.go` | 7 + 7 |
| `cmd/web.go` (pprof) | 6 |
| `routers/api/actions/actions.go` | 3 |
| `models/unittest/mock_http.go` | 1 |

The 7 remaining gaps:
- `routers/init.go:200,206,208`, `go-route-path-unresolved`. `prefix :=
  "/api/actions"` is reassigned twice (`prefix = "/api/actions_pipeline"`,
  `prefix = actions_router.ArtifactV4RouteBase`). docgen tracks only locals
  assigned once, so the three mounts have no known prefix. Their 17 routes are
  listed without it and marked unresolved.
- `routers/api/actions/actions.go:26,29`, `go-route-path-unresolved`.
  `m.Post(path+"*", ...)` builds the path from a parameter.
- `routers/api/actions/ping/ping.go:23` and `runner/runner.go:37`,
  `go-route-group-unresolved`. `connecthttp.Mount(...)` belongs to the
  third-party Connect RPC library.

Six method and path pairs occur twice. They are real: `routers/install/routes.go`
is the separate router of Gitea's install mode, and it also serves `/`,
`/assets/*`, `/api/healthz` and `/-/web-theme/*`.

Middleware, sampled: `POST /api/v1/admin/users` lists, in registration order:
- `common.ProtocolMiddlewares`, `common.MaintenanceModeHandler` (the root's
  `BeforeRouting`);
- `chi_middleware.GetHead`, `cors.Handler` (the API router's `BeforeRouting`);
- `context.APIContexter`, `common.AuditOrigin`, `apiAuth`,
  `verifyAuthWithOptionsAPI` (its `AfterRouting`);
- `sudo`, `tokenRequiresScopes`, `reqToken`, `reqSiteAdmin` (group middleware);
- `rejectPublicOnly`, `bind` (inline).

A spread slice is listed by its name, as everywhere in the Go reader (`mid`
for `append(mid, h)...`).

### Ground truth

`templates/swagger/v1-swagger.generated.json` is plain Swagger 2.0 JSON at this
commit, with `basePath` `/GITEA-API-APP-SUBURL/api/v1`. The brief named
`v1_json.tmpl`, which no longer exists. The existing `openapi_operations.py`
reads the file with base `/api/v1`, so no new truth script was needed. The
operations come from `// swagger:operation` comments next to the handlers;
registration lives separately in `routers/api/v1/api.go`.

| | Before | After |
|---|---|---|
| Endpoints in `routers/api/v1/` | 0 | 577 |
| Truth operations | 564 | 564 |
| Matched | 0 | 540 |
| Precision | 0 | **0.9359** |
| Recall | 0 | **0.9574** |

`node bench/run.mjs --only gitea` passes at the recorded minimums (recall 0.95,
precision 0.93).
- **All 24 misses** are operations the spec writes with one parameter where the
  code registers a chi catch-all. Examples are `/branches/{branch}` against
  `/branches/*`, `/contents/{filepath}`, `/raw/{filepath}` and
  `/git/refs/{ref}`. `commits/{ref}/status(es)` and `pulls/{index}/{diffType}`
  are matched inside `m.PathGroup("/commits/*", ...)` and
  `m.Get("/{index}/*", ...)`, which docgen lists as catch-alls. The bench's
  path normaliser does not equate a bare `*` with `{name}`; changing that would
  move other entries' numbers, so it was left alone.
- **The 37 extra rows** are those catch-alls plus routes the spec does not
  document: `/swagger`, `/nodeinfo`, `/activitypub/*`, the per-repository
  `/markup`, `/markdown` and `/markdown/raw`, `/admin/users/{username}/orgs`,
  `/actions/artifacts/{id}/zip/raw`, and `/commits/{sha}` and
  `/commits/{sha}.{diffType}`. The last one shows the exact concatenation:
  Gitea's `getPattern` joins `r.curGroupPrefix + pattern` with no slash, and
  `m.Get(".{diffType:diff|patch}")` relies on it.

## Benchmarks and differential

Old build is `release/2.0.0` at `1e39e08`. The extractor was called directly
through `extractGoEndpoints`; entries and gaps were compared as sorted JSON.

| Repository | Endpoints old → new | Gaps old → new | Extractor time old → new | Output |
|---|---|---|---|---|
| knadh/listmonk (`185b0a6`) | 192 → 192 | 1 → 1 | 0.71 s → 0.74 s | identical |
| JioTV-Go/jiotv_go (`829fa52`) | 33 → 33 | 0 → 0 | 0.29 s → 0.27 s | identical |
| photoprism (`ce4c32c`) | 202 → 202 | 41 → 41 | 3.5 s → 3.4 s | identical |
| portainer (`2c373df`) | 297 → 297 | 30 → 30 | 1.9 s → 1.9 s | identical |
| go-gitea/gitea (`26c17d2`) | 7 → 1,634 | 1,027 → 7 | 5.1 s → 4.8 s | explained above |

None of the four other repositories has a struct that holds a router in a named
field with proven route methods, so the wrapper proof finds nothing there. The
deferred-literal change did not alter their output either.

Accuracy suite (`node bench/run.mjs --only <name>`, shared cache):

| Entry | Precision (min) | Recall (min) | Full extract |
|---|---|---|---|
| photoprism | 0.8400 (0.84) | 0.9800 (0.98) | 23.5 s |
| portainer | 0.8611 (0.86) | 0.8552 (0.85) | 62.1 s |
| gitea (new) | 0.9359 (0.93) | 0.9574 (0.95) | 28.9 s |

## Tests

- New: `tests/go-wrappers.test.ts` (9 tests).
  - A Gitea-shaped wrapper in `modules/web` is used from `routers/api`, in a
    file that imports only the wrapper's package. The combo lives in a file
    with no imports, and `main` mounts the API router. The test covers nested
    groups, exact concatenation (`.diff`), `Methods("GET, HEAD")`, `Any` in a
    callee, `Combo().Get().Post()` and `Mount`. This is the full
    `extractGoEndpoints` path, run on a temporary directory.
  - Middleware becomes guards: `AfterRouting`, group middleware and inline
    middleware, in order. The handler is located.
  - A verb that does not pass its path through (`"/fixed"+pattern`) documents
    nothing and keeps a gap with the reason.
  - A group that never restores its prefix is not proven, and its routes are
    marked unresolved.
  - A group body kept in a local and passed to two groups is listed under
    both prefixes.
  - A child-group wrapper over Gin, with middleware.
  - Group middleware not proven to reach the routes gives
    `go-route-middleware-unproven`.
  - A prefix field assigned by another method makes the type unproven, and it
    is read as before.
  - A struct holding a router with no methods changes nothing.
- No existing test was changed.
- Typecheck is clean. Full suite with `--maxWorkers=2`: 194 files, 3,497
  tests, all passing (310 s). An unused helper (`hasLiteralCalls`) was then
  removed from `go-wrapper-forms.ts`. After that, typecheck and the 16 Go test
  files (155 tests) were run again and pass.

## Files touched

- New: `packages/docgen/src/extract/endpoints/go-wrappers.ts`,
  `go-wrapper-types.ts`, `go-wrapper-forms.ts`, `go-wrapper-routes.ts`,
  `go-wrapper-structure.ts`, `go-wrapper-combo.ts`, `go-wrapper-calls.ts`,
  `tests/go-wrappers.test.ts`, `release-notes/go-wrappers.md`.
- Go HTTP reader:
  - `go-routes.ts`: `RouterState.wrapper` and `stackPrefix`; the `ComboValue`
    value; `RouteGraph.wrappers` and `routerOfType`; `routerTypeFramework`
    split into `frameworkRouterType` plus wrapper types; wrapper methods
    excluded from entries; `provenWrapperDirs`.
  - `go-eval.ts`: combo dispatch, wrapper constructors and result types,
    deferred literals, wrapper-typed fresh routers.
  - `go-register.ts`: wrapper dispatch at the top of `routerCall`, a few
    helpers exported, and an optional `handlerFirst` override on `pushRoute`.
  - `go-http.ts`: the second pass that reads wrapper users.
- **Shared with other readers:** `go-syntax.ts` gains an optional, additive
  `range?: GoExpr` on the `assign` statement made for a `for ... range`
  clause. The jobs and schema readers that import the model ignore it.
- `bench/manifest.json`: new gitea entry.
- Not touched: `src/types/*`, `src/drift/*`, `src/render/*`, the dispatcher
  `index.ts`, gRPC/WebSocket code, CHANGELOG, README, `docs/`.

## Not done, and limits

- A group body given as a named function (`m.Group("/x", registerX)`) gets a
  gap and is not run under the prefix. A named function evaluated elsewhere as
  an entry point would register without it. Gitea has no such call.
- A `Use`-style call made inside a prefix-stack group is dropped from later
  routes when the group ends. The wrapper's own field would keep it; Gitea
  calls `AfterRouting` only at the top.
- The handler in a variadic list is taken to be the last argument, the chi and
  Gin convention. The helper that builds the chain (Gitea's
  `wrapMiddlewareAndHandler`) is not itself proven to pick the last one.
- Not proven, so they keep today's gaps:
  - wrappers with two router fields;
  - wrappers that embed the router and override some of its methods
    (promotion without overrides was already read);
  - wrappers of wrappers;
  - combos declared in another package;
  - child groups taking a function (`Route(p, func(*T))`);
  - constructors that set other fields;
  - a wrapper value built from a composite literal at the call site.
- `PathGroup`'s inner `g.MatchPath(...)` patterns are not read; the route is
  one `ALL` catch-all. The middleware given to `PathGroup` is stored in the
  path group, not forwarded to `Any`, so it is not shown.

## Proposed text for `docs/supported-stacks.md`

In **Known limits of the readers**, in the Go bullet, replace

> and routes on a router the reader cannot follow (a repository wrapper type such as Gitea's `web.Router`, a router kept in a map, a struct served from a hand-written `ServeHTTP`)

with

> and routes on a router the reader cannot follow (a router kept in a map, a struct served from a hand-written `ServeHTTP`, a repository wrapper type whose methods are not proven to forward to the router)

and add after that sentence:

> A repository type that wraps one router (Gitea's `web.Router`) is read when its own source proves what each method does: verbs that pass their path to the router, unchanged or behind a prefix field; prefix-stack or child groups; `Mount`; `Use`-style methods; combos; constructors. A call of a wrapper method that is not proven is a `go-route-group-unresolved` gap naming the reason.

## Proposed text for `docs/engineering/KNOWN-LIMITATIONS.md`

Replace the row

> | **Go routers served through hand-written dispatch.** A struct that embeds a router and is served from a `ServeHTTP` that switches on the path (Portainer), or a repository type that wraps a router (Gitea's `web.Router`), has no visible mount point. | Yes. Routes on an embedded router are listed at the router's own paths, marked unresolved, with one `go-route-group-unresolved` gap per struct. Calls on a wrapper type are audit gaps (Gitea: 1,021 of them). |

with

> | **Go routers served through hand-written dispatch.** A struct that embeds a router and is served from a `ServeHTTP` that switches on the path (Portainer) has no visible mount point. | Yes. Routes on an embedded router are listed at the router's own paths, marked unresolved, with one `go-route-group-unresolved` gap per struct. |
> | **Go router wrapper types are read only when proven.** A repository type wrapping a router (Gitea's `web.Router`) is followed when its methods are proven, from their source, to forward to the router with the path passed through and to keep their group prefix and middleware in fields they restore. Group bodies given as named functions, wrappers with two routers, wrappers of wrappers and combos in another package are not followed. A variadic handler list is read with the handler last. | Yes. A call of an unproven wrapper method is a `go-route-group-unresolved` gap naming the reason; routes its function arguments register are marked unresolved. Group middleware not proven to reach the routes is a `go-route-middleware-unproven` gap. Gitea: 1,634 endpoints, 7 gaps; API precision 0.94, recall 0.96 against its Swagger document. |
