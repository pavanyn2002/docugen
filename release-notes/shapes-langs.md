# Request and response fields for Java / Kotlin, Go, C#, PHP and Ruby (branch `v2/shapes-langs`)

The endpoint readers for these languages already named a request or response
shape (`ShapeRef.name`). docgen now also reads the declaration behind the name
and fills `ShapeRef.fields` and `ShapeRef.fieldsComplete`. Nothing else about
an endpoint changes: the same entries, guards and gaps come out, in the same
order (see "Unchanged endpoints" below).

Shared rules, every stack:

- `fields` is set only when the declaration was found and read. A name that
  resolves to nothing, or to more than one declaration, keeps its name only:
  absent means "not read", never "has no fields". A read that found no field
  for certain and was not complete is treated as not read.
- `fieldsComplete: false` when part of the declaration could not be read (a
  base class or embedded type outside the repository, a spread, a computed
  key, a syntax error, custom serialization). The listed fields are then a
  subset.
- `optional` depends on direction. In a request a field is optional unless
  validation requires it. In a response a field is optional only when the
  serializer leaves it out (`@JsonInclude(NON_NULL)`, `omitempty`,
  `JsonIgnoreCondition.WhenWritingNull`, Laravel `when`).
- `name` is the wire name where the code sets one, otherwise the declared name.
- `shape` names another declaration only when that declaration was resolved.
  Shapes are not expanded recursively, so cycles need no special handling;
  inheritance and embedding walks keep a visited set.
- A list or collection shape (`List<Item>`, `[]Item`, `UserResource::collection`)
  keeps its name only: `ShapeRef` has no list flag, so element fields would
  read as the payload's own.

## Proposed CHANGELOG entries (2.0.0)

### Added

- **Request and response fields for Java, Kotlin, Go, C#, PHP and Ruby.**
  Shapes named by the Spring / JAX-RS / Micronaut / Ktor, Go, ASP.NET Core,
  Laravel, Symfony and Rails readers now list their fields: wire name, type as
  written, optional, nullable, list, and the nested shape where it resolves.
  Java and Kotlin follow Jackson and Bean Validation; Go follows
  `encoding/json` tags and `binding` / `validate`; C# follows System.Text.Json,
  Newtonsoft and data annotations with the project's nullable context;
  Laravel reads FormRequest `rules()` and JsonResource `toArray()`; Symfony
  reads `#[MapRequestPayload]` classes; Rails reads the keys a `permit` or
  `expect` call allows.

## Rules per stack

### Java and Kotlin (`src/extract/shapes/jvm.ts`, `jvm-read.ts`)

- **Members.** Java: instance fields (not `static`, `transient` or
  `@JsonIgnore`), record components, and public no-argument getters
  (`getX()`, `isX()` for `boolean`) when no field has that name; the property
  name follows Jackson (`getURL` → `url`). Kotlin: constructor `val` / `var`
  parameters and body properties; `private`, `protected` and `const` are
  skipped.
- **Wire name.** `@JsonProperty("x")`, Kotlin use-site targets
  (`@field:` / `@get:` / `@param:`), and `@JsonNaming` strategies (snake,
  upper snake, kebab, lower dot, upper camel, lower case).
  `@JsonIgnoreProperties({...})` removes names.
- **Required (request).** `@NotNull`, `@NotBlank`, `@NotEmpty`,
  `@JsonProperty(required = true)`, and a Kotlin constructor parameter of a
  non-null type with no default.
- **Nullable.** Kotlin `T?`, `@Nullable` / `@CheckForNull`, `Optional<T>`;
  a validation non-null constraint or Lombok `@NonNull` / `@Nonnull` wins
  (non-null, but Lombok does not make a field required).
- **Response optional.** `@JsonInclude(NON_NULL | NON_EMPTY | NON_ABSENT |
  NON_DEFAULT)` on the field or class.
- **List.** Arrays (not `byte[]`, which Jackson writes as base64 text),
  `List`, `Set`, `Collection`, `Iterable`, Kotlin `Array<T>` /
  `MutableList<T>` and the like; the element type gives `shape`. Maps are not
  lists.
