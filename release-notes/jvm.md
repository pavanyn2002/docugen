# JVM endpoints (branch `v2/jvm`)

Java and Kotlin endpoints are now read from tree-sitter syntax trees
(`src/extract/endpoints/jvm/`) instead of regular expressions. Spring Security
configuration is interpreted. Spring functional routes, JAX-RS (with Quarkus),
Micronaut, Ktor, STOMP and WebSocket endpoints are new.

## Proposed CHANGELOG entries

### Added

- **Java and Kotlin endpoints are read from syntax trees.** Entries are marked
  `ast`, high certainty. The reader covers:
  - Spring MVC `@RequestMapping` and its `method = {...}` / `path` / `value`
    arrays;
  - mappings inherited from base classes and from interfaces in the repository
    (the closest declaration wins);
  - constants (scoped by file, import and package, and `null` when ambiguous)
    and `${...}` placeholders;
  - parameters;
  - request and response shape names (`@RequestBody` type, and the return type
    with `ResponseEntity` / `HttpEntity` / `Mono` / `CompletableFuture` / `Uni`
    / `HttpResponse` unwrapped, for `@RestController` and `@ResponseBody`
    handlers only);
  - `@PreAuthorize`, `@Secured`, `@RolesAllowed`, `@PermitAll`, `@DenyAll` and
    Quarkus `@Authenticated` as middleware labels;
  - specExcluded for `@Hidden`, `@Operation(hidden = true)` and `@ApiIgnore`.

  `@FeignClient`, `@HttpExchange`, `@RegisterRestClient` and Micronaut
  `@Client` interfaces are excluded.
- **Spring Security is interpreted.** The reader handles:
  - sources: `SecurityFilterChain` / `SecurityWebFilterChain` beans and
    `WebSecurityConfigurerAdapter.configure(HttpSecurity)`;
  - the lambda DSL, the chained DSL (`.and()`) and the Kotlin DSL
    (`http { authorizeHttpRequests { authorize(...) } }`);
  - `authorizeHttpRequests`, `authorizeRequests` and `authorizeExchange`;
  - `requestMatchers` / `antMatchers` / `mvcMatchers` / `pathMatchers`, with an
    optional `HttpMethod`;
  - `permitAll`, `authenticated`, `hasRole`, `hasAnyRole`, `hasAuthority`,
    `hasAnyAuthority`, `denyAll`, `anonymous`, `fullyAuthenticated`,
    `access(...)` and `anyRequest()`;
  - several chains, ordered by `securityMatcher(...)` and `@Order`;
  - helper methods that a chain passes its `HttpSecurity` to.

  Rules are applied first-match, with Ant / PathPattern semantics, and become
  labels such as `spring-security: hasRole('ADMIN')`. Partial and uncertain
  outcomes are reported, not hidden:
  - `(only GET /orders/42)` when the rule matches only part of an endpoint;
  - `(unless the rule at SecurityConfig.java:44 matches first)` when an earlier
    rule cannot be read;
  - `[when @ConditionalOnProperty(name = "x", havingValue = "true")]` for a
    chain that applies only under a condition.

  In a multi-module Maven or Gradle build, a chain applies only to the modules
  that depend on its module.
- **Spring functional routes.** Covers:
  - the `RouterFunctions.route()` builder with `path` / `nest` / `add`;
  - composed `route(GET("/x"), h)` / `nest(path("/a"), r)` / `andRoute` /
    `andNest` / `and`;
  - routers held in local variables or built by other methods of the class;
  - the Kotlin `router { }` and `coRouter { }` DSLs, with `"/api".nest { }`.
- **JAX-RS.** Covers:
  - `@Path` on classes and methods, with paths inherited from interfaces;
  - `@ApplicationPath` per build module;
  - request bodies (the unannotated entity parameter);
  - role annotations, including Quarkus `@Authenticated`.

  Sub-resource locators become gaps.
- **Micronaut** `@Controller` with `@Get` / `@Post` / ... and RFC 6570
  templates (`/search{?q}` becomes `/search`). `@Secured(SecurityRule.IS_AUTHENTICATED)`
  becomes `Secured(isAuthenticated())`.
