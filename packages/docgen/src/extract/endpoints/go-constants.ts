import { withTreeSync } from '../../parse/tree-sitter.js';
import { dottedName, expression, goFileModel } from './go-syntax.js';
import type { GoExpr, GoFileModel } from './go-syntax.js';
import { GoDirResolver, goDirOf, importAliases } from './go-packages.js';

/**
 * Package-level string constants, so a route path written with a name resolves.
 *
 * Go servers rarely spell their API prefix at the call site. PhotoPrism builds
 * its whole REST API under `router.Group(conf.BaseUri(config.ApiUri))`, with
 * `const ApiUri = "/api/v1"` in a package that imports no router at all — so
 * the table is read from every Go file, not only the ones that register routes.
 *
 * Only `const` declarations are read as strings: a `var` can be reassigned at
 * run time. The one exception is a package-level `var X = []string{...}`, the
 * usual way to name the method list handed to Gin's `Match`, which is read only
 * where a method list is expected.
 *
 * Expressions are syntax trees (see go-syntax.ts), so a `+` inside a string, a
 * comment between operands or a parenthesised sub-expression cannot mislead.
 */

export interface GoConstantFile {
  readonly file: string;
  /** Directory of the file, '' for the repo root. A Go package is a directory. */
  readonly dir: string;
  readonly imports: ReadonlyMap<string, string>;
  /** Top-level `const Name = <expression>`. */
  readonly constants: ReadonlyMap<string, GoExpr>;
  /** Top-level `var Name = []string{a, b}`, each element. */
  readonly stringSlices: ReadonlyMap<string, readonly GoExpr[]>;
}

/** What a scope needs to resolve a name: its package directory and its imports. */
export interface GoConstantScope {
  readonly dir: string;
  readonly imports: ReadonlyMap<string, string>;
}

export interface GoStringValue {
  readonly value: string;
  /**
   * Calls docgen read as returning their only argument unchanged, such as
   * `conf.BaseUri`. Empty when the value is made only of literals and constants.
   */
  readonly helpers: readonly string[];
}

export interface GoEvaluateOptions {
  readonly helpers: boolean;
  /** A function-local string docgen proved, e.g. `prefix := "/api"` never reassigned. */
  readonly local?: (name: string) => string | undefined;
}

/** `http.MethodGet` and friends, which live in the standard library and are never scanned. */
const NET_HTTP_METHODS: ReadonlyMap<string, string> = new Map([
  ['MethodGet', 'GET'],
  ['MethodHead', 'HEAD'],
  ['MethodPost', 'POST'],
  ['MethodPut', 'PUT'],
  ['MethodPatch', 'PATCH'],
  ['MethodDelete', 'DELETE'],
  ['MethodConnect', 'CONNECT'],
  ['MethodOptions', 'OPTIONS'],
  ['MethodTrace', 'TRACE'],
]);

/** Conversions return their argument; they are not a helper worth a gap. */
const CONVERSIONS: ReadonlySet<string> = new Set(['string']);
const MAX_DEPTH = 16;

/** The constants and string-slice variables of an already-built file model. */
export function goConstantsOf(model: GoFileModel, imports: ReadonlyMap<string, string> = importAliases(model.imports)): GoConstantFile {
  const stringSlices = new Map<string, readonly GoExpr[]>();
  for (const item of model.packageVars) {
    const value = item.value;
    if (value?.kind !== 'composite' || value.type !== '[]string') continue;
    if (item.type !== undefined && item.type !== '[]string') continue;
    stringSlices.set(
      item.name,
      value.elements.map((element) => element.value),
    );
  }
  return { file: model.file, dir: goDirOf(model.file), imports, constants: model.constants, stringSlices };
}

/**
 * Read the top-level string constants and string-slice variables of one Go
 * file. The Go grammar must be loaded (`await loadGrammar('go')`).
 */
export function readGoConstants(file: string, rawContents: string): GoConstantFile {
  return withTreeSync('go', rawContents, (root) => goConstantsOf(goFileModel(file, root)));
}

