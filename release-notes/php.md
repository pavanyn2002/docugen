# PHP endpoints (branch `v2/php`)

Notes for the integrator: what changed, proposed CHANGELOG and documentation
text, benchmark results, and everything to check when merging.

Commits (on top of `release/2.0.0` at `98acee7`):

- `149591e` feat(laravel): read Laravel routes and controllers from the PHP syntax tree
- `4c20169` test(laravel): cover the syntax-tree reader's new declarations, controllers and mounts
- `d6a02ac` feat(symfony): read Symfony routes, controller guards and security.yaml access rules
- `28c3e7a` test(bench): measure Laravel endpoints on firefly-iii against its API documentation
- (this file) docs: PHP release notes

## Proposed CHANGELOG entries

### Changed

- **Laravel routes are read from the PHP syntax tree** (tree-sitter), not by
  pattern matching. Rows are now `ast`, high certainty. Everything the old
  reader handled still works: verbs, `any`, `match`, resources and API
  resources with `only` / `except` / `parameters` / `names`, groups as
  closures or files, `controller()` groups, `prefix()->group(base_path(...))`,
  `RouteServiceProvider`, `bootstrap/app.php` `withRouting(api:, apiPrefix:)`,
  invokable / `[X::class, 'm']` / `'X@m'` / closure actions, `view` and
  `redirect`, `where` (ignored), `withoutMiddleware`, `can()` and
  `middleware('can:...')`, route model binding parameters, `Route::fallback`,
  and loops over literal route arrays. Middleware aliases are shown as
  written (`auth:sanctum`, `can:update,post`); a middleware class is shown by
  its short name.
- **Laravel: more of what an application declares is followed.**
  `withRouting(using: fn () => ...)` and other static calls into the
  application's own route-registering methods are followed with their
  arguments bound (koel: 217 routes that had an unresolved mount path now have
  a resolved one); `$this->loadRoutesFrom(...)`; variables assigned once in a
  route file; action arrays with `uses` / `middleware` keys; a bare class
  string as an invokable controller; `Route::singleton` / `apiSingleton`
  (`creatable`, `destroyable`); `shallow()`; `middlewareFor` /
  `withoutMiddlewareFor`; `{post:slug}` binding fields (documented as
  `{post}`); the `/up` health route and the `GET|POST /broadcasting/auth`
  routes that `withRouting(health:)`, `withRouting(channels:)`,
  `withBroadcasting()` and `Broadcast::routes()` register.
- **Laravel controllers add their own guards to their routes:** constructor
  `$this->middleware(...)->only(...)/except(...)`, Laravel 11
  `HasMiddleware::middleware()` with `new Middleware(...)`, `#[Middleware]` /
  `#[Authorize]` attributes, and `authorizeResource()` (a
  `can:<ability>,<model>` label per resource action). Inherited actions and
  parent-class middleware are followed. A closure used as controller
  middleware is a `laravel-controller-closure-middleware` gap at its line.
- **Laravel request and response shapes, by name:** a `FormRequest`
  type-hinted on the action is the request shape (kind `form-request`); an
  action whose every return is the same `JsonResource` / `ResourceCollection`
  (`new X(...)`, `X::make(...)`, `X::collection(...)`) is the response shape
  (kind `json-resource` / `json-resource-collection`). The shape's `source`
  points at the class file, where `rules()` / `toArray()` live; fields are not
  expanded.
- **Laravel: unread route registrations are reported.** An unknown
  `Route::...` chain link, a `$router->get(...)`-style call in a route file,
  `Auth::routes()` and spatie/laravel-route-attributes are gaps instead of
  silent misses.

### Added

