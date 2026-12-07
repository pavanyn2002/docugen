import type { Gap } from '../../../types/core.js';

/**
 * A Java or Kotlin source file, read from its syntax tree into plain data.
 *
 * tree-sitter nodes live in WebAssembly memory and die with their tree, so
 * every reader converts what it needs into these objects inside one parse and
 * works on them afterwards. Java and Kotlin are converted into the same shapes,
 * so a framework reader (Spring, JAX-RS, Micronaut, Ktor) is written once.
 *
 * The model is deliberately partial. Declarations are complete (types,
 * annotations, methods, parameters, fields); method bodies are kept only for
 * files that may configure routes or security in code, and only the parts of a
 * body a reader can interpret (calls, lambdas, local values, branches, loops).
 */

export type JvmLanguage = 'java' | 'kotlin';

/** One piece of a string literal: literal text, or an interpolated expression (Kotlin `${...}`). */
export type StringPart = { readonly text: string } | { readonly expr: Expr };

export interface Arg {
  /** Named argument (`value = ...` in an annotation, Kotlin `name = ...`). */
  readonly name?: string;
  readonly value: Expr;
}

export type Expr =
  | { readonly kind: 'string'; readonly parts: readonly StringPart[]; readonly line: number }
  /** An identifier or a dotted name made only of identifiers: `ORDERS`, `Routes.ORDERS`, `HttpMethod.GET`. */
  | { readonly kind: 'name'; readonly path: readonly string[]; readonly line: number }
  | {
      readonly kind: 'call';
      /** The receiver: `a` in `a.b(...)`. Absent for an unqualified call. */
      readonly target?: Expr;
      readonly name: string;
      readonly args: readonly Arg[];
      /** Kotlin trailing lambda: `route("/x") { ... }`. */
      readonly lambda?: LambdaExpr;
      /** Explicit type arguments: Ktor `get<Article> { }`. */
      readonly typeArgs?: readonly string[];
      readonly line: number;
      /** Source text, whitespace collapsed, capped. Used where a rule is shown as written. */
      readonly text: string;
    }
  /** Member access on something that is not a plain name: `(a + b).length`. */
  | { readonly kind: 'field'; readonly target: Expr; readonly name: string; readonly line: number }
  | { readonly kind: 'binary'; readonly op: string; readonly left: Expr; readonly right: Expr; readonly line: number; readonly text: string }
  | { readonly kind: 'array'; readonly items: readonly Expr[]; readonly line: number }
  | LambdaExpr
  /** A method or callable reference: `handler::list`, `::list`. */
  | { readonly kind: 'ref'; readonly target?: Expr; readonly name: string; readonly line: number; readonly text: string }
  | { readonly kind: 'new'; readonly type: string; readonly args: readonly Arg[]; readonly line: number; readonly text: string }
  | { readonly kind: 'number'; readonly value: number; readonly line: number }
  | { readonly kind: 'other'; readonly text: string; readonly line: number };

export interface LambdaExpr {
  readonly kind: 'lambda';
  readonly params: readonly string[];
  readonly body: readonly Stmt[];
  readonly line: number;
}

export type Stmt =
  | { readonly kind: 'expr'; readonly expr: Expr }
  | { readonly kind: 'let'; readonly name: string; readonly value?: Expr; readonly line: number }
  | { readonly kind: 'return'; readonly value?: Expr; readonly line: number }
  | {
      readonly kind: 'if';
      readonly condition: string;
      readonly then: readonly Stmt[];
      readonly otherwise: readonly Stmt[];
      readonly line: number;
    }
  | {
      readonly kind: 'loop';
      /** `for (String url : urls)` binds `url` to each element of `urls`. */
      readonly variable?: string;
      readonly iterable?: Expr;
      readonly body: readonly Stmt[];
      readonly line: number;
    }
  | { readonly kind: 'other'; readonly text: string; readonly line: number };

export interface JvmAnnotation {
  /** Simple name: `GetMapping` for `@org.springframework.web.bind.annotation.GetMapping`. */
  readonly name: string;
  /** The name as written, possibly qualified. */
  readonly written: string;
  /** Positional arguments have no name; Spring and JAX-RS treat the first as `value`. */
  readonly args: readonly Arg[];
  readonly line: number;
}

export interface JvmParam {
  readonly name: string;
  /** Declared type as written, whitespace collapsed. */
  readonly type?: string;
  readonly annotations: readonly JvmAnnotation[];
}

export interface JvmMethod {
  readonly name: string;
  /** Line of the method name. */
  readonly line: number;
  readonly annotations: readonly JvmAnnotation[];
  /** `public`, `static`, `abstract`, `default`, `override`, `suspend`, ... */
  readonly modifiers: readonly string[];
  readonly params: readonly JvmParam[];
  /** Declared return type as written. Absent for `void`, for Kotlin without a declared type, and for constructors. */
  readonly returnType?: string;
  /** Kotlin extension receiver: `Route` in `fun Route.orders()`. */
  readonly receiver?: string;
  /** True when the method has no body (interface or abstract method). */
  readonly abstract: boolean;
  /** Kept only for files that may declare routes or security in code. */
  readonly body?: readonly Stmt[];
}

export interface JvmField {
  readonly name: string;
  readonly type?: string;
  readonly modifiers: readonly string[];
  readonly value?: Expr;
  readonly line: number;
}

export type JvmTypeKind = 'class' | 'interface' | 'enum' | 'record' | 'object' | 'annotation';

export interface JvmType {
  /** Simple name. A Kotlin companion object is folded into its class. */
  readonly name: string;
  /** Dotted path of enclosing types and this one: `Outer.Inner`. */
  readonly nestedName: string;
  readonly kind: JvmTypeKind;
  readonly line: number;
  readonly annotations: readonly JvmAnnotation[];
  readonly modifiers: readonly string[];
  /** Simple names of supertypes in declaration order: the superclass (if known) first. */
  readonly supertypes: readonly string[];
  /** The Java `extends` class, or the Kotlin supertype invoked with a constructor call. */
  readonly superclass?: string;
  readonly methods: readonly JvmMethod[];
  readonly fields: readonly JvmField[];
}

export interface JvmImport {
  /** Dotted path without `.*`. */
  readonly path: string;
  readonly isStatic: boolean;
  readonly wildcard: boolean;
  /** Kotlin `import a.b.C as D`. */
  readonly alias?: string;
}

export interface JvmFile {
  readonly file: string;
  readonly language: JvmLanguage;
  readonly packageName?: string;
  readonly imports: readonly JvmImport[];
  /** Every type in the file, nested ones included, in source order. */
  readonly types: readonly JvmType[];
  /** Kotlin top-level functions. */
  readonly functions: readonly JvmMethod[];
  /** Kotlin top-level properties. */
  readonly properties: readonly JvmField[];
  /** Set when the file did not parse completely. */
  readonly syntaxGap?: Gap;
}
