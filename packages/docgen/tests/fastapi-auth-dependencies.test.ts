import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { diffSnapshots } from '../src/drift/diff.js';
import { buildSnapshot, serialiseSnapshot } from '../src/drift/snapshot.js';
import type { Snapshot } from '../src/drift/snapshot.js';
import { extractFastApiEndpoints } from '../src/extract/endpoints/fastapi.js';
import type { EndpointDependency, EndpointEntry } from '../src/types/entries.js';
import { factCheckClaims } from '../src/narrate/factcheck.js';
import { runExtraction } from '../src/pipeline.js';
import { renderAll } from '../src/render/index.js';
import { createLogger } from '../src/util/logger.js';

const quiet = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});
const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-fastapi-auth-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

const extract = async (files: Record<string, string>) => extractFastApiEndpoints({ root: await repo(files), exclude: [] });

async function generate(files: Record<string, string>): Promise<{ snapshot: Snapshot; api: string }> {
  const root = await repo(files);
  const result = await runExtraction({ config: await loadConfig({ root }), logger: quiet });
  const api = renderAll(result).find((file) => file.path.endsWith('api.md'))?.contents ?? '';
  return { snapshot: buildSnapshot(result.results), api };
}

/** The dependency modules of a typical application: an auth chain and everything that is not one. */
const AUTH = `
import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials

bearer = HTTPBearer(auto_error=False)

def decode(token):
    try:
        return jwt.decode(token, SECRET, algorithms=["HS256"])
    except Exception:
        return None

def get_current_user(request: Request, auth: HTTPAuthorizationCredentials = Depends(bearer)):
    token = auth.credentials if auth is not None else request.cookies.get("token")
    if token is None:
        raise HTTPException(status_code=403, detail="Not authenticated")
    data = decode(token)
    if data is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED)
    return Users.get(data["id"])

def get_verified_user(user=Depends(get_current_user)):
    if user.role not in {"user", "admin"}:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED)
    return user

async def get_admin_user(user=Depends(get_current_user)):
    if user.role != "admin":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED)
    return user
`;
const ORDINARY = `
import logging
from functools import lru_cache
from fastapi import Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel
from pydantic_settings import BaseSettings
from sqlalchemy.orm import sessionmaker

logger = logging.getLogger(__name__)
SessionLocal = sessionmaker()

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

class Pagination(BaseModel):
    page: int = 1
    size: int = 50

def page_params(skip: int = 0, limit: int = Query(100, le=100)):
    if limit < 0:
        raise HTTPException(status_code=422, detail="limit")
    return {"skip": skip, "limit": limit}

async def log_request(request: Request):
    logger.info("%s %s", request.method, request.url.path)

class Settings(BaseSettings):
    admin_email: str = ""

@lru_cache
def get_settings():
    return Settings()

def get_item_or_404(item_id: int, db=Depends(get_db)):
    item = db.get(Item, item_id)
    if item is None:
        raise HTTPException(status_code=404)
    return item

def get_authorized_locale(accept_language: str = Header("en")):
    return accept_language
`;
const app = (routes: string, extra = ''): string =>
  'from typing import Annotated\nfrom fastapi import APIRouter, Depends, FastAPI, Security\nfrom app import auth, common\n' +
  'from app.auth import get_admin_user, get_current_user, get_verified_user\n' +
  `from app.common import Pagination, get_authorized_locale, get_db, get_item_or_404, get_settings, log_request, page_params\n${extra}\napp = FastAPI()\n${routes}`;
const project = (routes: string, extra = '', more: Record<string, string> = {}): Record<string, string> => ({
  'app/__init__.py': '', 'app/auth.py': AUTH, 'app/common.py': ORDINARY, 'app/main.py': app(routes, extra), ...more,
});

const byRoute = (entries: readonly EndpointEntry[]): Record<string, string> =>
  Object.fromEntries(entries.map((entry) => [`${entry.method} ${entry.path}`, `${entry.access?.status}: ${entry.middleware.join(' + ')}`]).sort());
