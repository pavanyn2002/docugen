import { compareStrings } from '../../util/sort.js';
import type { Model } from './aspnet-model.js';
import type { CsAttribute, CsCall, CsExpr, CsFunction, CsStmt } from './aspnet-syntax.js';
import { evaluateString, named, positional, visitExpressions, visitStatementExpressions } from './aspnet-values.js';

/**
 * Authorization policies declared in code, so an endpoint's guard label can
 * say what a named policy requires.
 *
 *     services.AddAuthorization(o => o.AddPolicy("Admin", p => p.RequireRole("admin")));
 *     services.AddAuthorizationBuilder().AddPolicy("Admin", p => p.RequireRole("admin"));
 *
 * turn `[Authorize(Policy = "Admin")]` into
 * `Authorize(Policy = "Admin") [RequireRole admin]`. The label as written is
 * kept; the bracket is added only when the policy is declared once with
 * requirements that are all readable. The fallback policy
 * (`o.FallbackPolicy = …`, `SetFallbackPolicy(…)`) is read the same way: it
 * guards every endpoint of its project that declares no authorization of its
 * own.
 */

export interface Authorization {
  /** The label with the named policy's requirements appended when they are known. */
  describe(label: string, policy: string | undefined, file: string): string;
  /**
   * The fallback policy label for a file's project, when one is declared and
   * the project runs the authorization middleware (`authorizedProjects`).
   */
  fallbackFor(file: string, authorizedProjects: ReadonlySet<string>): string | undefined;
}

const AMBIGUOUS = '\0ambiguous';

export function readAuthorization(model: Model, functions: readonly CsFunction[]): Authorization {
  const policies = new Map<string, Map<string, string>>();
  const fallbacks = new Map<string, string>();
  const add = (into: Map<string, string>, key: string, value: string): void => {
    const existing = into.get(key);
    into.set(key, existing === undefined || existing === value ? value : AMBIGUOUS);
  };
  const addPolicy = (file: string, call: CsCall): void => {
    const name = evaluateString(positional(call.args, 0), model.constants);
    const requirements = describePolicy(positional(call.args, 1), model);
    if (name === undefined) return;
    const project = model.projectOf(file);
    const known = policies.get(project) ?? new Map<string, string>();
    add(known, name, requirements ?? AMBIGUOUS);
    policies.set(project, known);
  };
  const setFallback = (file: string, expression: CsExpr | undefined): void => {
    const requirements = describePolicy(expression, model);
    add(fallbacks, model.projectOf(file), requirements === undefined ? 'FallbackPolicy' : `FallbackPolicy [${requirements}]`);
  };

  for (const fn of functions) {
    if (fn.body === undefined) continue;
    const visit = (expression: CsExpr): void => {
      if (expression.k !== 'call') return;
      if ((expression.name === 'AddAuthorization' || expression.name === 'AddAuthorizationCore') && expression.args.length > 0) {
        const options = positional(expression.args, 0);
        if (options?.k === 'lambda') readOptionsLambda(fn.file, options, addPolicy, setFallback);
      }
      if (receiverChainHas(expression, 'AddAuthorizationBuilder')) {
        if (expression.name === 'AddPolicy') addPolicy(fn.file, expression);
        if (expression.name === 'SetFallbackPolicy') setFallback(fn.file, positional(expression.args, 0));
        if (expression.name === 'AddFallbackPolicy') {
          addPolicy(fn.file, expression);
          setFallback(fn.file, positional(expression.args, 1));
        }
      }
    };
    if (fn.body.kind === 'expr') visitExpressions(fn.body.expr, visit);
    else for (const statement of fn.body.statements) visitStatementExpressions(statement, visit);
  }

  return {
    describe(label, policy, file) {
      if (policy === undefined) return label;
      const own = policies.get(model.projectOf(file))?.get(policy);
      const elsewhere = [...policies.values()].map((known) => known.get(policy)).filter((value): value is string => value !== undefined);
      const distinct = [...new Set(elsewhere)].sort(compareStrings);
      const requirements = own ?? (distinct.length === 1 ? distinct[0] : undefined);
      return requirements === undefined || requirements === AMBIGUOUS ? label : `${label} [${requirements}]`;
    },
    fallbackFor(file, authorizedProjects) {
      const project = model.projectOf(file);
      const fallback = fallbacks.get(project);
      return fallback === undefined || fallback === AMBIGUOUS || !authorizedProjects.has(project) ? undefined : fallback;
    },
  };
}

function readOptionsLambda(
  file: string,
  lambda: Extract<CsExpr, { k: 'lambda' }>,
  addPolicy: (file: string, call: CsCall) => void,
  setFallback: (file: string, expression: CsExpr | undefined) => void,
): void {
  const options = lambda.params[0]?.name;
  if (options === undefined) return;
  const visit = (expression: CsExpr): void => {
    if (expression.k === 'call' && expression.name === 'AddPolicy' && isName(expression.receiver, options)) addPolicy(file, expression);
    if (expression.k === 'assign' && expression.target.k === 'name' && expression.target.path.join('.') === `${options}.FallbackPolicy`) {
      setFallback(file, expression.value);
    }
  };
  if (lambda.body.kind === 'expr') visitExpressions(lambda.body.expr, visit);
  else for (const statement of lambda.body.statements) visitStatementExpressions(statement, visit);
}

