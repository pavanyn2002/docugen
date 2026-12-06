import { describe, expect, it } from 'vitest';
import { classify } from '../src/extract/gateway/discover.js';
import type { GatewaySource } from '../src/extract/gateway/discover.js';
import { readKong } from '../src/extract/gateway/kong.js';
import { buildKongPluginRegistry } from '../src/extract/gateway/kong-k8s.js';
import { readKubernetes } from '../src/extract/gateway/kubernetes.js';
import { readGatewayApi } from '../src/extract/gateway/gateway-api.js';
import { buildTraefikRegistry } from '../src/extract/gateway/traefik.js';
import type { GatewayRoute } from '../src/extract/gateway/types.js';

function sources(files: Record<string, string>): GatewaySource[] {
  return Object.entries(files).map(([file, text]) => classify(file, text)).filter((source): source is GatewaySource => source !== undefined);
}

const names = (route: GatewayRoute | undefined): readonly string[] => route?.guards.map((guard) => `${guard.name} (${guard.kind})`) ?? [];

describe('Kong declarative configuration', () => {
  const read = readKong(sources({
    'kong/kong.yaml': `_format_version: "3.0"
upstreams:
  - name: orders-upstream
    targets:
      - target: orders-svc:8080
plugins:
  - name: key-auth
  - name: rate-limiting
  - name: acl
    service: orders
    config:
      allow: [admins]
  - name: custom-sso
    route: orders-admin
services:
  - name: orders
    host: orders-upstream
    path: /v1
    plugins:
      - name: jwt
    routes:
      - name: orders-public
        paths: [/orders/catalog]
        plugins:
          - name: key-auth
            enabled: false
          - name: jwt
            enabled: false
      - name: orders-admin
        paths: ["~/orders/admin/\\\\d+$"]
        methods: [GET, DELETE]
        regex_priority: 5
        plugins:
          - name: request-termination
            config:
              status_code: 403
  - name: billing
    url: http://billing:3000
routes:
  - name: billing-route
    service: billing
    paths: [/billing]
    strip_path: false
    plugins:
      - name: basic-auth
        config:
          anonymous: guest
`,
  }));
  const routes = read.routers[0]?.routes ?? [];
  const byLabel = (label: string): GatewayRoute | undefined => routes.find((route) => route.label === `Kong route ${label}`);

  it('applies the most specific instance of each plugin: route over service over global', () => {
    expect(names(byLabel('orders-admin'))).toEqual([
      'key-auth (kong)', 'acl allow=admins (kong)', 'jwt (kong)', 'request-termination 403 (kong)',
    ]);
    // Disabled at the route level, so only the service's acl is left.
    expect(names(byLabel('orders-public'))).toEqual(['acl allow=admins (kong)']);
    expect(names(byLabel('billing-route'))).toEqual(['key-auth (kong)', 'basic-auth (anonymous allowed) (kong)']);
  });

  it('reads regex and prefix paths, methods, strip_path and the upstream names', () => {
    expect(byLabel('orders-admin')).toMatchObject({
      match: { type: 'regex', value: '^(?:/orders/admin/\\d+$)' },
      methods: ['GET', 'DELETE'],
      priority: 1_000_005,
      upstreams: ['orders', 'orders-upstream', 'orders-svc'],
    });
    expect(byLabel('orders-public')).toMatchObject({ match: { type: 'prefix', value: '/orders/catalog' }, rewrites: [{ type: 'prefix', from: '/orders/catalog', to: '/v1' }] });
    expect(byLabel('billing-route')).toMatchObject({ upstreams: ['billing'], rewrites: [] });
    expect(read.routers[0]?.globalGuards.map((guard) => guard.name)).toEqual(['key-auth']);
  });

  it('reports a plugin it cannot classify instead of ignoring it', () => {
    expect(read.gaps).toContainEqual(expect.objectContaining({ kind: 'gateway-plugin-unclassified', message: expect.stringContaining('custom-sso') }));
  });
});

const KIC = `apiVersion: configuration.konghq.com/v1
kind: KongPlugin
metadata:
  name: jwt-auth
  namespace: shop
plugin: jwt
---
apiVersion: configuration.konghq.com/v1
kind: KongClusterPlugin
metadata:
  name: corp-ip
  labels:
    global: "true"
plugin: ip-restriction
config:
  allow: [10.0.0.0/8]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
  namespace: shop
  annotations:
    konghq.com/plugins: jwt-auth, missing-plugin
    konghq.com/strip-path: "true"
spec:
  ingressClassName: kong
  rules:
    - http:
        paths:
          - path: /shop
            pathType: Prefix
            backend:
              service:
                name: shop-api
                port: { number: 80 }
`;