const one = async (files: Record<string, string>): Promise<{ entry: EndpointEntry; dependency: EndpointDependency | undefined; gaps: readonly string[] }> => {
  const result = await extract(files);
  const entry = result.entries[0] as EndpointEntry;
  return { entry, dependency: entry.access?.dependencies[0], gaps: result.gaps.map((gap) => gap.kind) };
};
/** One route depending on `dep`, defined in app/dep.py by `source`. */
const single = (source: string, use = 'x = Depends(dep)', imports = 'dep') =>
  one({ 'app/dep.py': source, 'app/main.py': `from typing import Annotated\nfrom fastapi import Depends, FastAPI, Security\nfrom app.dep import ${imports}\napp = FastAPI()\n@app.get("/x")\ndef handler(${use}): pass\n` });

describe('FastAPI authentication dependencies in handler parameters', () => {
  // Open WebUI declares every guard as `user=Depends(get_admin_user)`; all 307
  // of its guarded operations were documented with no guard at all.
  it('lists the guard of each route and what it was established from', async () => {
    const result = await extract(project(
      '@app.get("/me")\nasync def me(user=Depends(get_current_user)): pass\n' +
      '@app.get("/files")\ndef files(user=Depends(get_verified_user), db=Depends(get_db)): pass\n' +
      '@app.post(\n    "/users",\n    response_model=dict,\n)\nasync def create(\n    form: dict,\n    db=Depends(get_db),\n    user=Depends(\n        get_admin_user  # only admins\n    ),\n):\n    pass\n' +
      '@app.get("/health")\ndef health(): pass\n',
    ));
    expect(byRoute(result.entries)).toEqual({
      'GET /files': 'guarded: get_verified_user',
      'GET /health': 'none-found: ',
      'GET /me': 'guarded: get_current_user',
      'POST /users': 'guarded: get_admin_user',
    });
    const admin = result.entries.find((entry) => entry.path === '/users')?.access?.dependencies;
    expect(admin).toEqual([expect.objectContaining({ name: 'get_admin_user', kind: 'authorization', checks: ['role'], via: 'parameter' })]);
    expect(admin?.[0]?.evidence?.[0]).toEqual({ text: 'answers 401 after checking `user.role != "admin"`', source: { file: 'app/auth.py', line: 30 } });
    expect(result.entries.find((entry) => entry.path === '/me')?.access?.dependencies[0]).toMatchObject({ kind: 'authentication', definition: { file: 'app/auth.py' } });
    expect(result.gaps).toEqual([]);
  });

  it('never takes database, pagination, logging, configuration or lookup dependencies for guards', async () => {
    const result = await extract(project(
      '@app.get("/a")\ndef a(db=Depends(get_db)): pass\n' +
      '@app.get("/b")\ndef b(page: Pagination = Depends()): pass\n' +
      '@app.get("/c")\ndef c(page=Depends(page_params)): pass\n' +
      '@app.get("/d")\ndef d(settings=Depends(get_settings)): pass\n' +
      '@app.get("/e", dependencies=[Depends(log_request)])\ndef e(): pass\n' +
      '@app.get("/f/{item_id}")\ndef f(item=Depends(get_item_or_404)): pass\n' +
      // The name says "authorized"; the code reads a language header.
      '@app.get("/g")\ndef g(x=Depends(get_authorized_locale)): pass\n',
    ));
    for (const entry of result.entries) expect([entry.path, entry.middleware, entry.access?.status]).toEqual([entry.path, [], 'none-found']);
    // One run for its effect is still visible, as what it is.
    expect(result.entries.find((entry) => entry.path === '/e')?.access?.dependencies).toEqual([expect.objectContaining({ name: 'log_request', kind: 'ordinary' })]);
    expect(result.gaps).toEqual([]);
  });

  it('does not make a guard of a database session because it is in a dependencies list elsewhere', async () => {
    const result = await extract(project('@app.get("/a", dependencies=[Depends(get_db)])\ndef a(): pass\n@app.get("/b")\ndef b(db=Depends(get_db)): pass\n'));
    expect(result.entries.map((entry) => entry.middleware)).toEqual([[], []]);
  });

  it('reads every way of declaring a dependency', async () => {
    const result = await extract(project(
      '@app.get("/annotated")\ndef r1(user: Annotated[dict, Depends(get_admin_user)]): pass\n' +
      '@app.get("/alias")\ndef r2(user: CurrentUser): pass\n' +
      '@app.get("/alias-elsewhere")\ndef r3(*, user: types.Admin | None = None): pass\n' +
      '@app.get("/quoted")\ndef r4(user: "CurrentUser"): pass\n' +
      '@app.get("/variable")\ndef r5(user=RequireAdmin): pass\n' +
      '@app.get("/qualified")\ndef r6(user=Depends(auth.get_admin_user)): pass\n' +
      '@app.get("/renamed")\ndef r7(user=Depends(admin)): pass\n' +
      '@app.get("/keyword")\ndef r8(user=Depends(dependency=get_admin_user, use_cache=False)): pass\n' +
      '@app.api_route("/both", methods=["GET", "POST"])\ndef r9(user=Depends(get_admin_user)): pass\n' +
      '@app.get("/one")\n@app.head("/two")\n@traced("x")\ndef r10(user=Depends(get_admin_user)): pass\n' +
      'def r11(user=Depends(get_admin_user)): pass\napp.add_api_route("/added", r11, methods=["PUT"])\n' +
      '@app.get("/bracketed", dependencies=(Depends(get_admin_user),))\ndef r12(): pass\n' +
      '@app.get("/typed")\ndef r13(user: common.Pagination, page: Annotated[Pagination, Depends()]): pass\n',
      'from app import types\nfrom app.auth import get_admin_user as admin\nCurrentUser = Annotated[dict, Depends(get_current_user)]\nRequireAdmin = Depends(get_admin_user)',
      { 'app/types.py': 'from typing import Annotated\nfrom fastapi import Depends\nfrom .auth import get_admin_user\ntype Admin = Annotated[dict, Depends(get_admin_user)]\n' },
    ));
    expect(byRoute(result.entries)).toEqual({
      'GET /alias': 'guarded: get_current_user',
      'GET /alias-elsewhere': 'guarded: get_admin_user',
      'GET /annotated': 'guarded: get_admin_user',
      'GET /both': 'guarded: get_admin_user',
      'GET /bracketed': 'guarded: get_admin_user',
      'GET /keyword': 'guarded: get_admin_user',
      'GET /one': 'guarded: get_admin_user',
      'GET /qualified': 'guarded: auth.get_admin_user',
      'GET /quoted': 'guarded: get_current_user',
      'GET /renamed': 'guarded: get_admin_user',
      'GET /typed': 'none-found: ',
      'GET /variable': 'guarded: get_admin_user',
      'HEAD /two': 'guarded: get_admin_user',
      'POST /both': 'guarded: get_admin_user',
      'PUT /added': 'guarded: get_admin_user',
    });
  });

  it('applies app, router and include_router dependencies, named lists included', async () => {
    const result = await extract({
      'src/svc/auth.py': AUTH,
      'src/svc/common.py': ORDINARY,
      'src/svc/users.py': 'from fastapi import APIRouter, Depends\nfrom svc.auth import get_verified_user\nrouter = APIRouter(prefix="/users", dependencies=[Depends(get_verified_user)])\n@router.get("/")\ndef users(): pass\n',
      'src/svc/items.py': 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/items")\n@router.get("/")\ndef items(): pass\n',
      'src/svc/main.py': 'from fastapi import FastAPI, Depends\nfrom svc import items, users\nfrom svc.auth import get_admin_user, get_current_user\nfrom svc.common import log_request\n' +
        'ADMIN = [Depends(get_admin_user)]\napp = FastAPI(dependencies=[Depends(log_request)])\n' +
        'app.include_router(users.router)\napp.include_router(items.router, dependencies=[*ADMIN, Depends(get_current_user)])\n',
    });
    expect(byRoute(result.entries)).toEqual({ 'GET /items': 'guarded: get_admin_user + get_current_user', 'GET /users': 'guarded: get_verified_user' });
  });

  it('tells factory-made guards apart by their arguments', async () => {
    const result = await extract(project(
      '@app.get("/a")\ndef a(user=Depends(require_role("admin"))): pass\n' +
      '@app.get("/b", dependencies=[Depends(require_role("editor"))])\ndef b(): pass\n' +
      '@app.get("/c", dependencies=[allow("billing:write")])\ndef c(): pass\n' +
      '@app.get("/d")\ndef d(x=Depends(HasScope("read"))): pass\n' +
      '@app.get("/e")\ndef e(x=Depends(admin_only)): pass\n' +
      '@app.get("/f")\ndef f(x=Depends(feature("beta"))): pass\n',
      'from app.guards import HasScope, admin_only, allow, feature, require_role',
      { 'app/guards.py': `
from fastapi import Depends, HTTPException
from .auth import get_current_user

def forbidden(message=None):
    return problem(403, message)

def problem(code, message):
    if message is None:
        return HTTPException(code)
    return HTTPException(code, detail=message)

def require_role(role):
    async def inner(user=Depends(get_current_user)):
        if user.role != role:
            raise HTTPException(status_code=403)
        return user
    return inner

class HasScope:
    def __init__(self, scope):
        self.scope = scope

    def __call__(self, user=Depends(get_current_user)):
        if self.scope in user.scopes:
            return user
        raise forbidden("no")

def allow(permission):
    return Depends(HasScope(permission))

admin_only = require_role("admin")

def feature(name):
    def inner():
        if name not in FEATURES:
            raise HTTPException(status_code=404)
    return inner
` },
    ));
    expect(byRoute(result.entries)).toEqual({
      'GET /a': 'guarded: require_role("admin")',
      'GET /b': 'guarded: require_role("editor")',
      'GET /c': 'guarded: allow("billing:write")',
      'GET /d': 'guarded: HasScope("read")',
      'GET /e': 'guarded: admin_only',
      'GET /f': 'none-found: ',
    });
    expect(result.entries.every((entry) => entry.path === '/f' || entry.access?.dependencies[0]?.kind === 'authorization')).toBe(true);
  });

  it('reads Security scopes and scope checks', async () => {
    const { entry, dependency } = await single(`
from fastapi import Depends, HTTPException, Security
from fastapi.security import OAuth2PasswordBearer, SecurityScopes
from jose import JWTError, jwt
oauth2 = OAuth2PasswordBearer(tokenUrl="token")
async def current(security_scopes: SecurityScopes, token: str = Depends(oauth2)):
    try:
        payload = jwt.decode(token, KEY)
    except JWTError:
        raise HTTPException(401)
    for scope in security_scopes.scopes:
        if scope not in payload.get("scopes", []):
            raise HTTPException(status_code=401)
    return payload
async def dep(user=Security(current, scopes=["me"])):
    return user
`, 'x = Security(dep, scopes=["items:read", "items:write"])');
    expect(entry.middleware).toEqual(['dep']);
    expect(dependency).toMatchObject({ kind: 'authentication', scopes: ['items:read', 'items:write'] });
    expect(dependency?.evidence?.[0]?.text).toContain('depends on `current`, which answers 401 after checking `scope not in payload.get("scopes", [])`');
  });
});

