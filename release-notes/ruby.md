# Ruby endpoints on syntax trees: release notes for 2.0.0

Branch `v2/ruby`, from `release/2.0.0`. The Ruby endpoint readers (Rails
routes and controllers, plus new Grape, Sinatra and ActionCable readers) now
read tree-sitter syntax trees. Every entry is `extractionMethod: 'ast'`,
certainty `high`. Anything that cannot be read from the code is a gap.

## Proposed CHANGELOG entries (2.0.0)

### Added

- **Ruby endpoints are read from syntax trees.** Rails routes and controllers
  used to be read by pattern matching (`~heuristic`, low certainty). They are
  now read from a Ruby syntax tree, with the scoping rules of ActionDispatch's
  route mapper, so entries are high certainty.
  - **Routes:**
    - `resources` / `resource` with `only:` / `except:`, nesting, `member` /
      `collection` (also one-line `{ }` blocks), `shallow: true` with
      Rails' shallow paths, `param:`, `path:`, `module:`, `as:`;
    - `namespace`, `scope` (path, `module:`, `as:`, `only:` / `except:`),
      `with_options`, `concern` / `concerns:` (per draw block, as Rails
      keeps them), `match … via:`, verb helpers with `to:`, `=>` and
      `controller#action`, `root`, `draw(:name)`, `defaults`;
    - `constraints`, `authenticated` and `unauthenticated` blocks mark routes
      as request-constrained; Devise `authenticate :user` adds a guard;
    - loops over literal arrays and hashes are unrolled
      (`%w[a b].each`, `{ "x" => "c#a" }.each do |path, action|`,
      `each_with_index`);
    - a draw-level `def patch(*) end` (Discourse) silences that verb, as it
      does in Rails;
    - routes passed as a proc (`routes.prepend(&Blog::Routes::DRAW)`,
      `instance_exec(&ARTICLES)`) are read where the proc is declared;
    - `mount Engine => '/x'` follows an engine in the repository (including
      `isolate_namespace` and plugin engines appended from `plugin.rb`);
      a gem's engine or Rack app is one `ALL` route plus a gap;
    - `direct` / `resolve` are ignored; routes inside a conditional are kept
      and noted with a `rails-conditional-routes` gap.
  - **Controller guards:** `before_action` and its aliases, `prepend_*`,
    `skip_*` (with `only:` / `except:`; a conditional skip leaves the guard
    listed), lambda and block filters named by what they call
    (`doorkeeper_authorize! :read`), filters inside `with_options`,
    inheritance across files (case-insensitive class lookup for acronym
    inflections such as `ActivityPub`), concerns with `included do`, Pundit
    `authorize` and `after_action :verify_authorized`, CanCanCan
    `load_and_authorize_resource` / `authorize_resource` /
    `check_authorization`, and `http_basic_authenticate_with`.
    `protect_from_forgery` is not a guard. Only a public method is a handler.
  - **Strong parameters:** the request shape is named after the strong-params
    helper the action calls (`user_params`), or the inline call
    (`params.require(:user)`), with `kind: 'strong-params'`.
  - **Grape:** `prefix`, `version … using: :path`, `namespace` / `resource` /
    `group` / `segment` / `route_param`, `mount` (stacked mount paths,
    constants as paths), `before` / `before_validation` filters and
    `http_basic` / `http_digest` / `auth` as guards, `use` middleware.
    A Grape API mounted from Rails routes or `config.ru` gets that prefix.
  - **Sinatra:** classic and modular (`Sinatra::Base`) applications,
    sinatra-contrib `namespace`, `before` filters matched by pattern,
    `config.ru` `map` / `run` / `Rack::URLMap` / `Rack::Cascade`, Rails
    mounts and WEBrick `mount '/x', Rackup::Handler::WEBrick, App`.
  - **ActionCable:** `mount ActionCable.server => '/cable'` (or a literal
    `config.action_cable.mount_path`) is a `WS` entry with protocol
    `actioncable`; each public channel method other than `subscribed` /
    `unsubscribed` is an `EVENT` named `<mount>#Channel.method`.
    `reject_unauthorized_connection` and `reject` in `subscribed` are guards.
  - **Measured:** forem's `/api` against its rswag OpenAPI document:
    151 of 163 operations (recall 0.93); the 12 others are two regex-
    constrained pattern routes that docgen lists as the pattern.
