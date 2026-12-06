import { afterAll, describe, expect, it } from 'vitest';
import { cleanRepos, extract, gapKinds, guarded, src } from './helpers/jvm.js';

afterAll(cleanRepos);

const CONTROLLER = src(
  'package app;',
  'import org.springframework.web.bind.annotation.*;',
  '@RestController',
  'class Api {',
  '  @GetMapping("/public/info") String info() { return ""; }',
  '  @GetMapping("/admin/users") String users() { return ""; }',
  '  @PostMapping("/orders") String create() { return ""; }',
  '  @GetMapping("/orders/{id}") String order() { return ""; }',
  '}',
);

const HEADER = [
  'package app;',
  'import org.springframework.context.annotation.*;',
  'import org.springframework.core.annotation.Order;',
  'import org.springframework.http.HttpMethod;',
  'import org.springframework.security.config.annotation.web.builders.HttpSecurity;',
  'import org.springframework.security.web.SecurityFilterChain;',
];

function config(...body: string[]): string {
  return src(...HEADER, 'class SecurityConfig {', ...body, '}');
}

describe('Spring Security configuration, interpreted', () => {
  it('applies lambda-DSL rules first-match, with HttpMethod matchers and anyRequest', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    http.csrf(c -> c.disable()).authorizeHttpRequests(auth -> auth',
        '        .requestMatchers("/public/**").permitAll()',
        '        .requestMatchers(HttpMethod.POST, "/orders").hasAuthority("orders:write")',
        '        .requestMatchers("/admin/**").hasRole("ADMIN")',
        '        .anyRequest().authenticated());',
        '    return http.build();',
        '  }',
      ),
    });
    expect(guarded(result)).toEqual([
      "GET /admin/users -> spring-security: hasRole('ADMIN')",
      'GET /orders/{id} -> spring-security: authenticated',
      'GET /public/info -> spring-security: permitAll',
      "POST /orders -> spring-security: hasAuthority('orders:write')",
    ]);
  });

  it('reads the chained DSL of a WebSecurityConfigurerAdapter, and antMatchers', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': src(
        ...HEADER,
        'class SecurityConfig extends WebSecurityConfigurerAdapter {',
        '  @Override protected void configure(HttpSecurity http) throws Exception {',
        '    http.csrf().disable().authorizeRequests()',
        '        .antMatchers("/public/**").permitAll()',
        '        .antMatchers("/admin/**").hasAnyRole("ADMIN", "OPS")',
        '        .anyRequest().fullyAuthenticated()',
        '        .and().httpBasic();',
        '  }',
        '}',
      ),
    });
    expect(guarded(result)).toEqual([
      "GET /admin/users -> spring-security: hasAnyRole('ADMIN', 'OPS')",
      'GET /orders/{id} -> spring-security: fullyAuthenticated',
      'GET /public/info -> spring-security: permitAll',
      'POST /orders -> spring-security: fullyAuthenticated',
    ]);
  });

  it('chooses the chain by securityMatcher and @Order', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean @Order(1) SecurityFilterChain admin(HttpSecurity http) throws Exception {',
        '    return http.securityMatcher("/admin/**").authorizeHttpRequests(a -> a.anyRequest().hasRole("ADMIN")).build();',
        '  }',
        '  @Bean @Order(2) SecurityFilterChain rest(HttpSecurity http) throws Exception {',
        '    return http.authorizeHttpRequests(a -> a.anyRequest().permitAll()).build();',
        '  }',
      ),
    });
    expect(guarded(result)).toEqual([
      "GET /admin/users -> spring-security: hasRole('ADMIN')",
      'GET /orders/{id} -> spring-security: permitAll',
      'GET /public/info -> spring-security: permitAll',
      'POST /orders -> spring-security: permitAll',
    ]);
  });

  it('reads the Kotlin DSL', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/kotlin/app/SecurityConfig.kt': src(
        'package app',
        'import org.springframework.context.annotation.Bean',
        'import org.springframework.security.config.annotation.web.builders.HttpSecurity',
        'import org.springframework.security.config.annotation.web.invoke',
        'import org.springframework.security.web.SecurityFilterChain',
        'class SecurityConfig {',
        '  @Bean',
        '  fun chain(http: HttpSecurity): SecurityFilterChain {',
        '    http {',
        '      authorizeHttpRequests {',
        '        authorize("/public/**", permitAll)',
        '        authorize(HttpMethod.POST, "/orders", hasRole("WRITER"))',
        '        authorize(anyRequest, authenticated)',
        '      }',
        '    }',
        '    return http.build()',
        '  }',
        '}',
      ),
    });
    expect(guarded(result)).toEqual([
      'GET /admin/users -> spring-security: authenticated',
      'GET /orders/{id} -> spring-security: authenticated',
      'GET /public/info -> spring-security: permitAll',
      "POST /orders -> spring-security: hasRole('WRITER')",
    ]);
  });

  it('keeps an access() SpEL expression as written', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    return http.authorizeRequests(a -> a.anyRequest().access("hasIpAddress(\'10.0.0.0/8\')")).build();',
        '  }',
      ),
    });
    expect(guarded(result)[0]).toBe("GET /admin/users -> spring-security: hasIpAddress('10.0.0.0/8')");
  });

  it('says when a rule may match only some of an endpoint, and when a rule cannot be read', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    return http.authorizeHttpRequests(a -> a',
        '        .requestMatchers(HttpMethod.GET, "/orders/42").denyAll()',
        '        .requestMatchers(Paths.dynamic()).hasRole("X")',
        '        .anyRequest().authenticated()).build();',
        '  }',
      ),
    });
    const order = guarded(result).find((line) => line.startsWith('GET /orders/{id}'));
    expect(order).toContain('denyAll (only GET /orders/42)');
    expect(order).toContain('unless the rule at');
    expect(gapKinds(result)).toContain('spring-security-rule-unresolved');
  });

  it('reports endpoints no rule matches under authorizeHttpRequests', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    return http.authorizeHttpRequests(a -> a.requestMatchers("/admin/**").hasRole("ADMIN")).build();',
        '  }',
      ),
    });
    expect(guarded(result).find((line) => line.startsWith('GET /public/info'))).toBe('GET /public/info -> ');
    expect(gapKinds(result).filter((kind) => kind === 'spring-security-no-matching-rule').length).toBeGreaterThan(0);
  });

  it('applies a chain only to the build modules that depend on its module', async () => {
    const pom = (artifact: string, deps: readonly string[]): string =>
      src('<project>', `  <artifactId>${artifact}</artifactId>`, '  <dependencies>', ...deps.map((dep) => `    <dependency><artifactId>${dep}</artifactId></dependency>`), '  </dependencies>', '</project>');
    const result = await extract({
      'pom.xml': src('<project><artifactId>parent</artifactId><modules><module>security</module><module>app</module><module>search</module></modules></project>'),
      'security/pom.xml': pom('shop-security', []),
      'security/src/main/java/app/SecurityConfig.java': config(
        '  @Bean SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    return http.authorizeHttpRequests(a -> a.anyRequest().authenticated()).build();',
        '  }',
      ),
      'app/pom.xml': pom('shop-app', ['shop-security']),
      'app/src/main/java/app/Api.java': src('package app;', 'import org.springframework.web.bind.annotation.*;', '@RestController class Api { @GetMapping("/a") String a() { return ""; } }'),
      'search/pom.xml': pom('shop-search', []),
      'search/src/main/java/search/Find.java': src('package search;', 'import org.springframework.web.bind.annotation.*;', '@RestController class Find { @GetMapping("/find") String f() { return ""; } }'),
    });
    expect(guarded(result)).toEqual(['GET /a -> spring-security: authenticated', 'GET /find -> ']);
  });

  it('labels a conditional chain with its condition', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean @ConditionalOnProperty(name = "app.secure", havingValue = "true")',
        '  SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    return http.authorizeHttpRequests(a -> a.anyRequest().authenticated()).build();',
        '  }',
      ),
    });
    expect(guarded(result)[0]).toContain('@ConditionalOnProperty(name = "app.secure", havingValue = "true")');
  });

  it('reads a helper method the chain hands its HttpSecurity to', async () => {
    const result = await extract({
      'src/main/java/app/Api.java': CONTROLLER,
      'src/main/java/app/SecurityConfig.java': config(
        '  @Bean SecurityFilterChain chain(HttpSecurity http) throws Exception {',
        '    Rules.apply(http, true);',
        '    return http.build();',
        '  }',
      ),
      'src/main/java/app/Rules.java': src(
        ...HEADER,
        'class Rules {',
        '  static void apply(HttpSecurity security, boolean flag) throws Exception {',
        '    security.authorizeHttpRequests(a -> a.requestMatchers("/public/**").permitAll().anyRequest().authenticated());',
        '  }',
        '}',
      ),
    });
    expect(guarded(result)).toEqual([
      'GET /admin/users -> spring-security: authenticated',
      'GET /orders/{id} -> spring-security: authenticated',
      'GET /public/info -> spring-security: permitAll',
      'POST /orders -> spring-security: authenticated',
    ]);
    expect(gapKinds(result)).toEqual([]);
  });
});