- **Ktor.** Covers:
  - `routing { }` and `install(Routing) { }`, with `route`, the verbs, `sse`
    and `webSocket`;
  - `authenticate("name") { }`, which becomes middleware `authenticate(name)`;
  - other wrapping blocks, labelled by name;
  - `Route.x()` extension functions, followed from where they are called.
    Functions that are never mounted are listed with `finalPathResolved: false`
    and a gap;
  - type-safe `@Resource` routes (`get<Articles.Id>`, `resource<Login> { }`).
- **Realtime:**
  - STOMP: `@MessageMapping` / `@SubscribeMapping` become `EVENT` entries with
    protocol `stomp`, at `<application destination prefix>#/destination`;
  - `addEndpoint("/ws")` becomes `WS stomp`;
  - Spring `addHandler(h, "/x")` and Jakarta / javax `@ServerEndpoint` become
    `WS websocket`.

  `@MessageMapping` is read as STOMP only when a STOMP broker configuration
  reaches the controller's module. RSocket controllers get a gap.
- **Completeness audit.** These produce precise gaps, never silent misses:
  - a mapping annotation outside a served controller;
  - an unresolvable functional route or Ktor route;
  - an unread STOMP prefix;
  - a sub-resource locator;
  - an interface that is not in the repository;
  - a Kotlin file the grammar misreads.
- Stack detection: Quarkus / Micronaut and Ktor now cover endpoints. There is a
  new JAX-RS (Jersey, RESTEasy) row. The endpoint extractor's `detected` list
  names the JVM frameworks it read: `spring`, `spring-functional`, `jax-rs`,
  `micronaut`, `ktor` and `spring-websocket`.

### Changed

- The `spring-security-config-not-read` gap is now emitted only for
  configuration that cannot be placed in a chain:
  - an `HttpSecurity` method that is not a bean, not `configure`, and not called
    from a chain;
  - an `authorizeHttpRequests(customizer)` that cannot be followed;
  - `apply(...)` / `with(...)` custom configurers.

  `spring-security-rule-unresolved` names a rule whose matchers cannot be
  evaluated.
- The gaps `spring-functional-routes-not-extracted` and `jaxrs-not-extracted`
  are gone: those routes are read now.
- The root-path gap (`spring-context-path-not-applied`) also covers:
  - `spring.webflux.base-path`;
  - `quarkus.http.root-path` and `quarkus.rest.path` / `quarkus.resteasy.path`;
  - `micronaut.server.context-path`.

## Proposed text for `docs/supported-stacks.md`

In the **API endpoints** row, replace `**Java / Kotlin:** Spring MVC controllers.` with:

> **Java / Kotlin:** Spring MVC and WebFlux controllers, Spring functional routes (`RouterFunctions`, `router { }`, `coRouter { }`), JAX-RS resources (Jersey, RESTEasy, Quarkus), Micronaut controllers, Ktor routing, STOMP `@MessageMapping` and WebSocket endpoints, with Spring Security rules applied as guards.

In **How each language is read**, split Java and Kotlin out of the heuristic row and add:

> | Java, Kotlin endpoints | A tree-sitter syntax tree | `ast`, high certainty |

The heuristic row then reads `Python, Go, Ruby, PHP, C#, and Java / Kotlin schema and jobs`. Adjust this if other areas change the row too.

In **Recognised, not yet read**, remove `Quarkus / Micronaut, Ktor,` from the Web and API list.

In **Known limits of the readers**, replace the Spring bullet with:

> - **Java / Kotlin endpoints:** the reader does not cover everything:
>   - Controllers that implement an interface generated at build time (OpenAPI Generator `interfaceOnly`, Quarkus OpenAPI generator) are not documented. The interface is not in the repository, so a `spring-interface-not-in-repository` gap names it.
>   - Spring Security rules are applied first-match by URL pattern:
>     - A rule whose matcher is computed at runtime cannot be evaluated. It is labelled `(unless the rule at File.java:N matches first)` and reported as a gap.
>     - Rules added in a loop over runtime data cannot be read.
>     - Custom `SecurityConfigurer`s cannot be read.
>     - Method security expressions are shown as written, not evaluated.
>   - JAX-RS sub-resource locators, RSocket `@MessageMapping` handlers, and Ktor routes whose path is a runtime value are reported as gaps.
>   - Kotlin files that the grammar cannot parse are reported with a `source-syntax-error` gap. Some valid files are affected: a one-line nested object followed by annotated members, and a call to a function named `dynamic`.
>   - `@Embedded` columns and `@JoinTable` join tables, and Kotlin entities whose properties are in the primary constructor, are schema limits and are unchanged.