- **Stack detection:** Sinatra and Grape are documented (they were
  "recognised, not read"). Hanami is now recognised and listed as not read.

### Changed

- Rails endpoints are `ast` / high certainty instead of `regex` / low.
- A mount of a gem engine or Rack app (`mount Sidekiq::Web => '/sidekiq'`) is
  now an `ALL /sidekiq` entry, with the `rails-mounted-engine-not-extracted`
  gap saying what is behind it is not read. Before, it was a gap only.
- Routes Rails generates for canonical actions in `collection` / `member`
  blocks no longer carry the action name (`delete :destroy` inside
  `collection` is `DELETE /inbox_members`), and `resources` declared inside a
  `collection` block are no longer nested under the parent's id. Both match
  `rails routes`.

### New gap kinds

`rails-conditional-routes`, `rails-routes-helper-method-not-followed`,
`rails-route-call-not-understood`, `rails-route-block-not-understood`,
`rails-dynamic-routes-not-extracted`, `rails-engine-routes-mount-unknown`,
`rails-routes-block-not-followed`, `rails-route-path-unresolved`,
`grape-api-mount-unknown`, `grape-prefix-unresolved`,
`grape-version-unresolved`, `grape-namespace-unresolved`,
`grape-mount-not-followed`, `grape-route-unresolved`,
`grape-route-path-unresolved`, `grape-conditional-routes`,
`grape-block-not-understood`, `grape-swagger-routes-not-extracted`,
`sinatra-app-mount-unknown` (and the Sinatra counterparts of the Grape kinds
in `src/extract/endpoints/sinatra.ts`). Existing kinds keep their names:
`rails-devise-routes-not-extracted`, `rails-route-macro-not-extracted`,
`rails-mounted-engine-not-extracted`, `rails-scope-prefix-unresolved`,
`rails-drawn-routes-unresolved`.

## Proposed changes to `docs/supported-stacks.md`

In the **API endpoints** row, replace `**Ruby:** Rails routes.` with:

> **Ruby:** Rails routes and engines, Grape, Sinatra, ActionCable channels.

In the guard paragraph, replace `Rails \`before_action\`,` with:

> Rails `before_action` chains (with Pundit, CanCanCan and
> `http_basic_authenticate_with`), Grape and Sinatra `before` filters,

In **How each language is read**, remove Ruby from the heuristic row and add
it to the syntax-tree row. If the other 2.0 areas land too, the row becomes:

> | Ruby | tree-sitter syntax tree | `ast`, high certainty |

In **Recognised, not yet read**, remove `Sinatra, ` from the Web and API list
and add `Hanami` to it.

Replace the **Rails** bullet in **Known limits of the readers** with:

> - **Rails, Grape, Sinatra:** routes from `devise_for` and other gem route
>   macros (`use_doorkeeper`, `ActiveAdmin.routes`) are gaps. A gem's mounted
>   engine or Rack app is listed as one route with a gap; an engine in the
>   repository is followed through its mount. Routes generated by a loop over
>   a value that is not a literal, or declared through a helper method defined
>   in the routes file, are gaps. A controller filter is listed in
>   declaration order; Rails' `prepend_before_action` is honoured, but a
>   module prepended at runtime (`prepend_mod_with`) is not read. Only the
>   first strong-params helper an action calls names its request shape.
>   Grape `params` blocks and grape-swagger routes are not read. A Sinatra
>   filter's label names its pattern (`authenticate! (before /admin/*)`).
>   The schema comes from `db/schema.rb`; migrations are never replayed, so a
>   repository without that file gets a gap instead of tables.
> - **ActionCable:** a channel's actions are its public methods declared in
>   that class; methods inherited from another channel class are not listed.
>   The default `/cable` mount is not assumed: without a `mount` or a literal
>   `config.action_cable.mount_path`, events are named `#Channel.method`.

## Proposed change to `docs/engineering/KNOWN-LIMITATIONS.md`

In the **Heuristic readers** row, remove Ruby from the list of heuristic
languages (the row reads "Python, Java, Kotlin, Go, PHP and C#" if only this
area lands). No new cross-reader limit.

## Tests

