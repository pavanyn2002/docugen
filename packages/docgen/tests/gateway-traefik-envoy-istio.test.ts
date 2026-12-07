import { describe, expect, it } from 'vitest';
import { classify } from '../src/extract/gateway/discover.js';
import type { GatewaySource } from '../src/extract/gateway/discover.js';
import { buildTraefikRegistry, readTraefik } from '../src/extract/gateway/traefik.js';
import { parseTraefikRule } from '../src/extract/gateway/traefik-rule.js';
import { readToml } from '../src/extract/gateway/toml.js';
import { readEnvoy } from '../src/extract/gateway/envoy.js';
import { readIstio } from '../src/extract/gateway/istio.js';
import type { GatewayRoute } from '../src/extract/gateway/types.js';

function sources(files: Record<string, string>): GatewaySource[] {
  return Object.entries(files).map(([file, text]) => classify(file, text)).filter((source): source is GatewaySource => source !== undefined);
}

const names = (route: GatewayRoute | undefined): readonly string[] => route?.guards.map((guard) => guard.name) ?? [];

describe('Traefik rules', () => {
  it('expands || into alternatives and keeps hosts and methods', () => {
    expect(parseTraefikRule('Host(`a.com`) && (PathPrefix(`/api`) || Path(`/login`)) && Method(`POST`)')).toEqual({
      alternatives: [
        { match: { type: 'prefix', value: '/api' }, methods: ['POST'], hosts: ['a.com'] },
        { match: { type: 'exact', value: '/login' }, methods: ['POST'], hosts: ['a.com'] },
      ],
    });
  });

  it('reads v2 multi-argument matchers and {name:regex} placeholders', () => {
    const read = parseTraefikRule('PathPrefix(`/a`, `/b`) || Path(`/users/{id:[0-9]+}`)');
    expect(read).toEqual({
      alternatives: [
        { match: { type: 'prefix', value: '/a' } },
        { match: { type: 'prefix', value: '/b' } },
        { match: { type: 'regex', value: '^/users/(?:[0-9]+)$' } },
      ],
    });
  });

  it.each([
    ['!PathPrefix(`/admin`)', 'negates PathPrefix'],
    ['PathPrefix(`/a`) && Headers(`X-Test`, `1`)', 'Headers'],
    ['PathPrefix(`/a`', 'argument to PathPrefix expected'],
  ])('refuses %s', (rule, message) => {
    const read = parseTraefikRule(rule);
    expect('error' in read && read.error).toContain(message);
  });
});

describe('TOML', () => {
  it('reads tables, arrays of tables, inline tables, multi-line arrays and comments, with lines', () => {
    const read = readToml(`# dynamic
[http.routers.api]
  rule = "PathPrefix(\`/api\`)"  # trailing
  middlewares = [
    "auth",
    'strip',
  ]
[http.middlewares.auth.basicAuth]
  users = ["admin:$apr1$x"]
[[http.services.api.loadBalancer.servers]]
  url = "http://api:3000"
[tls]
  options = { minVersion = "VersionTLS12", sni = true }
`);
    expect(read.error).toBeUndefined();
    expect(read.value).toEqual({
      http: {
        routers: { api: { rule: 'PathPrefix(`/api`)', middlewares: ['auth', 'strip'] } },
        middlewares: { auth: { basicAuth: { users: ['admin:$apr1$x'] } } },
        services: { api: { loadBalancer: { servers: [{ url: 'http://api:3000' }] } } },
      },
      tls: { options: { minVersion: 'VersionTLS12', sni: true } },
    });
    expect(read.lines.get('http.routers.api')).toBe(2);
  });

  it('stops with the line of the first thing it cannot read', () => {
    expect(readToml('[a]\nkey = \n').error).toEqual({ message: 'expected a value', line: 2 });
  });
});

