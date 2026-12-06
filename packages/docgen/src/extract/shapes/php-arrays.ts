import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { children, field, namedChildren } from '../../parse/tree-sitter.js';
import { argumentsOf, evaluate, stringOf } from '../php-tree.js';
import type { PhpEvalContext } from '../php-tree.js';

/**
 * The keyed array a PHP method returns, read without running it: a Laravel
 * FormRequest's `rules()` and a JsonResource's `toArray()`.
 *
 * Covers the ways those methods build their array: a literal, a variable
 * assigned a literal and then extended (`$rules['x'] = ...`, `$rules += [...]`),
 * `array_merge` / `array_replace`, `+`, a ternary, `parent::rules()`, and a
 * method of the same class called on `$this`. Keys set inside an `if`, loop or
 * `switch` are marked conditional. Anything else (a computed key, a spread of
 * an unknown value, a call the reader cannot follow) makes the set incomplete;
 * a call that takes one readable array (`Location::requestRules($rules)`)
 * yields that array, incomplete.
 */

export interface KeyedEntry {
  readonly key: string;
  /** Set only on some paths through the method. */
  readonly conditional: boolean;
}

export interface EntrySet<E extends KeyedEntry> {
  readonly entries: readonly E[];
  readonly complete: boolean;
}

export interface ArrayReader<E extends KeyedEntry> {
  readonly context: PhpEvalContext;
  /** Methods of the class being read, for `$this->baseRules()`. */
  readonly methods: ReadonlyMap<string, SyntaxNode>;
  /** One `key => value` element. */
  entry(key: string, value: SyntaxNode, conditional: boolean): E;
  /**
   * A key-less element (`$this->mergeWhen(...)`): its entries, or undefined
   * when it cannot be read. `read` reads an array expression.
   */
  positional?(value: SyntaxNode, conditional: boolean, read: (node: SyntaxNode) => EntrySet<E> | undefined): EntrySet<E> | undefined;
  /** `parent::<method>()`: the parent class's set, or undefined. */
  parent(method: string): EntrySet<E> | undefined;
  /** One key with one of two values, depending on the path taken. */
  either(a: E, b: E): E;
}

const MAX_METHOD_DEPTH = 4;
const BLOCK_TYPES = ['return_statement', 'expression_statement', 'unset_statement'];
const MERGE_FUNCTIONS = new Set(['array_merge', 'array_replace']);

/** `array_merge` semantics: a key in `b` replaces the same key in `a`, at `a`'s position. */
export function mergeSets<E extends KeyedEntry>(a: EntrySet<E>, b: EntrySet<E>): EntrySet<E> {
  const entries = [...a.entries];
  for (const entry of b.entries) {
    const index = entries.findIndex((item) => item.key === entry.key);
    if (index === -1) entries.push(entry);
    else entries[index] = entry;
  }
  return { entries, complete: a.complete && b.complete };
}

/** `a + b` semantics: `a`'s keys keep their values; `b` adds only the keys `a` lacks, after them. */
function plusSets<E extends KeyedEntry>(a: EntrySet<E>, b: EntrySet<E>): EntrySet<E> {
  const inA = new Set(a.entries.map((entry) => entry.key));
  return { entries: [...a.entries, ...b.entries.filter((entry) => !inA.has(entry.key))], complete: a.complete && b.complete };
}

/**
 * Two alternatives (ternary branches, several returns, a key set again inside
 * an `if`): a key in only one of them is conditional; a key in both is
 * combined by `either`.
 */
function unionSets<E extends KeyedEntry>(a: EntrySet<E>, b: EntrySet<E>, either: (a: E, b: E) => E): EntrySet<E> {
  const inA = new Set(a.entries.map((entry) => entry.key));
  const entries = a.entries.map((entry) => {
    const other = b.entries.find((item) => item.key === entry.key);
    return other === undefined ? conditional(entry) : either(entry, other);
  });
  for (const entry of b.entries) if (!inA.has(entry.key)) entries.push(conditional(entry));
  return { entries, complete: a.complete && b.complete };
}

function conditional<E extends KeyedEntry>(entry: E): E {
  return entry.conditional ? entry : { ...entry, conditional: true };
}

const INCOMPLETE = { entries: [], complete: false } as const;