- New: `tests/ruby-routes.test.ts` (19 tests: shallow paths, namespace
  shallow path, scope only/except precedence, scope path/module/as,
  `def patch` silencing, helper-method gap, literal loops, dynamic loop gap,
  unknown call gap, conditional gap only when routes were added,
  `direct`/`resolve`, one-line member/collection blocks, concerns with
  collection blocks, `with_options` through the block variable, Devise
  `authenticate` with a mount, unresolved mount path, `scope path: nil`,
  `each_with_index`, `**{…}.merge(…)` options).
- New: `tests/ruby-endpoints.test.ts` (20 tests: controller chains across
  files, concerns, prepend, skip, Pundit, CanCanCan, http_basic,
  `with_options` filters, strong params helper and inline, inherited handler,
  a block filter that does not replace a named one, private method not a
  handler; in-repo engine through its mount with
  `isolate_namespace`; plugin `routes.append` mounting its engine; proc
  constants with `instance_exec`; engine drawn by relative name; unfollowable
  draw value; gem mount; unmounted engine; Grape prefix/version/namespace/
  route_param/mount/before/http_basic, Grape inside Rails, unmounted Grape,
  grape-swagger gap; Sinatra classic with pattern filters, modular with
  namespace under `config.ru` `map`, WEBrick mount, unmounted app;
  ActionCable mount, events and reject guards, no assumed `/cable`).
- New in `tests/detect.test.ts`: Sinatra and Grape are documented, not
  unsupported.

### Existing tests changed, and why

- `tests/rails.test.ts`: loads the Ruby grammar in `beforeAll`. The routes
  evaluator is synchronous and needs the WebAssembly grammar loaded first.
  No expectation changed for this.
- `tests/rails.test.ts`, "reports mounted engines and devise instead of
  inventing their routes": the old expectation was no routes and a
  `rails-mounted-engine-not-extracted` gap from the routes evaluator. Rails
  serves the mount point for every verb, so `mount Sidekiq::Web => '/sidekiq'`
  is a real route. The evaluator now returns `ALL /sidekiq` with
  `mount: 'Sidekiq::Web'`, and the repository reader adds the gap. Only the
  repository reader knows whether the engine is in the repository and can be
  followed. The test checks the route and the Devise gap. The gem-mount gap is
  checked in `ruby-endpoints.test.ts`.
- `tests/rails.test.ts`, "is deterministic and marks everything low
  certainty", is renamed to "… as read from the syntax tree". It now expects
  `high` / `ast`. That is the point of the change.
- `tests/detect.test.ts`, "detects an entirely unsupported stack…": the
  fixture `tests/fixtures/unsupported-stack/Gemfile` named Sinatra as its
  unsupported framework. Sinatra is read now, so the fixture names Hanami
  (still not read), and the test expects `hanami`.
- `tests/render.test.ts`, "warns on a page whose technology docgen cannot
  read": same fixture. It expects `Hanami` in the README warning instead of
  `Sinatra`.

## Differential check on real repositories

Old: `release/2.0.0` as found, built from `git archive`. New: this branch.
Both were run as a full `docgen extract` with
`NODE_OPTIONS=--max-old-space-size=3072`, and the `snapshot.json` files were
compared. Wall time is for the whole extract, all extractors, on a shared
laptop under heavy memory pressure from other sessions (0.7 to 2.4 GB commit free), so treat differences of a few seconds as noise. New times are from the final build.

| Repository | Endpoints old → new | Unresolved prefix | With guards | Request shapes | Endpoint gaps old → new | Wall time old → new |
|---|---|---|---|---|---|---|
| mastodon/mastodon | 783 → 800 | 0 → 0 | 731 → 747 | 0 → 127 | 5 → 6 | 30.5 s → 19.7 s |
| forem/forem | 1038 → 1048 | 0 → 0 | 971 → 980 | 0 → 164 | 86 → 17 | 30.3 s → 20.2 s |
| chatwoot/chatwoot | 822 → 825 | 0 → 0 | 585 → 765 | 0 → 204 | 16 → 25 | 41.1 s → 27.5 s |
| discourse/discourse | 1712 → 2098 | 1712 → 4 | 1041 → 2037 | 0 → 208 | 97 → 29 | 135.0 s → 127.9 s (149.1 s in an earlier, memory-starved run) |
| openware/peatio (Grape in Rails) | 1 → 156 | 1 → 0 | 0 → 155 | 0 → 0 | 3 → 5 | 4.5 s → 4.4 s |
| jekyll/jekyll-admin (Sinatra) | 0 → 28 | 0 → 0 | 0 → 0 | 0 → 0 | 0 → 0 | 6.1 s → 5.6 s |

