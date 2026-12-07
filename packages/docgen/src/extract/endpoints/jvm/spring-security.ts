import type { Gap } from '../../../types/core.js';
import type { HttpMethod } from '../../../types/entries.js';
import type { Expr, JvmAnnotation, JvmFile, JvmMethod, JvmType, LambdaExpr, Stmt } from './model.js';
import type { JvmProgram, Scope } from './program.js';
import { annotationArg, exprText, lastName } from './program.js';
import type { CallExpr } from './walk.js';
import { chainOf, lambdaOf } from './walk.js';

/**
 * Spring Security access rules, read from the code that configures them.
 *
 * Covered: `SecurityFilterChain` / `SecurityWebFilterChain` beans and
 * `WebSecurityConfigurerAdapter.configure(HttpSecurity)`; the lambda DSL and
 * the chained DSL with `.and()`; `authorizeHttpRequests`, `authorizeRequests`
 * and WebFlux `authorizeExchange`; `requestMatchers` / `antMatchers` /
 * `mvcMatchers` / `pathMatchers` with an optional `HttpMethod`; `anyRequest()`;
 * `securityMatcher(...)` and `@Order` for multiple chains; the Kotlin DSL
 * (`http { authorizeHttpRequests { authorize("/x", hasRole("A")) } }`);
 * registry variables and loops over constant arrays.
 *
 * A rule whose matcher cannot be evaluated (a value from configuration, a
 * custom matcher bean) is kept as "unreadable" at its line: endpoints a later
 * rule decides get a caveat naming it, because Spring stops at the first match.
 */

export type ChainStyle = 'authorizeHttpRequests' | 'authorizeRequests' | 'authorizeExchange';

export interface Matcher {
  /** Absent: any method. */
  readonly method?: HttpMethod;
  /** Ant / PathPattern patterns; `regex` marks `regexMatchers`. */
  readonly patterns: readonly string[];
  readonly regex?: boolean;
  /** Matches no request docgen documents: `dispatcherTypeMatchers(FORWARD, ERROR)`. */
  readonly none?: boolean;
}

export interface Rule {
  /** `any` for `anyRequest()`; `unreadable` when the matcher could not be evaluated. */
  readonly matchers: readonly Matcher[] | 'any' | 'unreadable';
  /** As written: `permitAll`, `hasRole('ADMIN')`, `access(...)`. */
  readonly access: string;
  readonly style: ChainStyle;
  readonly file: string;
  readonly line: number;
  /** Why the rule cannot be evaluated. */
  readonly reason?: string;
}

export interface SecurityChain {
  readonly file: string;
  readonly line: number;
  readonly name: string;
  /** Spring order; lower runs first. Undefined: lowest precedence. */
  readonly order?: number;
  readonly orderUnresolved?: boolean;
  /** `securityMatcher(...)`; absent when the chain applies to every request. */
  readonly securityMatchers?: readonly Matcher[] | 'unreadable';
  readonly rules: readonly Rule[];
  /** `@Profile` / `@Conditional...` on the bean or its class: active only sometimes. */
  readonly condition?: string;
}

export interface SecurityConfig {
  readonly chains: readonly SecurityChain[];
  readonly gaps: readonly Gap[];
}

const HTTP_TYPES: ReadonlySet<string> = new Set(['HttpSecurity', 'ServerHttpSecurity']);
const CHAIN_TYPES: ReadonlySet<string> = new Set(['SecurityFilterChain', 'SecurityWebFilterChain']);
const AUTHORIZE: ReadonlyMap<string, ChainStyle> = new Map([
  ['authorizeHttpRequests', 'authorizeHttpRequests'],
  ['authorizeRequests', 'authorizeRequests'],
  ['authorizeExchange', 'authorizeExchange'],
]);
const MATCHER_CALLS: ReadonlySet<string> = new Set(['requestMatchers', 'antMatchers', 'mvcMatchers', 'pathMatchers', 'regexMatchers']);
const CHAIN_MATCHER_CALLS: ReadonlySet<string> = new Set(['securityMatcher', 'antMatcher', 'mvcMatcher', 'regexMatcher', 'requestMatcher']);
const SIMPLE_ACCESS: ReadonlySet<string> = new Set(['permitAll', 'denyAll', 'authenticated', 'anonymous', 'fullyAuthenticated', 'rememberMe']);
const ARG_ACCESS: ReadonlySet<string> = new Set(['hasRole', 'hasAnyRole', 'hasAuthority', 'hasAnyAuthority', 'hasIpAddress']);
const HTTP_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const CONDITIONS = /^(?:Profile|Conditional\w*)$/;