- **Symfony endpoints.** Routes are what the route configuration loads:
  `config/routes/*.{yaml,xml,php}` then `config/routes.{yaml,xml,php}`
  (explicit routes, and imports with `prefix`, `name_prefix`, `requirements`,
  `defaults`, `trailing_slash_on_root`, localized prefixes and `when@prod`),
  and the `#[Route]` attributes or legacy `@Route` annotations of the
  controllers those imports load (class prefixes, localized paths, inherited
  actions, invokable controllers, inline `{id<\d+>}` / `{page?1}` /
  `{id:post}` placeholders). A route with the same name as an earlier one
  replaces it, as Symfony's router does. Guards: `#[IsGranted]` /
  `@IsGranted` (with `subject`), `#[Security]` / `@Security`, an
  unconditional `denyAccessUnlessGranted()` at the top of the action, and the
  firewall and first matching `access_control` rule of
  `config/packages/security.yaml`, matched with Symfony's unanchored regular
  expressions (`symfony-security: ROLE_ADMIN`,
  `symfony-security: PUBLIC_ACCESS`, `firewall: dev (security disabled)`,
  `firewall: none (access_control not enforced)`). `#[MapRequestPayload]`
  names the request shape. API Platform resources, FOSRestBundle route
  attributes, routes loaded from bundles or services, `env:`-limited routes
  and controllers that no import loads are reported as gaps. Symfony is no
  longer listed as "recognised, not read".

## Proposed text for `docs/supported-stacks.md`

1. In the **API endpoints** row, replace `**PHP:** Laravel routes.` with:

   > **PHP:** Laravel routes and controller middleware, Symfony routes (`#[Route]`, `@Route`, YAML / XML / PHP route files).

2. In the authentication paragraph, replace `Laravel route middleware, and ASP.NET`
   with:

   > Laravel route and controller middleware (constructor `middleware()`,
   > `HasMiddleware`, `#[Middleware]`, `authorizeResource()`), Symfony
   > `#[IsGranted]` / `#[Security]` and `security.yaml` firewalls and
   > `access_control` rules, and ASP.NET

3. In **How each language is read**, add `PHP routes` to the syntax-tree row
   and remove `PHP` from the pattern-matching row (the PHP schema and jobs
   readers still use pattern matching; if the row is per reader, say
   "PHP migrations and jobs" there instead):

   > | PHP routes (Laravel, Symfony) | The PHP syntax tree (tree-sitter) | `ast`, high certainty |

4. In **Recognised, not yet read**, remove `Symfony, ` from the Web and API list.