/** The set `method` returns; undefined when no return could be read at all. */
export function returnedEntries<E extends KeyedEntry>(method: SyntaxNode, reader: ArrayReader<E>, depth = 0): EntrySet<E> | undefined {
  const body = field(method, 'body');
  if (body === undefined) return undefined;
  const variables = new Map<string, EntrySet<E>>();
  const returns: (EntrySet<E> | undefined)[] = [];

  const expression = (node: SyntaxNode | undefined, isConditional: boolean): EntrySet<E> | undefined => {
    if (node === undefined) return undefined;
    switch (node.type) {
      case 'parenthesized_expression':
        return expression(namedChildren(node)[0], isConditional);
      case 'array_creation_expression':
        return arrayLiteral(node, isConditional);
      case 'variable_name':
        return variables.get(node.text.replace(/^\$/, ''));
      case 'binary_expression': {
        if (operatorOf(node) !== '+') return undefined;
        const left = expression(field(node, 'left'), isConditional);
        const right = expression(field(node, 'right'), isConditional);
        if (left === undefined || right === undefined) return left ?? right ?? undefined;
        // `+` keeps the left-hand value of a key both sides set.
        return plusSets(left, right);
      }
      case 'conditional_expression': {
        const branches = namedChildren(node).slice(1).map((branch) => expression(branch, isConditional));
        const [a, b] = branches;
        if (a === undefined || b === undefined) return a === undefined && b === undefined ? undefined : { ...(a ?? b as EntrySet<E>), complete: false };
        return unionSets(a, b, reader.either);
      }
      case 'function_call_expression': {
        const name = field(node, 'function')?.text.replace(/^\\/, '').toLowerCase() ?? '';
        if (MERGE_FUNCTIONS.has(name)) return merged(node, isConditional);
        return passedThrough(node, isConditional);
      }
      case 'scoped_call_expression': {
        const scope = field(node, 'scope')?.text.toLowerCase();
        const name = field(node, 'name')?.text ?? '';
        if (scope === 'parent') return reader.parent(name);
        if (scope === 'self' || scope === 'static') return sameClass(name) ?? passedThrough(node, isConditional);
        return passedThrough(node, isConditional);
      }
      case 'member_call_expression': {
        if (field(node, 'object')?.text === '$this') {
          const own = sameClass(field(node, 'name')?.text ?? '');
          if (own !== undefined) return own;
        }
        return passedThrough(node, isConditional);
      }
      default:
        return undefined;
    }
  };

  const sameClass = (name: string): EntrySet<E> | undefined => {
    const target = reader.methods.get(name);
    if (target === undefined || target.id === method.id || depth >= MAX_METHOD_DEPTH) return undefined;
    return returnedEntries(target, reader, depth + 1);
  };

  const merged = (call: SyntaxNode, isConditional: boolean): EntrySet<E> => {
    let result: EntrySet<E> = { entries: [], complete: true };
    for (const argument of argumentsOf(call)) {
      const set = expression(argument.value, isConditional);
      result = set === undefined ? { ...result, complete: false } : mergeSets(result, argument.spread ? { ...set, complete: false } : set);
    }
    return result;
  };

  // A call the reader cannot follow that takes exactly one readable array: assume it extends that array.
  const passedThrough = (call: SyntaxNode, isConditional: boolean): EntrySet<E> | undefined => {
    const readable = argumentsOf(call)
      .map((argument) => expression(argument.value, isConditional))
      .filter((set): set is EntrySet<E> => set !== undefined);
    return readable.length === 1 ? { ...(readable[0] as EntrySet<E>), complete: false } : undefined;
  };

  const arrayLiteral = (node: SyntaxNode, isConditional: boolean): EntrySet<E> => {
    let result: EntrySet<E> = { entries: [], complete: true };
    for (const element of namedChildren(node)) {
      if (element.type !== 'array_element_initializer') continue;
      const parts = namedChildren(element).filter((child) => child.type !== 'comment');
      const spread = parts[0]?.type === 'variadic_unpacking' ? parts[0] : undefined;
      if (spread !== undefined) {
        const set = expression(namedChildren(spread)[0], isConditional);
        result = set === undefined ? { ...result, complete: false } : mergeSets(result, set);
      } else if (parts.length === 2) {
        const key = stringOf(evaluate(parts[0], reader.context));
        result = key === undefined
          ? { ...result, complete: false }
          : mergeSets(result, { entries: [reader.entry(key, parts[1] as SyntaxNode, isConditional)], complete: true });
      } else if (parts.length === 1) {
        const set = reader.positional?.(parts[0] as SyntaxNode, isConditional, (inner) => expression(inner, isConditional));
        result = set === undefined ? { ...result, complete: false } : mergeSets(result, set);
      } else {
        result = { ...result, complete: false };
      }
    }
    return result;
  };

  const assign = (statement: SyntaxNode, isConditional: boolean): void => {
    const node = namedChildren(statement)[0];
    if (node === undefined) return;
    if (node.type === 'assignment_expression' || node.type === 'augmented_assignment_expression') {
      const left = field(node, 'left');
      const right = field(node, 'right');
      if (left === undefined || right === undefined) return;
      if (left.type === 'variable_name') {
        const name = left.text.replace(/^\$/, '');
        const operator = node.type === 'augmented_assignment_expression' ? operatorOf(node) : '=';
        if (operator !== '=' && operator !== '+=') return;
        const value = expression(right, isConditional) ?? INCOMPLETE;
        const previous = variables.get(name);
        if (operator === '+=') variables.set(name, plusSets(previous ?? INCOMPLETE, value));
        else if (!isConditional || previous === undefined) variables.set(name, isConditional ? { ...value, complete: false } : value);
        else variables.set(name, { ...unionSets(previous, value, reader.either), complete: false });
        return;
      }
      if (left.type === 'subscript_expression') {
        const [target, index] = namedChildren(left);
        if (target?.type !== 'variable_name') return;
        const name = target.text.replace(/^\$/, '');
        const previous = variables.get(name) ?? INCOMPLETE;
        const key = index === undefined ? undefined : stringOf(evaluate(index, reader.context));
        if (key === undefined) {
          variables.set(name, { ...previous, complete: false });
          return;
        }
        const added = reader.entry(key, right, isConditional);
        // Set again inside an `if`: the key keeps one of its two values.
        const existing = isConditional ? previous.entries.find((entry) => entry.key === key) : undefined;
        variables.set(name, mergeSets(previous, { entries: [existing === undefined ? added : reader.either(existing, added)], complete: true }));
      }
      return;
    }
  };

  // `unset($rules['x'])`: the key may be gone, so the set is no longer known in full.
  const unset = (statement: SyntaxNode): void => {
    for (const target of namedChildren(statement)) {
      const [variable] = namedChildren(target);
      if (target.type !== 'subscript_expression' || variable?.type !== 'variable_name') continue;
      const name = variable.text.replace(/^\$/, '');
      const previous = variables.get(name);
      if (previous !== undefined) variables.set(name, { ...previous, complete: false });
    }
  };

  const visit = (statement: SyntaxNode, isConditional: boolean): void => {
    if (statement.type === 'return_statement') returns.push(expression(namedChildren(statement)[0], isConditional));
    else if (statement.type === 'expression_statement') assign(statement, isConditional);
    else if (statement.type === 'unset_statement') unset(statement);
  };

  for (const statement of namedChildren(body)) {
    if (BLOCK_TYPES.includes(statement.type)) {
      visit(statement, false);
    } else if (statement.type === 'compound_statement') {
      for (const inner of namedChildren(statement)) visit(inner, false);
    } else {
      // if / foreach / switch / try: every statement inside runs on some paths only.
      for (const inner of descendantsOutsideClosures(statement)) visit(inner, true);
    }
  }
  if (returns.length === 0) return undefined;
  const read = returns.filter((set): set is EntrySet<E> => set !== undefined);
  if (read.length === 0) return undefined;
  const combined = read.slice(1).reduce((all, set) => unionSets(all, set, reader.either), read[0] as EntrySet<E>);
  const result = read.length < returns.length ? { ...combined, complete: false } : combined;
  return result.entries.length === 0 && !result.complete ? undefined : result;
}

/** The operator token of a binary or augmented assignment expression. */
function operatorOf(node: SyntaxNode): string | undefined {
  return children(node).find((child) => !child.isNamed && child.type !== '(' && child.type !== ')')?.type;
}

function descendantsOutsideClosures(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  const walk = (current: SyntaxNode): void => {
    for (const child of namedChildren(current)) {
      if (child.type === 'anonymous_function' || child.type === 'arrow_function') continue;
      if (BLOCK_TYPES.includes(child.type)) out.push(child);
      else walk(child);
    }
  };
  walk(node);
  return out;
}
