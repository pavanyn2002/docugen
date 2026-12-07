import { afterAll, describe, expect, it } from 'vitest';
import { cleanRepos, extract, gapKinds, guarded, routes, src } from './helpers/jvm.js';

afterAll(cleanRepos);

describe('Spring functional routes', () => {
  it('reads the RouterFunctions.route() builder with path and nest', async () => {
    const result = await extract({
      'src/main/java/app/Routes.java': src(
        'package app;',
        'import org.springframework.web.reactive.function.server.*;',
        'import static org.springframework.web.reactive.function.server.RouterFunctions.route;',
        'class Routes {',
        '  @Bean RouterFunction<ServerResponse> routes(PostHandler h) {',
        '    return route()',
        '      .path("/posts", b -> b',
        '        .GET("", h::all)',
        '        .GET("/{id}", h::get)',
        '        .POST("", h::create))',
        '      .nest(RequestPredicates.path("/admin"), b -> b.DELETE("/{id}", h::delete))',
        '      .build();',
        '  }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['DELETE /admin/{id}', 'GET /posts', 'GET /posts/{id}', 'POST /posts']);
    expect(result.frameworks).toContain('spring-functional');
  });

  it('reads composed routes, including routers held in variables and included methods', async () => {
    const result = await extract({
      'src/main/java/app/Routes.java': src(
        'package app;',
        'import static org.springframework.web.reactive.function.server.RouterFunctions.*;',
        'import static org.springframework.web.reactive.function.server.RequestPredicates.*;',
        'class Routes {',
        '  @Bean RouterFunction<ServerResponse> routes(PostHandler h) {',
        '    RouterFunction<ServerResponse> posts = route(GET("/"), h::all).andRoute(POST("/"), h::create);',
        '    return nest(path("/posts"), posts).and(users(h));',
        '  }',
        '  RouterFunction<ServerResponse> users(PostHandler h) {',
        '    return route(GET("/users/{name}").and(accept(APPLICATION_JSON)), h::user);',
        '  }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /posts', 'GET /users/{name}', 'POST /posts']);
  });

  it('reads the Kotlin router and coRouter DSLs', async () => {
    const result = await extract({
      'src/main/kotlin/app/Routes.kt': src(
        'package app',
        'import org.springframework.web.reactive.function.server.coRouter',
        'class Routes(private val h: PostHandler) {',
        '  fun routes() = coRouter {',
        '    "/api".nest {',
        '      GET("/posts", h::all)',
        '      POST("/posts", h::create)',
        '    }',
        '    GET("/health") { ok().buildAndAwait() }',
        '  }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /api/posts', 'GET /health', 'POST /api/posts']);
  });

  it('reports a route whose path cannot be evaluated', async () => {
    const result = await extract({
      'src/main/java/app/Routes.java': src(
        'package app;',
        'import static org.springframework.web.reactive.function.server.RouterFunctions.route;',
        'class Routes {',
        '  @Bean RouterFunction<ServerResponse> routes(PostHandler h, Props p) {',
        '    return route().GET(p.base(), h::all).build();',
        '  }',
        '}',
      ),
    });
    expect(routes(result)).toEqual([]);
    expect(gapKinds(result)).toContain('functional-route-unresolved');
  });
});

describe('JAX-RS', () => {
  it('reads resources with @ApplicationPath, interface paths, request bodies and role annotations', async () => {
    const result = await extract({
      'src/main/java/app/App.java': src('package app;', 'import jakarta.ws.rs.ApplicationPath;', '@ApplicationPath("/api")', 'class App extends Application {}'),
      'src/main/java/app/FruitApi.java': src(
        'package app;',
        'import jakarta.ws.rs.*;',
        '@Path("/fruits")',
        'interface FruitApi {',
        '  @GET List<Fruit> list();',
        '}',
      ),
      'src/main/java/app/FruitResource.java': src(
        'package app;',
        'import jakarta.ws.rs.*;',
        'import jakarta.annotation.security.RolesAllowed;',
        'import io.quarkus.security.Authenticated;',
        '@Authenticated',
        'class FruitResource implements FruitApi {',
        '  public List<Fruit> list() { return null; }',
        '  @POST @RolesAllowed("admin") @Consumes("application/json")',
        '  public Response add(Fruit fruit) { return null; }',
        '  @DELETE @Path("{id}") public void remove(@PathParam("id") long id) {}',
        '}',
      ),
    });
    expect(guarded(result)).toEqual([
      'DELETE /api/fruits/{id} -> Authenticated',
      'GET /api/fruits -> Authenticated',
      'POST /api/fruits -> Authenticated | RolesAllowed(admin)',
    ]);
    expect(result.entries.find((entry) => entry.method === 'POST')?.requestShape?.name).toBe('Fruit');
    expect(result.frameworks).toContain('jax-rs');
  });

  it('reports a sub-resource locator as a gap', async () => {
    const result = await extract({
      'src/main/java/app/Root.java': src(
        'package app;',
        'import jakarta.ws.rs.*;',
        '@Path("/root")',
        'class Root {',
        '  @GET public String get() { return ""; }',
        '  @Path("/child") public Child child() { return new Child(); }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /root']);
    expect(gapKinds(result)).toContain('jaxrs-subresource-locator');
  });
});

describe('Micronaut', () => {
  it('reads controllers, RFC 6570 templates and @Secured', async () => {
    const result = await extract({
      'src/main/java/app/Books.java': src(
        'package app;',
        'import io.micronaut.http.annotation.*;',
        'import io.micronaut.security.annotation.Secured;',
        'import io.micronaut.security.rules.SecurityRule;',
        '@Controller("/books")',
        '@Secured(SecurityRule.IS_AUTHENTICATED)',
        'class Books {',
        '  @Get("/{id}") Book get(Long id) { return null; }',
        '  @Get("/search{?q}") List<Book> search(String q) { return null; }',
        '  @Post Book save(@Body Book book) { return null; }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /books/search', 'GET /books/{id}', 'POST /books']);
    expect(result.entries.every((entry) => entry.middleware.some((label) => label.includes('isAuthenticated()')))).toBe(true);
    expect(result.frameworks).toContain('micronaut');
  });
});

describe('Ktor', () => {
  it('reads routing blocks, nested routes, authenticate and Route extension functions', async () => {
    const result = await extract({
      'src/main/kotlin/app/Application.kt': src(
        'package app',
        'import io.ktor.server.routing.*',
        'import io.ktor.server.auth.*',
        'fun Application.module() {',
        '  routing {',
        '    get("/") { call.respondText("hi") }',
        '    route("/api") {',
        '      authenticate("jwt") {',
        '        users()',
        '      }',
        '    }',
        '    webSocket("/ws") { }',
        '  }',
        '}',
      ),
      'src/main/kotlin/app/Users.kt': src(
        'package app',
        'import io.ktor.server.routing.*',
        'fun Route.users() {',
        '  route("/users") {',
        '    get { }',
        '    post("/{id}") { }',
        '  }',
        '}',
      ),
    });
    expect(guarded(result)).toEqual([
      'GET / -> ',
      'GET /api/users -> authenticate(jwt)',
      'POST /api/users/{id} -> authenticate(jwt)',
      'WS /ws -> ',
    ]);
    expect(result.entries.find((entry) => entry.method === 'WS')?.protocol).toBe('websocket');
    expect(result.frameworks).toContain('ktor');
  });

  it('reads type-safe resources and resource scopes', async () => {
    const result = await extract({
      'src/main/kotlin/app/Routes.kt': src(
        'package app',
        'import io.ktor.resources.*',
        'import io.ktor.server.resources.*',
        '@Resource("/articles")',
        'class Articles {',
        '  @Resource("{id}")',
        '  class Id(val parent: Articles = Articles(), val id: Long)',
        '}',
        '@Resource("/login")',
        'class Login(val user: String = "")',
        'fun Application.module() {',
        '  routing {',
        '    get<Articles> { }',
        '    get<Articles.Id> { }',
        '    resource<Login> {',
        '      post { }',
        '    }',
        '  }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /articles', 'GET /articles/{id}', 'POST /login']);
  });

  it('marks routes in a Route function never mounted, and reports unreadable paths', async () => {
    const result = await extract({
      'src/main/kotlin/app/Orphan.kt': src(
        'package app',
        'import io.ktor.server.routing.*',
        'fun Route.orphan(base: String) {',
        '  get("/orphan") { }',
        '  get(base) { }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /orphan']);
    expect(result.entries[0]?.finalPathResolved).toBe(false);
    expect(gapKinds(result)).toEqual(['ktor-route-function-not-mounted', 'ktor-route-unresolved']);
  });

  it('parses a Ktor get(...) that follows a local val, which the grammar reads as a getter', async () => {
    const result = await extract({
      'src/main/kotlin/app/Routes.kt': src(
        'package app',
        'import io.ktor.server.routing.*',
        'fun Application.module() {',
        '  routing {',
        '    val users = mutableListOf<String>()',
        '    get("/users") { call.respond(users) }',
        '  }',
        '}',
      ),
    });
    expect(routes(result)).toEqual(['GET /users']);
    expect(gapKinds(result)).toEqual([]);
  });
});

describe('WebSocket and STOMP', () => {
  it('reads STOMP endpoints, application prefixes, @MessageMapping, handlers and @ServerEndpoint', async () => {
    const result = await extract({
      'src/main/java/app/WsConfig.java': src(
        'package app;',
        'import org.springframework.web.socket.config.annotation.*;',
        'import org.springframework.messaging.simp.config.MessageBrokerRegistry;',
        '@EnableWebSocketMessageBroker',
        'class WsConfig implements WebSocketMessageBrokerConfigurer {',
        '  public void registerStompEndpoints(StompEndpointRegistry registry) { registry.addEndpoint("/ws").withSockJS(); }',
        '  public void configureMessageBroker(MessageBrokerRegistry registry) {',
        '    registry.enableSimpleBroker("/topic");',
        '    registry.setApplicationDestinationPrefixes("/app");',
        '  }',
        '}',
      ),
      'src/main/java/app/Chat.java': src(
        'package app;',
        'import org.springframework.stereotype.Controller;',
        'import org.springframework.messaging.handler.annotation.MessageMapping;',
        '@Controller',
        'class Chat {',
        '  @MessageMapping("/chat.send") Message send(Message m) { return m; }',
        '}',
      ),
      'src/main/java/app/Raw.java': src(
        'package app;',
        'import org.springframework.web.socket.config.annotation.*;',
        'class Raw implements WebSocketConfigurer {',
        '  public void registerWebSocketHandlers(WebSocketHandlerRegistry registry) { registry.addHandler(new EchoHandler(), "/echo"); }',
        '}',
      ),
      'src/main/java/app/Legacy.java': src('package app;', 'import jakarta.websocket.server.ServerEndpoint;', '@ServerEndpoint("/legacy")', 'class Legacy {}'),
    });
    const lines = result.entries.map((entry) => `${entry.method} ${entry.path} ${entry.protocol ?? 'http'}`).sort();
    expect(lines).toEqual(['EVENT /app#/chat.send stomp', 'WS /echo websocket', 'WS /legacy websocket', 'WS /ws stomp']);
    expect(result.frameworks).toContain('spring-websocket');
  });

  it('does not read RSocket @MessageMapping controllers as STOMP', async () => {
    const result = await extract({
      'src/main/java/app/Greeter.java': src(
        'package app;',
        'import org.springframework.stereotype.Controller;',
        'import org.springframework.messaging.handler.annotation.MessageMapping;',
        '@Controller',
        'class Greeter {',
        '  @MessageMapping("greet") Mono<String> greet(String name) { return null; }',
        '}',
      ),
    });
    expect(routes(result)).toEqual([]);
    expect(gapKinds(result)).toEqual(['message-mapping-not-stomp']);
  });
});