- **Inheritance.** A superclass in the repository is read first (inherited
  fields first, a redeclared field replaces the inherited one in place).
  `Object` / `Any` end the walk and an interface supertype is skipped; any
  other superclass outside the repository, or an inheritance cycle, makes the
  shape incomplete.
- **Incomplete.** `@JsonTypeInfo` / `@JsonSubTypes` (polymorphic),
  `@JsonUnwrapped`, `@JsonAnyGetter` / `@JsonAnySetter`, a syntax error.
- **Not read (name only).** Collections, maps, enums, interfaces, annotation
  types, and types outside the repository.
- **Resolution.** Kotlin import alias, qualified name, same file, explicit
  import, same package, wildcard import, then a unique declaration anywhere in
  the repository. Generics are kept as written (`CommonResult<T>`).

### Go (`src/extract/shapes/go.ts`, `go-read.ts`)

- **Members.** Exported struct fields. `json:"-"` skips a field (`json:"-,"`
  is the name `-`).
- **Wire name.** The `json` tag name, otherwise the Go name.
- **Required (request).** A `binding` or `validate` tag containing `required`.
- **Response optional.** `omitempty` or `omitzero`.
- **Nullable.** Pointer types.
- **List.** Slices and arrays, except `[]byte` / `[]uint8` (base64 strings).
- **Embedded structs.** Untagged embedded structs are flattened by the
  `encoding/json` rules: the shallowest field wins; two at the same depth
  cancel unless exactly one is tagged. An embedded type outside the
  repository makes the shape incomplete.
- **Defined types and aliases** are followed to their struct. A custom
  `MarshalJSON` / `MarshalText` (response) or `UnmarshalJSON` /
  `UnmarshalText` (request) makes the shape incomplete.
- **Anonymous structs** written inline as a shape (`struct { Nodes []Node }`)
  are read too.
- **Resolution.** Through the importing file's package aliases and the Go
  reader's directory resolver (`go-packages.ts`).

### C# (`src/extract/shapes/csharp.ts`, `csharp-read.ts`)

- **Members.** Public readable properties, public fields, record positional
  parameters; `static`, `[JsonIgnore]` (unconditional) and non-public members
  are skipped. Partial class parts are merged.
- **Wire name.** `[JsonPropertyName("x")]`, Newtonsoft `[JsonProperty("x")]`.
  Declared names are kept otherwise (ASP.NET camel-cases by configuration,
  which is not read).
- **Required (request).** The `required` modifier, `[Required]`,
  `[JsonRequired]`, Newtonsoft `Required.Always` / `Required.AllowNull`.
- **Nullable.** `T?`, or a reference type where nullable reference types are
  off, from the project's `<Nullable>` (reusing the EF Core reader's project
  logic), `Directory.Build.props` with `Condition` on `IsTestProject`
  evaluated for application projects, and `#nullable` directives per member.
  Value types, repository enums and structs are not nullable; `[Required]`
  implies non-null.
- **Response optional.** `[JsonIgnore(Condition = WhenWritingNull |
  WhenWritingDefault)]`.
- **List.** Arrays (not `byte[]`), `List<T>`, `IEnumerable<T>` and the other
  collection interfaces; dictionaries are not lists.
- **Inheritance.** A base class in the repository is read first; an
  unresolved `I`-prefixed base is taken as an interface; any other base
  outside the repository makes the shape incomplete.
- **Incomplete.** `[JsonPolymorphic]`, `[JsonDerivedType]`, `[JsonConverter]`,
  `[KnownType]`, `[JsonExtensionData]`, a syntax error.
- **Resolution.** A unique declaration in the repository; otherwise the
  handler's file, `using` aliases, the enclosing namespaces, the file's
  `using`s and the project's `global using`s (nearest `.csproj`).

### PHP: Laravel and Symfony (`src/extract/shapes/php.ts`, `php-arrays.ts`, `php-rules.ts`)