All new entries are `ast` / high. The Ruby endpoint reader on its own takes
about 0.1 s (jekyll-admin), 0.9 s (peatio) and 6 s (discourse); the rest of
the wall time is the other extractors.

Every difference, by repository. In the `snapshot.json` comparison a key
changes when a route gains or loses a duplicate (the key then carries
`[app] @ file #n`), so such renames are counted as "removed + added" by a
plain key diff. They were matched by method and path before being classed.

**mastodon (17 added, 0 removed).**
- +3 mount entries: `letter_opener_web` (under `if Rails.env.development?`,
  noted by a `rails-conditional-routes` gap), and `pghero` and `sidekiq`
  inside `authenticate :user, ->(...)`, which carry the `authenticate :user`
  guard.
- +2 routes from one-line blocks the old pattern reader missed:
  `member { get :player }` (config/routes.rb:202) and
  `member { get :download, format: false }` (:229).
- +12 `POST /admin/*/batch` routes from
  `concern :batch do collection { post :batch } end`
  (config/routes/admin.rb:11), applied through `concerns: :batch`.
- Guards gained:
  - `verify_authorized` on 311 routes (Pundit `after_action`);
  - `authorize` on 321 (inline in the action);
  - the lambda filters the old reader dropped silently, such as
    `doorkeeper_authorize! :read, :'read:accounts'` and
    `authorize_if_got_token! :read, :'read:statuses'`;
  - the inherited `ApplicationController` chain on 23 ActivityPub routes. The
    old reader looked for `Activitypub::…`, but the class is
    `ActivityPub::…`.
- `GET /api/v2/search` keeps `query_pagination_error (conditional)` and
  `remote_resolve_error (conditional)`, which are declared inside
  `with_options unless: :user_signed_in?` (search_controller.rb:12).
- The two `GET /ap/users/:account_id/collections/:id` routes swapped their
  `#1` / `#2` keys. Rails draws the resource block before its concerns, so
  `CollectionsController` (routes.rb:129) comes before the concern's
  `ActivityPub::CollectionsController` (:108). The old order was reversed,
  and the old ActivityPub entry lacked the inherited chain.
- Request shapes are named on 127 endpoints.
- No route or guard was lost. After label-level comparison, the only
  "removed" labels were the swapped duplicate above.

**forem (12 added, 2 removed; net +10).**
- −2 / +2: `resources :devices` inside `collection do … end` under
  `resources :users` (routes.rb:252). In Rails a collection scope is not a
  resource scope, so `resources` does not nest: the routes are
  `POST /users/devices` and `DELETE /users/devices/:id`. The old reader
  put them under `/users/:user_id/devices`.
- +4: `/p/welcome`, `/p/editor_guide`, `/p/publishing_from_rss_guide`,
  `/p/markdown_basics`, from `pages_actions.each` over a frozen literal list
  (routes.rb:565).
- +6 mount entries: blazer, pghero, sidekiq, feature_flags and abtests
  under `authenticate :user`, and `/ahoy`.
- Guards gained `verify_authorized` (494 routes, Pundit) and `authorize`
  (135).
- `duplicate-endpoint` warnings went from 70 to 1. `config/routes/api.rb` is
  drawn twice, under `scope module: :v1, constraints: ApiConstraints…` and
  `scope module: :v0, constraints: ApiConstraints…` (routes.rb:80, :190).
  Both copies are request-constrained, so they do not compete. The old reader
  did not carry a scope's `constraints:` into a drawn file.
- One new `rails-route-call-not-understood` gap, for `use Rack::Protection`
  inside `Sidekiq::Web.class_eval` (config/routes/admin.rb:13), which
  configures middleware and declares no route.