describe('Traefik', () => {
  it('reads file-provider YAML: rule, middleware chain, stripPrefix and entry-point middlewares', () => {
    const all = sources({
      'traefik/dynamic.yml': `http:
  routers:
    api:
      rule: "PathPrefix(\`/api\`)"
      service: api
      middlewares: [secure]
    docs:
      rule: "PathPrefix(\`/api/docs\`)"
      service: api
      middlewares: [strip-api]
  middlewares:
    secure:
      chain:
        middlewares: [office-ips, sso, strip-api]
    office-ips:
      ipAllowList:
        sourceRange: [10.0.0.0/8]
    sso:
      forwardAuth:
        address: http://sso:4181
    strip-api:
      stripPrefix:
        prefixes: [/api]
    shout:
      plugin:
        loud: {}
  services:
    api:
      loadBalancer:
        servers:
          - url: http://backend:8080
`,
    });
    const read = readTraefik(all, buildTraefikRegistry(all));
    const [api, docs] = read.routers[0]?.routes ?? [];
    expect(names(api)).toEqual(['ipAllowList', 'forwardAuth']);
    expect(api).toMatchObject({ upstreams: ['api', 'backend'], rewrites: [{ type: 'strip-any', prefixes: ['/api'] }], match: { type: 'prefix', value: '/api' } });
    expect(names(docs)).toEqual([]);
    expect(docs!.priority).toBeGreaterThan(api!.priority);
    expect(read.files).toEqual([{ file: 'traefik/dynamic.yml', kind: 'traefik' }]);
  });

  it('reads Docker Compose labels, mapping the router to the service build directory', () => {
    const all = sources({
      'docker-compose.yml': `services:
  api:
    build: ./services/api
    labels:
      - traefik.enable=true
      - traefik.http.routers.api.rule=PathPrefix(\`/api\`)
      - traefik.http.routers.api.middlewares=auth@docker,strip
      - traefik.http.middlewares.auth.basicauth.users=admin:hash
      - traefik.http.middlewares.strip.stripprefix.prefixes=/api
  web:
    image: nginx
    labels:
      traefik.http.routers.web.rule: PathPrefix(\`/\`)
      traefik.http.routers.web.middlewares: missing@file
`,
    });
    const read = readTraefik(all, buildTraefikRegistry(all));
    const routes = read.routers[0]?.routes ?? [];
    const api = routes.find((route) => route.label === 'Traefik router api');
    expect(names(api)).toEqual(['basicAuth']);
    expect(api).toMatchObject({ upstreams: ['api', 'dir:services/api'], rewrites: [{ type: 'strip-any', prefixes: ['/api'] }] });
    expect(read.gaps).toContainEqual(expect.objectContaining({ kind: 'gateway-reference-unresolved', message: expect.stringContaining('missing@file') }));
  });

  it('reads TOML dynamic configuration and IngressRoute CRDs', () => {
    const all = sources({
      'traefik/rules.toml': `[http.routers.admin]
  rule = "PathPrefix(\`/admin\`)"
  middlewares = ["digest"]
  service = "admin"
[http.middlewares.digest.digestAuth]
  users = ["test:traefik:hash"]
`,
      'k8s/ingressroute.yaml': `apiVersion: traefik.io/v1alpha1
kind: IngressRoute
metadata: { name: app, namespace: prod }
spec:
  routes:
    - match: PathPrefix(\`/app\`)
      kind: Rule
      middlewares: [{ name: auth }]
      services: [{ name: app, port: 80 }]
---
apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata: { name: auth, namespace: prod }
spec:
  basicAuth: { secret: users }
`,
    });
    const read = readTraefik(all, buildTraefikRegistry(all));
    const file = read.routers.find((router) => router.id === 'traefik:file+docker');
    const crd = read.routers.find((router) => router.id === 'traefik:kubernetescrd');
    expect(names(file?.routes[0])).toEqual(['digestAuth']);
    expect(file?.routes[0]?.source).toEqual({ file: 'traefik/rules.toml', line: 1 });
    expect(names(crd?.routes[0])).toEqual(['basicAuth']);
    expect(crd?.routes[0]?.upstreams).toEqual(['app']);
  });
});

