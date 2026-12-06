import { columnOf, descendants, field, lineOf, namedChildren, syntaxErrors, withTreeSync } from '../parse/tree-sitter.js';
import type { SyntaxNode } from '../parse/tree-sitter.js';
import { compareStrings } from '../util/sort.js';
import { graphNodeId } from './ids.js';

/**
 * One Python file read into plain data.
 *
 * The syntax tree lives in WebAssembly memory and is freed as soon as the file
 * has been read (see `parse/tree-sitter.ts`), so everything the symbol graph
 * needs later, when it resolves names across modules, is copied out here:
 * definitions, imports, base classes, the names each function binds, and the
 * calls each function makes. No `SyntaxNode` survives this module.
 */

export type PythonSymbolKind = 'function' | 'class' | 'method' | 'constructor';

/**
 * An expression as far as name resolution reads it: an identifier's name, or
 * an attribute access with its object, recursively. Every other expression
 * keeps only its type and position.
 */
export interface PythonExpression {
  readonly type: string;
  readonly line: number;
  readonly column: number;
  /** Set for `identifier`. */
  readonly text?: string;
  /** Set for `attribute`: the expression before the dot. */
  readonly object?: PythonExpression;
  /** Set for `attribute`: the name after the dot. */
  readonly attribute?: string;
}

export interface PythonSymbol {
  readonly id: string;
  readonly file: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly scope: readonly string[];
  readonly kind: PythonSymbolKind;
  readonly line: number;
  readonly column: number;
  /** Includes decorators, allowing extracted route evidence to resolve to the definition. */
  readonly fullStartLine: number;
  readonly isAsync: boolean;
  /** Classes: the entries of the base-class list, in order. */
  readonly superclasses: readonly PythonExpression[];
  /**
   * Functions of a module whose calls are read: every identifier in the
   * parameters, and on the left of an assignment or walrus anywhere in the
   * definition. A call to one of these names is to a local, not a symbol.
   */
  readonly localNames: ReadonlySet<string>;
}

export interface PythonImportBinding {
  readonly localName: string;
  readonly moduleSpecifier: string;
  readonly importedName?: string;
}

/** A call made inside the body of a function, method or constructor. */
export interface PythonCall {
  readonly caller: PythonSymbol;
  readonly callee: PythonExpression;
  /** The first named node of the argument list, when the callee is an identifier. */
  readonly firstArgument?: PythonExpression;
}

export interface PythonModule {
  readonly file: string;
  readonly symbols: readonly PythonSymbol[];
  readonly imports: ReadonlyMap<string, PythonImportBinding>;
  /** In document order. Empty when the module was read with `readCalls: false`. */
  readonly calls: readonly PythonCall[];
}

export type PythonModuleReading =
  | { readonly module: PythonModule }
  /** The file does not parse; it is skipped and reported at the first error. */
  | { readonly syntaxError: { readonly line: number; readonly column: number } };

const NO_NAMES: ReadonlySet<string> = new Set();

function definitionNode(node: SyntaxNode): SyntaxNode {
  return node.parent?.type === 'decorated_definition' ? node.parent : node;
}

/** These fields are mandatory in the official grammar; syntax-error trees are rejected before analysis. */
function requiredField(node: SyntaxNode, name: string): SyntaxNode {
  return field(node, name) as SyntaxNode;
}

function expressionOf(node: SyntaxNode): PythonExpression {
  const position = { type: node.type, line: lineOf(node), column: columnOf(node) };
  if (node.type === 'identifier') return { ...position, text: node.text };
  if (node.type !== 'attribute') return position;
  const object = field(node, 'object');
  const attribute = field(node, 'attribute');
  return {
    ...position,
    ...(object === undefined ? {} : { object: expressionOf(object) }),
    ...(attribute === undefined ? {} : { attribute: attribute.text }),
  };
}

function importPart(node: SyntaxNode): { readonly name: string; readonly alias?: string } {
  if (node.type !== 'aliased_import') return { name: node.text };
  return { name: requiredField(node, 'name').text, alias: requiredField(node, 'alias').text };
}

function fieldChildren(node: SyntaxNode, name: string): SyntaxNode[] {
  return node.childrenForFieldName(name).filter((child): child is SyntaxNode => child !== null);
}

function readImports(root: SyntaxNode): ReadonlyMap<string, PythonImportBinding> {
  const bindings = new Map<string, PythonImportBinding>();
  for (const statement of namedChildren(root)) {
    if (statement.type === 'import_from_statement') {
      const moduleSpecifier = requiredField(statement, 'module_name').text;
      for (const node of fieldChildren(statement, 'name')) {
        const part = importPart(node);
        const importedName = part.name.split('.').at(-1) as string;
        const localName = part.alias ?? importedName;
        bindings.set(localName, { localName, moduleSpecifier, importedName });
      }
      continue;
    }
    if (statement.type !== 'import_statement') continue;
    for (const node of fieldChildren(statement, 'name')) {
      const part = importPart(node);
      const localName = part.alias ?? (part.name.split('.')[0] as string);
      bindings.set(localName, { localName, moduleSpecifier: part.name });
    }
  }
  return bindings;
}