describe('Kubernetes Ingress', () => {
  it('reads ingress-nginx auth annotations, the global auth ConfigMap and a capture-group rewrite', () => {
    const all = sources({
      'k8s/ingress.yaml': `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: api
  annotations:
    nginx.ingress.kubernetes.io/auth-url: "https://auth.example.com/oauth2/auth?rd=1"
    nginx.ingress.kubernetes.io/auth-signin: "https://auth.example.com/oauth2/start"
    nginx.ingress.kubernetes.io/whitelist-source-range: "10.0.0.0/8, 192.168.0.0/16"
    nginx.ingress.kubernetes.io/rewrite-target: /$2
spec:
  ingressClassName: nginx
  rules:
    - host: api.example.com
      http:
        paths:
          - path: /users(/|$)(.*)
            pathType: ImplementationSpecific
            backend:
              service:
                name: users
                port: { number: 80 }
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: basic
  annotations:
    nginx.ingress.kubernetes.io/auth-type: basic
    nginx.ingress.kubernetes.io/auth-secret: basic-auth
    nginx.ingress.kubernetes.io/enable-global-auth: "false"
    nginx.ingress.kubernetes.io/auth-tls-verify-client: "on"
spec:
  rules:
    - http:
        paths:
          - path: /admin
            pathType: Prefix
            backend:
              serviceName: admin
              servicePort: 80
`,
      'k8s/controller.yaml': `apiVersion: v1
kind: ConfigMap
metadata:
  name: ingress-nginx-controller
data:
  global-auth-url: "http://sso.internal/verify"
`,
    });
    const read = readKubernetes(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    const users = read.routers.find((router) => router.id.includes('api.example.com'))?.routes[0];
    expect(names(users)).toEqual([
      'global-auth-url http://sso.internal/verify (ingress-nginx)',
      'auth-url https://auth.example.com/oauth2/auth?… (ingress-nginx)',
      'whitelist-source-range 10.0.0.0/8,192.168.0.0/16 (ingress-nginx)',
    ]);
    expect(users).toMatchObject({
      match: { type: 'regex', value: '^/users(/|$)(.*)', flags: 'i' },
      rewrites: [{ type: 'regex', pattern: '^/users(/|$)(.*)', flags: 'i', replacement: '/$2' }],
      upstreams: ['users'],
      hosts: ['api.example.com'],
    });
    const admin = read.routers.find((router) => router.id === 'ingress:ingress-nginx:')?.routes[0];
    expect(names(admin)).toEqual(['basic-auth (ingress-nginx)', 'client-certificate (ingress-nginx)']);
    expect(admin).toMatchObject({ match: { type: 'segment-prefix', value: '/admin' }, upstreams: ['admin'] });
    expect(read.files.map((file) => file.file).sort()).toEqual(['k8s/controller.yaml', 'k8s/ingress.yaml']);
  });

  it('reads Kong Ingress Controller plugins from annotations and global cluster plugins', () => {
    const all = sources({ 'deploy/kong.yaml': KIC });
    const read = readKubernetes(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    const route = read.routers[0]?.routes[0];
    expect(read.routers[0]?.kind).toBe('kong');
    expect(names(route)).toEqual(['ip-restriction allow=10.0.0.0/8 (kong)', 'jwt (kong)']);
    expect(route?.rewrites).toEqual([{ type: 'prefix', from: '/shop', to: '' }]);
    expect(read.gaps).toContainEqual(expect.objectContaining({ kind: 'gateway-reference-unresolved', message: expect.stringContaining('missing-plugin') }));
  });

  it('reads Traefik middlewares named by an Ingress annotation', () => {
    const all = sources({
      'k8s/traefik.yaml': `apiVersion: traefik.io/v1alpha1
kind: Middleware
metadata:
  name: sso
  namespace: web
spec:
  forwardAuth:
    address: http://sso.web.svc/verify
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
  namespace: web
  annotations:
    traefik.ingress.kubernetes.io/router.middlewares: web-sso@kubernetescrd
spec:
  rules:
    - http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: { name: web, port: { number: 80 } }
`,
    });
    const read = readKubernetes(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    expect(read.routers[0]?.kind).toBe('traefik');
    expect(names(read.routers[0]?.routes[0])).toEqual(['forwardAuth (traefik)']);
  });
});

describe('Gateway API', () => {
  it('reads HTTPRoute matches and rewrites, and auth from Envoy Gateway SecurityPolicy, Kong and Traefik', () => {
    const all = sources({
      'gateway/routes.yaml': `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: api
  namespace: shop
spec:
  parentRefs: [{ name: public-gw }]
  hostnames: [shop.example.com]
  rules:
    - matches:
        - path: { type: PathPrefix, value: /api }
          method: GET
      filters:
        - type: URLRewrite
          urlRewrite:
            path: { type: ReplacePrefixMatch, replacePrefixMatch: / }
        - type: ExtensionRef
          extensionRef: { group: example.com, kind: CustomAuth, name: x }
      backendRefs: [{ name: shop-api, port: 80 }]
    - matches:
        - path: { type: Exact, value: /healthz }
      backendRefs: [{ name: shop-api, port: 80 }]
---
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata:
  name: jwt
  namespace: shop
spec:
  targetRefs:
    - group: gateway.networking.k8s.io
      kind: Gateway
      name: public-gw
  jwt:
    providers:
      - name: auth0
        remoteJWKS: { uri: https://example.auth0.com/.well-known/jwks.json }
`,
    });
    const read = readGatewayApi(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    const [api, health] = read.routers[0]?.routes ?? [];
    expect(names(api)).toEqual(['jwt (envoy-gateway)']);
    expect(api).toMatchObject({
      match: { type: 'segment-prefix', value: '/api' },
      methods: ['GET'],
      rewrites: [{ type: 'prefix', from: '/api', to: '/' }],
      upstreams: ['shop-api'],
      hosts: ['shop.example.com'],
    });
    expect(health).toMatchObject({ match: { type: 'exact', value: '/healthz' } });
    expect(health!.priority).toBeGreaterThan(api!.priority);
    expect(read.gaps).toContainEqual(expect.objectContaining({ kind: 'gateway-plugin-unclassified', message: expect.stringContaining('CustomAuth/x') }));
  });

  it('lets a route-level SecurityPolicy replace the Gateway-level one', () => {
    const all = sources({
      'gw.yaml': `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata: { name: internal, namespace: ops }
spec:
  parentRefs: [{ name: gw }]
  rules:
    - backendRefs: [{ name: ops }]
---
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata: { name: gw-jwt, namespace: ops }
spec:
  targetRef: { kind: Gateway, name: gw }
  jwt: { providers: [] }
---
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: SecurityPolicy
metadata: { name: route-basic, namespace: ops }
spec:
  targetRefs: [{ kind: HTTPRoute, name: internal }]
  basicAuth: { users: { name: htpasswd } }
`,
    });
    const read = readGatewayApi(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    expect(names(read.routers[0]?.routes[0])).toEqual(['basicAuth (envoy-gateway)']);
    expect(read.routers[0]?.routes[0]?.match).toEqual({ type: 'segment-prefix', value: '/' });
  });
});

describe('found on real configuration', () => {
  it('does not apply a Kong plugin with a condition expression, and says so', () => {
    const read = readKong(sources({
      'kong.yaml': `_format_version: "3.0"
plugins:
  - name: key-auth
    condition: service.name != "healthcheck-service"
  - name: session
services:
  - name: app
    url: http://app:3000
    routes: [{ name: all, paths: [/] }]
`,
    }));
    expect(names(read.routers[0]?.routes[0])).toEqual([]);
    expect(read.routers[0]?.globalGuards).toEqual([]);
    expect(read.gaps).toEqual([expect.objectContaining({ kind: 'gateway-plugin-conditional', source: { file: 'kong.yaml', line: 3 } })]);
  });

  it('marks an auth-url whose query was dropped, so two URLs that differ only there do not look the same', () => {
    const all = sources({
      'ingress.yaml': `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: public
  annotations:
    nginx.ingress.kubernetes.io/auth-url: http://auth.internal?code=200
spec:
  rules:
    - http:
        paths:
          - { path: /, pathType: Prefix, backend: { service: { name: echo, port: { number: 80 } } } }
`,
    });
    const read = readKubernetes(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    expect(names(read.routers[0]?.routes[0])).toEqual(['auth-url http://auth.internal?… (ingress-nginx)']);
  });

  it('leaves an Ingress of another controller (istio, alb) alone, with a gap when it names auth', () => {
    const all = sources({
      'ingress.yaml': `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: bookinfo
  annotations: { kubernetes.io/ingress.class: istio }
spec:
  rules: [{ http: { paths: [{ path: /productpage, pathType: Exact, backend: { service: { name: productpage, port: { number: 9080 } } } }] } }]
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: shop
  annotations: { alb.ingress.kubernetes.io/auth-type: cognito }
spec:
  ingressClassName: alb
  rules: [{ http: { paths: [{ path: /, pathType: Prefix, backend: { service: { name: shop, port: { number: 80 } } } }] } }]
`,
    });
    const read = readKubernetes(all, buildKongPluginRegistry(all), buildTraefikRegistry(all));
    expect(read.routers).toEqual([]);
    expect(read.files).toEqual([]);
    expect(read.gaps).toEqual([expect.objectContaining({ kind: 'gateway-recognised-not-read', message: expect.stringContaining('alb.ingress.kubernetes.io/auth-type') })]);
  });
});