- **FormRequest `rules()` → request fields.** The returned array is read
  without running it: a literal, a variable built up with `$rules['x'] = ...`
  and `+=`, `array_merge` / `array_replace`, `+`, a ternary, `parent::rules()`
  and same-class methods called on `$this`. A key set inside an `if`, loop or
  `switch` is optional; a key set on both paths keeps a presence rule only if
  both paths have it. A FormRequest without `rules()` uses its parent's in
  the repository.
  - Rules: pipe strings, rule lists, `Rule::required()` / `Rule::string()`
    style objects, `Rule::requiredIf(...)` / `new RequiredIf(...)`,
    `sprintf('required|in:%s', ...)` (the fixed part is read).
  - `required`, `present`, `accepted`, `declined` → required, unless
    `sometimes` or a conditional form (`required_if`, `required_with`, ...).
  - `nullable` → nullable. `array` / `list` → list.
  - Type: the first type rule (`string`, `email`, `url`, `uuid`, `ulid` →
    `string`; `integer` / `int` → `integer`; `numeric` / `decimal` →
    `numeric`; `boolean`; `array`; `file` / `image` → `file`; `date`;
    `json`), otherwise `mixed`.
  - `tags.*` marks `tags` as a list (adding it when only its elements are
    validated). Other dotted keys (`address.city`, `items.*.id`) are kept as
    written, Laravel's path notation. Keys `*` / `*.x` (a map body) are left
    out and make the shape incomplete.
  - Incomplete: a rule the reader cannot see (a variable, a method call, a
    trait method, a `%s` in a rule name), a computed key, `unset`, a spread of
    an unknown array, a call that wraps the array
    (`Location::requestRules($rules)` gives the wrapped keys, incomplete).
