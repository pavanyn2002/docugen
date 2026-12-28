import type { SourceRef } from '../../types/core.js';
import { callArguments, DEFINITIONS, find, parametersOf, stringLiteral, within } from './python-tree.js';
import type { PyNode } from './python-tree.js';
import { classBindings, clip, implicitParameters } from './python-scope.js';
import type { PyClassTarget, PyFunctionTarget, PyScope, PyTarget, PythonWorld } from './python-scope.js';

/**
 * What a FastAPI dependency does, read from its body.
 *
 * A function is a guard when the code shows it: it reads a credential from the
 * request, verifies a token, or checks the caller, and turns the request away
 * when that fails. Its name is never read as evidence, and neither is an
 * `HTTPException` as such: a 404, or a 403 that depends on nothing the caller
 * sent, says nothing about who may call. What the code does not settle is
 * reported as unresolved, with the reason.
 */

export type DependencyKind = 'authentication' | 'authorization' | 'ordinary' | 'unresolved';

export interface Evidence {
  readonly text: string;
  readonly source: SourceRef;
}

export interface Verdict {
  readonly kind: DependencyKind;
  /**
   * False for a dependency that reads who the caller is but lets a request
   * without credentials through, so it does not protect the route.
   */
  readonly enforced: boolean;
  /** What an authorization check looks at: `role`, `permission`, `scope`, or `user attribute`. */
  readonly checks: readonly string[];
  readonly evidence: readonly Evidence[];
  /** Why the purpose could not be established. Only for `unresolved`. */
  readonly reason?: string;
}

/**
 * What a value was made from, weakest first. `identity` is what an established
 * authentication dependency returned; `credential` is a token, key or session
 * the caller sent; `request` is the request object itself; `input` is anything
 * else the caller controls; `unresolved` came from a dependency that could not be read.
 */
type Taint = 'none' | 'input' | 'request' | 'unresolved' | 'credential' | 'identity';
const RANK: Readonly<Record<Taint, number>> = { none: 0, input: 1, request: 2, unresolved: 3, credential: 4, identity: 5 };
const strongest = (taints: readonly Taint[]): Taint => taints.reduce<Taint>((best, taint) => (RANK[taint] > RANK[best] ? taint : best), 'none');

/** Function bodies read for one dependency, and how deep calls are followed. */
const MAX_BODIES = 300;
/** Function bodies read in one extraction. */
const MAX_TOTAL_BODIES = 50_000;
const MAX_DEPTH = 10;
/** Functions being read at once: dependencies of dependencies, and the calls inside them. */
const MAX_NESTING = 60;
/** A call given only ordinary input is followed this far; credentials are followed to MAX_DEPTH. */
const MAX_INPUT_DEPTH = 3;

const SCHEME = /^fastapi\.security(?:\.\w+)*\.(HTTPBearer|HTTPBasic|HTTPDigest|OAuth2PasswordBearer|OAuth2AuthorizationCodeBearer|OAuth2|OpenIdConnect|APIKeyHeader|APIKeyQuery|APIKeyCookie)$/;
/** The username and password form of a login endpoint: it is a request body, and guards nothing. */
const LOGIN_FORM = /^fastapi\.security(?:\.\w+)*\.OAuth2PasswordRequestForm(?:Strict)?$/;
const REQUEST_TYPE = /^(?:fastapi|starlette)(?:\.\w+)*\.(?:Request|HTTPConnection|WebSocket)$/;
const HTTP_EXCEPTION = /^(?:fastapi|starlette)(?:\.\w+)*\.HTTPException$/;
const WEBSOCKET_EXCEPTION = /^(?:fastapi|starlette)(?:\.\w+)*\.WebSocketException$/;

/** Library calls that verify a token or signature and raise when it is not valid. */
const RAISING_VERIFIERS: readonly RegExp[] = [
  /^jwt(?:\.api_jwt|\.PyJWT\(\))?\.decode(?:_complete)?$/,
  /^jose(?:\.jwt|\.jws)?\.(?:decode|verify)$/,
  /^(?:authlib\.jose|joserfc)(?:\.\w+(?:\(\))?)*\.decode$/,
  /^firebase_admin\.auth\.verify_(?:id_token|session_cookie)$/,
  /^google\.oauth2\.id_token\.verify_(?:oauth2_token|firebase_token|token)$/,
  /^itsdangerous(?:\.\w+(?:\(\))?)*\.(?:loads|unsign)$/,
];
/** Library calls that compare a secret and answer true or false. */
const COMPARING_VERIFIERS = /^(?:(?:hmac|secrets)\.compare_digest|bcrypt\.checkpw|passlib(?:\.\w+(?:\(\))?)*\.verify)$/;

/** Calls that only write a log line or shape data; a credential passed to one is not checked by it. */
const HARMLESS = /^(?:builtins|logging|structlog|loguru|json|re|time|datetime|uuid|base64|hashlib|typing|warnings|asyncio|contextlib|opentelemetry|fastapi\.security\.utils)\b/;

/** Words of an identifier or key: `X-API-Key`, `is_superuser`, `accessToken`. */
const words = (text: string): readonly string[] =>
  text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== '');

const CREDENTIAL_WORDS = new Set([
  'authorization', 'auth', 'token', 'jwt', 'bearer', 'secret', 'credential', 'credentials', 'password', 'session', 'sessionid', 'signature', 'apikey', 'sid',
]);

/** Whether a header, cookie or query parameter of this name carries a credential. A CSRF token does not say who is calling. */
function namesCredential(name: string): boolean {
  const parts = words(name);
  if (parts.some((part) => part === 'csrf' || part === 'xsrf')) return false;
  if (parts.some((part) => CREDENTIAL_WORDS.has(part))) return true;
  return parts.some((part, index) => part === 'key' && (parts[index - 1] === 'api' || parts[index - 1] === 'access'));
}