/** Spring Boot's `PathRequest.toStaticResources().atCommonLocations()`. */
const STATIC_LOCATIONS: readonly string[] = ['/css/**', '/js/**', '/images/**', '/webjars/**', '/favicon.*', '/*/icon-*'];

interface Env {
  readonly program: JvmProgram;
  readonly scope: Scope;
  readonly file: JvmFile;
  /** Variables bound to the `HttpSecurity`. */
  readonly http: Set<string>;
  /** Variables bound to an authorization registry. */
  readonly registries: Map<string, ChainStyle>;
  /** Loop variables bound to constant strings. */
  readonly strings: Map<string, readonly string[]>;
  readonly rules: Rule[];
  readonly securityMatchers: Matcher[];
  securityMatchersUnreadable: boolean;
  readonly gaps: Gap[];
  /** Helper methods read because a chain passed them its HttpSecurity (shared by all chains). */
  readonly inlined: Set<string>;
  /** Methods being read on this path, to stop recursion. */
  readonly expanding: ReadonlySet<string>;
  /** Inside a branch or a loop docgen could not unroll. */
  readonly uncertain?: string;
}

export function readSecurityConfig(program: JvmProgram): SecurityConfig {
  const chains: SecurityChain[] = [];
  const gaps: Gap[] = [];
  const helpers: { file: JvmFile; type: JvmType; method: JvmMethod }[] = [];
  const inlined = new Set<string>();
  for (const file of program.files) {
    for (const type of file.types) {
      const isAdapter = type.supertypes.includes('WebSecurityConfigurerAdapter');
      for (const method of type.methods) {
        const httpParam = method.params.find((param) => HTTP_TYPES.has((param.type ?? '').split('.').pop() ?? ''));
        if (httpParam === undefined || method.body === undefined) continue;
        const returnsChain = CHAIN_TYPES.has((method.returnType ?? '').split('.').pop() ?? '');
        const adapterConfigure = isAdapter && method.name === 'configure';
        if (!returnsChain && !adapterConfigure) {
          helpers.push({ file, type, method });
          continue;
        }
        chains.push(readChain(program, file, type, method, httpParam.name, adapterConfigure, gaps, inlined));
      }
    }
  }
  // A helper a chain passes its HttpSecurity to was read as part of that chain.
  for (const { file, type, method } of helpers) {
    if (inlined.has(methodKey(file, type, method))) continue;
    gaps.push(notRead(file, method.line, `'${type.name}.${method.name}' takes an HttpSecurity but is neither a SecurityFilterChain bean nor WebSecurityConfigurerAdapter.configure, nor called with a chain's HttpSecurity, so the rules it adds are not read.`));
  }
  return { chains, gaps };
}

function methodKey(file: JvmFile, type: JvmType, method: JvmMethod): string {
  return `${file.file}#${type.nestedName}.${method.name}#${method.line}`;
}