## Proposed text for `KNOWN-LIMITATIONS.md` (`docs/engineering/KNOWN-LIMITATIONS.md`)

In the heuristic-readers row, remove Java and Kotlin from the list for endpoints:

> | **Heuristic readers for Python, Go, Ruby, PHP and C#, and for Java / Kotlin schema and jobs.** They are pattern matchers over comment-stripped source, not parsers, so unusual formatting can be missed. | Rows are marked `~heuristic` (low certainty). A missed declaration is not reported. |

In the guards row, replace `Spring Security HttpSecurity / SecurityFilterChain rules are not interpreted.` and `Spring: yes, a spring-security-config-not-read gap at the configuration.` with:

> … Spring Security `SecurityFilterChain` / `WebSecurityConfigurerAdapter` rules are applied first-match by URL pattern. A rule docgen cannot evaluate is kept, with the caveat `(unless the rule at File.java:N matches first)`. A chain under `@Profile` / `@Conditional…` is labelled with its condition. Method-security expressions are shown as written, not evaluated. | … Spring: yes, `spring-security-rule-unresolved` at the rule, `spring-security-config-not-read` at configuration that cannot be placed in a chain, and `spring-security-no-matching-rule` for endpoints no rule matches under `authorizeHttpRequests`. |

Add a row:

> | **Java / Kotlin controllers built from an interface generated at build time** (OpenAPI Generator `interfaceOnly`, as in spring-petclinic-rest; the Quarkus OpenAPI generator) are not documented. The routes live in the generated interface, which is not in the repository. | Yes: `spring-interface-not-in-repository` names the interface. A Quarkus class that implements a generated JAX-RS interface carries no annotation, so it is not reported. |

## Benchmark (`bench/manifest.json`)

| Repository | Commit | Truth | Precision | Recall |
|---|---|---|---|---|
| Aiven-Open/klaw (Spring MVC, Spring Security) | `dd6f67acc1b877e29bf7fb6ae78c3bdc25299566` | `openapi.yaml`, which is JSON despite its name. springdoc-openapi-maven-plugin writes it from the running server (`core/pom.xml`: `apiDocsUrl`, `outputDir`), and a CI workflow keeps it in sync. Checked by `openapi_operations.py` with `endpointFiles: core/`. | 0.69 (167/242) | 1 (167/167) |

**Why precision is below 1.** springdoc documents only `@RestController` and
`@ResponseBody` handlers. The 75 extracted routes that are not in the spec are
real page routes of plain `@Controller` classes:

| Class | Routes |
|---|---|
| `TemplateMapController` | 72 |
| `ResourceClientController` | 2 |
| `CoralController` | 1 |

The pinned minimum is therefore precision 0.69 and recall 1. The old regex
reader extracts the same 271 endpoints, so its score is the same. The gain on
klaw is in guards and shapes, which the spec does not check.

I considered and rejected two other truth sources:
- **spring-petclinic-rest.** Its `openapi.yml` is the *input* of OpenAPI
  Generator: the controllers implement interfaces generated into `target/`. It
  is not independent truth, and the routes are not in the repository.
- **quarkusio/quarkus-super-heroes.** Its committed specs are also the input of
  a generator.

**JAX-RS and Ktor have no independent truth** among the assigned repositories,
so I hand-verified a sample of 50 endpoints:
- **Method:** a deterministic pseudo-random sample (seeded linear
  congruential generator, `scratchpad/jvm/sample2.mjs`). It prints each entry
  with its source line, the two lines around it, and the enclosing
  `@Path` / `route` / `authenticate` lines. Every questionable one was checked
  in the file: the two `DELETE /fruits/{id}` entries in different modules, the
  class-level `@Path("/")` of `EmitterResource`, and `post("/logout")` sitting
  outside `route("/login")`.
- **quarkus-quickstarts** at `28076cfc`: 30 of 30 correct (method, path and
  guard).
- **ktor-samples** at `17cc63e6`: 20 of 20 correct, including:
  - typed resources `ViewKweet` → `/kweet/{id}` and `UserPage` →
    `/user/{user}`;
  - the `authenticate(auth-oauth-google)` labels;
  - nested `route("wish")`.

## Differential check (old regex reader vs new, `docgen diff`)