- **JsonResource `toArray()` → response fields.** Same array reader. Type is
  `mixed` unless the value says more: a literal (`string`, `int`, `float`,
  `bool`, `array`), a cast (`(int)`, `(string)`, ...), or a nested resource
  (`new XResource(...)`, `XResource::make(...)` → `shape: XResource`;
  `XResource::collection(...)` → list). `$this->when`, `unless`, `whenLoaded`,
  `whenNotNull`, `whenCounted`, `whenHas`, `whenPivotLoaded` and the other
  conditional helpers make a key optional; `merge` adds its keys,
  `mergeWhen` / `mergeUnless` add them as optional. `parent::toArray()` with
  the framework parent (the model's attributes), and a resource without
  `toArray()`, are not read. `json-resource-collection` keeps its name only.
  The default `data` wrapper is not represented: fields are the resource's
  own keys.
- **Symfony `#[MapRequestPayload]` class → request fields.** Constructor
  parameters (promoted or not: the serializer fills them by name), public
  non-static properties, and public one-argument setters (`setLabel` →
  `label`, with the property's attributes). Types as written; `?T`,
  `T|null` and `mixed` are nullable; `array` / `iterable` are lists; a class
  in the repository (not an enum) gives `shape`. Required: a constructor
  parameter with no default and a non-nullable type, or `#[Assert\NotBlank]`
  / `#[Assert\NotNull]` (which also make it non-null). `#[SerializedName]`
  gives the wire name, `#[Ignore]` skips, `#[SerializedPath]` makes the shape
  incomplete. A parent class in the repository is read first; one outside it
  makes the shape incomplete. A configured name converter is not read.

### Ruby: Rails strong parameters (`src/extract/shapes/ruby.ts`)

- The `permit` or `expect` call at the shape's source line (the Rails reader
  records it) is read from the cached parse (`RubyRepo.parse`).
- Every field is optional with type `unknown`: strong parameters say which
  keys may come in, not which must, nor their types. `params.expect(:id)`
  (one scalar key) is required.
- `key: []` → list. `key: {}` → a hash with any keys (one field).
  `key: [:a, b: [...]]` → `key` plus `key.a`, `key.b`, ... (dotted, as a field
  cannot hold fields). `key: [[:a]]` (the `expect` list-of-hashes form) → `key`
  is a list.
- With `params.require(:user).permit(...)`, `params.fetch(:user, {})` and
  `params.expect(user: [...])` the fields are the keys inside `user`; the
  shape's name (`params.require(:user)`, `user_params`) shows the root.
- A splat (`*permitted_attributes`), a constant or a method call in place of
  keys makes the shape incomplete; a key whose allowed value is a constant
  (`alerts: Notification::TYPES`) is listed and makes it incomplete.
- Response shapes: the Ruby readers do not name any (no serializer is
  followed), so none are read.

## Coverage on real repositories

Slots are endpoint request/response positions that carry a named shape;
distinct counts each shape once (by kind and name).

| Repository | Stack | Entries | Slots named / with fields / complete / incomplete | Distinct named / with fields / complete / incomplete |
|---|---|---|---|---|
| macrozheng/mall | Spring (Java) | 246 | 292 / 284 / 284 / 0 | 122 / 114 / 114 / 0 |
| klaw | Spring (Java) | 271 | 256 / 182 / 182 / 0 | 117 / 79 / 79 / 0 |
| spring-petclinic-rest | Spring (Java) | 1 | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| kotlin-spring-realworld | Spring (Kotlin) | 19 | 6 / 6 / 6 / 0 | 6 / 6 / 6 / 0 |
| photoprism | Go (Gin) | 202 | 48 / 44 / 42 / 2 | 27 / 26 / 24 / 2 |
| portainer | Go (gorilla/mux) | 297 | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| dotnet/eShop | ASP.NET Core | 53 | 32 / 23 / 23 / 0 | 21 / 13 / 13 / 0 |
| bitwarden-server | ASP.NET Core | 810 | 652 / 600 / 600 / 0 | 395 / 374 / 374 / 0 |
| firefly-iii | Laravel | 645 | 183 / 156 / 130 / 26 | 66 / 58 / 45 / 13 |
| koel | Laravel | 322 | 252 / 216 / 198 / 18 | 131 / 116 / 105 / 11 |
| symfony-demo | Symfony | 20 | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 |
| mastodon | Rails | 796 | 127 / 108 / 100 / 8 | 41 / 40 / 38 / 2 |
| chatwoot | Rails | 825 | 204 / 198 / 181 / 17 | 52 / 49 / 45 / 4 |

Incomplete shapes, by cause: photoprism `entity.Passcode` (custom
`MarshalJSON`) and `form.Marker` (custom `UnmarshalJSON`); firefly-iii rules
built with `sprintf('...|%s', $this->required)`, `Location::requestRules($rules)`,
a `foreach` adding computed keys, rule variables; koel spreads and calls of
trait methods (`...$this->playlistFolderRules()`, `$this->roleRule()`) and
`mergeWhen` with closures; mastodon `alerts: Notification::TYPES`; chatwoot
`*permitted_attributes` splats and `{ config: config_param_keys }`.

Why shapes stay unread, by repository:

- **mall, klaw, eshop, bitwarden-server:** collections and maps
  (`List<PmsBrand>`, `Map<String, ...>`), enums (klaw `ClusterStatus`),
  `byte[]`, protobuf messages (eshop), and types declared outside the
  repository.
- **petclinic-rest:** the controllers implement generated OpenAPI interfaces;
  the only named shape is in generated code that is not in the repository.
- **photoprism:** `http.Response` (outside the repository).
- **portainer:** no shape is named. Handlers decode bodies through libhttp
  helpers (`request.DecodeAndValidateJSONPayload(r, &payload)`) and answer
  with `response.JSON(w, x)`; the Go route reader does not follow those, and
  naming shapes is that reader's job, not this one's.
- **firefly-iii:** FormRequests whose rules are built from sub-requests at run
  time (`AggregateFormRequest`) and a few named without a source file.
  Responses use Fractal transformers, which no reader names.
- **koel:** `json-resource-collection` responses (name only by rule).
- **symfony-demo:** form-based; no `#[MapRequestPayload]`. No cloned
  repository uses it, so the Symfony payload reader is verified by fixtures
  only.
- **mastodon:** `settings_params` (`expect(form_admin_settings:
  [*Form::AdminSettings::KEYS])`): a splat only, so nothing certain.

## Spot checks (by hand, against the source)

Each was compared with its declaration; all matched unless noted.

- **Java / Kotlin (11):** mall `PmsBrandParam`, `UmsAdminParam`,
  `OmsReceiverInfoParam`, `CommonResult<T>`; klaw `ConnectorOverview`,
  `ResetConsumerGroupOffsetsRequest`, `SyncTopicsBulk`, `KafkaConnectorModel`,
  `TopicsCountPerEnv`; kotlin-spring-realworld `NewArticle`, `Login`. Limit
  seen: realworld wraps bodies with `@JsonRootName` and
  `spring.jackson.deserialization.UNWRAP_ROOT_VALUE=true`; the wrapper key is
  not shown (configuration is not read).
- **Go (10):** photoprism `ChangePassword`, `Selection`, `PhotoLabel`,
  `PhotosRequest`, `SummaryResponse`, `OAuthConsentResponse`, `ApiResponse`,
  `form.Album`, an inline cluster-nodes struct, and `Passcode` / `Marker`
  (incomplete, custom marshalers).
- **C# (10):** eShop `CreateOrderRequest` (its `BasketItem` is declared
  twice, so no nested `shape`), `Order` (nullable off), `WebhookData`,
  `CatalogItem`; bitwarden `AccessRuleRequestModel`, `StorageRequestModel`,
  `OrganizationSsoResponseModel`, `PushDeviceRequestModel`,
  `DomainsResponseModel`, `ProjectCreateRequestModel` / `SecretCreateRequestModel`
  (`[Required] string` under `#nullable disable`: required, non-null).