const CHECK_WORDS: Readonly<Record<string, string>> = {
  role: 'role', roles: 'role', admin: 'role', superuser: 'role', superadmin: 'role', staff: 'role',
  permission: 'permission', permissions: 'permission', perm: 'permission', perms: 'permission', privilege: 'permission', privileges: 'permission',
  scope: 'scope', scopes: 'scope',
};

/** What a condition looks at, by the attributes, variables and keys it names. */
function checksIn(condition: PyNode): readonly string[] {
  const found = new Set<string>();
  for (const node of within(condition)) {
    if (node.type !== 'identifier' && node.type !== 'string_content') continue;
    for (const word of words(node.text)) {
      const check = Object.hasOwn(CHECK_WORDS, word) ? CHECK_WORDS[word] : undefined;
      if (check !== undefined) found.add(check);
    }
  }
  return [...found].sort();
}

/** A place a function turns a request away. */
interface Rejection {
  /** HTTP status, `other` for one that has nothing to do with access, or undefined when it could not be read. */
  readonly status: number | 'other' | undefined;
  readonly tie: Taint;
  readonly checks: readonly string[] | undefined;
  readonly thrown: string;
  readonly evidence: Evidence;
}

interface Effects {
  readonly reads: Evidence[];
  readonly verifies: Evidence[];
  readonly rejections: Rejection[];
  /** Established guards this function depends on or calls. */
  readonly guards: Evidence[];
  /** Places where a check may hide: the first one is reported. */
  readonly opaque: string[];
  /** The value the function returns. */
  returns: Taint;
}

/** A nested dependency as classified by the caller of this module. */
export interface NestedDependency {
  readonly label: string;
  readonly verdict: Verdict;
  readonly scheme: boolean;
}

export type NestedReader = (
  parameter: { readonly annotation?: PyNode; readonly default?: PyNode },
  scope: PyScope,
) => Promise<NestedDependency | undefined>;

/** Where a statement runs: the conditions that led to it, and which exceptions are caught without being raised again. */
interface Place {
  readonly conditions: readonly PyNode[];
  readonly attempted: readonly PyNode[];
  /** An enclosing handler swallows any exception, so nothing raised here reaches the caller. */
  readonly swallowsAll: boolean;
  /** An enclosing handler swallows some exception, so a failed verification does not by itself reject. */
  readonly swallowsSome: boolean;
  readonly caught: ReadonlySet<string>;
}

const OPEN: Place = { conditions: [], attempted: [], swallowsAll: false, swallowsSome: false, caught: new Set() };

export class EvidenceReader {
  /** Bodies read for the dependency at hand, and in all. */
  private bodies = 0;
  private total = 0;
  private readonly active = new Set<PyNode>();

  constructor(
    private readonly world: PythonWorld,
    /** Classifies a `Depends(...)` in the parameters of a dependency. */
    private readonly nested: NestedReader,
  ) {}