How I ran it: the old reader was built from `release/2.0.0` as I found it
(`old-dist/cli.js`) and run with
`extract --out docs/jvm-old|jvm-new --no-config-exec`. Times are wall-clock
times of the whole `extract` run, with `NODE_OPTIONS=--max-old-space-size=3072`,
on a machine shared with other agents. They vary by about ±20% between runs.

| Repository (commit) | Endpoints old → new | Wall time old → new | `docgen diff` |
|---|---|---|---|
| macrozheng/mall (`dcaa93b3`) | 246 → 246 | 4.7 s → 4.4 s | 238 guards added, 236 response shapes added, 0 endpoints added or removed |
| spring-petclinic-rest (`476026ae`) | 1 → 1 | 2.7 s → 2.7 s | 1 guard added; +9 `spring-interface-not-in-repository` gaps |
| gothinkster/kotlin-spring-realworld (`848c29e3`) | 19 → 19 | 2.2 s → 2.5 s | no change |
| ktorio/ktor-samples (`17cc63e6`) | 0 → 76 | 4.8 s → 5.2 s | 76 added |
| quarkusio/quarkus-quickstarts (`28076cfc`) | 2 → 343 | 9.1 s → 8.6 s | 343 added, 2 ids renamed |
| hantsy/spring-reactive-sample (`63f99fb1`) | 308 → 385 | 11.1 s → 9.2 s | 78 added, 1 id renamed, 42 guards added, 247 response shapes added |
| Aiven-Open/klaw (`dd6f67ac`) | 271 → 271 | 16.3 s → 13.0 s | 271 guards added, 195 response shapes added |

Every difference, explained:

- **Response shapes, "changed from (undeclared)".** The old reader set no
  response shapes. The new one names the payload type of `@RestController` and
  `@ResponseBody` handlers, with `ResponseEntity` / `Mono` unwrapped. Examples:
  - mall: `CommonResult<CommonPage<PmsProduct>>`;
  - klaw: `ApiResponse`;
  - spring-reactive-sample: `Post`, `Flux<Post>`.

  `docgen diff` classes a shape going from undeclared to declared as
  *breaking*. That is an integrator decision (see below), not a reader
  regression.
- **Guards, "now also runs `spring-security: …`".** These are Spring Security
  rules, interpreted for the first time. Before, there were only
  `spring-security-config-not-read` gaps: mall 2, petclinic-rest 2,
  spring-reactive-sample 14, klaw 4.
  - **mall**, `mall-security/.../SecurityConfig.java`:
    - `for (String url : ignoreUrlsConfig.getUrls()) registry.requestMatchers(url).permitAll();`
      loops over runtime configuration, so it cannot be read;
    - the `anyRequest().access(...)` rule after it is therefore labelled
      `(unless the rule at SecurityConfig.java:44 matches first)`;
    - this gives 225 endpoints with that label and one
      `spring-security-rule-unresolved` gap;
    - the 13 `mall-demo` endpoints get `permitAll` from mall-demo's own chain;
    - the 8 `mall-search` endpoints get no label, which is correct:
      `mall-search/pom.xml` does not depend on `mall-security`.
  - **petclinic-rest:** its two chains are labelled with their conditions:
    - `authenticated [when @ConditionalOnProperty(name = "petclinic.security.enable", havingValue = "true")]`;
    - `permitAll [… havingValue = "false"]`.
  - **klaw:** each `core` endpoint carries both chains, each with its
    condition:
    - `SecurityConfigNoSSO`, `fullyAuthenticated`, under `klaw.enable.sso=false`;
    - `SecurityConfigSSO`, `authenticated`. Its rules sit in
      `ConfigUtils.applyHttpSecurityConfig(http, …)`, which is now read as part
      of the chain.

    Each label has the `(unless …)` caveat, because
    `requestMatchers(ConfigUtils.getStaticResources(coralEnabled))` is computed
    at runtime. The 29 `cluster-api` endpoints get their own module's chain.
  - **spring-reactive-sample:** 42 endpoints get labels from the WebFlux
    `authorizeExchange` chains. One example is boot-data-redis-template:
    - `pathMatchers("/posts/*/favorites", "/posts/*/favorited").authenticated()`;
    - then `POST`/`PUT`/`DELETE /posts/**` authenticated;
    - then `anyExchange().permitAll()`.

    The labels match those rules, including `GET /posts/{slug}/favorited` →
    `authenticated`.