describe('Envoy', () => {
  it('reads jwt_authn rules, ext_authz, per-route disabling, prefix rewrites and clusters', () => {
    const read = readEnvoy(sources({
      'envoy/envoy.yaml': `static_resources:
  listeners:
    - name: main
      filter_chains:
        - filters:
            - name: envoy.filters.network.http_connection_manager
              typed_config:
                "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
                route_config:
                  virtual_hosts:
                    - name: api
                      domains: ["*"]
                      routes:
                        - match: { prefix: /health }
                          route: { cluster: api }
                          typed_per_filter_config:
                            envoy.filters.http.ext_authz:
                              "@type": type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthzPerRoute
                              disabled: true
                        - match: { prefix: /api/ }
                          route: { cluster: api, prefix_rewrite: / }
                http_filters:
                  - name: envoy.filters.http.jwt_authn
                    typed_config:
                      providers:
                        auth0: { issuer: https://example.auth0.com/ }
                      rules:
                        - match: { prefix: /api/public }
                        - match: { prefix: /api }
                          requires: { provider_name: auth0 }
                  - name: envoy.filters.http.ext_authz
                    typed_config: { http_service: {} }
                  - name: envoy.filters.http.router
  clusters:
    - name: api
      load_assignment:
        endpoints:
          - lb_endpoints:
              - endpoint: { address: { socket_address: { address: orders, port_value: 8080 } } }
`,
    }));
    const [health, api] = read.routers[0]?.routes ?? [];
    expect(names(health)).toEqual([]);
    expect(health?.guardRules).toHaveLength(2);
    expect(names(api)).toEqual(['ext_authz']);
    expect(api).toMatchObject({ upstreams: ['api', 'orders'], rewrites: [{ type: 'prefix', from: '/api/', to: '/' }] });
    expect(api?.guardRules?.map((rule) => rule.guards.map((guard) => guard.name))).toEqual([[], ['jwt_authn auth0']]);
    expect(health!.priority).toBeGreaterThan(api!.priority);
  });

  it('reports a route configuration delivered over RDS', () => {
    const read = readEnvoy(sources({
      'envoy.yaml': `static_resources:
  listeners:
    - filter_chains:
        - filters:
            - typed_config:
                rds: { route_config_name: local }
                http_filters: [{ name: envoy.filters.http.router }]
`,
    }));
    expect(read.gaps).toEqual([expect.objectContaining({ kind: 'gateway-recognised-not-read' })]);
  });
});

describe('Istio', () => {
  it('reads AuthorizationPolicy rules for a workload and flags a RequestAuthentication nothing requires', () => {
    const read = readIstio(sources({
      'istio/policies.yaml': `apiVersion: security.istio.io/v1
kind: RequestAuthentication
metadata: { name: jwt, namespace: shop }
spec:
  selector: { matchLabels: { app: orders } }
  jwtRules: [{ issuer: https://issuer.example.com }]
---
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata: { name: require-jwt, namespace: shop }
spec:
  selector: { matchLabels: { app: orders } }
  action: ALLOW
  rules:
    - from: [{ source: { requestPrincipals: ["*"] } }]
      to: [{ operation: { paths: ["/orders/*"] } }]
    - to: [{ operation: { paths: ["/healthz"], methods: [GET] } }]
---
apiVersion: security.istio.io/v1
kind: RequestAuthentication
metadata: { name: unused, namespace: shop }
spec:
  selector: { matchLabels: { app: billing } }
`,
    }));
    const router = read.routers[0];
    expect(router).toMatchObject({ selection: 'istio', upstreams: ['orders'] });
    expect(router?.routes.map((route) => [route.match, route.istio?.action, route.istio?.guard?.name])).toEqual([
      [{ type: 'prefix', value: '/orders/' }, 'ALLOW', 'jwt required (AuthorizationPolicy require-jwt)'],
      [{ type: 'exact', value: '/healthz' }, 'ALLOW', undefined],
    ]);
    expect(read.gaps).toEqual([expect.objectContaining({ kind: 'gateway-jwt-optional', message: expect.stringContaining('`unused`') })]);
  });
});
