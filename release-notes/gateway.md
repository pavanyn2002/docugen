# Release notes: guards applied by API gateways and reverse proxies

Branch `v2/gateway`, from `release/2.0.0` at `dfa17c2`.

Docgen now reads gateway and reverse-proxy configuration committed in the
repository and adds the guards it applies to the endpoints behind it. A route
that the code leaves open but a gateway protects no longer reads as unprotected
in `api.md`, `snapshot.json` or `docgen diff`. What the pass cannot prove is a
gap, never a guess.

## Proposed CHANGELOG entries

### Added

- **Gateway and proxy guards.** The endpoints extractor reads the gateway and
  reverse-proxy configuration committed in the repository and prepends the
  guards it applies to each endpoint's guard list, labelled with the gateway:
  `jwt (gateway: kong)`, `auth_request /_auth (gateway: nginx)`. A route the
  gateway explicitly opens becomes `public (gateway: <kind>)`. Read:
  - **Kong**: declarative and decK files (`_format_version`), global, service,
    route and top-level scoped plugins with Kong's precedence, `enabled: false`,
    `strip_path`, regex paths and `regex_priority`; Kong Ingress Controller
    `KongPlugin` / `KongClusterPlugin` and `konghq.com/plugins`.
  - **Kubernetes Ingress** with ingress-nginx annotations (`auth-url`,
    `auth-type`, `auth-tls-verify-client`, `whitelist-source-range` /
    `allowlist-source-range`, `enable-global-auth`, `rewrite-target`,
    `use-regex`) and the controller ConfigMap `global-auth-url`; Kong and
    Traefik ingress classes. **Gateway API** `HTTPRoute` / `GRPCRoute`, with
    `URLRewrite`, `ExtensionRef` filters (Traefik `Middleware`, `KongPlugin`)
    and Envoy Gateway `SecurityPolicy` (route policy over Gateway policy).
  - **Traefik**: dynamic configuration in YAML and TOML, Docker Compose labels,
    `IngressRoute` and `Middleware` CRDs, entry-point middlewares. Rules are
    parsed (`Host`, `PathPrefix`, `Path`, `PathRegexp`, `Method`, `&&`, `||`,
    v2 multi-argument matchers, `{name:regex}`); `forwardAuth`, `basicAuth`,
    `digestAuth`, `ipAllowList` / `ipWhiteList`, `chain`, `stripPrefix`,
    `stripPrefixRegex`, `addPrefix`, `replacePath`, `replacePathRegex`.
  - **nginx**: a real tokenizer and parser; `include` (globs, install-prefix
    paths); location selection as nginx does it (exact, longest prefix with
    nested locations, `^~`, regexes in order); inheritance of `auth_request`,
    `auth_basic`, `auth_jwt`, `allow` / `deny` and `satisfy`, with `off`;
    `proxy_pass` URI rewriting, `rewrite ... break`, `internal`, `limit_except`.
  - **Envoy**: `jwt_authn` rules and `requirement_map`, `ext_authz`,
    `basic_auth`, `oauth2`, per-route and per-virtual-host disabling,
    `prefix_rewrite` / `regex_rewrite`, clusters as upstreams.
  - **Istio**: `AuthorizationPolicy` (CUSTOM, DENY, ALLOW in Istio's order, an
    ALLOW policy denying what it does not match) and `RequestAuthentication`.
  - **AWS API Gateway**: SAM (`Globals`, `Serverless::Api` / `HttpApi`
    authorizers and `DefaultAuthorizer`, `DefinitionBody`, function events,
    `NONE`, `ApiKeyRequired`, `CodeUri`), CloudFormation REST resources and
    methods, `ApiGatewayV2::Route`, Serverless Framework `http` / `httpApi`
    events, OpenAPI files with `x-amazon-apigateway-*`.
  - **Azure API Management**: the APIOps layout (service and API
    `policy.xml`, `apiInformation.json`), top-level inbound guards and `<base/>`.
- **`gateways` in docgen.config.json**: `gateways.services` maps an upstream
  name or a gateway file to an application (with `stripPrefix`);
  `gateways.guards` declares guards of a gateway docgen cannot read, by path
  glob and method.