/** Parse a standalone Go expression, e.g. `"/a" + b`. The Go grammar must be loaded. */
export function parseGoExpression(text: string): GoExpr | undefined {
  return withTreeSync('go', `package p\nvar _ = ${text}\n`, (root) => {
    const spec = root.descendantsOfType('var_spec')[0];
    const value = spec?.childForFieldName('value');
    const first = value?.namedChildren[0];
    return first === null || first === undefined ? undefined : expression(first);
  });
}

interface Entry<T> {
  readonly value: T;
  readonly scope: GoConstantFile;
}

/** Every string constant in the repository, resolvable from any file. */
export class GoConstantTable {
  private readonly constants = new Map<string, Entry<GoExpr> | 'conflict'>();
  private readonly slices = new Map<string, Entry<readonly GoExpr[]> | 'conflict'>();
  private readonly resolver: GoDirResolver;

  constructor(files: readonly GoConstantFile[]) {
    const dirs = new Set<string>();
    for (const file of files) {
      dirs.add(file.dir);
      for (const [name, expr] of file.constants) {
        const key = `${file.dir}\u0000${name}`;
        const existing = this.constants.get(key);
        // The same name in two files of one package is a build-tag variant
        // (`config_linux.go`, `config_windows.go`); unless they agree, neither is used.
        if (existing === undefined) this.constants.set(key, { value: expr, scope: file });
        else if (existing === 'conflict' || existing.value.text !== expr.text) this.constants.set(key, 'conflict');
      }
      for (const [name, elements] of file.stringSlices) {
        const key = `${file.dir}\u0000${name}`;
        this.slices.set(key, this.slices.has(key) ? 'conflict' : { value: elements, scope: file });
      }
    }
    this.resolver = new GoDirResolver(dirs);
  }

  /**
   * The value of a string expression: literals, constants (bare or
   * `pkg.Name`), `+` concatenations of those and, with `helpers`, a call with
   * exactly one argument that itself resolves — read as returning it.
   */
  evaluate(expression: GoExpr | string, scope: GoConstantScope, options: GoEvaluateOptions): GoStringValue | undefined {
    const expr = typeof expression === 'string' ? parseGoExpression(expression) : expression;
    return expr === undefined ? undefined : this.evaluateIn(expr, scope, options, new Set(), 0);
  }

  /** The elements of a `[]string{...}` literal or a package variable holding one. */
  evaluateStringSlice(expression: GoExpr | string, scope: GoConstantScope): readonly string[] | undefined {
    const expr = typeof expression === 'string' ? parseGoExpression(expression) : expression;
    if (expr === undefined) return undefined;
    let elements: readonly GoExpr[];
    let elementScope: GoConstantScope = scope;
    if (expr.kind === 'composite' && expr.type === '[]string') {
      elements = expr.elements.map((element) => element.value);
    } else {
      const named = this.lookup(expr, scope, this.slices);
      if (named === undefined) return undefined;
      elements = named.value;
      elementScope = named.scope;
    }
    const values: string[] = [];
    for (const element of elements) {
      const value = this.evaluateIn(element, elementScope, { helpers: false }, new Set(), 0);
      if (value === undefined) return undefined;
      values.push(value.value);
    }
    return values;
  }

  /** The directory a package qualifier names in this scope, if it is in the repository. */
  dirOf(alias: string, scope: GoConstantScope): string | undefined {
    const importPath = scope.imports.get(alias);
    return importPath === undefined ? undefined : this.resolver.resolve(importPath);
  }

  private lookup<T>(expr: GoExpr, scope: GoConstantScope, table: ReadonlyMap<string, Entry<T> | 'conflict'>): Entry<T> | undefined {
    let key: string | undefined;
    if (expr.kind === 'ident') key = `${scope.dir}\u0000${expr.name}`;
    else if (expr.kind === 'selector' && expr.operand.kind === 'ident') {
      const dir = this.dirOf(expr.operand.name, scope);
      if (dir !== undefined) key = `${dir}\u0000${expr.field}`;
    }
    const found = key === undefined ? undefined : table.get(key);
    return found === 'conflict' ? undefined : found;
  }