function readChain(program: JvmProgram, file: JvmFile, type: JvmType, method: JvmMethod, httpName: string, adapter: boolean, gaps: Gap[], inlined: Set<string>): SecurityChain {
  const scope: Scope = { file, type };
  const env: Env = {
    program,
    scope,
    file,
    http: new Set([httpName]),
    registries: new Map(),
    strings: new Map(),
    rules: [],
    securityMatchers: [],
    securityMatchersUnreadable: false,
    gaps,
    inlined,
    expanding: new Set([methodKey(file, type, method)]),
  };
  readStatements(env, method.body ?? []);

  const orderAnnotation = method.annotations.find((annotation) => annotation.name === 'Order') ?? type.annotations.find((annotation) => annotation.name === 'Order');
  let order: number | undefined;
  let orderUnresolved = false;
  if (orderAnnotation !== undefined) {
    order = program.evalNumber(annotationArg(orderAnnotation, 'value'), scope);
    if (order === undefined) {
      orderUnresolved = true;
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-security-order-unresolved',
        message: `The @Order of the security chain '${type.name}.${method.name}' could not be evaluated, so its position among other chains is unknown and the chains are applied in declaration order.`,
        source: { file: file.file, line: orderAnnotation.line },
      });
    }
  } else if (adapter) {
    order = 100; // WebSecurityConfigurerAdapter is annotated @Order(100).
  }
  const condition = [...method.annotations, ...type.annotations].filter((annotation) => CONDITIONS.test(annotation.name)).map(describeCondition);
  return {
    file: file.file,
    line: method.line,
    name: `${type.name}.${method.name}`,
    ...(order === undefined ? {} : { order }),
    ...(orderUnresolved ? { orderUnresolved } : {}),
    ...(env.securityMatchersUnreadable ? { securityMatchers: 'unreadable' as const } : env.securityMatchers.length > 0 ? { securityMatchers: env.securityMatchers } : {}),
    rules: env.rules,
    ...(condition.length === 0 ? {} : { condition: condition.join(' ') }),
  };
}

function describeCondition(annotation: JvmAnnotation): string {
  return annotation.args.length === 0 ? `@${annotation.name}` : `@${annotation.name}(${annotation.args.map((arg) => (arg.name === undefined ? exprText(arg.value) : `${arg.name} = ${exprText(arg.value)}`)).join(', ')})`;
}

function readStatements(env: Env, body: readonly Stmt[]): void {
  for (const statement of body) {
    switch (statement.kind) {
      case 'expr':
        readExpr(env, statement.expr);
        break;
      case 'return':
        if (statement.value !== undefined) readExpr(env, statement.value);
        break;
      case 'let': {
        if (statement.value === undefined) break;
        const result = readExpr(env, statement.value);
        if (result.kind === 'http') env.http.add(statement.name);
        else if (result.kind === 'registry') env.registries.set(statement.name, result.style);
        break;
      }
      case 'if':
        readStatements({ ...env, uncertain: `inside 'if (${statement.condition})'` }, statement.then);
        readStatements({ ...env, uncertain: `inside the else branch of 'if (${statement.condition})'` }, statement.otherwise);
        break;
      case 'loop': {
        const values = statement.variable === undefined ? undefined : env.program.evalStrings(statement.iterable, env.scope);
        if (statement.variable !== undefined && values !== undefined) {
          const strings = new Map(env.strings);
          strings.set(statement.variable, values);
          readStatements({ ...env, strings }, statement.body);
        } else {
          readStatements({ ...env, uncertain: `inside a loop over '${statement.iterable === undefined ? '...' : exprText(statement.iterable)}'` }, statement.body);
        }
        break;
      }
      default:
        break;
    }
  }
}

type Result = { readonly kind: 'http' } | { readonly kind: 'registry'; readonly style: ChainStyle } | { readonly kind: 'other' };