- **Mapping without guessing.** A gateway route reaches code through, in
  order: the explicit config; a Kubernetes Service, Kong service, nginx
  upstream, Compose service or build directory, Lambda `CodeUri` matching an
  application or workspace directory; the single application in the
  repository. A guarded route that maps to nothing is a
  `gateway-route-unmapped` gap at the route.
- **Gateway gaps**: `gateway-route-unmapped`, `gateway-route-unmatched`,
  `gateway-partial-match`, `gateway-guards-differ`, `gateway-config-unreadable`,
  `gateway-recognised-not-read`, `gateway-plugin-unclassified`,
  `gateway-plugin-conditional`, `gateway-reference-unresolved`,
  `gateway-include-unresolved`, `gateway-rewrite-unread`,
  `gateway-route-unread`, `gateway-annotation-incomplete`,
  `gateway-jwt-optional`, `gateway-config-application-unknown`.
- **api.md** gains a "Gateway and proxy policies" section: each file read, its
  gateway, routes read, guards applied and endpoints guarded.
- **Stack detection** lists each gateway kind found (`gateway-kong`,
  `gateway-nginx`, ...), covered by the endpoints extractor; `tech-stack.md`
  lists them under "Deployment and platform configuration".
- **`docgen diff`** reports a lost gateway guard as a `security` change, like
  any other lost guard (no change to the diff).

## Proposed `docs/supported-stacks.md` text

Add a section:

> ### API gateways and reverse proxies
>
> Guards applied in front of the code are read from configuration committed in
> the repository and added to the endpoints they protect, labelled
> `<guard> (gateway: <kind>)`; a route the gateway explicitly opens is
> `public (gateway: <kind>)`.
>
> | Gateway | What is read |
> |---|---|
> | Kong | decK / declarative files; KIC `KongPlugin`, `KongClusterPlugin`, `konghq.com/plugins` |
> | Kubernetes Ingress | ingress-nginx annotations and `global-auth-url`; Kong and Traefik classes |
> | Gateway API | `HTTPRoute`, `GRPCRoute`, Envoy Gateway `SecurityPolicy`, `ExtensionRef` |
> | Traefik | dynamic YAML / TOML, Docker labels, `IngressRoute`, `Middleware` |
> | nginx | `server` / `location` with includes, `auth_request`, `auth_basic`, `auth_jwt`, `allow` / `deny`, `satisfy`, `limit_except`, `proxy_pass`, `rewrite` |
> | Envoy | `jwt_authn`, `ext_authz`, `basic_auth`, `oauth2`, per-route disabling |
> | Istio | `AuthorizationPolicy`, `RequestAuthentication` |
> | AWS API Gateway | SAM, CloudFormation, Serverless Framework, OpenAPI `x-amazon-apigateway-*` |
> | Azure API Management | APIOps `policy.xml` (service and API level) |
>
> Not read: Helm templates (a `gateway-recognised-not-read` gap), Istio
> `VirtualService` routing, Envoy RDS / xDS, APIM operation policies and Bicep /
> ARM policy resources (gaps), and any other ingress controller's annotations
> (a gap when they name auth).

## Proposed `KNOWN-LIMITATIONS.md` change

Replace, in the row starting "**Guards are what the code declares.**", the
sentence "A guard applied by a reverse proxy or gateway is not seen." with:

> Guards applied by a gateway or reverse proxy are read from configuration
> committed in the repository (Kong, Kubernetes Ingress and Gateway API,
> Traefik, nginx, Envoy, Istio, AWS API Gateway, Azure API Management APIOps
> files). Configuration that exists only at deploy time (Helm values, a
> gateway admin API, a cloud console) is not seen; `gateways.guards` in
> docgen.config.json declares it.

and the last cell's "A proxy or gateway: no." with:

> A gateway: yes, a `gateway-*` gap for every route, plugin, include or
> policy it cannot read or map to code.

Add a row:

> | **Gateway guards are matched by path, not observed.** A gateway route is evaluated against each endpoint's path with the gateway's own selection rules, using two sample values per path parameter. A route that covers only some values or methods of an endpoint is a `gateway-partial-match` gap and adds nothing; routes with different guards for one endpoint keep only the guards they share (`gateway-guards-differ`). A guard on the whole gateway (a Kong global plugin, a Traefik entry-point middleware, an `http`-level nginx `auth_request`, `global-auth-url`) is added to every endpoint of the application the gateway forwards to, including endpoints no route of it reaches. | Yes: the gaps above. |

## Proposed `docs/configuration.md` text

> ### `gateways`
>
> Maps gateway routes to code where docgen cannot tell on its own, and declares
> guards of gateways it cannot read.
>
> ```json
> {
>   "gateways": {
>     "services": [
>       { "upstream": "legacy-users-svc", "application": "services/users", "stripPrefix": "/u" },
>       { "file": "deploy/edge/*.yaml", "application": "." }
>     ],
>     "guards": [
>       { "name": "corp-sso", "paths": ["/admin/**"], "application": "services/admin" },
>       { "name": "waf-write-block", "paths": ["/**"], "methods": ["POST", "PUT", "DELETE"] }
>     ]
>   }
> }
> ```
>
> - `services[].upstream`: the name the gateway forwards to (Kubernetes
>   Service, Kong service, nginx upstream, host, Compose service).
>   `services[].file`: a glob of gateway files whose every route goes to the
>   application. One of the two is required.
> - `services[].application`: a workspace directory (`.` for the root) or an
>   application id as in snapshot.json. An unknown one is a
>   `gateway-config-application-unknown` gap.
> - `services[].stripPrefix`: a public prefix removed before the request
>   reaches the application.
> - `guards[]`: `name`, `paths` (public path globs; `/x/**` also covers `/x`),
>   `methods` (default every method), `application` (default every
>   application), `stripPrefix`. Shown as `<name> (gateway: config)`.

## Type change (additive, optional)

`src/types/entries.ts`: new exported interface `GatewayPolicySummary`
(`file`, `kind`, `routes`, `guards`, `endpoints`) and an optional
`EndpointsResult.gateways?: readonly GatewayPolicySummary[]`. It is set only
when a gateway file was read, and feeds the api.md "Gateway and proxy
policies" section. Nothing else reads it; a result without it renders as
before. No field of `EndpointEntry` changed: gateway guards go into the
existing `middleware` list, so snapshot.json and `docgen diff` carry them
without any change.

## Files touched outside `src/extract/gateway/`

- `src/extract/endpoints/index.ts`: the import and four lines that run the pass
  after `resolveDuplicates` and before the OpenAPI cross-check, add its gaps,
  its `detected` entries and the optional `gateways` summary.
- `src/config/schema.ts`: the additive `gateways` section (`.strict()`,
  defaults to empty). `load.ts` is untouched.
- `src/types/entries.ts`: the additive type above.
- `src/render/pages/api.ts`: the optional "Gateway and proxy policies"
  section (rendered only when `gateways` is present).
- `src/detect/signatures.ts` (a `gateway` `TechCategory`), `src/detect/stack.ts`
  (one loop adding `gateway-<kind>` technologies from
  `detectGateways`), `src/detect/inventory.ts` (gateways excluded from the
  frameworks table, listed under platforms).

No existing test was changed. `src/drift/*` is untouched.

## Integrator notes

- **Pilot reports**: `src/pilot/evaluate.ts` counts every observed technology
  that the pilot manifest does not list as a false positive. A pilot
  repository with gateway configuration now observes `gateway-<kind>` ids;
  add them to its manifest's expectations (or filter the `gateway` category
  there) before comparing pilot precision across versions.
