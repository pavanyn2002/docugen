import type { Gap } from '../../types/core.js';

/**
 * The plain-data model of a C# file that aspnet-syntax.ts reads from a syntax
 * tree and every ASP.NET reader works on. Nothing here holds a tree-sitter node.
 */

export type CsExpr =
  | { readonly k: 'str'; readonly value: string }
  | { readonly k: 'interp'; readonly parts: readonly (string | CsExpr)[] }
  /** An identifier, or a dotted chain of identifiers: `Routes.Orders`. */
  | { readonly k: 'name'; readonly path: readonly string[] }
  | { readonly k: 'nameof'; readonly name: string }
  | { readonly k: 'typeof'; readonly type: string }
  | { readonly k: 'binary'; readonly op: string; readonly left: CsExpr; readonly right: CsExpr }
  | CsCall
  | { readonly k: 'member'; readonly receiver: CsExpr; readonly name: string }
  | CsLambda
  | { readonly k: 'new'; readonly type: string; readonly args: readonly CsArg[]; readonly items: readonly CsExpr[] }
  | { readonly k: 'anon'; readonly props: readonly { readonly name: string; readonly value: CsExpr }[] }
  | { readonly k: 'array'; readonly items: readonly CsExpr[] }
  | { readonly k: 'cast'; readonly type: string; readonly value: CsExpr }
  | { readonly k: 'assign'; readonly target: CsExpr; readonly value: CsExpr }
  | { readonly k: 'bool'; readonly value: boolean }
  | { readonly k: 'int'; readonly value: number }
  /** Anything else; its sub-expressions are kept so nothing inside is lost to a walk. */
  | { readonly k: 'other'; readonly inner: readonly CsExpr[] };

export interface CsCall {
  readonly k: 'call';
  readonly receiver?: CsExpr;
  readonly name: string;
  readonly generic: readonly string[];
  readonly args: readonly CsArg[];
  /** Source text between the parentheses, whitespace compacted. */
  readonly argsText: string;
  /** Line of the method name. */
  readonly line: number;
  /** Offset of the method name; identifies the call within its file. */
  readonly offset: number;
}

export interface CsLambda {
  readonly k: 'lambda';
  readonly params: readonly CsParam[];
  /** Explicit return type (`Results<Ok<T>, NotFound> (int id) => ...`), whitespace removed. */
  readonly returnType?: string;
  readonly attributes: readonly CsAttribute[];
  readonly body: CsBody;
  readonly line: number;
}

export interface CsArg {
  readonly name?: string;
  readonly value: CsExpr;
}

export type CsBody =
  | { readonly kind: 'block'; readonly statements: readonly CsStmt[] }
  | { readonly kind: 'expr'; readonly expr: CsExpr };

export type CsStmt =
  | { readonly k: 'expr'; readonly expr: CsExpr }
  | { readonly k: 'local'; readonly name: string; readonly type?: string; readonly value?: CsExpr }
  | { readonly k: 'return'; readonly value?: CsExpr }
  /** An if / else-if / else chain: one entry per branch; `hasElse` when the last one is a plain else. */
  | { readonly k: 'if'; readonly offset: number; readonly branches: readonly (readonly CsStmt[])[]; readonly hasElse: boolean }
  | { readonly k: 'loop'; readonly body: readonly CsStmt[] }
  | { readonly k: 'block'; readonly body: readonly CsStmt[] };

export interface CsAttribute {
  /** Simple name without namespace or `Attribute` suffix. */
  readonly name: string;
  readonly generic: readonly string[];
  readonly args: readonly CsArg[];
  readonly argsText: string;
  readonly line: number;
}

export interface CsParam {
  readonly name: string;
  /** Type as written, whitespace removed; empty for an implicitly typed lambda parameter. */
  readonly type: string;
  readonly attributes: readonly CsAttribute[];
  readonly isThis: boolean;
  readonly optional: boolean;
  readonly variadic: boolean;
}

export interface CsFunction {
  readonly file: string;
  readonly name: string;
  /** Kind of declaration: a method, a constructor, a local function, or the file's top-level statements. */
  readonly kind: 'method' | 'constructor' | 'local' | 'program';
  readonly ownerType?: string;
  readonly ownerBases: readonly string[];
  readonly attributes: readonly CsAttribute[];
  readonly modifiers: readonly string[];
  readonly returnType: string;
  readonly params: readonly CsParam[];
  readonly isGeneric: boolean;
  readonly hasBody: boolean;
  /** Line of the name (of the first statement for top-level statements). */
  readonly line: number;
  /** Line where the declaration starts, attributes included. */
  readonly startLine: number;
  readonly offset: number;
  /** Kept only when the body may register endpoints (see {@link BODY_RELEVANT}). */
  readonly body?: CsBody;
}

export interface CsTypeRef {
  /** As written, whitespace removed: `Greeter.GreeterBase`, `Hub<IChatClient>`. */
  readonly text: string;
  /** Last name, generics removed: `GreeterBase`, `Hub`. */
  readonly simple: string;
  /** The name before the last dot: `Greeter` for `Greeter.GreeterBase`. */
  readonly qualifier?: string;
  readonly args: readonly string[];
}

export interface CsType {
  readonly file: string;
  readonly name: string;
  readonly keyword: 'class' | 'record' | 'interface' | 'struct';
  readonly namespace: string;
  /** Names of the enclosing types, outermost first, for nested types. */
  readonly outer: readonly string[];
  readonly attributes: readonly CsAttribute[];
  readonly modifiers: readonly string[];
  readonly bases: readonly CsTypeRef[];
  readonly isGeneric: boolean;
  readonly line: number;
  readonly methods: readonly CsFunction[];
}

export interface CsConstant {
  readonly owner?: string;
  readonly name: string;
  readonly value: CsExpr;
}

export interface CsFile {
  readonly file: string;
  readonly types: readonly CsType[];
  readonly functions: readonly CsFunction[];
  readonly constants: readonly CsConstant[];
  /** The file imports an ASP.NET Core MVC namespace. */
  readonly usesMvc: boolean;
  readonly syntaxGap?: Gap;
}