- **PHP (12):** firefly-iii `BillStoreRequest`, `UserFormRequest`,
  `RuleFormRequest` (`title` reassigned inside an `if`, required on both
  paths: required), `DateRangeRequest` and `TagFormRequest` (incomplete,
  correctly), `PreferencesRequest` (incomplete: `foreach` keys); koel
  `AlbumResource`, `PodcastResource` (keys added inside an `if` optional,
  `(int)` cast), `SongResource` (incomplete: `mergeWhen` closures),
  `ChangePasswordRequest` (`Rule::requiredIf` optional),
  `AddSongsToPlaylistRequest`, `PlaylistStoreRequest` (incomplete: spread of a
  trait method). Symfony `#[MapRequestPayload]`: no cloned repository uses
  it; covered by fixtures.
- **Ruby (10):** mastodon `account_params`, `status_params`,
  `subscription_params`, `data_params` (incomplete: constant value),
  `form_domain_block_batch_params` (`[[...]]` list of hashes),
  `settings_params` (splat only: not read); chatwoot `team_params`,
  `canned_response_params`, `automation_rules_permit` and `portal_params`
  (incomplete: splat, method call).

Two bugs were found by these checks and fixed before the final runs: Laravel
`$data += [...]` put the added keys first (now `+` semantics), and a key set
again inside an `if` lost its required flag even when both paths require it.

## Unchanged endpoints

For every repository above, the base build (`release/2.0.0` at `97c5f91`,
built to `dist-base/`) and this branch were run on the same reader
(`extractSpringEndpoints`, `extractGoEndpoints`, `extractAspNetEndpoints`,
`extractLaravelEndpoints`, `extractSymfonyEndpoints`,
`extractRubyEndpoints`), and the JSON compared after removing `fields` and
`fieldsComplete`: identical entries (same order), guards and gaps for all 13
repositories.

Reader time, one run each (ms, base → this branch):