- **Endpoints added:**
  - **ktor-samples:** 76 Ktor routes. The old reader did not read Ktor.
  - **quarkus-quickstarts:** 343 JAX-RS resources and `@ServerEndpoint`s.
    Before, there were 146 `jaxrs-not-extracted` gaps.
  - **spring-reactive-sample:** 78 functional routes. Before, there were 13
    `spring-functional-routes-not-extracted` gaps.
- **Ids renamed, shown as removed + added.**
  - quarkus-quickstarts, `GET /greeting` (spring-security-quickstart) and
    `GET /greeting/{name}` (spring-web-quickstart): JAX-RS modules now also
    serve `GET /greeting`, so `resolveDuplicates` qualifies the id with the
    module (`GET /greeting [spring-security-quickstart:spring:spring-security-quickstart]`).
    It is the same entry.
  - spring-reactive-sample, `GET /api/posts` (security-api-key): the same
    entry, qualified for the same reason.
- **spring-reactive-sample, gap changes:**
  - `duplicate-endpoint` 3 → 4. The new one is `kotlin-dsl/.../Routes.kt`,
    which declares `GET /api/posts` twice, under
    `accept(MediaType.APPLICATION_JSON).nest` and
    `accept(MediaType.TEXT_EVENT_STREAM).nest` (lines 18 and 22). That is
    content negotiation on one path, so two entries are correct.
  - `message-mapping-not-stomp` 0 → 4: the RSocket controllers in
    `boot-rsocket-*` / `rsocket-*` use `@MessageMapping` with no STOMP broker.
    Before, they were silently ignored.
- **ktor-samples, remaining gaps.** These are real:
  - three `ktor-route-unresolved`:
    - `get("{$pathParameterName...}")` uses a local `val`;
    - two `route(path)` calls take function parameters;
  - one `source-syntax-error`: `httpbin/Server.kt:199` calls `dynamic()`,
    which the Kotlin grammar treats as a keyword.

**Regressions found by the differential check and fixed before handing over.**
None remain:
- RSocket `@MessageMapping` was emitted as STOMP `EVENT`s.
- A router held in a local variable was emitted without its `nest(path(...))`
  prefix. For example, boot-data-redis-template had `DELETE /{id}` instead of
  `DELETE /posts/{id}`.
- Ktor `resource<Login> { }` was shown as a middleware label `resource`.
- Ktor `delete(dao, hash)`, a repository `Route.delete` function, was read as
  `DELETE dao`.
- Kotlin grammar quirks lost whole files, and the retry recovers them:
  - `val x = …` followed by a Ktor `get("/x")` was read as a property getter;
  - annotations were detached before an empty-constructor class or a function
    after a comment;
  - a one-line `companion object { … }`.

## Tests

- **Full suite at the end:** `npx vitest run --maxWorkers=3`: 165 files, 3149
  tests, all passed.
- **New test files:**
  - `tests/jvm-spring-mvc.test.ts`, 13 tests: method/path arrays, interface
    and base-class inheritance, client exclusion, constants and placeholders,
    shapes, security annotations, specExcluded, Kotlin, a one-line companion
    recovered, misread Kotlin reported, the mapping-outside-controller audit,
    syntax errors;
  - `tests/jvm-spring-security.test.ts`, 10 tests: lambda DSL, chained adapter
    DSL, `securityMatcher` + `@Order`, Kotlin DSL, `access()`, partial and
    unreadable rules, no matching rule, module scoping, conditional chains,
    helper methods;
  - `tests/jvm-frameworks.test.ts`, 13 tests: the WebFlux builder, composed
    routes and local routers, Kotlin `coRouter`, unresolved functional routes,
    JAX-RS (application path, interface, body, roles, `@Authenticated`) and
    locators, Micronaut, Ktor (extension functions, `authenticate`,
    `webSocket`, typed resources, `resource<T>`, unmounted functions, the
    getter quirk), STOMP / WebSocket / `@ServerEndpoint`, RSocket not read as
    STOMP;
  - `tests/helpers/jvm.ts` holds the shared temporary-repository helpers.
