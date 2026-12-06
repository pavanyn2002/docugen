import { describe, expect, it } from 'vitest';
import { classify } from '../src/extract/gateway/discover.js';
import { parseNginx, tokenizeNginx } from '../src/extract/gateway/nginx-syntax.js';
import { readNginx } from '../src/extract/gateway/nginx.js';
import type { NginxFiles } from '../src/extract/gateway/nginx.js';
import { selectNginx } from '../src/extract/gateway/evaluate.js';
import {
  ANY_PATH, applyRewrite, invertRewrites, literalPrefix, matchesPath, samplePath, templateRegex,
} from '../src/extract/gateway/paths.js';
import type { GatewayRoute } from '../src/extract/gateway/types.js';

function repoFiles(files: Record<string, string>): NginxFiles {
  return {
    read: async (file) => files[file],
    glob: async (pattern) => {
      const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '.')}$`);
      return Object.keys(files).filter((file) => regex.test(file)).sort();
    },
  };
}

async function readAll(files: Record<string, string>) {
  const sources = Object.entries(files).map(([file, text]) => classify(file, text)).filter((source) => source !== undefined);
  return readNginx(sources, repoFiles(files));
}

describe('gateway path arithmetic', () => {
  it.each([
    ['/users/:id', 0, '/users/1'],
    ['/users/:id', 1, '/users/docgen-sample'],
    ['/files/{path:.*}', 0, '/files/1'],
    ['/files/{*rest}', 0, '/files/1/2'],
    ['/items/<int:item_id>', 0, '/items/1'],
    ['/blog/[...slug]', 1, '/blog/docgen-sample/x'],
    ['/v{version}/x', 0, '/v1/x'],
  ])('instantiates %s (sample %i) as %s', (codePath, index, expected) => {
    expect(samplePath(codePath, index)).toBe(expected);
  });

  it('distinguishes string prefixes from element-wise prefixes', () => {
    expect(matchesPath({ type: 'prefix', value: '/api' }, '/apiary')).toBe(true);
    expect(matchesPath({ type: 'segment-prefix', value: '/api' }, '/apiary')).toBe(false);
    expect(matchesPath({ type: 'segment-prefix', value: '/api/' }, '/api')).toBe(true);
    expect(matchesPath({ type: 'segment-prefix', value: '/api' }, '/api/users')).toBe(true);
  });

  it('undoes prefix rewrites, rejecting paths the rewrite cannot produce', () => {
    const rewrite = { type: 'prefix', from: '/api/', to: '/v1/' } as const;
    expect(applyRewrite(rewrite, '/api/users')).toBe('/v1/users');
    expect(invertRewrites([rewrite], '/v1/users')).toEqual(['/api/users']);
    expect(invertRewrites([rewrite], '/users')).toEqual([]);
    expect(invertRewrites([{ type: 'strip-any', prefixes: ['/a', '/b'] }], '/x')).toEqual(['/a/x', '/b/x']);
    expect(invertRewrites([{ type: 'full', path: '/rpc' }], '/rpc')).toEqual([ANY_PATH]);
  });

  it('undoes an ingress-nginx capture-group rewrite by checking each candidate forwards', () => {
    const rewrite = { type: 'regex', pattern: '^/something(/|$)(.*)', flags: 'i', replacement: '/$2' } as const;
    expect(applyRewrite(rewrite, '/something/new')).toBe('/new');
    expect(invertRewrites([rewrite], '/new')).toContain('/something/new');
    expect(invertRewrites([rewrite], '/')).toContain('/something');
  });

  it('reads the literal prefix of a regex and turns templates into anchored regexes', () => {
    expect(literalPrefix('^/api/v1(/|$)(.*)')).toBe('/api/v1');
    expect(literalPrefix('/api\\.v2/x+')).toBe('/api.v2/');
    expect(templateRegex('/users/{id}/{proxy+}')).toBe('^/users/[^/]+/.+$');
  });
});

describe('nginx syntax', () => {
  it('tokenizes quoted strings, comments and ${var} inside words', () => {
    const tokens = tokenizeNginx('location ~ "^/a{2}" { # comment\n proxy_pass http://${UPSTREAM}/x; }').map((token) => token.text);
    expect(tokens).toEqual(['location', '~', '^/a{2}', '{', 'proxy_pass', 'http://${UPSTREAM}/x', ';', '}']);
  });

  it('parses nested blocks with lines', () => {
    const parsed = parseNginx('http {\n  server {\n    location / { return 200; }\n  }\n}\n', 'nginx.conf');
    expect(parsed.error).toBeUndefined();
    const location = parsed.directives[0]?.block?.[0]?.block?.[0];
    expect(location).toMatchObject({ name: 'location', args: ['/'], line: 3 });
  });

  it.each([
    ['server {', 'a block is not closed'],
    ['}', 'closes no block'],
    ['listen 80', 'is not ended'],
    ['root "/var/www;', 'not closed'],
  ])('reports %s as a syntax error', (text, message) => {
    expect(parseNginx(text, 'x.conf').error?.message).toContain(message);
  });
});

describe('nginx location selection', () => {
  const location = (modifier: '' | '=' | '^~' | '~' | '~*', value: string, children: GatewayRoute[] = []): GatewayRoute => ({
    label: `${modifier} ${value}`,
    source: { file: 'x' },
    upstreams: [],
    forwards: true,
    match: modifier === '=' ? { type: 'exact', value } : modifier.startsWith('~') ? { type: 'regex', value, ...(modifier === '~*' ? { flags: 'i' } : {}) } : { type: 'prefix', value },
    rewrites: [],
    guards: [],
    priority: 0,
    nginx: { modifier, children },
  });

  it('follows nginx: exact, then ^~ prefix, then the first regex, then the longest prefix', () => {
    const exact = location('=', '/login');
    const images = location('^~', '/images/');
    const php = location('~', '\\.php$');
    const api = location('', '/api/');
    const root = location('', '/');
    const routes = [root, api, images, php, exact];
    expect(selectNginx(routes, '/login')).toBe(exact);
    expect(selectNginx(routes, '/images/a.php')).toBe(images);
    expect(selectNginx(routes, '/api/x.php')).toBe(php);
    expect(selectNginx(routes, '/api/x')).toBe(api);
    expect(selectNginx(routes, '/other')).toBe(root);
  });

  it('searches nested locations of the longest prefix first', () => {
    const inner = location('~', '^/api/admin');
    const api = location('', '/api/', [inner]);
    expect(selectNginx([api], '/api/admin/users')).toBe(inner);
    expect(selectNginx([api], '/api/users')).toBe(api);
  });
});

describe('nginx reader', () => {
  it('inherits auth from http and server, switches it off per location, and rewrites prefixes', async () => {
    const read = await readAll({
      'deploy/nginx.conf': `
http {
  auth_basic "Staff";
  server {
    location /api/ {
      proxy_pass http://backend:8000/v1/;
    }
    location /public/ {
      auth_basic off;
      proxy_pass http://backend:8000;
    }
    location /static/ { root /srv; }
  }
}`,
    });
    expect(read.files).toEqual([{ file: 'deploy/nginx.conf', kind: 'nginx' }]);
    const [server] = read.routers;
    expect(server?.globalGuards.map((guard) => guard.name)).toEqual(['auth_basic']);
    const [api, open, staticFiles] = server?.routes ?? [];
    expect(api).toMatchObject({ forwards: true, upstreams: ['backend'], rewrites: [{ type: 'prefix', from: '/api/', to: '/v1/' }] });
    expect(api?.guards.map((guard) => guard.name)).toEqual(['auth_basic']);
    expect(open?.guards.map((guard) => guard.name)).toEqual(['public']);
    expect(open?.rewrites).toEqual([]);
    expect(staticFiles?.forwards).toBe(false);
  });

  it('reads allow / deny groups, satisfy any, auth_request and limit_except', async () => {
    const read = await readAll({
      'nginx.conf': `
server {
  location /admin/ {
    satisfy any;
    allow 10.0.0.0/8;
    deny all;
    auth_request /auth;
    proxy_pass http://app;
  }
  location /internal/ {
    deny all;
    proxy_pass http://app;
  }
  location /files/ {
    limit_except GET { deny all; }
    proxy_pass http://app;
  }
}`,
    });
    const [admin, internal, files] = read.routers[0]?.routes ?? [];
    expect(admin?.guards.map((guard) => guard.name)).toEqual(['satisfy any (auth_request /auth; allow 10.0.0.0/8)']);
    expect(internal?.guards.map((guard) => guard.name)).toEqual(['deny all']);
    expect(files?.guardRules?.[0]).toMatchObject({ methods: ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'SEARCH'] });
    expect(files?.guardRules?.[0]?.guards[0]?.name).toBe('deny all (limit_except GET)');
  });

  it('resolves includes of repository files, maps upstream blocks, and reads an included file only once', async () => {
    const read = await readAll({
      'nginx/nginx.conf': 'http {\n  upstream api_up { server users-service:3000; }\n  include /etc/nginx/conf.d/*.conf;\n  include mime.types;\n}\n',
      'nginx/conf.d/default.conf': 'server {\n  location / { auth_request /auth; proxy_pass http://api_up; }\n}\n',
    });
    expect(read.routers).toHaveLength(1);
    expect(read.routers[0]?.routes[0]?.upstreams).toEqual(['api_up', 'users-service']);
    expect(read.routers[0]?.routes[0]?.source).toEqual({ file: 'nginx/conf.d/default.conf', line: 2 });
    expect(read.gaps).toEqual([]);
  });

  it('reports an include it cannot find, a rewrite that searches again, and a syntax error', async () => {
    const read = await readAll({
      'a/nginx.conf': 'http { include /etc/nginx/snippets/sso.conf; server { location / { rewrite ^/(.*)$ /app/$1 last; proxy_pass http://app; } } }',
      'b/site.conf': 'server { location / { proxy_pass http://app; }',
    });
    expect(read.gaps.map((gap) => gap.kind).sort()).toEqual(['gateway-config-unreadable', 'gateway-include-unresolved', 'gateway-rewrite-unread']);
    expect(read.routers[0]?.routes[0]?.forwards).toBe(false);
  });
});