**chatwoot (12 added, 9 removed; net +3).**
- `collection do delete :destroy; patch :update end` (routes.rb:391, :413,
  and others): `destroy` and `update` are canonical actions, and Rails'
  `path_for_action` adds no action segment for them. So the routes are
  `DELETE /inbox_members` and `PATCH /inbox_members`, not `…/destroy` and
  `…/update`. That covers 8 of the removals and 8 of the additions.
- `post :call, on: :member, to: 'calls#create' if ChatwootApp.enterprise?`
  (routes.rb:298) is a member route of `contacts`:
  `/contacts/:id/call`, not `/contacts/:contact_id/call`. It is conditional,
  so it is noted.
- +2 mounts (`/bot`, `/monitoring/sidekiq`) and
  `EVENT #RoomChannel.update_presence`. chatwoot sets no literal cable mount,
  so the default `/cable` is not assumed.
- Guard labels that were dropped:
  - `check_authorization` on `GET /inboxes/:id/health` and
    `POST …/register_webhook`. The included concern
    `InboxHealthManagement` runs `skip_before_action :check_authorization,
    only: [:health, :register_webhook]` in `included do`
    (concerns/inbox_health_management.rb:5), so the drop is correct.
  - No other guard was lost. A first run of this branch dropped
    `set_resource` and `validate_platform_app_permissible` from
    `Platform::Api::V1::UsersController#destroy`. The subclass's
    `before_action(only: [:login, :token]) { set_resource }` had been taken as
    a redeclaration of the parent's `before_action :set_resource`. Rails keeps
    a block as its own callback, so that was fixed (commit `9ab3ce5`, with a
    test).
- One reorder: `prepend_before_action :verify_slack_signature!`
  (integrations/webhooks_controller.rb:2) now runs first, as in Rails.
- 180 more routes have guards, because controllers under
  `enterprise/app/controllers` are now found (`Api::V1::Accounts::BaseController`
  chains such as `current_account`, and `check_authorization(…)` lambdas).
- `rails-conditional-routes` went from 7 to 16: each conditional that adds
  routes is noted, including modifier `if` on a single route.

**discourse (net +386; see below for what moved).**
- PATCH: −33. `def patch(*) end # Disable PATCH requests` sits at the top of
  the draw block (routes.rb:13). In Rails that replaces the Mapper's `patch`,
  so `resources` and explicit `patch` calls register nothing. The old reader
  listed 33 PATCH routes that Rails does not serve.
- Unresolved: 1712 → 4.
  - Core routes sit inside `scope path: nil, constraints: …`
    (routes.rb:83, :110, :117). `path: nil` is no prefix. The old reader
    marked every route under it as unresolved.
  - Plugin engines are now read under their mounts, for example
    `mount ::Chat::Engine, at: "/chat"`, so the old `/api/channels` is now
    `/chat/api/channels`. Of the 338 old engine-at-its-own-path entries, all
    but one reappear under their mount prefix. The exception is
    `ai-concepts/:id/promote_to_tag`, now `…/promote-to-tag`, because the
    route declares `path: "promote-to-tag"`.
  - The 4 left are routes of the Slack, Telegram and Mattermost engines.
    They are mounted from a loop over a runtime list (`engines.each { |e| mount e[:engine], … }`),
    which is a gap, so they stay at their own paths and are marked.
- Collection-nested resources: `/admin/api/:api_id/keys…` and
  `…/web_hooks…` (12) are now `/admin/api/keys…`. These are
  `resources :keys` inside `collection do` of `resources :api`; see forem.
- New core routes:
  - the `%w[users u].each_with_index` block (routes.rb:733), which the old
    reader did not unroll: `/u/:username`, `/users/:username/preferences/…`
    and so on;
  - the Markdown hash loop at routes.rb:33 (`/latest`, `/hot`, `.:format`
    variants);
  - routes built with `post(**{ path => target }.merge(index == 1 ? { as: … } : {}))`
    (:748, :790, :798, :812, :827, :876).
- New plugin routes:
  - the blog plugin's `routes.prepend(&Blog::Routes::DRAW)`
    (plugins/blog/plugin.rb:142) and its `instance_exec(&ARTICLES)`;
  - its `mount Engine, at: "/"`;
  - `DiscourseChatIntegration::AdminEngine` and `PublicEngine`, drawn as
    `AdminEngine.routes.draw` inside `module DiscourseChatIntegration`.