5. In **Known limits of the readers**, replace the Laravel bullet with:

   > - **Laravel:** migrations are folded in filename order; raw SQL and unknown
   >   Blueprint methods are gaps. Lumen-style `$router->get(...)`,
   >   `Auth::routes()`, spatie/laravel-route-attributes and route files whose
   >   path is computed at runtime (koel's API-version header) are gaps. A
   >   closure used as middleware has no name to list and is a gap. Broadcast
   >   channels (`routes/channels.php`) are not listed; their authorisation
   >   endpoint `/broadcasting/auth` is.
   > - **Symfony:** routes from bundles and services (`@SomeBundle/...`,
   >   `type: service`, API Platform), FOSRestBundle route attributes and
   >   `RoutingConfigurator::collection()` are gaps. Only the `prod`
   >   environment is documented (`when@dev`, `env: 'dev'` are skipped, the
   >   latter with a gap). `security.php` / `security.xml` are not read (gap).
   >   `access_control` and firewall patterns are matched against each route
   >   path with its placeholders set to their default, to each alternative of
   >   a literal requirement (`en|fr`), or to sample values; when the values
   >   disagree the label reads `symfony-security: depends on {_locale} (...)`.
   >   Rules that depend on host, IP, port or a request matcher are shown with
   >   their condition. Doctrine entities and console commands are not read.

6. In **Measured on real repositories**, add:

   > | symfony/demo | Symfony | 20 of 20 (18 `#[Route]` attributes and 1 YAML route; every route and guard checked by hand) | n/a |

## Proposed text for `docs/engineering/KNOWN-LIMITATIONS.md`

1. In the **Heuristic readers** row, remove `PHP` from "Python, Java, Kotlin,
   Go, Ruby, PHP and C#" only if the schema and jobs PHP readers are also
   moved by then; otherwise append: "PHP routes (Laravel, Symfony) are read
   from the syntax tree since 2.0 and are `ast`, high certainty."

2. Add a row after the Laravel `artisan` row:

   > | **Symfony guards are what the configuration proves.** `security.yaml` `access_control` and firewall patterns are matched against each documented route with sample values for its placeholders (its default, the alternatives of a literal requirement, or `1` / `en` / `item`). A rule that only some placeholder values reach is shown as `symfony-security: depends on {...}`. Voters, `allow_if` expressions and `#[IsGranted]` attributes are listed, not evaluated. | Yes: `symfony-access-control-sampled` when a default was used for matching, `symfony-access-control-unresolved` for a pattern that does not compile, `symfony-security-config-not-read` for a non-YAML security file. |

3. In the **Guards are what the code declares** row, append: "Laravel
   controller-level middleware is read (since 2.0); a closure registered as
   middleware is a `laravel-controller-closure-middleware` gap."

## Benchmarks

### Ground truth (bench/manifest.json)

| Repository | Commit | Truth | Endpoints | Precision | Recall |
|---|---|---|---|---|---|
| firefly-iii/firefly-iii (Laravel) | `c7d1adf` (tag v6.7.8) | firefly-iii/api-docs `599501f`, `dist/firefly-iii-v6.7.8-v1.yaml`, base `/api` | 244 in truth, 247 extracted under `/api`, 244 matched | 0.9879 | 1 |

Why the truth is independent: the api-docs repository is Firefly III's
OpenAPI documentation, maintained by hand as YAML fragments in its own
repository and concatenated into `dist/` per release. It is not generated from
the routes, and docgen played no part in it. The 3 extracted routes it lacks
are real, uncommented declarations in `routes/api.php`:
`GET /api/v1/insight/expense/subscription` and `/no-subscription` (aliases of
`/bill` and `/no-bill`, same controller actions) and
`GET /api/v1/preferences-list/{preferenceList}`. The 393 extracted routes
outside `/api` (web UI, OAuth, `/up`, `/broadcasting/auth`) are counted as
`outsideSpecBase`, not scored. The old regex reader scores the same on paths
(0.9879 / 1); the new reader's gains on this repository are handlers, guards
and shapes (see the differential below).

New in the bench: `bench/truth/openapi_yaml_operations.py` (standard library
only: reads the block-style keys of `paths:`, stops with an error on anything
else, so it never returns a partial answer) and a `truthRepository` option in
`bench/run.mjs` that checks out a second pinned repository for the truth file.
The other checks are unchanged; `truth()` behaves as before when
`truthRepository` is absent.

Run: `node bench/run.mjs --only firefly-iii` (extract 17.6 to 18.5 s).

### Hand-verified Symfony routes (no committed spec exists)

- **symfony/demo** (all routes): 20 entries for 15 method-level `#[Route]`
  attributes under 3 class prefixes plus the YAML `homepage` route, every
  path, method and guard checked against the source: 20 of 20 correct.
  `GET /{_locale}/admin/post/` appears twice because `Admin\BlogController::index`
  carries two `#[Route('/')]` attributes (`admin_index`, `admin_post_index`);
  the dispatcher records the existing `duplicate-endpoint` gap. Routes from
  `security.route_loader.logout` (service) and LiveComponentBundle are gaps.
- **kimai/kimai** (sample): 31 entries (every 12th of 366) checked against the
  controllers and `security.yaml`: 31 of 31 correct (path with class prefix
  and import prefix, methods, `#[IsGranted]` labels including
  `expression(...)`, and the `access_control` label). Coverage: the 366
  entries come from 275 distinct declarations = all 268 method-level
  `#[Route]` attributes in the imported directories plus the 7 YAML routes.

Together: 51 hand-verified routes, 51 correct.

## Differential check (old reader against new, real repositories)

Old = `release/2.0.0` as found (`dist-old`, built from it); new = this branch.
Both ran `docgen sync` on the same scratch clone; snapshots compared with
`docgen diff --from old --to new --json`.

| Repository | Endpoints old → new | Wall time old → new (full `sync`) | Reader alone (new) |
|---|---|---|---|
| koel/koel | 319 → 322 | 24.4 s → 24.3 s | 2.0 s |
| firefly-iii/firefly-iii (v6.7.15) | 642 → 645 | 14.2 s → 18.5 s | 3.4 s |
| symfony/demo | 0 → 20 | 3.2 s → 3.8 s | 0.8 s |
| kimai/kimai | 0 → 366 | 6.4 s → 11.0 s | 3.4 s |

Every difference, explained:

**koel** (diff: 252 breaking, 3 additive, 220 info):
- +3 endpoints: `GET|POST /broadcasting/auth` (from `withRouting(channels:)`
  in `bootstrap/app.php`; deduplicated against `BroadcastServiceProvider`) and
  `GET /{fallbackPlaceholder}` (`Route::fallback` in `routes/web.base.php:35`).
- 217 "now has a statically resolved mount path": the old reader could not
  follow `withRouting(using: fn () => RouteServiceProvider::loadVersionAwareRoutes('web'))`;
  the new one follows the static call with `$type` bound and evaluates
  `base_path(sprintf('routes/%s.base.php', $type))`.
- 174 request shapes and 78 response shapes newly named (FormRequest
  type-hints, JsonResource returns); `docgen diff` classifies a shape going
  from "(undeclared)" to a name as `breaking` (see integrator note 1).
- Gaps: `laravel-route-file-mount-unresolved` 2 → 0 and
  `laravel-route-file-unresolved` 2 → 1 (the same `using:` fix; the one left
  is `$routeFile`, chosen at runtime from the `X-Api-Version` header, which is
  correct to leave unresolved); `laravel-middleware-unresolved` 3 → 1 (the
  `withoutMiddleware($sessionMiddleware)` pair now resolves through the
  once-assigned variable; the remaining one is `Arr::wrap($featureMiddleware[$endpoint] ?? [])`
  in `routes/subsonic.php`, reported once per line instead of once per
  unrolled loop value).

**firefly-iii** (diff: 239 breaking, 3 additive, 2 info):
- +3 endpoints: `GET|POST /broadcasting/auth` (`BroadcastServiceProvider`) and
  `GET /up` (`withRouting(health: '/up')`).
- 630 handlers newly linked: routes declared as `['uses' => 'X@m', 'as' => ...]`
  arrays, which the old reader did not resolve to a controller method.
- 56 guard additions from controller constructors, for example
  `HomeController`'s `$this->middleware(Installer::class)` (shown as
  `Installer`) and the `IsDemoUser` / `ApiDemoUser` middleware; verified in
  source. `docgen diff` reports added guards as `breaking`.