/** Read one expression statement; report what its value is. */
function readExpr(env: Env, expr: Expr): Result {
  if (expr.kind !== 'call') {
    if (expr.kind === 'name' && expr.path.length === 1 && env.http.has(expr.path[0] as string)) return { kind: 'http' };
    return { kind: 'other' };
  }
  const chain = chainOf(expr);
  const first = chain.calls[0] as CallExpr;
  // Kotlin DSL: `http { ... }` invokes the HttpSecurity.
  if (chain.root === undefined && env.http.has(first.name) && first.lambda !== undefined) {
    readKotlinDsl(env, first.lambda);
    return walkCalls(env, { kind: 'http' }, chain.calls.slice(1));
  }
  if (chain.calls.length === 1 && readHelper(env, first, chain.root)) return { kind: 'other' };
  if (chain.root === undefined) return { kind: 'other' };
  const rootName = chain.root.kind === 'name' && chain.root.path.length === 1 ? (chain.root.path[0] as string) : undefined;
  if (rootName !== undefined && env.http.has(rootName)) return walkCalls(env, { kind: 'http' }, chain.calls);
  const style = rootName === undefined ? undefined : env.registries.get(rootName);
  if (style !== undefined) return walkCalls(env, { kind: 'registry', style }, chain.calls);
  return { kind: 'other' };
}

/**
 * `ConfigUtils.apply(http, ...)` / `this.rules(http)`: a method of the
 * repository that the chain hands its HttpSecurity to is read as part of the
 * chain, its parameter bound to the HttpSecurity. True when it was read.
 */
function readHelper(env: Env, call: CallExpr, root: Expr | undefined): boolean {
  const httpIndex = call.args.findIndex((arg) => arg.value.kind === 'name' && arg.value.path.length === 1 && env.http.has(arg.value.path[0] as string));
  if (httpIndex === -1) return false;
  const rootName = root === undefined ? undefined : lastName(root);
  const owner = root === undefined || rootName === 'this'
    ? env.scope.type === undefined ? undefined : { file: env.scope.file, type: env.scope.type }
    : root.kind === 'name' && rootName !== undefined ? env.program.resolveType(rootName, env.scope) : undefined;
  if (owner === undefined) return false;
  const candidates = owner.type.methods.filter((method) => method.name === call.name && method.params.length === call.args.length && method.body !== undefined);
  if (candidates.length !== 1) return false;
  const method = candidates[0] as JvmMethod;
  const param = method.params[httpIndex];
  if (param === undefined || !HTTP_TYPES.has((param.type ?? '').split('.').pop() ?? '')) return false;
  const key = methodKey(owner.file, owner.type, method);
  if (env.expanding.has(key)) return false;
  env.inlined.add(key);
  const inner: Env = {
    ...env,
    scope: { file: owner.file, type: owner.type },
    file: owner.file,
    http: new Set([param.name]),
    registries: new Map(),
    strings: new Map(),
    expanding: new Set([...env.expanding, key]),
  };
  readStatements(inner, method.body ?? []);
  if (inner.securityMatchersUnreadable) env.securityMatchersUnreadable = true;
  return true;
}

interface Pending {
  matchers?: readonly Matcher[] | 'any' | 'unreadable' | undefined;
  reason?: string | undefined;
  negate?: boolean;
}

function walkCalls(env: Env, start: Result, calls: readonly CallExpr[]): Result {
  let state: Result | { kind: 'matcherConfig' } = start;
  const pending: Pending = {};
  for (const call of calls) {
    if (state.kind === 'http') {
      const style = AUTHORIZE.get(call.name);
      if (style !== undefined) {
        const lambda = lambdaOf(call);
        if (lambda !== undefined) readRegistryLambda(env, lambda, style);
        else if (call.args.length === 0) state = { kind: 'registry', style };
        else env.gaps.push(notRead(env.file, call.line, `${call.name}(${exprText(call.args[0]?.value as Expr)}) is configured with a customizer docgen cannot follow, so its rules are not read.`));
        continue;
      }
      if (CHAIN_MATCHER_CALLS.has(call.name)) {
        addChainMatchers(env, call);
        continue;
      }
      if ((call.name === 'securityMatchers' || call.name === 'requestMatchers') && lambdaOf(call) !== undefined) {
        const lambda = lambdaOf(call) as LambdaExpr;
        readChainMatcherLambda(env, lambda);
        continue;
      }
      if (call.name === 'requestMatchers' && call.args.length === 0) {
        state = { kind: 'matcherConfig' };
        continue;
      }
      if (call.name === 'apply' || call.name === 'with') {
        env.gaps.push(notRead(env.file, call.line, `${call.name}(${call.args.map((arg) => exprText(arg.value)).join(', ')}) applies a custom configurer, which may add access rules docgen does not read.`));
      }
      continue;
    }
    if (state.kind === 'matcherConfig') {
      if (MATCHER_CALLS.has(call.name)) {
        const matchers = readMatcherArgs(env, call);
        if (matchers === undefined) env.securityMatchersUnreadable = true;
        else env.securityMatchers.push(...matchers);
      } else if (call.name === 'and') state = { kind: 'http' };
      continue;
    }
    if (state.kind === 'registry') {
      if (!readRegistryCall(env, state.style, call, pending)) {
        if (call.name === 'and') state = { kind: 'http' };
      }
    }
  }
  return state.kind === 'matcherConfig' ? { kind: 'http' } : state;
}

