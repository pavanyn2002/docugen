import type { CsArg, CsAttribute, CsExpr, CsFile, CsStmt } from './aspnet-syntax.js';

/**
 * String constants and the compile-time string expressions route templates
 * are written in, evaluated on the syntax-tree model.
 *
 * `[Route(Routes.Orders)]` is as common as the literal form. Following a
 * `const string` (or a `static readonly string` with a constant initialiser)
 * is safe; anything else — a property, a method call, configuration — stays
 * unresolved for the caller to report. A wrong URL is worse than a gap.
 */

const AMBIGUOUS = Symbol('ambiguous constant');

/** Constant values by `NAME` and by `Type.NAME`. A key seen with two different values is ambiguous. */
export type Constants = ReadonlyMap<string, string | typeof AMBIGUOUS>;

/** Constants declared across the given files, resolved through one another (`Base + "/orders"`). */
export function readConstants(files: readonly CsFile[]): Constants {
  const pending = files.flatMap((file) => file.constants);
  const found = new Map<string, string | typeof AMBIGUOUS>();
  const done = new Set<(typeof pending)[number]>();
  // Constants are built from one another in any order: resolve until a pass adds nothing.
  for (let pass = 0; pass < 6; pass += 1) {
    let progressed = false;
    for (const item of pending) {
      if (done.has(item)) continue;
      const value = evaluateString(item.value, found, item.owner);
      if (value === undefined) continue;
      done.add(item);
      if (item.owner !== undefined) record(found, `${item.owner}.${item.name}`, value);
      record(found, item.name, value);
      progressed = true;
    }
    if (!progressed) break;
  }
  return found;
}

function record(into: Map<string, string | typeof AMBIGUOUS>, key: string, value: string): void {
  const existing = into.get(key);
  into.set(key, existing === undefined || existing === value ? value : AMBIGUOUS);
}

/**
 * The value of a compile-time string expression, or undefined when any part
 * of it cannot be established: a literal, a constant, `nameof(X)`, `a + b`, or
 * an interpolated string whose holes are all constants.
 */
export function evaluateString(expression: CsExpr | undefined, constants: Constants, ownerType?: string): string | undefined {
  if (expression === undefined) return undefined;
  switch (expression.k) {
    case 'str':
      return expression.value;
    case 'nameof':
      return expression.name;
    case 'name':
      return lookup(expression.path, constants, ownerType);
    case 'binary': {
      if (expression.op !== '+') return undefined;
      const left = evaluateString(expression.left, constants, ownerType);
      const right = left === undefined ? undefined : evaluateString(expression.right, constants, ownerType);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    case 'interp': {
      let result = '';
      for (const part of expression.parts) {
        const value = typeof part === 'string' ? part : evaluateString(part, constants, ownerType);
        if (value === undefined) return undefined;
        result += value;
      }
      return result;
    }
    default:
      return undefined;
  }
}

/** `Routes.V1.Orders` is looked up as `V1.Orders`; a bare name prefers its own class's constant. */
function lookup(path: readonly string[], constants: Constants, ownerType: string | undefined): string | undefined {
  const name = path[path.length - 1] as string;
  const candidates =
    path.length >= 2
      ? [`${path[path.length - 2] as string}.${name}`]
      : ownerType === undefined
        ? [name]
        : [`${ownerType}.${name}`, name];
  for (const key of candidates) {
    const value = constants.get(key);
    if (typeof value === 'string') return value;
    if (value === AMBIGUOUS) return undefined;
  }
  return undefined;
}

/** The first positional argument of an attribute or call. */
export function positional(args: readonly CsArg[], index = 0): CsExpr | undefined {
  return args.filter((arg) => arg.name === undefined)[index]?.value;
}

/** A named argument (`Name = "x"` in an attribute, `name: "x"` in a call). */
export function named(args: readonly CsArg[], name: string): CsExpr | undefined {
  return args.find((arg) => arg.name === name)?.value;
}

/** How an attribute is printed as a middleware label: `Authorize`, `Authorize(Roles = "Admin")`. */
export function attributeLabel(attribute: CsAttribute): string {
  return attribute.argsText === '' ? attribute.name : `${attribute.name}(${attribute.argsText})`;
}

/** `true` literal. */
export function isTrue(expression: CsExpr | undefined): boolean {
  return expression?.k === 'bool' && expression.value;
}

/** Visit every expression under `root`, lambdas and their statement bodies included. */
export function visitExpressions(root: CsExpr, visit: (expression: CsExpr) => void): void {
  visit(root);
  switch (root.k) {
    case 'interp':
      for (const part of root.parts) if (typeof part !== 'string') visitExpressions(part, visit);
      return;
    case 'binary':
      visitExpressions(root.left, visit);
      visitExpressions(root.right, visit);
      return;
    case 'call':
      if (root.receiver !== undefined) visitExpressions(root.receiver, visit);
      for (const arg of root.args) visitExpressions(arg.value, visit);
      return;
    case 'member':
      visitExpressions(root.receiver, visit);
      return;
    case 'lambda':
      if (root.body.kind === 'expr') visitExpressions(root.body.expr, visit);
      else for (const statement of root.body.statements) visitStatementExpressions(statement, visit);
      return;
    case 'new':
      for (const arg of root.args) visitExpressions(arg.value, visit);
      for (const item of root.items) visitExpressions(item, visit);
      return;
    case 'anon':
      for (const prop of root.props) visitExpressions(prop.value, visit);
      return;
    case 'array':
      for (const item of root.items) visitExpressions(item, visit);
      return;
    case 'cast':
      visitExpressions(root.value, visit);
      return;
    case 'assign':
      visitExpressions(root.target, visit);
      visitExpressions(root.value, visit);
      return;
    case 'other':
      for (const item of root.inner) visitExpressions(item, visit);
      return;
    default:
      return;
  }
}

export function visitStatementExpressions(statement: CsStmt, visit: (expression: CsExpr) => void): void {
  switch (statement.k) {
    case 'expr':
      visitExpressions(statement.expr, visit);
      return;
    case 'local':
    case 'return':
      if (statement.value !== undefined) visitExpressions(statement.value, visit);
      return;
    case 'if':
      for (const branch of statement.branches) for (const inner of branch) visitStatementExpressions(inner, visit);
      return;
    case 'loop':
    case 'block':
      for (const inner of statement.body) visitStatementExpressions(inner, visit);
      return;
  }
}