- Remaining gaps:
  - 15 `rails-dynamic-routes-not-extracted`, for `Discourse.filters.each`,
    `TopTopic.periods.each` and plugin registries;
  - 7 conditional;
  - 4 gem mounts (Sidekiq, Logster);
  - 3 unmounted engines.
- 85 guard lists were reordered. `GroupsController` declares
  `prepend_before_action :add_noindex_header` (groups_controller.rb:25), so
  it now comes first. The old reader appended it.
- Wall time: 135 s → 128 s in the final run (149 s in an earlier run under memory pressure). The Ruby
  reader alone takes about 6 s for 2,098 routes.

**peatio (+155).**
- `mount API::Mount => API::Mount::PREFIX` (config/routes.rb:7) is followed
  into Grape: `PREFIX = '/api'`, then `mount API::V2::Mount => API_VERSION`
  (`'v2'`), then `mount Account::Mount => :account`, and so on.
- Guards come from `before { authenticate! }`; under admin it is
  `authenticate! (conditional)`, from
  `before { authenticate! unless request.path == … }`. The `use` middleware
  is listed too (`GrapeLogging::Middleware::RequestLogger`,
  `Management::JWTAuthenticationMiddleware`).
- The old single entry, `GET /swagger` from config/routes.rb:5, is kept.
- 3 `grape-swagger-routes-not-extracted` gaps, for `add_swagger_documentation`.

**jekyll-admin (+28).**
- The modular Sinatra app `JekyllAdmin::Server`, with namespaces in
  `lib/jekyll-admin/server/*.rb`.
- It is served at `/_api` through
  `@server.mount "/_api", Rackup::Handler::WEBrick, JekyllAdmin::Server`
  (lib/jekyll/commands/serve.rb:26), and `StaticServer` at `/admin`.

## Benchmark (ground truth)

`bench/manifest.json` adds **forem** at `7ce788240491ba7fbb56fc8597fb99586a1911bf`.
The truth is `swagger/v1/api_v1.json`, which rswag generates by running request
specs against the app. It is read by the existing
`bench/truth/openapi_operations.py` (JSON only, `python3 -I`), so no new truth
script was needed.

`bench/run.mjs` gains two optional check settings. Existing entries are
unaffected:
- `endpointPaths`: keep only extracted routes whose path starts with this
  prefix (the spec covers `/api/` only).
- `optionalSegments: "omit"`: compare Rails routes without their optional
  groups. forem wraps every route in `scope "(/locale/:locale)"`, and
  `/(/locale/:locale)/api/articles` is also served as `/api/articles`.

| Build | Extracted under /api | Matched | Precision | Recall | Wall |
|---|---|---|---|---|---|
| old (`release/2.0.0`) | 190 | 151 of 163 | 0.7947 | 0.9264 | 34.6 s |
| new (`v2/ruby`) | 190 | 151 of 163 | 0.7947 | 0.9264 | 53.7 s (run under memory pressure) |

Minimums recorded: recall 0.92, precision 0.79, with a `$comment`:
- **Precision below 1.** The spec documents only part of `/api`. Rails gives
  every `update` both PATCH and PUT, and the spec lists one of them.
  `display_ads`, `listings`, `feature_flags` and the docs mount are real but
  undocumented.
- **Recall below 1.** The 12 missed operations are instances of
  `put/delete "/users/:id/:role"` with `constraints(role: /limited|spam|…/)`
  and of `get "me(/:status)"` with `constraints: { status: /…/ }`. docgen
  lists the pattern route; the spec lists each allowed value.

On these routes the old reader was already exact, so the benchmark shows no
regression. What the new reader adds (guards, request shapes, engines,
Grape, Sinatra) is outside the spec's coverage. It is checked by the
differential above and by hand:

- **Grape, peatio:** 11 endpoints sampled across account, admin, public and
  management, plus the mount chain (`Rails mount API::Mount => PREFIX`,
  `mount V2::Mount => API_VERSION`, `mount Admin::Mount => :admin`). Each
  path, verb, before filter (`authenticate! unless …`, which is labelled
  conditional) and `use` middleware was checked against the source. All
  correct.