/** One call on an authorization registry. Returns false when it is not a matcher or an access call. */
function readRegistryCall(env: Env, style: ChainStyle, call: CallExpr, pending: Pending): boolean {
  if (MATCHER_CALLS.has(call.name)) {
    const matchers = readMatcherArgs(env, call);
    pending.matchers = matchers ?? 'unreadable';
    if (matchers === undefined) pending.reason = `${call.name}(${call.args.map((arg) => exprText(arg.value)).join(', ')})`;
    pending.negate = false;
    return true;
  }
  if (call.name === 'anyRequest' || call.name === 'anyExchange') {
    pending.matchers = 'any';
    pending.negate = false;
    return true;
  }
  if (call.name === 'dispatcherTypeMatchers') {
    pending.matchers = [{ patterns: [], none: true }];
    return true;
  }
  if (call.name === 'not') {
    pending.negate = true;
    return true;
  }
  const access = describeAccess(env, call);
  if (access === undefined) return false;
  if (pending.matchers === undefined) return true;
  addRule(env, style, pending.matchers, `${pending.negate === true ? 'not ' : ''}${access}`, call.line, pending.reason);
  pending.matchers = undefined;
  pending.reason = undefined;
  pending.negate = false;
  return true;
}

function addRule(env: Env, style: ChainStyle, matchers: Rule['matchers'], access: string, line: number, reason?: string): void {
  const uncertain = env.uncertain !== undefined && matchers !== 'unreadable';
  const rule: Rule = {
    matchers: uncertain ? 'unreadable' : matchers,
    access,
    style,
    file: env.file.file,
    line,
    ...(uncertain ? { reason: `a rule ${env.uncertain}` } : reason === undefined ? {} : { reason }),
  };
  env.rules.push(rule);
  if (rule.matchers === 'unreadable') {
    env.gaps.push({
      extractor: 'endpoints',
      kind: 'spring-security-rule-unresolved',
      message:
        `A Spring Security rule (${access}) is applied ${rule.reason?.startsWith('a rule') === true ? rule.reason.replace(/^a rule /, '') : `to ${rule.reason ?? 'a matcher'}`}, ` +
        'which docgen cannot evaluate. Endpoints decided by a later rule are labelled with a caveat naming this line, ' +
        'because Spring applies the first rule that matches.',
      source: { file: env.file.file, line },
    });
  }
}

function describeAccess(env: Env, call: CallExpr): string | undefined {
  if (SIMPLE_ACCESS.has(call.name) && call.args.length === 0) return call.name;
  if (ARG_ACCESS.has(call.name)) {
    const values = call.args.map((arg) => env.program.evalString(arg.value, env.scope) ?? exprText(arg.value));
    return `${call.name}(${values.map((value) => `'${value}'`).join(', ')})`;
  }
  if (call.name === 'access' && call.args.length === 1) {
    const arg = call.args[0]?.value as Expr;
    const literal = env.program.evalString(arg, env.scope);
    if (literal !== undefined) return literal;
    if (arg.kind === 'new' && arg.args.length === 1) {
      const inner = env.program.evalString(arg.args[0]?.value, env.scope);
      if (inner !== undefined) return inner;
    }
    return `access(${exprText(arg)})`;
  }
  return undefined;
}

