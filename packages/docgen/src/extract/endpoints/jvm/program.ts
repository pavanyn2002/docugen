import { compareStrings } from '../../../util/sort.js';
import type { Arg, Expr, JvmAnnotation, JvmField, JvmFile, JvmType } from './model.js';

/**
 * Every parsed file of a repository, with the two lookups readers need:
 * a type by simple name (for inherited mappings) and a constant by the name an
 * annotation uses (for paths held in `static final String` / `const val`).
 *
 * Resolution follows the language's own scoping, closest first: the enclosing
 * types and what they inherit, the file's top level, explicit imports,
 * wildcard imports, the package. A name that resolves to two declarations with
 * different values is ambiguous and stays unresolved — a wrong path is worse
 * than a gap.
 */

/** Where an expression sits: its file and, inside a class, the innermost type. */
export interface Scope {
  readonly file: JvmFile;
  readonly type?: JvmType;
}

export interface TypeRef {
  readonly file: JvmFile;
  readonly type: JvmType;
}

interface ConstantDecl {
  readonly scope: Scope;
  readonly field: JvmField;
}

/** Well-known numeric constants used in `@Order(...)`. */
const KNOWN_NUMBERS: ReadonlyMap<string, number> = new Map([
  ['Ordered.HIGHEST_PRECEDENCE', -2147483648],
  ['Ordered.LOWEST_PRECEDENCE', 2147483647],
  ['Integer.MIN_VALUE', -2147483648],
  ['Integer.MAX_VALUE', 2147483647],
  ['Int.MIN_VALUE', -2147483648],
  ['Int.MAX_VALUE', 2147483647],
  ['SecurityProperties.BASIC_AUTH_ORDER', 2147483642],
  ['SecurityProperties.DEFAULT_FILTER_ORDER', -100],
]);

const COLLECTION_FACTORIES: ReadonlySet<string> = new Set(['arrayOf', 'listOf', 'setOf', 'mutableListOf', 'mutableSetOf', 'of', 'asList']);

const MAX_DEPTH = 12;

export class JvmProgram {
  readonly files: readonly JvmFile[];
  private readonly types = new Map<string, TypeRef[]>();
  private readonly constants = new Map<string, ConstantDecl[]>();

  constructor(files: readonly JvmFile[]) {
    this.files = [...files].sort((a, b) => compareStrings(a.file, b.file));
    for (const file of this.files) {
      for (const type of file.types) {
        const bucket = this.types.get(type.name) ?? [];
        bucket.push({ file, type });
        this.types.set(type.name, bucket);
        for (const declared of type.fields) {
          if (!isConstant(file, type, declared)) continue;
          const decl = { scope: { file, type }, field: declared };
          const segments = type.nestedName.split('.');
          this.addConstant(`${type.name}.${declared.name}`, decl);
          if (segments.length > 1) this.addConstant(`${type.nestedName}.${declared.name}`, decl);
          if (file.packageName !== undefined) this.addConstant(`${file.packageName}.${type.nestedName}.${declared.name}`, decl);
        }
      }
      for (const declared of file.properties) {
        if (!isConstant(file, undefined, declared)) continue;
        const decl = { scope: { file }, field: declared };
        this.addConstant(`${file.packageName ?? ''}.${declared.name}`, decl);
      }
    }
  }

  private addConstant(key: string, decl: ConstantDecl): void {
    const bucket = this.constants.get(key) ?? [];
    bucket.push(decl);
    this.constants.set(key, bucket);
  }

  /** Types declared under a simple name, in path order. */
  typesNamed(name: string): readonly TypeRef[] {
    return this.types.get(name) ?? [];
  }