| Repository | Reader | Base | This branch |
|---|---|---|---|
| mall | spring | 672 | 680-867 |
| klaw | spring | 618 | 664-971 |
| spring-petclinic-rest | spring | 96 | 94-219 |
| kotlin-spring-realworld | spring | 71 | 71-173 |
| photoprism | go | 3317 | 3980-4356 |
| portainer | go | 1784 | 1617-1899 |
| dotnet/eShop | aspnet | 392 | 433-504 |
| bitwarden-server | aspnet | 2501 | 3556-4287 |
| firefly-iii | laravel | 1503 | 1679-1913 |
| koel | laravel | 775 | 895-900 |
| symfony-demo | symfony | 184 | 203-206 |
| mastodon | ruby | 1353 | 1226-1332 |
| chatwoot | ruby | 1238 | 1214-1342 |

Ranges are the runs made on this branch (single runs on a laptop under other
load). petclinic-rest and kotlin-spring-realworld name almost no shapes, so
their spread is noise. Whole-CLI wall times on the base build were 1.9 s
(kotlin-spring-realworld) to 52.3 s (portainer), so the added reader time is
small next to a full run, except bitwarden-server (about +1 to +1.8 s on
14.7 s).

The extra time is reading the shape declarations; it is largest in C#
(bitwarden-server), where the shape reader parses the repository's C# files a
second time instead of sharing the ASP.NET reader's parse (see integrator
notes).

## Tests

New test files (all pass):

- `tests/shapes-jvm.test.ts` (5): Java fields, getters, records, wire names,
  validation, lists, nested and qualified names, outside bases; import over a
  same-name declaration and ambiguity; `@JsonNaming` (snake and upper snake),
  inheritance cycle, polymorphic base; non-null rules (Kotlin `@NotNull
  String?`, Lombok `@NonNull`); Kotlin data classes in both directions.
- `tests/shapes-go.test.ts` (4): tags, `omitempty`, pointers, slices,
  `[]byte`, embedded structs and their conflicts, `binding` / `validate`,
  custom marshalers, defined types, inline anonymous structs, qualified names
  with a source.
- `tests/shapes-csharp.test.ts` (5): records, properties, wire names,
  required, nullability, lists, partial parts and bases; nullable off with
  `#nullable` and `[Required]`; conditional `<Nullable>` in
  `Directory.Build.props`; two namespaces resolved through usings; same-file
  declaration and `using` alias.
- `tests/shapes-php.test.ts` (4): FormRequest rule forms, presence, types,
  lists and nested keys, parent `rules()`; rules variable, `array_merge` with
  `parent::rules()`, a key set again inside an `if`, unreadable rules;
  JsonResource helpers, casts, literals, nested resources, merges, `+=`
  inside an `if`; Symfony payload constructor / properties / setters /
  attributes / parent.
- `tests/shapes-ruby.test.ts` (1): scalars, lists, nested hashes, any-key
  hashes, `expect` (including `[[...]]`), splat and constant values.

Existing test changed:

- `tests/ruby-endpoints.test.ts`, "builds the filter chain across files...":
  it compares `user_params`' shape with `toEqual`; the shape now also carries
  `fields` (`name`, `email`) and `fieldsComplete: true`, read from the permit
  call the test already declares. Expectation extended; nothing else changed.

No other existing test changed. `tests/laravel-tree.test.ts` still compares
`StoreUserRequest` with `toEqual` and passes, since that FormRequest has no
`rules()` and is not read.

Full suite (`vitest run --maxWorkers=2`): 203 files, 3538 tests, all passing. Typecheck
(`tsc -p tsconfig.json --noEmit`) clean.

## Proposed `docs/supported-stacks.md` change

Add a column **Request / response fields** to the matrix by language:

| Framework | Request / response fields |
|---|---|
| Spring MVC, WebFlux, functional routes; JAX-RS; Micronaut; Ktor | Jackson and Bean Validation: wire names, required, nullable, lists, nested shapes, inheritance |
| Go (Gin, Echo, Fiber, chi, gorilla/mux, httprouter, `net/http`) | `json` tags, `binding` / `validate` required, `omitempty`, pointers, embedded structs |
| ASP.NET Core | System.Text.Json / Newtonsoft names, data annotations, `required`, nullable context, inheritance |
| Laravel | FormRequest `rules()` (request), JsonResource `toArray()` (response, type `mixed`) |
| Symfony | `#[MapRequestPayload]` classes (request) |
| Rails | strong-parameters keys (request; optional, type `unknown`) |
| Grape, Sinatra | – |
| JS / TS, Python | (existing behaviour, owned by their readers) |

And under "API endpoints" in the page table, one sentence: "Request and
response shapes list their fields where the code declares them; see the
matrix."

## Proposed `docs/engineering/KNOWN-LIMITATIONS.md` entries

- List and collection shapes (`List<Item>`, `[]Item`,
  `XResource::collection`) keep their name only: a shape has no list flag.
- Serializer configuration is not read: ASP.NET's camel-case naming policy,
  Spring's `spring.jackson.*` (for example `UNWRAP_ROOT_VALUE` with
  `@JsonRootName`), a Symfony name converter, Laravel's `data` wrapper. Fields
  carry the names the declaration gives.
- Java fields are treated as properties (Lombok and plain field access); a
  private field with no getter and no Lombok is still listed.
- C#: MVC's implicit `[Required]` for non-nullable reference types is not
  applied; MSBuild conditions other than `IsTestProject` on `<Nullable>` are
  not evaluated.
- Go: only `json` tags are read (`form`, `query`, `uri` tags are not).
- PHP: rules and keys from trait methods are not followed (the shape is
  marked incomplete); Laravel nested keys are kept as dotted names.
- Ruby: response shapes are not read (no reader names a serializer).

## Integrator notes

- **Files touched outside `src/extract/shapes/`** (one hook each, after the
  reader has built its entries):
  - `src/extract/endpoints/spring.ts` (JVM)
  - `src/extract/endpoints/go-http.ts` — the only Go reader file touched:
    two imports and the `evaluateGoRoutes` result passed through
    `fillGoShapes`. Shape resolution lives in `shapes/go.ts` and
    `shapes/go-read.ts`; it uses `GoDirResolver`, `goDirOf` and
    `importAliases` from `endpoints/go-packages.ts` read-only. The Go
    router-wrapper work (gitea) should merge cleanly around it.
  - `src/extract/endpoints/aspnet.ts` (C#; also reads project files for the
    nullable context)
  - `src/extract/endpoints/laravel.ts`, `src/extract/endpoints/symfony.ts`
    (PHP)
  - `src/extract/endpoints/ruby.ts` (Ruby)
- **No change to `src/types/*`, `src/drift/*`, `src/render/*`, the
  TypeScript / Python readers, `docs/`, CHANGELOG or README.** No new
  optional property was needed.
- **Drift:** fields appear on shapes that had none in 1.x snapshots. A
  snapshot diff should treat "fields added where there were none" as
  information, not a breaking change.
- **Performance / caching:** each shape reader memoises per shape. The C# and
  Go shape readers parse declaration files again; sharing the endpoint
  readers' parses (or caching parsed files by content hash in orchestration)
  would remove most of the added time.
- **Existing helpers reused, none deleted:** `php-classes.ts`
  (`PhpClassLocator`), `php-tree.ts`, `csharp-tree.ts`,
  `schema/efcore-projects.ts` (`nullableProjects`), `ruby-ast.ts`,
  `ruby-repo.ts`, `go-packages.ts`.

## Nested shapes

Before this change, a type that only a field named never reached the
snapshot's `shapes` section or api.md. For example, Gin's
`CreateUser{ Address Address }` gave the field `shape: "Address"`, but
`Address` itself was not listed, so a change inside `Address` was not seen.
The JVM, Go, C# and PHP fill functions now also return the declarations
their fields' `shape` names resolve to, read with their fields,
recursively:

- **Shared walk:** `collectNested` in `shapes/common.ts`. It is a
  breadth-first walk with a visited set keyed by kind, role, name and
  declaration, so cycles end, and it stops at 8 levels. Each nested type is
  read in the role of the shape that refers to it.
