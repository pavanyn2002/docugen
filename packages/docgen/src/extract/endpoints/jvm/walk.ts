import type { Expr, JvmFile, JvmMethod, JvmType, LambdaExpr, Stmt } from './model.js';

/** Traversal helpers over the plain expression model. */

export type CallExpr = Extract<Expr, { kind: 'call' }>;

/**
 * A call chain, innermost first: `http.a().b(x)` → root `http`, calls [a, b].
 * `route().GET(...)` has no root; its first call is `route`.
 */
export interface Chain {
  readonly root?: Expr;
  readonly calls: readonly CallExpr[];
}

export function chainOf(expr: Expr): Chain {
  const calls: CallExpr[] = [];
  let current: Expr | undefined = expr;
  while (current !== undefined && current.kind === 'call') {
    calls.unshift(current);
    current = current.target;
  }
  return { ...(current === undefined ? {} : { root: current }), calls };
}

/** Every expression directly inside a statement list, depth-first, branches and loops included. */
export function statementExprs(body: readonly Stmt[]): Expr[] {
  const out: Expr[] = [];
  for (const statement of body) {
    switch (statement.kind) {
      case 'expr':
        out.push(statement.expr);
        break;
      case 'let':
      case 'return':
        if (statement.value !== undefined) out.push(statement.value);
        break;
      case 'if':
        out.push(...statementExprs(statement.then), ...statementExprs(statement.otherwise));
        break;
      case 'loop':
        if (statement.iterable !== undefined) out.push(statement.iterable);
        out.push(...statementExprs(statement.body));
        break;
      default:
        break;
    }
  }
  return out;
}

/** Immediate sub-expressions of an expression (lambda bodies included). */
export function subExprs(expr: Expr): Expr[] {
  switch (expr.kind) {
    case 'call':
      return [
        ...(expr.target === undefined ? [] : [expr.target]),
        ...expr.args.map((arg) => arg.value),
        ...(expr.lambda === undefined ? [] : [expr.lambda]),
      ];
    case 'binary':
      return [expr.left, expr.right];
    case 'array':
      return [...expr.items];
    case 'lambda':
      return statementExprs(expr.body);
    case 'field':
      return [expr.target];
    case 'ref':
      return expr.target === undefined ? [] : [expr.target];
    case 'new':
      return expr.args.map((arg) => arg.value);
    case 'string':
      return expr.parts.flatMap((part) => ('expr' in part ? [part.expr] : []));
    default:
      return [];
  }
}

/**
 * Visit expressions top-down. Return true from `visit` to stop descending
 * into that expression (it was handled as a whole).
 */
export function visitExprs(roots: readonly Expr[], visit: (expr: Expr) => boolean): void {
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const expr = stack.pop() as Expr;
    if (visit(expr)) continue;
    const inner = subExprs(expr);
    for (let index = inner.length - 1; index >= 0; index -= 1) stack.push(inner[index] as Expr);
  }
}

/** A code site that holds statements: a method body or a Kotlin top-level property initializer. */
export interface CodeSite {
  readonly file: JvmFile;
  readonly type?: JvmType;
  readonly method?: JvmMethod;
  /** Stable key, `file#Type.method#line`. */
  readonly key: string;
  readonly body: readonly Stmt[];
}

export function codeSites(files: readonly JvmFile[]): CodeSite[] {
  const sites: CodeSite[] = [];
  for (const file of files) {
    for (const type of file.types) {
      for (const method of type.methods) {
        if (method.body !== undefined) sites.push({ file, type, method, key: `${file.file}#${type.nestedName}.${method.name}#${method.line}`, body: method.body });
      }
      for (const declared of type.fields) {
        if (declared.value?.kind === 'call') {
          sites.push({ file, type, key: `${file.file}#${type.nestedName}.${declared.name}#${declared.line}`, body: [{ kind: 'expr', expr: declared.value as Expr }] });
        }
      }
    }
    for (const method of file.functions) {
      if (method.body !== undefined) sites.push({ file, method, key: `${file.file}#${method.name}#${method.line}`, body: method.body });
    }
    for (const property of file.properties) {
      if (property.value?.kind === 'call') {
        sites.push({ file, key: `${file.file}#${property.name}#${property.line}`, body: [{ kind: 'expr', expr: property.value as Expr }] });
      }
    }
  }
  return sites;
}

/** The lambda passed to a call: Kotlin trailing lambda, or the last lambda argument (Java). */
export function lambdaOf(call: CallExpr): LambdaExpr | undefined {
  if (call.lambda !== undefined) return call.lambda;
  for (let index = call.args.length - 1; index >= 0; index -= 1) {
    const value = call.args[index]?.value;
    if (value?.kind === 'lambda') return value;
  }
  return undefined;
}