- **Sinatra, jekyll-admin:** all 28 routes checked against
  `lib/jekyll-admin/server/*.rb` (namespaces, splat patterns, the `/_api`
  WEBrick mount in `lib/jekyll/commands/serve.rb`). All correct.
- **Mastodon:** the guard additions were checked against the controllers
  (see the details above).

## For the shapes agent

`requestShape` is `{ kind: 'strong-params', name, source }`, and `source` is
the file and line of the `permit` / `expect` call that holds the permitted
keys:
- With a helper (`def user_params; params.require(:user).permit(:name, tags: []) end`),
  `name` is `user_params` and `source` points at the `permit` call inside it.
- Inline, `name` is `params.require(:user)` or `params.permit`, and `source`
  points at the `permit` call in the action.

The permitted keys are that call's arguments. Symbols and strings are scalar
keys; `key: []` is an array of scalars; `key: [:a, :b]` and `key: {}` are nested
objects. `params.expect(user: [:name])` (Rails 8) puts the root key in the
hash. The reader does not expand the keys. Use `parseRubySync` from
`src/extract/ruby-ast.ts` on the file and find the `call` node at that line
named `permit` or `expect`. Its `args` and `pairs` are the keys.

## For the integrator

- `src/extract/endpoints/index.ts`: the `rails` entry of the reader loop is
  replaced by one call to `extractRubyEndpoints` (Rails, Grape, Sinatra and
  ActionCable are read together because they mount one another). Detected
  frameworks are `rails`, `grape`, `sinatra`, `actioncable`. Entries keep
  `withOwnership(…, 'rails', …)`. The skip message lists Grape and Sinatra.
- `extractRailsEndpoints` is still exported from `rails.ts` / `ruby.ts`,
  returns `{ found, entries, gaps }`, and wraps the whole Ruby reader.
- No endpoint reader imports `src/extract/ruby-source.ts` any more. Schema
  and jobs readers still do, so it was not deleted.
- `src/types/*` unchanged. Entries use the existing `protocol: 'actioncable'`
  and `ShapeRef.kind`.
- `RubyCall.blockArgument` (in `ruby-ast.ts`, this area's own file) is new.
- Files are under 800 lines. `rails-routes.ts` was split into
  `rails-route-scope.ts` (Mapper scope rules), `rails-route-dsl.ts` (types,
  DSL tables, helpers), `rails-route-emitter.ts` (verbs, `match`, `root`,
  `mount`) and `rails-routes.ts` (the interpreter).
- **Merging into the current `release/2.0.0`.** The branch starts at
  `dfa17c2`. Since then `release/2.0.0` has taken the Go, PHP / Symfony,
  C# and gateway merges. A trial `git merge-tree` reports two textual
  conflicts and auto-merges the rest:
  - `packages/docgen/src/extract/endpoints/index.ts`:
    - Keep upstream's Symfony and gateway lines.
    - Delete `['rails', extractRailsEndpoints],` from the
      `for (const [kind, extractOther] of [...])` list.
    - Keep this branch's `extractRubyEndpoints` import and the block before
      that loop.
    - The skip message becomes "… Go router (Gin, Echo, Fiber, chi), Rails,
      Grape, Sinatra, Laravel or Symfony route file, ASP.NET controller …".
  - `bench/run.mjs`:
    - Take upstream's file, then re-apply this branch's two optional settings.
    - Add the `withoutOptional` helper after `normalisePath`.
    - In `measureEndpoints`, define
      `pathOf = (v) => normalisePath(check.optionalSegments === 'omit' ? withoutOptional(v) : v)`.
    - Filter `inScope` with
      `check.endpointPaths === undefined || pathOf(facts.path).startsWith(check.endpointPaths)`.
    - Use `pathOf(facts.path)` as the key in the `got` map.
    - The forem check has no spec base path (`truth[2]`), so upstream's
      `outsideSpecBase` logic does not affect it. Rerun
      `node bench/run.mjs --only forem` after the merge.
- Memory: twice during this work, under a nearly exhausted system commit
  charge (the WSL VM held 8 GB; 0.7 to 2.4 GB commit free), V8 died with
  `Fatal process out of memory: Zone`. Once was in a docgen run (peatio, then
  chatwoot) and once in `tsc`. Each passed on rerun with the same build. The
  heap limit was never reached.