/** Identifiers a definition binds itself: parameters, assignment targets, walrus names. */
function localNamesOf(node: SyntaxNode): ReadonlySet<string> {
  const names = new Set<string>();
  const parameters = field(node, 'parameters');
  if (parameters !== undefined) for (const identifier of descendants(parameters, 'identifier')) names.add(identifier.text);
  for (const assignment of descendants(node, ['assignment', 'named_expression'])) {
    const left = field(assignment, 'left') ?? field(assignment, 'name');
    if (left !== undefined) for (const identifier of descendants(left, 'identifier')) names.add(identifier.text);
  }
  return names;
}

interface Definition {
  readonly symbol: PythonSymbol;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

/**
 * The function, method or constructor whose body contains `node`: the nearest
 * enclosing definition that is not a class. A call in a decorator or a
 * parameter default belongs to the scope around the definition, not to it.
 */
function nearestCaller(node: SyntaxNode, definitions: ReadonlyMap<number, Definition>): PythonSymbol | undefined {
  for (let current = node.parent; current !== null; current = current.parent) {
    const definition = definitions.get(current.id);
    if (definition === undefined || definition.symbol.kind === 'class') continue;
    if (node.startIndex >= definition.bodyStart && node.endIndex <= definition.bodyEnd) return definition.symbol;
  }
  return undefined;
}

function readDefinitions(file: string, root: SyntaxNode, readCalls: boolean): Map<number, Definition> {
  const definitions = new Map<number, Definition>();
  const usedIds = new Set<string>();

  const visit = (node: SyntaxNode, scope: readonly string[], directClass?: string): void => {
    if (node.type !== 'class_definition' && node.type !== 'function_definition') {
      for (const child of namedChildren(node)) visit(child, scope, directClass);
      return;
    }
    const name = requiredField(node, 'name').text;
    const qualifiedName = [...scope, name].join('.');
    const kind: PythonSymbolKind = node.type === 'class_definition'
      ? 'class'
      : directClass === undefined ? 'function' : name === '__init__' ? 'constructor' : 'method';
    // `if x: def f(): ... else: def f(): ...` declares one name twice. The
    // first keeps the plain id; a later one is told apart by position.
    let id = graphNodeId('symbol', `${file}#${kind}:${qualifiedName}`);
    if (usedIds.has(id)) id = `${id}@${lineOf(node)}:${columnOf(node)}`;
    usedIds.add(id);
    const body = requiredField(node, 'body');
    const superclasses = kind === 'class' ? field(node, 'superclasses') : undefined;
    const symbol: PythonSymbol = {
      id,
      file,
      name,
      qualifiedName,
      scope,
      kind,
      line: lineOf(node),
      column: columnOf(node),
      fullStartLine: lineOf(definitionNode(node)),
      isAsync: node.text.trimStart().startsWith('async '),
      superclasses: superclasses === undefined ? [] : namedChildren(superclasses).map(expressionOf),
      localNames: readCalls && kind !== 'class' ? localNamesOf(node) : NO_NAMES,
    };
    definitions.set(node.id, { symbol, bodyStart: body.startIndex, bodyEnd: body.endIndex });
    for (const child of namedChildren(body)) {
      visit(child, [...scope, name], kind === 'class' ? qualifiedName : undefined);
    }
  };

  visit(root, []);
  return definitions;
}

function readCallsOf(root: SyntaxNode, definitions: ReadonlyMap<number, Definition>): PythonCall[] {
  const calls: PythonCall[] = [];
  for (const call of descendants(root, 'call')) {
    const caller = nearestCaller(call, definitions);
    if (caller === undefined) continue;
    const callee = expressionOf(requiredField(call, 'function'));
    const argument = callee.type === 'identifier' ? field(call, 'arguments')?.namedChildren[0] : undefined;
    calls.push({
      caller,
      callee,
      ...(argument === undefined || argument === null ? {} : { firstArgument: expressionOf(argument) }),
    });
  }
  return calls;
}

/**
 * Parse and read one Python file. `loadGrammar('python')` must have been
 * awaited first. `readCalls: false` skips the call and local-binding reading
 * for a module that is only needed to resolve names.
 */
export function readPythonModule(file: string, contents: string, readCalls: boolean): PythonModuleReading {
  return withTreeSync('python', contents, (root): PythonModuleReading => {
    if (root.hasError) {
      const [first] = syntaxErrors(root, 1);
      return { syntaxError: { line: first?.line ?? 1, column: first?.column ?? 1 } };
    }
    const definitions = readDefinitions(file, root, readCalls);
    const symbols = [...definitions.values()].map((definition) => definition.symbol);
    return {
      module: {
        file,
        symbols: symbols.sort((a, b) => compareStrings(a.id, b.id)),
        imports: readImports(root),
        calls: readCalls ? readCallsOf(root, definitions) : [],
      },
    };
  });
}