/** `authorizeHttpRequests(auth -> auth.requestMatchers(...).permitAll() ...)` */
function readRegistryLambda(env: Env, lambda: LambdaExpr, style: ChainStyle): void {
  const name = lambda.params[0] ?? 'it';
  const registries = new Map(env.registries);
  registries.set(name, style);
  readStatements({ ...env, registries }, lambda.body);
}

function readChainMatcherLambda(env: Env, lambda: LambdaExpr): void {
  const name = lambda.params[0] ?? 'it';
  for (const statement of lambda.body) {
    if (statement.kind !== 'expr' && statement.kind !== 'return') continue;
    const expr = statement.kind === 'expr' ? statement.expr : statement.value;
    if (expr?.kind !== 'call') continue;
    const chain = chainOf(expr);
    if (chain.root === undefined || lastName(chain.root) !== name) {
      env.securityMatchersUnreadable = true;
      continue;
    }
    for (const call of chain.calls) {
      if (!MATCHER_CALLS.has(call.name)) continue;
      const matchers = readMatcherArgs(env, call);
      if (matchers === undefined) env.securityMatchersUnreadable = true;
      else env.securityMatchers.push(...matchers);
    }
  }
}

function addChainMatchers(env: Env, call: CallExpr): void {
  const matchers = readMatcherArgs(env, call);
  if (matchers === undefined) {
    env.securityMatchersUnreadable = true;
    env.gaps.push({
      extractor: 'endpoints',
      kind: 'spring-security-rule-unresolved',
      message: `The security chain is limited by ${call.name}(${call.args.map((arg) => exprText(arg.value)).join(', ')}), which docgen cannot evaluate, so which endpoints it covers is unknown.`,
      source: { file: env.file.file, line: call.line },
    });
    return;
  }
  env.securityMatchers.push(...matchers);
}

/**
 * Matcher arguments: `"/a", "/b"`, `HttpMethod.GET, "/a"`, `HttpMethod.OPTIONS`
 * alone (every path), a constant array, `new AntPathRequestMatcher("/a")`,
 * `antMatcher("/a")`, `pathMatchers(...)`, `PathRequest.toStaticResources()...`.
 */
function readMatcherArgs(env: Env, call: CallExpr): Matcher[] | undefined {
  const regex = call.name.startsWith('regex');
  let method: HttpMethod | undefined;
  const patterns: string[] = [];
  const nested: Matcher[] = [];
  for (const [index, arg] of call.args.entries()) {
    const value = arg.value;
    if (index === 0 && value.kind === 'name' && value.path.length <= 2 && HTTP_METHODS.has(value.path[value.path.length - 1] as string) && (value.path.length === 1 || value.path[0] === 'HttpMethod')) {
      method = value.path[value.path.length - 1] as HttpMethod;
      continue;
    }
    if (value.kind === 'name' && value.path.length === 1 && env.strings.has(value.path[0] as string)) {
      patterns.push(...(env.strings.get(value.path[0] as string) as readonly string[]));
      continue;
    }
    const strings = env.program.evalStrings(value, env.scope);
    if (strings !== undefined) {
      patterns.push(...strings);
      continue;
    }
    const matcher = matcherObject(env, value);
    if (matcher === undefined) return undefined;
    nested.push(...matcher);
  }
  if (patterns.length === 0 && nested.length === 0) {
    // `requestMatchers(HttpMethod.OPTIONS)` matches that method on every path.
    if (method === undefined) return undefined;
    patterns.push('/**');
  }
  const own: Matcher[] = patterns.length === 0 ? [] : [{ ...(method === undefined ? {} : { method }), patterns, ...(regex ? { regex } : {}) }];
  return [...own, ...nested];
}