describe('evidence, not names', () => {
  it.each([
    ['an API key header compared with a secret', 'from fastapi import Header, HTTPException\nimport secrets\ndef dep(x_api_key: str = Header()):\n    if not secrets.compare_digest(x_api_key, KEY):\n        raise HTTPException(403)\n', 'authentication'],
    ['a security scheme that rejects by itself', 'from fastapi.security import APIKeyHeader\ndep = APIKeyHeader(name="X-Key")\n', 'authentication'],
    ['a scheme subclass that checks the token', 'from fastapi import HTTPException, Request\nfrom fastapi.security import HTTPBearer\nclass Bearer(HTTPBearer):\n    async def __call__(self, request: Request):\n        credentials = await super().__call__(request)\n        if not self.valid(credentials.credentials):\n            raise HTTPException(status_code=403)\n    def valid(self, token):\n        return token in TOKENS\ndep = Bearer()\n', 'authentication'],
    ['a session checked with an early return', 'from fastapi import HTTPException, Request\ndef dep(request: Request):\n    user = request.session.get("user")\n    if user:\n        return user\n    raise HTTPException(status_code=401)\n', 'authentication'],
    ['a verification that raises by itself', 'import jwt\nfrom fastapi import Request\ndef dep(request: Request):\n    return jwt.decode(request.headers["Authorization"], KEY)\n', 'authentication'],
    ['a role check on the authenticated caller, with its own exception class', 'from fastapi import Depends, HTTPException\nfrom fastapi.security import HTTPBasic\nclass Denied(HTTPException):\n    def __init__(self):\n        super().__init__(status_code=403)\ndef who(c=Depends(HTTPBasic())):\n    if c.password != P:\n        raise Denied()\n    return c\ndef dep(user=Depends(who)):\n    if not user.is_superuser:\n        raise Denied\n', 'authorization'],
    ['HTTPStatus and a helper that raises', 'from http import HTTPStatus\nfrom fastapi import Cookie, HTTPException\ndef refuse():\n    raise HTTPException(HTTPStatus.UNAUTHORIZED)\ndef dep(session_id: str = Cookie()):\n    check(session_id)\ndef check(session_id):\n    if session_id not in SESSIONS:\n        raise HTTPException(HTTPStatus.UNAUTHORIZED)\n', 'authentication'],
  ])('establishes %s', async (_name, source, kind) => {
    const { entry, dependency, gaps } = await single(source);
    expect([entry.access?.status, dependency?.kind, entry.middleware, gaps]).toEqual(['guarded', kind, ['dep'], []]);
  });

  it.each([
    ['a 403 that depends on configuration', 'from fastapi import HTTPException\ndef dep():\n    if not settings.SIGNUP:\n        raise HTTPException(403)\n', 'nothing shows that this depends on who is calling'],
    ['a CSRF check', 'from fastapi import Header, HTTPException\ndef dep(x_csrf_token: str = Header()):\n    if x_csrf_token != expected():\n        raise HTTPException(403)\n', 'nothing shows that this depends on who is calling'],
    ['a function from a package', 'from corp_auth import require_login as dep\n', '`corp_auth.require_login` is defined outside this repository'],
    ['a guard made by a package', 'from fastapi_users import FastAPIUsers\nusers = FastAPIUsers(manager, [backend])\ndep = users.current_user(active=True)\n', 'from the package `fastapi_users`'],
    ['the request handed to code that cannot be read', 'from corp_auth import check\nfrom fastapi import Request\ndef dep(request: Request):\n    return check(request)\n', 'it passes the request to `check`'],
    ['a dependency on something unreadable', 'from corp_auth import login\nfrom fastapi import Depends\ndef dep(user=Depends(login)):\n    return user\n', 'it depends on `login`'],
    ['a value chosen at runtime', 'if TESTING:\n    def dep(): pass\nelse:\n    from corp_auth import dep\n', 'assigned in more than one place'],
    ['dependencies that go in a circle', 'from fastapi import Depends\ndef dep(x=Depends(lambda y=Depends(dep): y)): pass\n', 'depends on itself'],
  ])('leaves %s unresolved, with the reason', async (_name, source, reason) => {
    const { entry, dependency, gaps } = await single(source);
    expect([entry.access?.status, dependency?.kind, entry.middleware, gaps]).toEqual(['unresolved', 'unresolved', [], ['fastapi-dependency-unresolved']]);
    expect(dependency?.reason).toContain(reason);
  });

  it('separates authentication that anonymous callers pass from a guard', async () => {
    const { entry, dependency } = await single(`${AUTH}
def dep(auth=Depends(bearer), request: Request = None):
    try:
        return get_current_user(request, auth)
    except Exception:
        return None
`);
    expect([entry.access?.status, entry.middleware]).toEqual(['optional', []]);
    expect(dependency).toMatchObject({ kind: 'authentication', optional: true });
  });

  it('a function called like a guard that checks nothing is not one', async () => {
    const { entry } = await single('def verify_admin_token(db=None):\n    return db\n', 'x = Depends(verify_admin_token)', 'verify_admin_token');
    expect([entry.access?.status, entry.middleware]).toEqual(['none-found', []]);
  });

  it('does not repeat a key written into the code', async () => {
    const { entry, dependency } = await single('from fastapi import Header, HTTPException\ndef dep(x_api_key: str = Header()):\n    if x_api_key != "s3cr3t-value":\n        raise HTTPException(401)\n');
    expect(entry.access?.status).toBe('guarded');
    expect(JSON.stringify(dependency)).not.toContain('s3cr3t');
  });

  it('names dependencies on a controller class without assuming that they are injected', async () => {
    const result = await extract(project(
      'router = APIRouter()\nclass Base:\n    user: dict = Depends(get_current_user)\n    db = Depends(get_db)\n' +
      '@controller(router)\nclass Things(Base):\n    @router.get("/things")\n    def all(self): pass\n    @router.get("/admin", dependencies=[Depends(get_admin_user)])\n    def admin(self): pass\napp.include_router(router)\n',
    ));
    expect(byRoute(result.entries)).toEqual({ 'GET /admin': 'guarded: get_admin_user', 'GET /things': 'unresolved: ' });
    expect(result.gaps).toEqual([expect.objectContaining({ kind: 'fastapi-class-dependency-unresolved', expression: 'get_current_user', affects: ['GET /things'] })]);
  });

  it('survives code built to exhaust it', async () => {
    const chain = Array.from({ length: 400 }, (_, index) => `def f${index}(x=Depends(f${index + 1})): return x\n`).join('');
    const calls = Array.from({ length: 30 }, (_, index) => `def g${index}(t):\n    g${index + 1}(t)\n    g${index + 1}(t)\n`).join('');
    const nested = `def dep(request: Request, x=Depends(f0)):\n    g0(request.headers["authorization"])\n    return ${'('.repeat(600)}1${')'.repeat(600)}\n`;
    const { entry, dependency } = await single(`from fastapi import Depends, Request\n${chain}def f400(): pass\n${calls}def g30(t): pass\n${nested}`);
    expect([entry.access?.status, dependency?.kind]).toEqual(['unresolved', 'unresolved']);
  }, 30_000);
});