- 183 request shapes newly named (FormRequest type-hints).
- Gaps: `laravel-controller-middleware-unresolved` 2 → 0 and
  `laravel-controller-closure-middleware` 0 → 229. The two old gaps were the
  base controllers' constructor closures; the new kind names what they are
  (a closure, which has no name to list) and is reported for every controller
  that registers one in its constructor (Firefly's pattern for loading
  repositories per request), so none is silent. This is noisy but accurate;
  see integrator note 3.

**symfony/demo** and **kimai**: everything is new (the old build had no
Symfony reader). Gaps: symfony/demo has 2 `symfony-route-import-not-read`
(logout service loader, LiveComponentBundle), 1 `symfony-access-control-sampled`
and 1 `duplicate-endpoint` (above); kimai has 1
`symfony-access-control-sampled`. The wall-time increase on kimai (6.4 s → 11.0 s)
is the new reader (3.4 s: 366 routes, security matching per route) plus the
rest of the pipeline now having endpoints to render and diff.

## Changed existing tests (and why)

- `tests/laravel.test.ts`, `tests/laravel-route-loops.test.ts`: added
  `beforeAll(() => loadGrammar('php'))`. `evaluateLaravelRoutes` is
  synchronous and reads the syntax tree, so the grammar must be loaded first;
  no expectation changed.
- `tests/laravel.test.ts`, "is deterministic and low certainty" renamed to "is
  deterministic and read from the syntax tree": the old expectation
  (`certainty: 'low'`, `extractionMethod: 'regex'`) described the regex
  reader; rows are now `ast` / `high`. Determinism is still asserted.