- **Naming:** nested types are named like that reader's endpoint shapes:
  the field's `shape` text, the parent's kind, and (Go and PHP) the
  declaring file. `fieldShapeKey` therefore links the field to it.
- **PHP:** a JsonResource that `new`, `::make` or `::collection` names in
  `toArray()`, and a `#[MapRequestPayload]` property's class (inherited
  ones included). A FormRequest has none.
- **Ruby:** has none. A nested `permit` is a dotted field name of the same
  shape.
- **Plumbing:** each reader's result carries the nested types in an
  optional `shapes` property. That property is local to the reader's
  result interface, not `src/types`. `endpoints/index.ts` merges them into
  `EndpointsResult.shapes` after the TypeScript/Python resolver's shapes,
  sorted by kind, name and file. It keeps the resolver's list as is when
  no reader returns any.
- **Join:** the catalog joins several readings of one declaration
  (`merged()` in `drift/shape-catalog.ts`, unchanged). A type that is an
  endpoint's response and also nested in a request is therefore catalogued
  as true of both directions.

Coverage: the endpoints extractor run on base (686096f) and on this branch,
one repo at a time with a 3072 MB heap. Endpoints, guards and gaps are
byte-identical on all 13 repos. api.md is identical above its shapes
section.

| Repo | Nested readings | New snapshot shapes | Existing entries changed | Time base → branch |
|---|---:|---:|---|---:|
| mall | 9 | 9 (122 → 131) | 2, links only | 1.20 s → 1.23 s |
| klaw | 33 | 26 (117 → 143) | 23: 22 links only, plus `EnvParams` (joined) | 4.54 s → 4.51 s |
| bitwarden-server | 173 | 136 (395 → 531) | 107, links only | 6.22 s → 6.11 s |
| photoprism | 52 | 43 (27 → 70) | 9, links only | 6.26 s → 6.23 s |
| eshop | 7 | 5 (21 → 26) | 4, links only | 1.12 s → 1.09 s |
| koel | 5 (1 incomplete) | 0 | 0 | 5.30 s → 5.22 s |
| firefly-iii | 0 | 0 | 0 | 4.99 s → 4.34 s |
| mastodon | 0 (Ruby) | 0 | 0 | 9.13 s → 8.86 s |
| chatwoot | 0 (Ruby) | 0 | 0 | 9.63 s → 9.03 s |
| petclinic-rest, kotlin-spring-realworld, portainer, symfony-demo | 0 | 0 | 0 | unchanged (noise) |

- "Links only" means a field's `shape` that named an uncatalogued type now
  holds the catalogue key (`"PmsSkuStock"` becomes `"java:PmsSkuStock"`),
  and the api.md row links to the type.
- koel's nested resources are all endpoint shapes already and read the
  same, so nothing new is catalogued.
- firefly-iii's resources name no nested resource.
- klaw `EnvParams` is a response type and is also nested in a request, so
  the join makes its fields optional.
- Timing is unchanged within noise: the nested reads reuse each reader's
  memoised parses.

Tests: `tests/shapes-nested.test.ts` runs the whole endpoints extractor,
then the snapshot, then `diffSnapshots`:

- **JVM (Java records, two levels):** the nested types reach the snapshot,
  and removing a nested required response field is breaking.
- **Go:** the same two checks, plus a cycle (`Node` ↔ `Child`,
  self-references) that catalogues each struct once.
- **C#:** the same two checks.
- **PHP:** the same two checks for a Laravel nested JsonResource. A Symfony
  nested payload class is read as a request, so a new required constructor
  parameter is breaking.

Files touched for this change:

- `shapes/common.ts`, `jvm.ts`, `go.ts`, `csharp.ts`, `php.ts`
- `endpoints/spring.ts`, `go-http.ts` (again the only Go reader file:
  result field and pass-through), `aspnet.ts`, `laravel.ts`, `symfony.ts`,
  `index.ts`