function matcherObject(env: Env, value: Expr): Matcher[] | undefined {
  if (value.kind === 'call' || value.kind === 'new') {
    const name = value.kind === 'call' ? value.name : value.type;
    const args = value.args;
    if (name === 'atCommonLocations' && value.kind === 'call' && value.target !== undefined && value.target.kind === 'call' && value.target.name === 'toStaticResources') {
      return [{ patterns: STATIC_LOCATIONS }];
    }
    if (['AntPathRequestMatcher', 'antMatcher', 'MvcRequestMatcher', 'pathMatchers', 'PathPatternParserServerWebExchangeMatcher', 'mvcMatcher', 'pattern', 'RegexRequestMatcher', 'regexMatcher'].includes(name)) {
      let method: HttpMethod | undefined;
      const patterns: string[] = [];
      for (const arg of args) {
        const methodName = arg.value.kind === 'name' ? arg.value.path[arg.value.path.length - 1] : undefined;
        if (methodName !== undefined && HTTP_METHODS.has(methodName)) {
          method = methodName as HttpMethod;
          continue;
        }
        const strings = env.program.evalStrings(arg.value, env.scope);
        if (strings === undefined) return undefined;
        patterns.push(...strings);
      }
      if (patterns.length === 0) return undefined;
      return [{ ...(method === undefined ? {} : { method }), patterns, ...(name.toLowerCase().includes('regex') ? { regex: true } : {}) }];
    }
  }
  return undefined;
}

/** Kotlin DSL: `http { securityMatcher(...); authorizeHttpRequests { authorize(...) } }`. */
function readKotlinDsl(env: Env, lambda: LambdaExpr): void {
  for (const statement of lambda.body) {
    if (statement.kind !== 'expr' || statement.expr.kind !== 'call') continue;
    const call = statement.expr;
    const style = AUTHORIZE.get(call.name);
    if (style !== undefined && call.lambda !== undefined) {
      for (const inner of call.lambda.body) {
        if (inner.kind !== 'expr' || inner.expr.kind !== 'call' || inner.expr.name !== 'authorize') continue;
        readKotlinAuthorize(env, style, inner.expr);
      }
    } else if (call.name === 'securityMatcher') {
      addChainMatchers(env, call);
    }
  }
}

function readKotlinAuthorize(env: Env, style: ChainStyle, call: CallExpr): void {
  const args = call.args.map((arg) => arg.value);
  const accessExpr = args[args.length - 1];
  if (accessExpr === undefined) return;
  const access = kotlinAccess(env, accessExpr);
  const matcherArgs = args.slice(0, -1);
  if (matcherArgs.length === 1 && matcherArgs[0]?.kind === 'name' && ['anyRequest', 'anyExchange'].includes(matcherArgs[0].path[0] as string)) {
    addRule(env, style, 'any', access, call.line);
    return;
  }
  const strings = matcherArgs.map((arg) => env.program.evalString(arg, env.scope));
  // `authorize(pattern, servletPath, access)` scopes the pattern to a servlet.
  if (matcherArgs.length === 2 && strings.every((value) => value !== undefined)) {
    addRule(env, style, 'unreadable', access, call.line, `the pattern '${strings[0] as string}' under the servlet path '${strings[1] as string}'`);
    return;
  }
  const matchers = readMatcherArgs(env, { ...call, args: matcherArgs.map((value) => ({ value })) });
  addRule(env, style, matchers ?? 'unreadable', access, call.line, matchers === undefined ? matcherArgs.map(exprText).join(', ') : undefined);
}

function kotlinAccess(env: Env, expr: Expr): string {
  if (expr.kind === 'name' && expr.path.length === 1 && SIMPLE_ACCESS.has(expr.path[0] as string)) return expr.path[0] as string;
  if (expr.kind === 'call') {
    const described = describeAccess(env, expr);
    if (described !== undefined) return described;
  }
  return env.program.evalString(expr, env.scope) ?? exprText(expr);
}

function notRead(file: JvmFile, line: number, detail: string): Gap {
  return {
    extractor: 'endpoints',
    kind: 'spring-security-config-not-read',
    message: `${detail} Guards shown for endpoints may be incomplete.`,
    source: { file: file.file, line },
  };
}