function flatten(statements: readonly CsStmt[]): CsStmt[] {
  return statements.flatMap((statement) => (statement.k === 'block' ? flatten(statement.body) : [statement]));
}

function isName(expression: CsExpr | undefined, name: string): boolean {
  return expression?.k === 'name' && expression.path.length === 1 && expression.path[0] === name;
}

function receiverChainHas(call: CsCall, name: string): boolean {
  for (let current = call.receiver; current !== undefined; ) {
    if (current.k === 'call') {
      if (current.name === name) return true;
      current = current.receiver;
    } else if (current.k === 'member') current = current.receiver;
    else return false;
  }
  return false;
}

/**
 * What a policy requires, as a short deterministic text: `RequireRole admin`,
 * `RequireAuthenticatedUser, RequireClaim scope api`. Undefined when the
 * policy is not written as a builder lambda or a `new AuthorizationPolicyBuilder()` chain.
 */
function describePolicy(expression: CsExpr | undefined, model: Model): string | undefined {
  if (expression === undefined) return undefined;
  let calls: CsCall[] = [];
  if (expression.k === 'lambda') {
    const builder = expression.params[0]?.name;
    if (builder === undefined) return undefined;
    const roots = expression.body.kind === 'expr' ? [expression.body.expr] : flatten(expression.body.statements).flatMap((statement) => (statement.k === 'expr' ? [statement.expr] : []));
    for (const root of roots) calls.push(...chainOn(root, (receiver) => isName(receiver, builder)));
  } else {
    calls = chainOn(expression, (receiver) => receiver?.k === 'new' && receiver.type.endsWith('AuthorizationPolicyBuilder')).filter((call) => call.name !== 'Build');
  }
  if (calls.length === 0) return undefined;
  return calls.map((call) => describeRequirement(call, model)).join(', ');
}

/** The calls of a fluent chain whose innermost receiver satisfies `isRoot`, innermost first. */
function chainOn(expression: CsExpr, isRoot: (receiver: CsExpr | undefined) => boolean): CsCall[] {
  const calls: CsCall[] = [];
  let current: CsExpr | undefined = expression;
  while (current?.k === 'call') {
    calls.unshift(current);
    if (isRoot(current.receiver)) return calls;
    current = current.receiver;
  }
  return [];
}

function describeRequirement(call: CsCall, model: Model): string {
  const values: string[] = [];
  for (const arg of call.args) {
    const items = arg.value.k === 'array' ? arg.value.items : [arg.value];
    for (const item of items) {
      const value = evaluateString(item, model.constants) ?? (item.k === 'new' ? item.type : dottedName(item));
      values.push(value ?? '...');
    }
  }
  return values.length === 0 ? call.name : `${call.name} ${values.join(' ')}`;
}

/** `ClaimTypes.Role` as written, for a framework constant docgen cannot evaluate. */
function dottedName(expression: CsExpr): string | undefined {
  if (expression.k === 'name') return expression.path.join('.');
  if (expression.k !== 'member') return undefined;
  const receiver = dottedName(expression.receiver);
  return receiver === undefined ? undefined : `${receiver}.${expression.name}`;
}

/** The policy an `[Authorize]` names: `[Authorize("Admin")]` or `[Authorize(Policy = "Admin")]`. */
export function policyOfAttribute(attribute: CsAttribute, model: Model): string | undefined {
  return evaluateString(named(attribute.args, 'Policy') ?? positional(attribute.args, 0), model.constants);
}

/** The policy `RequireAuthorization("Admin")` names; several policy names are not resolved. */
export function policyOfConvention(call: CsCall, model: Model): string | undefined {
  return call.args.length === 1 ? evaluateString(positional(call.args, 0), model.constants) : undefined;
}

/** A guard label is authorization metadata: an `[Authorize]`, a `RequireAuthorization`, or an `AllowAnonymous`. */
export function isAuthorizationLabel(label: string): boolean {
  return /^(?:Authorize|RequireAuthorization|AllowAnonymous)\b/.test(label);
}

/**
 * Apply `AllowAnonymous` the way ASP.NET does: wherever it appears in an
 * endpoint's metadata, authorization is skipped, so the guards it overrides
 * are dropped. Other conventions (filters, rate limits) still run.
 */
export function withAnonymousOverride(labels: readonly string[]): string[] {
  const distinct = [...new Set(labels)];
  if (!distinct.includes('AllowAnonymous')) return distinct;
  return distinct.filter((label) => label === 'AllowAnonymous' || !isAuthorizationLabel(label));
}