  private evaluateIn(
    expr: GoExpr,
    scope: GoConstantScope,
    options: GoEvaluateOptions,
    seen: ReadonlySet<string>,
    depth: number,
  ): GoStringValue | undefined {
    if (depth > MAX_DEPTH) return undefined;
    switch (expr.kind) {
      case 'string':
        return { value: expr.value, helpers: [] };
      case 'binary': {
        if (expr.operator !== '+') return undefined;
        const left = this.evaluateIn(expr.left, scope, options, seen, depth + 1);
        const right = left === undefined ? undefined : this.evaluateIn(expr.right, scope, options, seen, depth + 1);
        if (left === undefined || right === undefined) return undefined;
        return { value: left.value + right.value, helpers: [...left.helpers, ...right.helpers] };
      }
      case 'ident':
      case 'selector': {
        if (expr.kind === 'selector' && expr.operand.kind === 'ident' && scope.imports.get(expr.operand.name) === 'net/http') {
          const method = NET_HTTP_METHODS.get(expr.field);
          return method === undefined ? undefined : { value: method, helpers: [] };
        }
        if (expr.kind === 'ident') {
          const local = options.local?.(expr.name);
          if (local !== undefined) return { value: local, helpers: [] };
        }
        const constant = this.lookup(expr, scope, this.constants);
        if (constant === undefined) return undefined;
        const key = `${constant.scope.dir}\u0000${expr.kind === 'ident' ? expr.name : expr.field}`;
        if (seen.has(key)) return undefined;
        const resolved = this.evaluateIn(constant.value, constant.scope, { helpers: false }, new Set([...seen, key]), depth + 1);
        return resolved === undefined ? undefined : { value: resolved.value, helpers: [] };
      }
      case 'call': {
        const joined = this.pathJoin(expr, scope, options, seen, depth);
        if (joined !== undefined) return joined === 'unresolved' ? undefined : joined;
        // `conf.BaseUri(config.ApiUri)`: a call whose only argument is a known
        // string. What the function does to it is not visible here, so it is
        // read as returning it unchanged and the caller is told so.
        const name = dottedName(expr.callee);
        if (name === undefined || expr.args.length !== 1 || expr.spread) return undefined;
        const isConversion = CONVERSIONS.has(name);
        if (!options.helpers && !isConversion) return undefined;
        const inner = this.evaluateIn(expr.args[0] as GoExpr, scope, options, seen, depth + 1);
        if (inner === undefined) return undefined;
        return { value: inner.value, helpers: isConversion ? inner.helpers : [name, ...inner.helpers] };
      }
      default:
        return undefined;
    }
  }

  /**
   * `path.Join(uriAdmin, "/lists")` from the standard library's `path`
   * package: a pure function, so its result is computed exactly. Returns
   * `undefined` when the call is not `path.Join`, `'unresolved'` when it is
   * but an argument is not a known string.
   */
  private pathJoin(
    expr: Extract<GoExpr, { kind: 'call' }>,
    scope: GoConstantScope,
    options: GoEvaluateOptions,
    seen: ReadonlySet<string>,
    depth: number,
  ): GoStringValue | 'unresolved' | undefined {
    const callee = expr.callee;
    if (callee.kind !== 'selector' || callee.field !== 'Join' || callee.operand.kind !== 'ident') return undefined;
    if (scope.imports.get(callee.operand.name) !== 'path') return undefined;
    if (expr.spread) return 'unresolved';
    const parts: GoStringValue[] = [];
    for (const arg of expr.args) {
      const value = this.evaluateIn(arg, scope, options, seen, depth + 1);
      if (value === undefined) return 'unresolved';
      parts.push(value);
    }
    const nonEmpty = parts.map((part) => part.value).filter((part) => part !== '');
    return { value: nonEmpty.length === 0 ? '' : cleanPath(nonEmpty.join('/')), helpers: parts.flatMap((part) => part.helpers) };
  }
}

/** Go's `path.Clean`: collapse slashes, resolve `.` and `..`, drop a trailing slash. */
export function cleanPath(value: string): string {
  if (value === '') return '.';
  const rooted = value.startsWith('/');
  const out: string[] = [];
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!rooted) out.push('..');
      continue;
    }
    out.push(segment);
  }
  const joined = out.join('/');
  if (rooted) return `/${joined}`;
  return joined === '' ? '.' : joined;
}