New tests: `tests/laravel-tree.test.ts` (19) and `tests/symfony.test.ts` (25).
The 34 pre-existing Laravel tests pass unchanged apart from the above.

## Decisions the integrator should know

1. **Shape and guard additions show as `breaking` in `docgen diff`.** That is
   `src/drift/*` policy, not changed here: a repository that upgrades sees
   "request shape changed from (undeclared) to X" and "now also runs Y". The
   drift owner may want "(undeclared) → named" to be `info`.
2. **Broadcast channels are not `EVENT` entries.** `Broadcast::channel(...)`
   callbacks authorise a subscription during the `/broadcasting/auth` HTTP
   request; no message on the socket is handled by application code, so they
   do not fit the brief's `EVENT` (a message handled on a persistent
   connection). The auth endpoint is documented instead. Reasoning is in the
   doc comment of `laravel-mounts.ts`.
3. **Closure middleware gaps are per controller** (229 on firefly-iii). If the
   integrator prefers fewer, they could be folded into one gap per
   directory; I kept one per site so each is a link to code.
4. **Middleware aliases are shown as written, not expanded** to classes
   (`auth:sanctum`, not the guard class); a class reference is shown by its
   short name. Expanding `Kernel::$middlewareAliases` would be a guess for
   packages that register aliases at runtime.
5. **Binding fields are normalised:** Laravel `{post:slug}` and Symfony
   `{id:post}` / `{id<\d+>}` / `{page?1}` are documented as `{post}`, `{id}`,
   `{page}`, matching the path the router serves.
6. **Symfony trailing slashes are kept** (`GET /{_locale}/blog/`): Symfony
   serves `/blog/` and `/blog` as different routes (the second redirects), so
   the path is the declared one.
7. **Symfony only documents what an import loads.** A controller with
   `#[Route]` that no route configuration imports is not served; it is a
   `symfony-routes-not-imported` gap, not an entry.
8. **Stack detection:** the Symfony signature now `covers: ['endpoints']`, so
   it leaves `stack.unsupported`; its note becomes "Doctrine entities and
   console commands are not extracted." Because the note is shown only for
   unsupported stacks, Doctrine entities and commands are no longer warned
   about on the schema and jobs pages. The render pages' coverage predicates
   (`src/render/pages/api.ts`, `routes.ts`) list framework ids explicitly and
   were not touched (outside my area); `symfony` is not in them, which matches
   the old behaviour.
9. **No change to `src/types/*`.** New shape kinds are strings in the existing
   `ShapeRef.kind`: `form-request`, `json-resource`,
   `json-resource-collection`, `symfony-request-payload`.
10. **Old text helpers kept.** `src/extract/php-source.ts` is no longer
    imported by the endpoint readers but is still used by the Laravel
    migrations and jobs readers; not deleted.
11. **Not executed:** route files, providers, controllers and config are only
    parsed. `%param%` in Symfony config resolves only scalar `parameters:`
    from `config/services.yaml` and `config/packages/*.yaml`, plus
    `kernel.project_dir`.

## Not finished

- **API Platform**: not cheap to do right (operations come from resource
  metadata, state providers and `formats` config); reported as
  `symfony-api-platform-not-read` per resource class instead.
- **FOSRestBundle route attributes** (`#[Rest\Get]` etc.): gap
  `symfony-route-declaration-not-read`.
- **Symfony security in PHP or XML** (`security.php`): gap
  `symfony-security-config-not-read`.

## Files touched outside the PHP area

- `packages/docgen/src/extract/endpoints/index.ts`: import and one line in the
  `rails` / `laravel` / `aspnet` loop for `symfony`; "Symfony" added to the
  "no endpoint source detected" message.
- `packages/docgen/src/detect/signatures.ts`: Symfony `covers: ['endpoints']`
  and its note.
- `bench/run.mjs` (`truthRepository`, YAML script registered as a spec
  script), `bench/manifest.json` (firefly-iii entry), `bench/README.md` (check
  table), `bench/truth/openapi_yaml_operations.py` (new).