  /** What the target does when FastAPI runs it as a dependency. */
  async verdict(target: PyTarget, label: string): Promise<{ readonly verdict: Verdict; readonly scheme: boolean; readonly definition?: SourceRef }> {
    const scheme = await this.scheme(target);
    if (scheme !== undefined) {
      const source = 'scope' in target && target.scope !== undefined ? { file: target.scope.file, line: (target as { call?: PyNode }).call?.line ?? 1 } : { file: '' };
      const evidence = [{ text: `reads the caller's credentials (fastapi.security \`${scheme.name}\`)`, source }];
      return {
        scheme: true,
        definition: source,
        verdict: scheme.autoError === undefined
          ? { kind: 'unresolved', enforced: false, checks: [], evidence, reason: `\`${label}\` is a security scheme whose \`auto_error\` could not be evaluated, so whether it rejects a request without credentials is not known` }
          : { kind: 'authentication', enforced: scheme.autoError, checks: [], evidence: scheme.autoError ? [{ text: `rejects a request without credentials (fastapi.security \`${scheme.name}\`)`, source }] : evidence },
      };
    }
    const unresolved = (reason: string): { verdict: Verdict; scheme: false } => ({ scheme: false, verdict: { kind: 'unresolved', enforced: false, checks: [], evidence: [], reason } });
    switch (target.kind) {
      case 'unknown':
        return unresolved(target.reason);
      case 'external':
        if (LOGIN_FORM.test(target.name) || target.name.startsWith('builtins.')) return { scheme: false, verdict: ordinary() };
        return unresolved(
          target.name.includes('()')
            ? `it is created by \`${clip(target.call?.text ?? target.name)}\` from the package \`${packageOf(target.name)}\`, which is not in this repository`
            : `\`${target.name}\` is defined outside this repository`,
        );
      case 'value':
        return unresolved(`\`${clip(target.node.text)}\` is not a function or class docgen can read`);
      case 'function':
        return { scheme: false, definition: at(target.scope, target.node), verdict: classify(await this.injected(target)) };
      case 'instance': {
        const call = await this.world.method(target.cls, '__call__');
        const definition = at(target.cls.scope, target.cls.node);
        if (call?.kind !== 'function') {
          const lineage = await this.world.lineage(target.cls);
          return { ...unresolved(`\`${target.cls.name}\` has no \`__call__\` in this repository${lineage.external.length > 0 ? ` (it extends \`${lineage.external.join('`, `')}\`)` : ''}`), definition };
        }
        return { scheme: false, definition: at(call.scope, call.node), verdict: classify(await this.injected(call)) };
      }
      case 'class':
        return { scheme: false, definition: at(target.scope, target.node), verdict: await this.constructed(target) };
    }
  }

  /**
   * A class given to `Depends`: FastAPI calls it, so its `__init__` runs. A
   * dataclass or pydantic model has its fields as parameters instead.
   */
  private async constructed(cls: PyClassTarget): Promise<Verdict> {
    const init = await this.world.method(cls, '__init__');
    if (init?.kind === 'function') return classify(await this.injected(init));
    const effects = emptyEffects();
    const lineage = await this.world.lineage(cls);
    for (const ancestor of lineage.classes) {
      for (const field of classFields(ancestor)) await this.parameter(field, classBindings(ancestor), effects, `field \`${field.name}\``, at(ancestor.scope, ancestor.node));
    }
    const strange = [...lineage.external.filter((name) => !/^(?:builtins|pydantic|pydantic_settings|sqlmodel|typing|abc|enum|dataclasses|msgspec|humps|fastapi_camelcase)\b/.test(name)), ...lineage.unresolved];
    if (strange.length > 0) effects.opaque.push(`class \`${cls.name}\` extends \`${strange[0]}\`, which is not in this repository`);
    return classify(effects);
  }

  /** The effects of a function whose parameters FastAPI fills. */
  private async injected(target: PyFunctionTarget): Promise<Effects> {
    const outer = this.bodies;
    this.bodies = 0;
    const effects = emptyEffects();
    if (this.active.has(target.node)) {
      effects.opaque.push(`\`${target.name}\` depends on itself through other dependencies`);
      return effects;
    }
    if (this.active.size > MAX_NESTING) {
      effects.opaque.push(`\`${target.name}\` is nested too deeply to follow`);
      return effects;
    }
    this.active.add(target.node);
    try {
      const taints = new Map<string, Taint>();
      const parameters = parametersOf(target.node);
      for (const parameter of parameters.slice(implicitParameters(target))) {
        taints.set(parameter.name, await this.parameter(parameter, target.scope, effects, `\`${parameter.name}\``, at(target.scope, target.node)));
      }
      await this.run(target, this.world.bodyScope(target), taints, effects, 0);
      return effects;
    } finally {
      this.active.delete(target.node);
      this.bodies = outer;
    }
  }

  /** One parameter FastAPI fills: a nested dependency, the request, a header or cookie, or plain input. */
  private async parameter(
    parameter: { readonly name: string; readonly annotation?: PyNode; readonly default?: PyNode },
    scope: PyScope,
    effects: Effects,
    what: string,
    source: SourceRef,
  ): Promise<Taint> {
    const nested = await this.nested(parameter, scope);
    if (nested !== undefined) {
      const { verdict, label } = nested;
      if (verdict.kind === 'unresolved') {
        effects.opaque.push(`it depends on \`${label}\`: ${verdict.reason ?? 'its purpose could not be established'}`);
        return 'unresolved';
      }
      if (verdict.kind === 'ordinary') return 'none';
      if (!verdict.enforced) {
        effects.reads.push(...verdict.evidence.slice(0, 1));
        return 'credential';
      }
      effects.guards.push({ text: `depends on \`${label}\`, which ${verdict.evidence[0]?.text ?? 'authenticates the caller'}`, source: verdict.evidence[0]?.source ?? source });
      return nested.scheme ? 'credential' : 'identity';
    }
    if (parameter.annotation !== undefined && await this.isRequest(parameter.annotation, scope)) return 'request';
    // `x_api_key: str = Header()` or `Annotated[str, Header(alias="X-API-Key")]`.
    for (const holder of [parameter.default, parameter.annotation]) {
      if (holder === undefined) continue;
      for (const call of within(holder)) {
        if (call.type !== 'call') continue;
        const marker = /^(?:\w+\.)*(Header|Cookie|Query)$/.exec(call.field('function')?.text ?? '')?.[1];
        if (marker === undefined) continue;
        const name = stringLiteral(callArguments(call).keywords.get('alias')) ?? parameter.name;
        if (!namesCredential(name)) return 'input';
        effects.reads.push({ text: `reads the ${marker.toLowerCase()} ${what}`, source });
        return 'credential';
      }
    }
    return 'input';
  }

  private async isRequest(annotation: PyNode, scope: PyScope): Promise<boolean> {
    for (const node of within(annotation)) {
      if (node.type !== 'identifier' && node.type !== 'attribute') continue;
      if (!/(?:Request|HTTPConnection|WebSocket)$/.test(node.text)) continue;
      const target = await this.world.resolve(node, scope);
      if (target.kind === 'external' && REQUEST_TYPE.test(target.name)) return true;
      if (target.kind === 'class' && (await this.world.lineage(target)).external.some((name) => REQUEST_TYPE.test(name))) return true;
    }
    return false;
  }

  /** Add what a function body does to `effects`. */
  private async run(target: PyFunctionTarget, scope: PyScope, taints: Map<string, Taint>, effects: Effects, depth: number): Promise<void> {
    this.bodies += 1;
    this.total += 1;
    const body = target.node.field('body');
    if (body === undefined) return;
    const reader = new BodyReader(this, this.world, target, scope, taints, effects, depth);
    if (target.node.type === 'lambda') {
      await reader.expression(body, OPEN);
      effects.returns = await reader.taint(body);
      return;
    }
    const broken = find(body, (node) => node.type === 'ERROR' || node.type === 'truncated');
    if (broken !== undefined) effects.opaque.push(`the body of \`${target.name}\` does not parse completely (${scope.file}:${broken.line})`);
    await reader.propagate(body);
    await reader.block(body.kids, OPEN);
    const returned: Taint[] = [];
    for (const value of this.world.returnValues(target)) returned.push(await reader.taint(value));
    effects.returns = strongest(returned);
  }

  /** What a call into repository code does. Undefined when it is too deep, or the limits are reached. */
  async call(target: PyFunctionTarget, call: { readonly node: PyNode; readonly scope: PyScope }, taints: Map<string, Taint>, depth: number): Promise<Effects | undefined> {
    if (this.active.has(target.node) || this.bodies >= MAX_BODIES || this.total >= MAX_TOTAL_BODIES || depth >= MAX_DEPTH) return undefined;
    const effects = emptyEffects();
    this.active.add(target.node);
    try {
      await this.run(target, this.world.bodyScope(target, call), taints, effects, depth + 1);
    } finally {
      this.active.delete(target.node);
    }
    return effects;
  }

  /** A `fastapi.security` scheme, or an instance of a repository subclass that keeps its behaviour. */
  async scheme(target: PyTarget): Promise<{ readonly name: string; readonly autoError: boolean | undefined } | undefined> {
    if (target.kind === 'external' && target.name.endsWith('()')) {
      const name = SCHEME.exec(target.name.slice(0, -2))?.[1];
      if (name === undefined || target.call === undefined) return undefined;
      return { name, autoError: await this.autoError(target.call, target.scope) };
    }
    if (target.kind !== 'instance') return undefined;
    const base = await this.schemeBase(target.cls);
    if (base === undefined || (await this.world.method(target.cls, '__call__')) !== undefined) return undefined;
    const hasInit = (await this.world.method(target.cls, '__init__')) !== undefined;
    return { name: base, autoError: hasInit ? undefined : await this.autoError(target.call, target.scope) };
  }

  /** The `fastapi.security` class a repository class extends. */
  async schemeBase(cls: PyClassTarget): Promise<string | undefined> {
    for (const name of (await this.world.lineage(cls)).external) {
      const scheme = SCHEME.exec(name)?.[1];
      if (scheme !== undefined) return scheme;
    }
    return undefined;
  }

  /** `auto_error=`, which is True unless given. */
  private async autoError(call: PyNode, scope: PyScope | undefined): Promise<boolean | undefined> {
    const given = callArguments(call).keywords.get('auto_error');
    if (given === undefined) return true;
    if (given.type === 'true' || given.type === 'false') return given.type === 'true';
    const value = scope === undefined ? undefined : await this.world.resolve(given, scope);
    if (value?.kind !== 'value') return undefined;
    return value.node.type === 'true' ? true : value.node.type === 'false' ? false : undefined;
  }

  /** The HTTP status a raised expression answers with. */
  async status(node: PyNode, scope: PyScope, hops = 0): Promise<number | 'other' | undefined> {
    if (hops > 8) return undefined;
    // `raise forbidden("...")`: a helper that builds the exception, possibly in several places.
    const callee = node.type === 'call' ? node.field('function') : undefined;
    const helper = callee === undefined ? undefined : await this.world.resolve(callee, scope);
    if (helper?.kind === 'function') {
      const body = this.world.bodyScope(helper, { node, scope });
      const statuses = new Set<number | 'other' | undefined>();
      for (const value of this.world.returnValues(helper)) statuses.add(await this.status(value, body, hops + 1));
      return statuses.size === 1 ? [...statuses][0] : undefined;
    }
    return this.statusOf(await this.world.resolve(node, scope));
  }

  private async statusOf(target: PyTarget): Promise<number | 'other' | undefined> {
    if (target.kind === 'external') {
      const name = target.name.replace(/\(\)$/, '');
      if (name.startsWith('builtins.')) return 'other';
      if (HTTP_EXCEPTION.test(name)) {
        const given = target.call === undefined ? undefined : callArguments(target.call);
        const status = given?.keywords.get('status_code') ?? given?.positional[0];
        return status === undefined || target.scope === undefined ? undefined : this.code(status, target.scope);
      }
      if (WEBSOCKET_EXCEPTION.test(name)) {
        // A WebSocket has no 403; 1008 is the policy-violation close code it is given instead.
        const given = target.call === undefined ? undefined : callArguments(target.call);
        const code = given?.keywords.get('code') ?? given?.positional[0];
        return code !== undefined && /1008/.test(code.text) ? 403 : undefined;
      }
      return undefined;
    }
    const cls = target.kind === 'instance' ? target.cls : target.kind === 'class' ? target : undefined;
    if (cls === undefined) return undefined;
    const lineage = await this.world.lineage(cls);
    // `raise Unauthorized()`: the status is a class attribute, or given to `super().__init__`.
    for (const ancestor of lineage.classes) {
      const bindings = classBindings(ancestor);
      const attribute = bindings.bindings.get('status_code') ?? bindings.bindings.get('code');
      if (attribute?.kind === 'value') return this.code(attribute.node, bindings);
      const init = bindings.bindings.get('__init__');
      if (init?.kind !== 'definition') continue;
      const fn: PyFunctionTarget = { kind: 'function', name: '__init__', node: init.node, scope: ancestor.scope, owner: cls };
      const scope = this.world.bodyScope(fn, target.kind === 'instance' && ancestor === lineage.classes[0] ? { node: target.call, scope: target.scope } : undefined);
      const passed = find(init.node, (node) => node.type === 'call' && /^super\(.*\)\.__init__$/.test(node.field('function')?.text ?? ''));
      if (passed === undefined || !lineage.external.some((name) => HTTP_EXCEPTION.test(name))) continue;
      const given = callArguments(passed);
      const status = given.keywords.get('status_code') ?? given.positional[0];
      if (status !== undefined) return this.code(status, scope);
    }
    return undefined;
  }

  /** `401`, `status.HTTP_401_UNAUTHORIZED`, `HTTPStatus.UNAUTHORIZED`, or a constant holding one. */
  private async code(node: PyNode, scope: PyScope, hops = 0): Promise<number | 'other' | undefined> {
    if (node.type === 'integer') return Number(node.text);
    const named = /(?:^|\.)HTTP_(\d{3})_\w+$/.exec(node.text)?.[1];
    if (named !== undefined) return Number(named);
    const phrase = /(?:^|\.)HTTPStatus\.(\w+)(?:\.value)?$/.exec(node.text)?.[1];
    if (phrase !== undefined) return phrase === 'UNAUTHORIZED' ? 401 : phrase === 'FORBIDDEN' ? 403 : 'other';
    if (hops > 6) return undefined;
    // Followed one name at a time: `forbidden()` passes `status.HTTP_403_FORBIDDEN` on to a helper's parameter.
    const target = await this.world.resolve(node, scope);
    if (target.kind === 'value') return target.node === node ? undefined : this.code(target.node, target.scope, hops + 1);
    if (target.kind === 'external' && /HTTP_\d{3}_/.test(target.name)) return Number(/HTTP_(\d{3})_/.exec(target.name)?.[1]);
    return undefined;
  }
}

/** Reads one function body. Kept apart from {@link EvidenceReader} so its state is per call. */
class BodyReader {
  constructor(
    private readonly evidence: EvidenceReader,
    private readonly world: PythonWorld,
    private readonly target: PyFunctionTarget,
    private readonly scope: PyScope,
    private readonly taints: Map<string, Taint>,
    private readonly effects: Effects,
    private readonly depth: number,
  ) {}

  /** Effects of the calls followed so far, by call and by what its arguments were made from. */
  private readonly followed = new Map<PyNode, { readonly signature: string; readonly effects: Effects | undefined }>();
  private readonly aliases = new Set<string>();

  /** Give local variables the taint of what is assigned to them, wherever in the body that is. */
  async propagate(body: PyNode): Promise<void> {
    const pairs: [PyNode, PyNode][] = [];
    for (const node of within(body)) {
      const left = node.field('left') ?? (node.type === 'named_expression' ? node.field('name') : undefined);
      const right = node.field('right') ?? (node.type === 'named_expression' ? node.field('value') : undefined);
      if (['assignment', 'augmented_assignment', 'for_statement', 'for_in_clause', 'named_expression'].includes(node.type) && left !== undefined && right !== undefined) pairs.push([left, right]);
      const alias = node.type === 'as_pattern' ? node.field('alias') : undefined;
      if (alias !== undefined && node.kids[0] !== undefined) {
        if (node.parent?.type === 'except_clause') this.aliases.add(alias.text);
        else pairs.push([alias, node.kids[0]]);
      }
    }
    for (let round = 0; round < 4; round += 1) {
      let changed = false;
      for (const [left, right] of pairs) {
        const taint = await this.taint(right);
        if (taint === 'none') continue;
        for (const name of within(left)) {
          // `response.x = token` does not make `response` a token.
          if (name.type !== 'identifier' || name.parent?.type === 'attribute' || name.parent?.type === 'subscript') continue;
          const joined = strongest([this.taints.get(name.text) ?? 'none', taint === 'request' && right.type !== 'identifier' ? 'input' : taint]);
          if (joined !== (this.taints.get(name.text) ?? 'none')) {
            this.taints.set(name.text, joined);
            changed = true;
          }
        }
      }
      if (!changed) return;
    }
  }

  async block(statements: readonly PyNode[], place: Place): Promise<void> {
    // After `if ok: return user`, what follows runs because the test failed.
    let earlier: readonly PyNode[] = [];
    for (const statement of statements) {
      await this.statement(statement, earlier.length === 0 ? place : { ...place, conditions: [...place.conditions, ...earlier] });
      if (statement.type === 'if_statement' || statement.type === 'for_statement' || statement.type === 'while_statement' || statement.type === 'with_statement' || statement.type === 'match_statement') {
        const nodes = [...within(statement)];
        if (nodes.some((node) => node.type === 'return_statement')) {
          earlier = [...earlier, ...nodes.map((node) => node.field('condition')).filter((node): node is PyNode => node !== undefined)];
        }
      }
    }
  }

  private async statement(node: PyNode, place: Place): Promise<void> {
    if (DEFINITIONS.has(node.type) || node.type === 'decorated_definition') return;
    switch (node.type) {
      case 'raise_statement':
        return this.raise(node, place);
      case 'if_statement': {
        const conditions: PyNode[] = [];
        const branch = async (condition: PyNode | undefined, body: PyNode | undefined): Promise<void> => {
          if (condition !== undefined) {
            conditions.push(condition);
            await this.expression(condition, place);
          }
          if (body !== undefined) await this.block(body.kids, { ...place, conditions: [...place.conditions, ...conditions] });
        };
        await branch(node.field('condition'), node.field('consequence'));
        for (const alternative of node.fieldAll('alternative')) {
          await branch(alternative.field('condition'), alternative.field('consequence') ?? alternative.field('body'));
        }
        return;
      }
      case 'while_statement': {
        const condition = node.field('condition');
        if (condition !== undefined) await this.expression(condition, place);
        const inner = condition === undefined ? place : { ...place, conditions: [...place.conditions, condition] };
        return this.block(node.field('body')?.kids ?? [], inner);
      }
      case 'try_statement': {
        const body = node.field('body');
        const handlers = node.kids.filter((kid) => kid.type === 'except_clause');
        const quiet = handlers.filter((handler) => find(handler, (inner) => inner.type === 'raise_statement') === undefined);
        const names = quiet.flatMap((handler) => caughtNames(handler));
        const all = names.some((name) => name === '' || /(?:^|\.)(?:Exception|BaseException)$/.test(name));
        if (body !== undefined) {
          await this.block(body.kids, {
            ...place,
            swallowsAll: place.swallowsAll || all,
            swallowsSome: place.swallowsSome || quiet.length > 0,
            caught: new Set([...place.caught, ...names]),
          });
        }
        for (const handler of handlers) {
          const inside = { ...place, attempted: body === undefined ? place.attempted : [...place.attempted, body] };
          await this.block(handler.kids.filter((kid) => kid.type === 'block').flatMap((kid) => kid.kids), inside);
        }
        for (const rest of node.kids) {
          if (rest.type === 'else_clause' || rest.type === 'finally_clause') await this.block(rest.kids.flatMap((kid) => (kid.type === 'block' ? kid.kids : [kid])), place);
        }
        return;
      }
      default: {
        const subject = node.type === 'match_statement' ? node.fieldAll('subject') : [];
        const inner = subject.length === 0 ? place : { ...place, conditions: [...place.conditions, ...subject] };
        await this.parts(node, inner);
      }
    }
  }

  /** The blocks and expressions of any other statement. */
  private async parts(node: PyNode, place: Place): Promise<void> {
    if (node.kids.length === 0) return;
    if (!node.kids.some((kid) => find(kid, (inner) => inner.type === 'block') !== undefined)) return this.expression(node, place);
    for (const kid of node.kids) {
      if (kid.type === 'block') await this.block(kid.kids, place);
      else await this.parts(kid, place);
    }
  }

  private async raise(node: PyNode, place: Place): Promise<void> {
    const thrown = node.kids.find((kid) => kid !== node.field('cause'));
    // `raise` and `raise error` in a handler pass on an exception that was already counted.
    if (thrown === undefined || (thrown.type === 'identifier' && this.aliases.has(thrown.text))) return;
    const name = (thrown.type === 'call' ? thrown.field('function') : thrown)?.text ?? '';
    if (place.swallowsAll || place.caught.has(name)) return;
    const status = await this.evidence.status(thrown, this.scope);
    if (status !== 'other' && place.caught.has('HTTPException') && status !== undefined) return;

    const taints: Taint[] = [];
    for (const condition of [...place.conditions, ...place.attempted]) taints.push(await this.taint(condition));
    const tie = strongest(taints);
    const access = status === undefined || status === 401 || status === 403;
    let checked: PyNode | undefined;
    if (access) {
      for (const condition of place.conditions) {
        // A 401 over something that is not a role, permission or scope (an expired token) is still authentication.
        if (await this.checksCaller(condition) && (status !== 401 || checksIn(condition).length > 0)) checked = condition;
      }
    }
    const nearest = checked ?? place.conditions.at(-1);
    const answers = status === undefined ? `raises \`${clip(name, 60)}\`` : `answers ${status}`;
    const reached = place.attempted.length > 0 && place.conditions.length === 0 ? ' when the `try` block above it fails' : '';
    // String literals beside a credential may be the credential itself, so they are not repeated.
    const because = nearest === undefined ? reached : ` after checking \`${clip(masked(nearest, checked !== undefined))}\``;
    const found = checked === undefined ? undefined : checksIn(checked);
    this.effects.rejections.push({
      status: typeof status === 'number' && ![400, 401, 403].includes(status) ? 'other' : status,
      tie,
      checks: found === undefined ? undefined : found.length === 0 ? ['user attribute'] : found,
      thrown: clip(name, 60),
      evidence: { text: `${answers}${because}`, source: { file: this.scope.file, line: node.line } },
    });
  }

  /**
   * Whether a condition looks at what the caller is allowed to do. Testing
   * that a user was found at all (`user is None`) is authentication; looking
   * at something on an authenticated user, or at a role, permission or scope
   * that came with the credentials, is authorization.
   */
  private async checksCaller(condition: PyNode): Promise<boolean> {
    if (['not_operator', 'parenthesized_expression', 'boolean_operator'].includes(condition.type)) {
      for (const kid of condition.kids) if (await this.checksCaller(kid)) return true;
      return false;
    }
    if (condition.type === 'identifier') return false;
    if (condition.type === 'comparison_operator' && condition.kids.some((kid) => kid.type === 'none') && condition.kids.every((kid) => kid.type === 'none' || kid.type === 'identifier')) return false;
    const taint = await this.taint(condition);
    if (taint === 'identity') return true;
    return (taint === 'credential' || taint === 'unresolved' || (taint === 'input' && this.readsRequest(condition))) && checksIn(condition).length > 0;
  }

  /** `request.state.user`: set for this request by a middleware, unlike a query parameter the caller chose. */
  private readsRequest(node: PyNode): boolean {
    return find(node, (inner) => inner.type === 'attribute' && inner.field('object')?.type === 'identifier' &&
      this.taints.get(inner.field('object')?.text ?? '') === 'request' && inner.field('attribute')?.text === 'state') !== undefined;
  }

  /** Read every call in an expression. */
  async expression(node: PyNode, place: Place): Promise<void> {
    for (const inner of within(node)) {
      const read = await this.credentialRead(inner);
      if (read === 'credential') this.read(inner);
      if (inner.type === 'call') await this.call(inner, place);
    }
  }

  private read(node: PyNode): void {
    const text = `reads \`${clip(node.text)}\``;
    if (!this.effects.reads.some((item) => item.text === text)) this.effects.reads.push({ text, source: { file: this.scope.file, line: node.line } });
  }

  private async call(node: PyNode, place: Place): Promise<void> {
    const callee = node.field('function');
    if (callee === undefined) return;
    const { positional, keywords } = callArguments(node);
    const given: Taint[] = [];
    for (const argument of [...positional, ...keywords.values()]) given.push(await this.taint(argument));
    const taint = strongest(given);

    const target = await this.callee(callee);
    const source = { file: this.scope.file, line: node.line };
    const scheme = await this.evidence.scheme(target);
    if (scheme !== undefined) {
      const text = `reads the caller's credentials (fastapi.security \`${scheme.name}\`)`;
      this.effects.reads.push({ text, source });
      if (scheme.autoError === true && !place.swallowsAll) this.effects.rejections.push({ status: 403, tie: 'credential', checks: undefined, thrown: scheme.name, evidence: { text: `rejects a request without credentials (fastapi.security \`${scheme.name}\`)`, source } });
      return;
    }
    if (target.kind === 'external') {
      if (/^fastapi\.security\.\w+\.__call__$/.test(target.name)) {
        this.effects.reads.push({ text: `reads the caller's credentials (\`${target.name.replace(/\.__call__$/, '')}\`)`, source });
        return;
      }
      if (taint === 'none') return;
      const raises = RAISING_VERIFIERS.some((pattern) => pattern.test(target.name));
      if (raises || COMPARING_VERIFIERS.test(target.name)) {
        // `options={"verify_signature": False}` only unpacks the token.
        const checked = !/verify_signature["']\s*:\s*False/.test(node.text);
        const evidence = { text: `${checked ? 'verifies' : 'decodes, without verifying,'} a credential with \`${target.name}\``, source };
        (raises && checked && !place.swallowsSome && !place.swallowsAll ? this.effects.verifies : this.effects.reads).push(evidence);
        return;
      }
      if (HARMLESS.test(target.name) || HTTP_EXCEPTION.test(target.name)) return;
      this.hides(node, taint, given, place);
      return;
    }
    if (target.kind !== 'function') {
      this.hides(node, taint, given, place);
      return;
    }
    const effects = await this.follow(node, target);
    if (effects === 'not needed') return;
    if (effects === undefined) {
      this.hides(node, taint, given, place);
      return;
    }
    // What the callee reads is read either way; what it raises may be caught here.
    this.effects.reads.push(...effects.reads);
    if (place.swallowsAll) return;
    this.effects.opaque.push(...effects.opaque);
    this.effects.rejections.push(...effects.rejections.filter((item) => !place.caught.has(item.thrown) && !(place.caught.has('HTTPException') && item.status !== undefined)));
    if (!place.swallowsSome) this.effects.verifies.push(...effects.verifies);
  }

  /** Read a call into repository code, when anything the caller sent reaches it. */
  private async follow(node: PyNode, target: PyFunctionTarget): Promise<Effects | undefined | 'not needed'> {
    const taints = new Map<string, Taint>();
    const parameters = parametersOf(target.node);
    const offset = implicitParameters(target);
    const { positional, keywords } = callArguments(node);
    for (const [index, parameter] of parameters.entries()) {
      const value = keywords.get(parameter.name) ?? (index < offset ? undefined : positional[index - offset]);
      if (value !== undefined) taints.set(parameter.name, await this.taint(value));
    }
    const taint = strongest([...taints.values()]);
    if (taint === 'none' || (taint === 'input' && this.depth >= MAX_INPUT_DEPTH)) return 'not needed';
    const signature = [...taints].map(([name, value]) => `${name}=${value}`).join(',');
    const known = this.followed.get(node);
    if (known?.signature === signature) return known.effects;
    const effects = await this.evidence.call(target, { node, scope: this.scope }, taints, this.depth);
    this.followed.set(node, { signature, effects });
    return effects;
  }

  /** Remember a call that could not be read but was handed the request or a credential: a check may be in there. */
  private hides(node: PyNode, taint: Taint, given: readonly Taint[], place: Place): void {
    if (place.swallowsAll) return;
    if (taint !== 'credential' && !given.includes('request')) return;
    this.effects.opaque.push(`it passes ${taint === 'credential' ? 'the caller\'s credentials' : 'the request'} to \`${clip(node.field('function')?.text ?? '')}\`, which could not be read`);
  }

  private async callee(node: PyNode): Promise<PyTarget> {
    const object = node.type === 'attribute' ? node.field('object') : undefined;
    const name = node.field('attribute')?.text;
    const owner = this.target.owner;
    if (object !== undefined && name !== undefined) {
      if (owner !== undefined && object.type === 'identifier' && implicitParameters(this.target) === 1 && object.text === parametersOf(this.target.node)[0]?.name) return this.world.member(owner, name);
      if (owner !== undefined && object.type === 'call' && object.field('function')?.text === 'super') {
        const base = await this.evidence.schemeBase(owner);
        if (base !== undefined && name === '__call__') return { kind: 'external', name: `fastapi.security.${base}.__call__`, from: this.scope.file };
      }
      // A method of a value the caller sent (`token.split(".")`) is not a call into other code.
      if (object.type === 'identifier' && RANK[this.taints.get(object.text) ?? 'none'] > 0) {
        const value = await this.world.resolve(object, this.scope);
        return value.kind === 'instance' ? this.world.member(value, name) : { kind: 'external', name: 'builtins.str', from: this.scope.file };
      }
    }
    return this.world.resolve(node, this.scope);
  }

  /** What an expression is made from. */
  async taint(node: PyNode): Promise<Taint> {
    if (node.type === 'identifier') return this.taints.get(node.text) ?? 'none';
    if (DEFINITIONS.has(node.type)) return 'none';
    const read = await this.credentialRead(node);
    if (read !== undefined) return read;
    if (node.type === 'attribute') {
      const object = node.field('object');
      if (object === undefined) return 'none';
      const taint = await this.taint(object);
      return taint === 'request' ? 'input' : taint;
    }
    if (node.type === 'keyword_argument') {
      const value = node.field('value');
      return value === undefined ? 'none' : this.taint(value);
    }
    const taints: Taint[] = [];
    if (node.type === 'call') {
      const callee = node.field('function');
      if (callee?.type === 'attribute' && callee.field('object')?.type === 'call' && callee.field('attribute')?.text === '__call__' && this.target.owner !== undefined && await this.evidence.schemeBase(this.target.owner) !== undefined) return 'credential';
      const target = callee === undefined ? undefined : await this.callee(callee);
      if (target !== undefined && await this.evidence.scheme(target) !== undefined) return 'credential';
      if (target?.kind === 'function') {
        // `user = get_current_user(token)`: what an authenticating function returns is the caller.
        const effects = await this.follow(node, target);
        if (effects !== undefined && effects !== 'not needed') {
          const verdict = classify(effects);
          if (verdict.enforced) return 'identity';
        }
      }
    }
    for (const kid of node.kids) taints.push(await this.taint(kid));
    const joined = strongest(taints);
    return joined === 'request' && node.type === 'call' ? 'input' : joined;
  }

  /** `request.headers.get("Authorization")`, `request.cookies["session"]`, `request.session`, `request.user`. */
  private async credentialRead(node: PyNode): Promise<Taint | undefined> {
    const onRequest = (inner: PyNode | undefined, names: RegExp): boolean =>
      inner?.type === 'attribute' && inner.field('object')?.type === 'identifier' &&
      this.taints.get(inner.field('object')?.text ?? '') === 'request' && names.test(inner.field('attribute')?.text ?? '');
    if (onRequest(node, /^(?:session|user|auth)$/)) return 'credential';
    let key: PyNode | undefined;
    if (node.type === 'subscript' && onRequest(node.field('value'), /^(?:headers|cookies|query_params)$/)) key = node.field('subscript');
    if (node.type === 'call') {
      const callee = node.field('function');
      if (callee?.type === 'attribute' && callee.field('attribute')?.text === 'get' && onRequest(callee.field('object'), /^(?:headers|cookies|query_params)$/)) key = callArguments(node).positional[0];
    }
    if (key === undefined) return undefined;
    const literal = stringLiteral(key);
    if (literal !== undefined) return namesCredential(literal) ? 'credential' : 'input';
    const target = await this.world.resolve(key, this.scope);
    const constant = target.kind === 'value' ? stringLiteral(target.node) : undefined;
    return namesCredential(constant ?? key.text) ? 'credential' : 'input';
  }
}

function emptyEffects(): Effects {
  return { reads: [], verifies: [], rejections: [], guards: [], opaque: [], returns: 'none' };
}

const ordinary = (): Verdict => ({ kind: 'ordinary', enforced: false, checks: [], evidence: [] });

/** Turn what a function does into what it is for. Only shown behaviour counts. */
function classify(effects: Effects): Verdict {
  const { reads, verifies, rejections, guards, opaque } = effects;
  const refusals = rejections.filter((item) => item.status !== 'other');
  const authorizing = refusals.filter((item) => item.checks !== undefined);
  if (authorizing.length > 0) {
    return {
      kind: 'authorization',
      enforced: true,
      checks: [...new Set(authorizing.flatMap((item) => item.checks ?? []))].sort(),
      evidence: distinct([...authorizing.map((item) => item.evidence), ...guards]),
    };
  }
  const authenticating = refusals.filter((item) =>
    item.tie === 'credential' ||
    // A 401 says the caller is not authenticated, when it answers something the caller sent.
    (item.status === 401 && (RANK[item.tie] >= RANK.input || reads.length > 0)));
  if (authenticating.length > 0 || verifies.length > 0 || guards.length > 0) {
    return { kind: 'authentication', enforced: true, checks: [], evidence: distinct([...verifies, ...authenticating.map((item) => item.evidence), ...guards, ...reads]) };
  }
  const unresolved = (reason: string): Verdict => ({ kind: 'unresolved', enforced: false, checks: [], evidence: distinct(reads), reason });
  const untied = refusals.find((item) => item.status === 401 || item.status === 403);
  if (untied !== undefined) {
    return unresolved(`it ${untied.evidence.text} (${untied.evidence.source.file}:${untied.evidence.source.line ?? 1}), but nothing shows that this depends on who is calling`);
  }
  const strange = refusals.find((item) => item.status === undefined);
  if (strange !== undefined) return unresolved(`it raises \`${strange.thrown}\` (${strange.evidence.source.file}:${strange.evidence.source.line ?? 1}), whose HTTP status could not be established`);
  if (opaque.length > 0) return unresolved(opaque[0] as string);
  if (reads.length > 0) return { kind: 'authentication', enforced: false, checks: [], evidence: distinct(reads) };
  return ordinary();
}

function distinct(items: readonly Evidence[]): readonly Evidence[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = `${item.text}\u0000${item.source.file}\u0000${item.source.line ?? 0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const at = (scope: PyScope, node: PyNode): SourceRef => ({ file: scope.file, line: node.line });

const packageOf = (name: string): string => name.replace(/^\.+/, '').split('.')[0]?.replace(/\(\)$/, '') ?? name;

/** Exception names an `except` clause catches; `''` for a bare `except:`. */
function caughtNames(handler: PyNode): readonly string[] {
  const value = handler.field('value') ?? handler.kids.find((kid) => kid.type !== 'block');
  if (value === undefined) return [''];
  const types = value.type === 'as_pattern' ? value.kids[0] : value;
  if (types === undefined) return [''];
  return types.type === 'tuple' ? types.kids.map((kid) => kid.text) : [types.text];
}

/** A condition's text. Unless `readable`, or when they do not read as a word, string literals are left out. */
function masked(node: PyNode, readable: boolean): string {
  let text = node.text;
  for (const literal of within(node)) {
    if (literal.type !== 'string') continue;
    const value = stringLiteral(literal);
    if (readable && value !== undefined && /^[A-Za-z][A-Za-z_:. -]{0,30}$/.test(value)) continue;
    text = text.split(literal.text).join('"…"');
  }
  return text;
}

/** Annotated and assigned names of a class body, as the parameters a dataclass or model takes. */
export function classFields(cls: PyClassTarget): readonly { readonly name: string; readonly annotation?: PyNode; readonly default?: PyNode; readonly line: number }[] {
  const out: { name: string; annotation?: PyNode; default?: PyNode; line: number }[] = [];
  for (const statement of cls.node.field('body')?.kids ?? []) {
    const assignment = statement.type === 'expression_statement' ? statement.kids[0] : undefined;
    const left = assignment?.type === 'assignment' ? assignment.field('left') : undefined;
    if (assignment === undefined || left?.type !== 'identifier') continue;
    const annotation = assignment.field('type');
    const value = assignment.field('right');
    out.push({ name: left.text, line: assignment.line, ...(annotation === undefined ? {} : { annotation }), ...(value === undefined ? {} : { default: value }) });
  }
  return out;
}