describe('FastAPI guards in the generated output', () => {
  const ROUTES =
    '@app.get("/admin")\ndef admin(user=Depends(get_admin_user), db=Depends(get_db)): pass\n' +
    '@app.get("/verified")\ndef verified(user=Depends(get_verified_user)): pass\n' +
    '@app.get("/open", dependencies=[Depends(log_request)])\ndef open_(db=Depends(get_db), page: Pagination = Depends(), settings=Depends(get_settings)): pass\n' +
    '@app.get("/unknown")\ndef unknown_(user=Depends(sso_user)): pass\n';
  const EXTRA = 'from corp_sso import sso_user';

  it('writes guards and the unresolved status to snapshot.json and api.md', async () => {
    const { snapshot, api } = await generate(project(ROUTES, EXTRA));
    const facts = snapshot.endpoints ?? {};
    expect(facts['GET /admin']).toMatchObject({ guards: ['get_admin_user'], access: { status: 'guarded', dependencies: [{ name: 'get_admin_user', kind: 'authorization', checks: ['role'] }] } });
    expect(facts['GET /verified']?.guards).toEqual(['get_verified_user']);
    expect(facts['GET /open']).toMatchObject({ guards: [], access: { status: 'none-found', dependencies: [{ name: 'log_request', kind: 'ordinary', via: 'dependencies' }] } });
    expect(facts['GET /unknown']).toMatchObject({ guards: [], access: { status: 'unresolved', dependencies: [{ name: 'sso_user', kind: 'unresolved' }] } });
    expect(snapshot.gaps['endpoints/fastapi-dependency-unresolved']).toBe(1);

    const row = (route: string): string => api.split('\n').find((line) => line.startsWith('| `GET`') && line.includes(`\`${route}\``)) ?? '';
    expect(row('/admin')).toContain('| `get_admin_user` |');
    expect(row('/verified')).toContain('| `get_verified_user` |');
    expect(row('/open')).toContain('| — |');
    expect(row('/unknown')).toContain('| _authentication unresolved_ (`sso_user`) |');
    for (const name of ['get_db', 'Pagination', 'get_settings']) expect(api).not.toContain(name);
    expect(api).toContain('not that the endpoint is public');
    expect(api).toContain('| `log_request` | not an access check | 1 |');
    expect(api).toContain('answers 401 after checking `user.role != "admin"` ([app/auth.py:30](../../app/auth.py#L30))');
    expect(api).toContain('What the dependency `sso_user` does could not be established: `corp_sso.sso_user` is defined outside this repository.');
  });

  it('reports a replaced guard, and a guard that stops checking, as security changes', async () => {
    const before = (await generate(project(ROUTES, EXTRA))).snapshot;
    const replaced = (await generate(project(ROUTES.replace('Depends(get_admin_user)', 'Depends(get_verified_user)'), EXTRA))).snapshot;
    const changes = diffSnapshots(before, replaced).changes;
    expect(changes.map((change) => [change.subject, change.impact, change.message])).toEqual(expect.arrayContaining([
      ['GET /admin', 'security', 'GET /admin lost `get_admin_user`.'],
      ['GET /admin', 'breaking', 'GET /admin now also runs `get_verified_user`.'],
    ]));
    expect(changes).toHaveLength(2);

    // Same name, same routes, but the role is no longer looked at.
    const files = project(ROUTES, EXTRA);
    const hollow = (await generate({ ...files, 'app/auth.py': AUTH.replace('    if user.role != "admin":\n        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED)\n', '') })).snapshot;
    expect(diffSnapshots(before, hollow).changes).toEqual([
      expect.objectContaining({ subject: 'GET /admin', impact: 'security', field: 'access', before: 'authorization (role)', after: 'authentication' }),
    ]);

    // The guard replaced by one nobody can read.
    const opaque = (await generate(project(ROUTES.replace('Depends(get_admin_user)', 'Depends(sso_user)'), EXTRA))).snapshot;
    expect(diffSnapshots(before, opaque).changes.filter((change) => change.impact === 'security').map((change) => change.message)).toEqual([
      'GET /admin lost `get_admin_user` and its authentication status is now unresolved.',
    ]);
  });

  it('reads a baseline written before access was recorded without inventing changes', async () => {
    const now = (await generate(project(ROUTES, EXTRA))).snapshot;
    // docgen 2.0 listed `dependencies=[...]` as guards and left parameters out.
    const old = JSON.parse(JSON.stringify(now)) as { endpoints: Record<string, { guards: string[]; access?: unknown }> };
    for (const facts of Object.values(old.endpoints)) {
      delete facts.access;
      facts.guards = [];
    }
    (old.endpoints['GET /open'] as { guards: string[] }).guards = ['log_request'];
    const changes = diffSnapshots(old as unknown as Snapshot, now).changes;
    expect(changes.map((change) => [change.subject, change.impact, change.field])).toEqual([
      ['GET /admin', 'info', 'guards'], ['GET /open', 'info', 'guards'], ['GET /verified', 'info', 'guards'],
    ]);
  });

  it('does not let generated prose call an unresolved route public', async () => {
    const { entries } = await extract(project(ROUTES, EXTRA));
    const claim = (text: string) => ({ text, citations: [] }) as unknown as Parameters<typeof factCheckClaims>[0][number];
    const checked = factCheckClaims([claim('GET /unknown is public.'), claim('GET /open is public.')], entries);
    expect(JSON.stringify(checked)).toContain('static analysis left that open: authentication status unresolved (sso_user could not be established)');
    expect(JSON.stringify(checked)).not.toContain('Is GET /open really open');
  });

  it('is byte-identical on a second run', async () => {
    const first = await generate(project(ROUTES, EXTRA));
    const second = await generate(project(ROUTES, EXTRA));
    expect(serialiseSnapshot(second.snapshot)).toBe(serialiseSnapshot(first.snapshot));
    expect(second.api).toBe(first.api);
  });
});