  /**
   * The declaration a type name refers to from `scope`: the same file, then an
   * explicit import, then the same package, then the only one in the repository.
   * Several candidates left (a multi-module repository repeating a package):
   * the one sharing the longest directory prefix with the referring file, the
   * closest stand-in for "the same build module"; on a tie, the first by path,
   * as the previous reader did.
   */
  resolveType(name: string, scope: Scope): TypeRef | undefined {
    const candidates = this.typesNamed(name);
    if (candidates.length <= 1) return candidates[0];
    const sameFile = candidates.find((candidate) => candidate.file === scope.file);
    if (sameFile !== undefined) return sameFile;
    const imported = scope.file.imports.find((entry) => !entry.wildcard && entry.path.endsWith(`.${name}`));
    if (imported !== undefined) {
      const match = candidates.find((candidate) => `${candidate.file.packageName ?? ''}.${candidate.type.nestedName}` === imported.path);
      if (match !== undefined) return match;
    }
    const samePackage = candidates.filter((candidate) => candidate.file.packageName === scope.file.packageName);
    const pool = samePackage.length >= 1 ? samePackage : candidates;
    return nearestByPath(pool, scope.file.file) ?? pool[0];
  }

  /** Direct supertypes declared in the repository, and the names of those that are not. */
  supertypes(ref: TypeRef): { readonly found: readonly TypeRef[]; readonly missing: readonly string[] } {
    const found: TypeRef[] = [];
    const missing: string[] = [];
    for (const name of ref.type.supertypes) {
      const resolved = this.resolveType(name, { file: ref.file, type: ref.type });
      if (resolved === undefined) missing.push(name);
      else if (resolved.type !== ref.type) found.push(resolved);
    }
    return { found, missing };
  }

  /** Every type that names `ref` as a direct supertype. */
  subtypes(ref: TypeRef): readonly TypeRef[] {
    const out: TypeRef[] = [];
    for (const file of this.files) {
      for (const type of file.types) {
        if (!type.supertypes.includes(ref.type.name)) continue;
        const resolved = this.resolveType(ref.type.name, { file, type });
        if (resolved?.type === ref.type) out.push({ file, type });
      }
    }
    return out;
  }

  // ── constants ──────────────────────────────────────────────────────────────

  private declarations(path: readonly string[], scope: Scope): readonly ConstantDecl[] {
    const name = path[path.length - 1] as string;
    if (path.length === 1) {
      // Enclosing types, innermost first, and what they inherit.
      for (const type of enclosingTypes(scope)) {
        const own = this.inheritedField(type, scope.file, name, 0);
        if (own !== undefined) return [own];
      }
      const topLevel = scope.file.properties.find((property) => property.name === name && isConstant(scope.file, undefined, property));
      if (topLevel !== undefined) return [{ scope: { file: scope.file }, field: topLevel }];
      for (const entry of scope.file.imports) {
        if (entry.wildcard) continue;
        const last = entry.path.split('.').pop();
        if (entry.alias !== name && (entry.alias !== undefined || last !== name)) continue;
        const found = this.byKey(entry.path) ?? this.byKey(entry.path.split('.').slice(-2).join('.'));
        if (found !== undefined) return found;
      }
      for (const entry of scope.file.imports) {
        if (!entry.wildcard) continue;
        const found = this.byKey(`${entry.path}.${name}`) ??
          (entry.isStatic ? this.byKey(`${entry.path.split('.').pop() ?? ''}.${name}`) : undefined);
        if (found !== undefined) return found;
      }
      const samePackage = this.byKey(`${scope.file.packageName ?? ''}.${name}`);
      if (samePackage !== undefined && samePackage.every((decl) => decl.scope.type === undefined)) return samePackage;
      // A bare name declared once anywhere in this file.
      const local = scope.file.types.flatMap((type) =>
        type.fields.filter((candidate) => candidate.name === name && isConstant(scope.file, type, candidate)).map((candidate) => ({ scope: { file: scope.file, type }, field: candidate })),
      );
      return local;
    }
    const joined = path.join('.');
    const direct = this.byKey(joined) ?? this.byKey(path.slice(-2).join('.'));
    if (direct !== undefined) return direct;
    // `Inner.NAME` written inside `Outer`, where `Inner` is declared.
    const owner = path[path.length - 2] as string;
    const ownerType = this.resolveType(owner, scope);
    if (ownerType !== undefined) {
      const field = this.inheritedField(ownerType.type, ownerType.file, name, 0);
      if (field !== undefined) return [field];
    }
    return [];
  }

  private byKey(key: string): readonly ConstantDecl[] | undefined {
    return this.constants.get(key);
  }