- **Existing tests changed, each with its justification:**
  - `tests/spring-endpoints.test.ts`:
    1. `analyseSpringFile` is now `async`, because grammars load
       asynchronously. Calls are awaited, and those tests are `async`. There is
       no change of expectation.
    2. `extractionMethod` / `certainty` now expect `'ast'` / `'high'`, because
       the reader is now a parser. The old expectation pinned the old
       implementation.
    3. "says so when routes are declared functionally or with JAX-RS" is
       replaced by "reads functional routes and JAX-RS resources instead of
       reporting them" (`GET /x`, `GET /things`, no gaps). The old test pinned
       the not-extracted gaps of a limitation that no longer exists. The JAX-RS
       fixture gains `import jakarta.ws.rs.GET;`, as real code has, because the
       reader resolves verb annotations by import so that a stray `@GET` from
       another library is not misread.
  - `tests/spring-security-config.test.ts`:
    1. "reports access rules configured outside the controllers as a gap" now
       expects the guard label `spring-security: authenticated` and no
       not-read gap. The old expectation pinned the limitation this work
       removes.
    2. New: "still reports HttpSecurity rules it cannot place in a chain as a
       gap". It keeps the gap's line-number check (line 6, the method, not the
       import).

## Integrator notes

- **`docgen diff` and shapes.** A response shape going from undeclared to
  declared is classed as *breaking* (mall: 236 such changes). Consider classing
  `(undeclared) → X` as additive or info in `src/drift/`. I did not touch drift
  code.
- **Old helpers.** The endpoints reader no longer imports
  `src/extract/java-source.ts` or `src/extract/spring-constants.ts`. I left
  both untouched:
  - `spring-constants.ts` is still used by the JPA schema reader;
  - `java-source.ts` is still used by schema and jobs.

  `tests/spring-endpoints.test.ts` still tests `stripJavaComments`. It imports
  it from `java-source.ts` directly. Move that test with the helper when it is
  deleted.
- **`analyseSpringFile` is now async.** No other caller exists in `src/`.
- **`SpringResult` has a new optional field `frameworks`.** It is local to
  `spring.ts`, not in `src/types/`. The dispatcher uses it to fill `detected`.
  There are no changes to `src/types/entries.ts` or `src/types/core.ts`.
- **Kotlin grammar quirks.** These apply to tree-sitter-kotlin 1.1.0. The retry
  in `jvm/parse.ts` handles them by respelling lines without moving any line:
  it inserts `;` after a `val` line and swaps `companion object` for
  `object Companion`, which has the same length. A `.kt` file whose top level
  still holds an expression gets a `source-syntax-error` gap ("a declaration
  read as an expression"), so a misread is never silent. If the grammar is
  upgraded, these workarounds can be re-checked against
  `tests/jvm-spring-mvc.test.ts` and `tests/jvm-frameworks.test.ts`.
- **Type resolution.** In a multi-module repository with repeated package
  names, type resolution now prefers the candidate nearest by directory, the
  closest stand-in for "the same module". On a tie it falls back to the old
  behaviour, the first by path.
- **Ownership tag.** Entries keep the ownership tag `spring` for every JVM
  framework, so endpoint ids are unchanged for existing Spring repositories.
- **Commits touching `bench/`:** `bench/manifest.json` gains the klaw entry.
  `bench/run.mjs` and `bench/truth/` are unchanged in the end; a YAML truth
  script was added and then removed when klaw's spec turned out to be JSON.

## Not finished, or decided against

- **Generated interfaces.** Controllers built from an OpenAPI-generated
  interface (petclinic-rest, quarkus-super-heroes) are not documented. Reading
  the generator's input spec would document the spec, not the code. A gap
  names the interface for Spring. For JAX-RS, a class that implements a
  generated interface has no annotation to notice, so it is not reported.
- **Micronaut on a real repository.** Not run; it is covered by unit tests only.
  The assigned Quarkus/Micronaut slot was used for quarkus-quickstarts.
- **Local variables in Ktor paths.** A path built from a local `val` (for
  example ktor-samples filelisting) gets a gap instead of being evaluated.
  Constants and properties are evaluated.
- **Method security.** Expressions in `@PreAuthorize` are shown as written,
  not evaluated.
- **Unchecked Spring Security behaviour:**
  - `authorizeRequests` with no matching rule gets no label and no gap, which
    is what Spring does: the request is let through;
  - with `authorizeHttpRequests` / `authorizeExchange`, the outcome depends on
    the Spring Security version, so a gap says so.
- **Grammar failures without a workaround.** Calls to `dynamic()` and some
  one-line nested objects followed by annotated members still fail to parse.
  They are reported, not recovered.
- **Long `access(...)` labels.** mall's
  `access(dynamicAuthorizationManager==null? …)` is kept in full, as written.
  Shortening it would hide what the rule says.