- **Endpoints extractor not run**: the pass runs inside the endpoints
  extractor, so a repository where no endpoint framework is detected (a
  config-only sample such as Kong's decK test data) produces no gateway output
  and no gaps. Stack detection still lists the gateway kinds.
- `tests/narrate-audit.test.ts > warns loudly when redaction is switched off`
  failed once when run alongside 13 other files under memory pressure and
  passed alone; it does not touch this area.

## Differential check

The base (`dfa17c2`, this branch's parent on `release/2.0.0`) and this branch
were both built and run on each repository: the endpoints extractor and stack
detection (`runExtraction({ only: ['endpoints'] })`, with
`DOCGEN_NO_CONFIG_EXEC=1` and `--max-old-space-size=3072`). Every endpoint
entry (method, path, source line and full guard list) was compared.

| Repository | Endpoints before → after | Entries changed | New gaps | New technologies | Wall time before → after |
|---|---|---|---|---|---|
| gw-istio (istio `samples/bookinfo`) | 11 → 11 | 0 | 0 | `gateway-gateway-api`, `gateway-kubernetes-ingress` | 1.3 s → 1.2 s |
| gw-serverless (5 serverless/examples) | 4 → 4 | 0 | 2 `gateway-route-unmapped` | `gateway-aws-apigateway` | 1.1 s → 1.1 s |
| koel | 319 → 319 | 0 | 0 | `gateway-nginx` | 9.7 s → 8.7 s |
| mall | 246 → 246 | 0 | 0 | `gateway-nginx` | 2.2 s → 2.4 s |
| quarkus-quickstarts | 2 → 2 | 0 | 0 | `gateway-kubernetes-ingress`, `gateway-nginx` | 6.5 s → 7.7 s |
| photoprism | 187 → 187 | 0 | 1 `gateway-recognised-not-read` | `gateway-kubernetes-ingress`, `gateway-traefik` | 15.3 s → 13.3 s |
| mastodon | 783 → 783 | 0 | 0 | none | 14.3 s → 14.7 s |
| chatwoot | 822 → 822 | 0 | 0 | `gateway-nginx` | 22.0 s → 16.4 s |
| discourse | 1712 → 1712 | 0 | 3 `gateway-include-unresolved` | `gateway-nginx` | 64.6 s → 60.9 s |

Wall-time differences are within run-to-run noise on a shared laptop. The
gateway read itself (`readGateways`, timed alone) takes 0.1 to 0.9 s on these
repositories; on Discourse it took about 7 s before translation catalogues were
skipped and reads made concurrent (commit `c4da618`).

Every difference, explained:

- **No endpoint changed anywhere.** None of these repositories' gateway files
  applies a guard to an endpoint of the code: the nginx files (koel, mall,
  chatwoot, discourse, quarkus) proxy everything without `auth_*` or
  `allow`/`deny`; photoprism's Traefik labels name no auth middleware; the
  bookinfo Ingress and HTTPRoutes carry no policy.
- **gw-serverless, 2 `gateway-route-unmapped`**: `privateEndpoint` in
  `aws-node-auth0-custom-authorizers-api/serverless.yml:31` and
  `aws-node-auth0-cognito-custom-authorizers-api/serverless.yml:25` uses the
  `auth` Lambda authorizer; its function's directory contains no endpoint
  docgen reads (plain Lambda handlers), so there is no application to attach it
  to. Correct: the guarded route exists, and the code behind it is not an
  endpoint docgen lists.
- **photoprism, 1 `gateway-recognised-not-read`**:
  `setup/charts/plus/templates/ingress.yaml` is a Helm template. Correct.
- **discourse, 3 `gateway-include-unresolved`**: `config/nginx.sample.conf`
  lines 41, 48 and 270 include `conf.d/outlets/.../*.conf`, which the
  Discourse installer creates at deploy time. Correct: directives in them are
  not known.
- **New technologies**: each names a gateway file that exists at that path.
  mastodon's `dist/nginx.conf` is under `dist/`, which docgen's default
  exclusions skip, so it is neither listed nor read (as before).

## Real-world validation (sample repositories)

Cloned into the scratchpad as `gw-*` (sparse, `--filter=blob:none`). Most are
configuration samples without application code, so the readers were checked
directly (`readGateways`), route by route.

| Sample | Files read | Routes | Result |
|---|---|---|---|
| Kong decK `tests/integration/testdata` | 566 | 259 (29 guarded) | Right after fixes: `key-auth`, `basic-auth (anonymous allowed)`, `acl allow=/deny=`, `request-termination 404`, `openid-connect`; global plugins as globals. Found: plugin `condition:` expressions (now a `gateway-plugin-conditional` gap, not applied); AI Gateway plugins (`ai-proxy-advanced`, `ai-semantic-cache`, ...) were unclassified gaps (now non-guards; `ai-mcp-proxy`, `ai-a2a-proxy`, `ai-model-selector` stay gaps). 2 Helm-style templates: recognised, not read. |
| kubernetes/ingress-nginx `docs/examples` | 17 | 22 | All 22 right against their YAML: `auth-url` (4 Ingresses), `client-certificate`, path types (Exact, Prefix as segment prefix, ImplementationSpecific as plain prefix). Found: two `auth-url`s differing only in `?code=200` showed the same label (now `...?…`). |
| traefik/traefik `docs/content/user-guides` | 5 | 5 | Right: `Host(...)` rules with no path match every path of that host; no middleware, no guard. Static `traefik.sample.toml` correctly yields no routes. |
| aws/serverless-application-model `tests/translator/input/*auth*` | 17 | 106 | Right after fixes (all 12 routes of `api_with_auth_all_maximum.yaml` checked against the template: `NONE` → `public` plus `api key`, per-event authorizers, default authorizer). Found: an S3 `CodeUri` taken as a directory; default authorizers of several APIs in one template were all applied template-wide; DefinitionBody operations without `security` missed the default authorizer; an event merged into a body operation tied with it. All fixed. |
| istio/istio `samples/bookinfo` | 6 | 13 | Found: the bookinfo `Ingress` has `kubernetes.io/ingress.class: istio` and was read as ingress-nginx. Now another controller's Ingress is not read (a gap only when it names auth annotations). HTTPRoutes right; no policies in the sample. |
| serverless/examples (5 services) | 6 | 13 | Right: `authorizer: auth` → `lambda authorizer auth`; httpApi `'*'` matches everything. Found: duplicate `dir:` upstreams (deduplicated). |

## Ground truth

No independent source of truth exists for "which guard a gateway applies to
which endpoint": no project generates and commits such a list, and gateway
admin APIs are runtime state. So no `bench/manifest.json` entry was added.

Instead, about 60 gateway routes were checked by hand against their source
files: the 22 ingress-nginx example routes, the 12 routes of SAM's
`api_with_auth_all_maximum.yaml`, the 13 serverless/examples routes, and Kong
decK files `sync/008-create-simple-entities/kong.yaml`,
`apply/012-plugin-conditional/updated.yaml`, `file_ai2kong/03-agents/output.yaml`
and `apply/006-foreign-keys-routes/expected-state.yaml`. Method: list each
route the reader produced (match, methods, hosts, guards, upstreams, rewrites)
and compare it with the YAML by eye. Every mismatch found is listed above and
was fixed, with a regression test. The hand-checked expectations are also the
inline fixtures of `tests/gateway-*.test.ts`.

## Limitations to record

- GraphQL and tRPC operations are not evaluated against gateway routes (only
  HTTP endpoints); WebSocket / gRPC endpoints likewise.
- Helm templates, Istio `VirtualService` routing, Envoy RDS / xDS, Azure APIM
  operation-level policies, `<choose>` blocks and Bicep / ARM policies are not
  read (gaps). APIM `authentication-*` policies are backend credentials, not
  caller guards, and are not shown.
- Kong: when a regex path and a plain prefix both match, Kong 3's router
  orders them by its own priority; docgen orders regex routes above prefixes
  (by `regex_priority`) and prefixes by length. Plugin `condition`
  expressions and consumer-scoped plugins are not applied.
- Traefik rules with `Headers`, `Query`, `ClientIP` or negations are refused
  (a `gateway-route-unread` gap), not guessed.
- Global gateway guards are added to every endpoint of the mapped application,
  including endpoints no route reaches (as specified).
- `gateways.guards` paths use picomatch: `/users/**` also matches `/users`.
- AWS: one router per template; a default authorizer is template-wide only
  when every API in the template shares it.