  /** A constant declared on `type` or inherited from one of its supertypes. */
  private inheritedField(type: JvmType, file: JvmFile, name: string, depth: number): ConstantDecl | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const own = type.fields.find((candidate) => candidate.name === name && isConstant(file, type, candidate));
    if (own !== undefined) return { scope: { file, type }, field: own };
    for (const supertype of type.supertypes) {
      const resolved = this.resolveType(supertype, { file, type });
      if (resolved === undefined || resolved.type === type) continue;
      const found = this.inheritedField(resolved.type, resolved.file, name, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** A string value, or undefined when any part of it is not a known constant. */
  evalString(expr: Expr | undefined, scope: Scope, depth = 0): string | undefined {
    if (expr === undefined || depth > MAX_DEPTH) return undefined;
    switch (expr.kind) {
      case 'string': {
        let value = '';
        for (const part of expr.parts) {
          if ('text' in part) value += part.text;
          else {
            const inner = this.evalString(part.expr, scope, depth + 1);
            if (inner === undefined) return undefined;
            value += inner;
          }
        }
        return value;
      }
      case 'number':
        return String(expr.value);
      case 'binary': {
        if (expr.op !== '+') return undefined;
        const left = this.evalString(expr.left, scope, depth + 1);
        const right = left === undefined ? undefined : this.evalString(expr.right, scope, depth + 1);
        return left === undefined || right === undefined ? undefined : left + right;
      }
      case 'name':
        return this.single(expr.path, scope, depth, (value, at) => this.evalString(value, at, depth + 1));
      default:
        return undefined;
    }
  }

  /** A list of strings (array literal, `arrayOf`, `List.of`, a constant holding one), or a single string. */
  evalStrings(expr: Expr | undefined, scope: Scope, depth = 0): readonly string[] | undefined {
    if (expr === undefined || depth > MAX_DEPTH) return undefined;
    if (expr.kind === 'array') return this.evalAll(expr.items, scope, depth);
    if (expr.kind === 'call' && COLLECTION_FACTORIES.has(expr.name) && expr.lambda === undefined) {
      return this.evalAll(expr.args.map((arg) => arg.value), scope, depth);
    }
    if (expr.kind === 'name') {
      const asString = this.evalString(expr, scope, depth);
      if (asString !== undefined) return [asString];
      const list = this.single(expr.path, scope, depth, (value, at) => {
        const items = this.evalStrings(value, at, depth + 1);
        return items === undefined ? undefined : JSON.stringify(items);
      });
      return list === undefined ? undefined : (JSON.parse(list) as string[]);
    }
    const value = this.evalString(expr, scope, depth);
    return value === undefined ? undefined : [value];
  }

  private evalAll(items: readonly Expr[], scope: Scope, depth: number): readonly string[] | undefined {
    const out: string[] = [];
    for (const item of items) {
      const values = this.evalStrings(item, scope, depth + 1);
      if (values === undefined) return undefined;
      out.push(...values);
    }
    return out;
  }

  /** An integer (`@Order`), including the framework's well-known order constants. */
  evalNumber(expr: Expr | undefined, scope: Scope, depth = 0): number | undefined {
    if (expr === undefined || depth > MAX_DEPTH) return undefined;
    switch (expr.kind) {
      case 'number':
        return expr.value;
      case 'binary': {
        const left = this.evalNumber(expr.left, scope, depth + 1);
        const right = this.evalNumber(expr.right, scope, depth + 1);
        if (left === undefined || right === undefined) return undefined;
        if (expr.op === '+') return left + right;
        if (expr.op === '-') return left - right;
        return undefined;
      }
      case 'name': {
        const known = KNOWN_NUMBERS.get(expr.path.slice(-2).join('.'));
        if (known !== undefined) return known;
        const value = this.single(expr.path, scope, depth, (inner, at) => {
          const number = this.evalNumber(inner, at, depth + 1);
          return number === undefined ? undefined : String(number);
        });
        return value === undefined ? undefined : Number(value);
      }
      default:
        return undefined;
    }
  }

  /** Evaluate every declaration a name may mean; agree or give up. */
  private single(
    path: readonly string[],
    scope: Scope,
    depth: number,
    evaluate: (value: Expr, at: Scope) => string | undefined,
  ): string | undefined {
    const decls = this.declarations(path, scope);
    if (decls.length === 0) return undefined;
    let result: string | undefined;
    for (const decl of decls) {
      if (decl.field.value === undefined) return undefined;
      const value = depth > MAX_DEPTH ? undefined : evaluate(decl.field.value, decl.scope);
      if (value === undefined) return undefined;
      if (result !== undefined && result !== value) return undefined;
      result = value;
    }
    return result;
  }
}

/** Types enclosing `scope.type`, innermost first (`Outer.Inner` → Inner, Outer). */
function enclosingTypes(scope: Scope): JvmType[] {
  if (scope.type === undefined) return [];
  const out: JvmType[] = [scope.type];
  const segments = scope.type.nestedName.split('.');
  for (let length = segments.length - 1; length >= 1; length -= 1) {
    const prefix = segments.slice(0, length).join('.');
    const outer = scope.file.types.find((type) => type.nestedName === prefix);
    if (outer !== undefined) out.push(outer);
  }
  return out;
}

/**
 * A field whose value cannot change: Java `static final` (implicit in an
 * interface), Kotlin `const val`, or a Kotlin `val` holding a literal.
 */
function isConstant(file: JvmFile, owner: JvmType | undefined, declared: JvmField): boolean {
  if (declared.value === undefined) return false;
  if (file.language === 'java') {
    if (owner?.kind === 'interface' || owner?.kind === 'annotation') return true;
    return declared.modifiers.includes('static') && declared.modifiers.includes('final');
  }
  return declared.modifiers.includes('const') || declared.modifiers.includes('val');
}

/** The argument named `name`, or for `value` the positional argument(s). */
export function annotationArg(annotation: JvmAnnotation, ...names: readonly string[]): Expr | undefined {
  for (const name of names) {
    const namedArg = annotation.args.find((arg) => arg.name === name);
    if (namedArg !== undefined) return namedArg.value;
    if (name === 'value') {
      const positional = annotation.args.filter((arg) => arg.name === undefined);
      if (positional.length === 1) return (positional[0] as Arg).value;
      // Kotlin passes a vararg `value` positionally: `@GetMapping("/a", "/b")`.
      if (positional.length > 1) return { kind: 'array', items: positional.map((arg) => arg.value), line: annotation.line };
    }
  }
  return undefined;
}

/** Items of an array-valued expression, or the expression itself. */
export function elementsOf(expr: Expr): readonly Expr[] {
  if (expr.kind === 'array') return expr.items;
  if (expr.kind === 'call' && COLLECTION_FACTORIES.has(expr.name) && expr.lambda === undefined) return expr.args.map((arg) => arg.value);
  return [expr];
}

/** `RequestMethod.GET`, `GET`, `HttpMethod.Get` → the last name segment. */
export function lastName(expr: Expr): string | undefined {
  if (expr.kind === 'name') return expr.path[expr.path.length - 1];
  return undefined;
}

/** An expression as the source wrote it, for gaps and labels. */
export function exprText(expr: Expr): string {
  switch (expr.kind) {
    case 'string':
      return JSON.stringify(expr.parts.map((part) => ('text' in part ? part.text : `\${${exprText(part.expr)}}`)).join(''));
    case 'name':
      return expr.path.join('.');
    case 'call':
    case 'binary':
    case 'ref':
    case 'new':
    case 'other':
      return expr.text;
    case 'field':
      return `${exprText(expr.target)}.${expr.name}`;
    case 'array':
      return `{${expr.items.map(exprText).join(', ')}}`;
    case 'number':
      return String(expr.value);
    case 'lambda':
      return '{ ... }';
  }
}

/** The candidate whose file shares strictly the most leading directories with `file`; undefined on a tie. */
function nearestByPath(candidates: readonly TypeRef[], file: string): TypeRef | undefined {
  const from = file.split('/');
  let best: TypeRef | undefined;
  let bestLength = -1;
  let tie = false;
  for (const candidate of candidates) {
    const to = candidate.file.file.split('/');
    let length = 0;
    while (length < from.length - 1 && length < to.length - 1 && from[length] === to[length]) length += 1;
    if (length > bestLength) {
      best = candidate;
      bestLength = length;
      tie = false;
    } else if (length === bestLength) tie = true;
  }
  return tie ? undefined : best;
}
