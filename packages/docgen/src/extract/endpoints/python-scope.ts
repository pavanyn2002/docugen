import path from 'node:path';
import { loadGrammar } from '../../parse/tree-sitter.js';
import { readRepoText } from '../../util/repo-files.js';
import { resolvePythonModule } from './python.js';
import { callArguments, parametersOf, readPythonTree, within } from './python-tree.js';
import type { PyNode } from './python-tree.js';

/**
 * What a Python name refers to, followed through the repository.
 *
 * Given `Depends(auth.require_role("admin"))`, a reader has to find the
 * function that call returns: through imports and their aliases, re-exports,
 * `import *`, module-level variables, classes and instances, and functions that
 * return other functions. Nothing is executed. Anything that cannot be followed
 * says why, and code outside the repository is reported by its full name.
 */

/** Files larger than this are generated; parsing them is not worth it. */
const MAX_FILE_CHARS = 2 * 1024 * 1024;
/** Longest chain of names, imports and returned values followed for one expression. */
const MAX_HOPS = 24;

type Binding =
  | { readonly kind: 'definition'; readonly node: PyNode; readonly scope: PyScope }
  | { readonly kind: 'value'; readonly node: PyNode; readonly scope: PyScope }
  | { readonly kind: 'import'; readonly module: string; readonly name?: string }
  /** A parameter whose argument is not known. */
  | { readonly kind: 'parameter' }
  /** Bound more than once, so which value holds is not known statically. */
  | { readonly kind: 'ambiguous' };

export interface PyScope {
  readonly file: string;
  readonly parent?: PyScope;
  readonly bindings: ReadonlyMap<string, Binding>;
  /** Modules imported with `*`, in order. Module scopes only. */
  readonly stars: readonly string[];
  /** The class whose method this scope is the body of. */
  readonly owner?: PyClassTarget;
}

export interface PyFunctionTarget {
  readonly kind: 'function';
  readonly name: string;
  readonly node: PyNode;
  /** Scope the function is defined in, holding a factory's arguments when it was returned by one. */
  readonly scope: PyScope;
  readonly owner?: PyClassTarget;
}

export interface PyClassTarget {
  readonly kind: 'class';
  readonly name: string;
  readonly node: PyNode;
  readonly scope: PyScope;
}

export type PyTarget =
  | PyFunctionTarget
  | PyClassTarget
  | { readonly kind: 'instance'; readonly cls: PyClassTarget; readonly call: PyNode; readonly scope: PyScope }
  | { readonly kind: 'value'; readonly node: PyNode; readonly scope: PyScope }
  /**
   * Not defined in the repository: a package's name (`jwt.decode`), `()` after
   * each call (`fastapi.security.HTTPBearer()`), or a repository package that
   * has no file of its own. `call` is the last call, to read its arguments.
   */
  | { readonly kind: 'external'; readonly name: string; readonly from: string; readonly call?: PyNode; readonly scope?: PyScope }
  | { readonly kind: 'unknown'; readonly reason: string };

const unknown = (reason: string): PyTarget => ({ kind: 'unknown', reason });

const BUILTINS: ReadonlySet<string> = new Set([
  'abs', 'all', 'any', 'bool', 'bytes', 'callable', 'dict', 'enumerate', 'filter', 'float', 'format', 'frozenset', 'getattr',
  'hasattr', 'hash', 'hex', 'id', 'int', 'isinstance', 'issubclass', 'iter', 'len', 'list', 'map', 'max', 'min', 'next', 'object',
  'open', 'print', 'property', 'range', 'repr', 'reversed', 'round', 'set', 'setattr', 'sorted', 'staticmethod', 'str', 'sum',
  'super', 'tuple', 'type', 'vars', 'zip', 'Exception', 'BaseException', 'ValueError', 'TypeError', 'KeyError', 'IndexError',
  'RuntimeError', 'NotImplementedError', 'AttributeError', 'LookupError', 'AssertionError', 'OSError', 'IOError', 'TimeoutError',
  'ConnectionError', 'PermissionError', 'FileNotFoundError', 'StopIteration', 'StopAsyncIteration', 'ArithmeticError', 'ZeroDivisionError',
]);

export class PythonWorld {
  private readonly scopes = new Map<string, PyScope | undefined>();

  constructor(
    private readonly root: string,
    private readonly files: ReadonlySet<string>,
  ) {}

  private readonly trees = new Map<string, PyNode>();

  /** The file's syntax tree, or undefined when it cannot be read. */
  async tree(file: string): Promise<PyNode | undefined> {
    await this.module(file);
    return this.trees.get(file);
  }

  /** The module-level scope of a repository file. */
  async module(file: string): Promise<PyScope | undefined> {
    if (this.scopes.has(file)) return this.scopes.get(file);
    let scope: PyScope | undefined;
    try {
      await loadGrammar('python');
      const text = await readRepoText(path.join(this.root, file));
      if (text.length <= MAX_FILE_CHARS) {
        const tree = readPythonTree(text);
        this.trees.set(file, tree);
        scope = readBindings(tree.kids, { file });
      }
    } catch {
      scope = undefined;
    }
    this.scopes.set(file, scope);
    return scope;
  }

  /** The scope of a function's body: its parameters, imports, assignments and nested functions. */
  bodyScope(target: PyFunctionTarget, call?: { readonly node: PyNode; readonly scope: PyScope }): PyScope {
    const bound = new Map<string, Binding>();
    const parameters = parametersOf(target.node);
    const offset = implicitParameters(target);
    const given = call === undefined ? undefined : callArguments(call.node);
    parameters.forEach((parameter, index) => {
      const argument = given?.keywords.get(parameter.name) ?? (index < offset ? undefined : given?.positional[index - offset]);
      if (argument !== undefined && call !== undefined && argument.type !== 'list_splat' && argument.type !== 'dictionary_splat') {
        bound.set(parameter.name, { kind: 'value', node: argument, scope: call.scope });
      } else if (given !== undefined && parameter.default !== undefined) {
        bound.set(parameter.name, { kind: 'value', node: parameter.default, scope: target.scope });
      } else bound.set(parameter.name, { kind: 'parameter' });
    });
    return readBindings(target.node.field('body')?.kids ?? [], {
      file: target.scope.file,
      parent: target.scope,
      ...(target.owner === undefined ? {} : { owner: target.owner }),
      bound,
    });
  }

  /** What the expression evaluates to, as far as it can be followed. */
  async resolve(node: PyNode, scope: PyScope, hops = 0): Promise<PyTarget> {
    if (hops > MAX_HOPS) return unknown(`\`${clip(node.text)}\` leads through too many names to follow`);
    switch (node.type) {
      case 'identifier':
        return this.lookup(node.text, scope, hops + 1);
      case 'attribute': {
        const object = node.field('object');
        const name = node.field('attribute')?.text;
        if (object === undefined || name === undefined) return unknown(`\`${clip(node.text)}\` could not be read`);
        return this.member(await this.resolve(object, scope, hops + 1), name, hops + 1);
      }
      case 'subscript': {
        // `Generic[int](...)`: the subscript only gives type arguments.
        const value = node.field('value');
        const target = value === undefined ? undefined : await this.resolve(value, scope, hops + 1);
        const alias = target?.kind === 'external' && target.name.endsWith('.Annotated');
        return (target?.kind === 'class' || target?.kind === 'external') && !alias ? target : { kind: 'value', node, scope };
      }
      case 'parenthesized_expression':
      case 'await': {
        const inner = node.kids[0];
        return inner === undefined ? unknown('empty expression') : this.resolve(inner, scope, hops + 1);
      }
      case 'lambda':
        return { kind: 'function', name: 'lambda', node, scope };
      case 'conditional_expression':
        return unknown(`\`${clip(node.text)}\` is chosen at runtime`);
      case 'call': {
        const callee = node.field('function');
        if (callee === undefined) return unknown('call without a callee');
        const target = await this.resolve(callee, scope, hops + 1);
        if (target.kind === 'class') return { kind: 'instance', cls: target, call: node, scope };
        if (target.kind === 'external') {
          // `functools.partial(f, x)` and `functools.wraps(...)` keep the function they are given.
          const wrapped = target.name === 'functools.partial' ? callArguments(node).positional[0] : undefined;
          if (wrapped !== undefined) return this.resolve(wrapped, scope, hops + 1);
          return { kind: 'external', name: `${target.name}()`, from: target.from, call: node, scope };
        }
        if (target.kind === 'function') return this.returned(target, { node, scope }, hops + 1);
        if (target.kind === 'instance') {
          const method = await this.method(target.cls, '__call__', hops + 1);
          return method?.kind === 'function' ? this.returned(method, { node, scope }, hops + 1) : unknown(`what \`${clip(node.text)}\` returns could not be read`);
        }
        return target.kind === 'unknown' ? target : unknown(`what \`${clip(node.text)}\` returns could not be read`);
      }
      default:
        return { kind: 'value', node, scope };
    }
  }

  /** What a call to `target` returns, when it returns one thing. */
  async returned(target: PyFunctionTarget, call: { readonly node: PyNode; readonly scope: PyScope }, hops = 0): Promise<PyTarget> {
    const values = this.returnValues(target);
    const body = this.bodyScope(target, call);
    if (values.length !== 1) {
      return unknown(`\`${target.name}\` ${values.length === 0 ? 'returns nothing' : 'returns one of several values'}, so what \`${clip(call.node.text)}\` gives could not be read`);
    }
    return this.resolve(values[0] as PyNode, body, hops + 1);
  }

  /** Expressions a function or lambda returns, `None` left out. */
  returnValues(target: PyFunctionTarget): readonly PyNode[] {
    const body = target.node.field('body');
    if (body === undefined) return [];
    if (target.node.type === 'lambda') return [body];
    return [...within(body)]
      .filter((node) => node.type === 'return_statement')
      .map((node) => node.kids[0])
      .filter((value): value is PyNode => value !== undefined && value.type !== 'none');
  }

  async lookup(name: string, from: PyScope, hops = 0): Promise<PyTarget> {
    if (hops > MAX_HOPS) return unknown(`\`${name}\` leads through too many names to follow`);
    for (let scope: PyScope | undefined = from; scope !== undefined; scope = scope.parent) {
      const binding = scope.bindings.get(name);
      if (binding !== undefined) return this.bound(binding, name, scope, hops + 1);
      for (const star of scope.stars) {
        const file = this.moduleFile(scope.file, star);
        const module = file === undefined ? undefined : await this.module(file);
        if (module === undefined) continue;
        const found = await this.lookup(name, module, hops + 1);
        if (found.kind !== 'unknown' && !(found.kind === 'external' && found.name.startsWith('builtins.'))) return found;
      }
      if (scope.parent === undefined) {
        if (BUILTINS.has(name)) return { kind: 'external', name: `builtins.${name}`, from: scope.file };
        return unknown(`\`${name}\` is not defined or imported in ${scope.file}`);
      }
    }
    return unknown(`\`${name}\` is not defined`);
  }

  private async bound(binding: Binding, name: string, scope: PyScope, hops: number): Promise<PyTarget> {
    if (binding.kind === 'parameter') return unknown(`\`${name}\` is a parameter whose value is not known statically`);
    if (binding.kind === 'ambiguous') return unknown(`\`${name}\` is assigned in more than one place in ${scope.file}`);
    if (binding.kind === 'value') return this.resolve(binding.node, binding.scope, hops + 1);
    if (binding.kind === 'definition') {
      const kind = binding.node.type === 'class_definition' ? 'class' : 'function';
      return { kind, name, node: binding.node, scope: binding.scope };
    }
    if (binding.name === undefined) return { kind: 'external', name: binding.module, from: scope.file };
    const file = this.moduleFile(scope.file, binding.module);
    if (file !== undefined) {
      const module = await this.module(file);
      if (module === undefined) return unknown(`${file} could not be read`);
      if (module.bindings.has(binding.name) || module.stars.length > 0) {
        const found = await this.lookup(binding.name, module, hops + 1);
        if (found.kind !== 'unknown' || module.bindings.has(binding.name)) return found;
      }
    }
    const spec = `${binding.module}${binding.module.endsWith('.') ? '' : '.'}${binding.name}`;
    if (this.moduleFile(scope.file, spec) !== undefined) return { kind: 'external', name: spec, from: scope.file };
    if (file !== undefined) return unknown(`\`${binding.name}\` is imported from ${file}, which does not define it`);
    if (binding.module.startsWith('.')) return unknown(`\`${binding.name}\` is imported from \`${binding.module}\`, which was not found in this repository`);
    return { kind: 'external', name: spec, from: scope.file };
  }

  /** `target.name`. */
  async member(target: PyTarget, name: string, hops = 0): Promise<PyTarget> {
    if (hops > MAX_HOPS) return unknown(`\`${name}\` leads through too many names to follow`);
    if (target.kind === 'unknown') return target;
    if (target.kind === 'external') {
      if (target.name.includes('()')) return { kind: 'external', name: `${target.name}.${name}`, from: target.from };
      // The name may be a module of this repository, or a package holding one.
      const file = this.moduleFile(target.from, target.name);
      const module = file === undefined ? undefined : await this.module(file);
      const spec = `${target.name}${target.name.endsWith('.') ? '' : '.'}${name}`;
      if (module !== undefined && (module.bindings.has(name) || module.stars.length > 0)) {
        const found = await this.lookup(name, module, hops + 1);
        if (found.kind !== 'unknown' || module.bindings.has(name)) return found;
      }
      if (file !== undefined && this.moduleFile(target.from, spec) === undefined) return unknown(`${file} does not define \`${name}\``);
      return { kind: 'external', name: spec, from: target.from };
    }
    if (target.kind === 'class' || target.kind === 'instance') {
      const cls = target.kind === 'class' ? target : target.cls;
      return (await this.method(cls, name, hops + 1)) ?? unknown(`\`${name}\` was not found on class \`${cls.name}\``);
    }
    return unknown(`\`.${name}\` of a computed value could not be read`);
  }

  /** The method or class attribute `name`, looked up through base classes in the repository. */
  async method(cls: PyClassTarget, name: string, hops = 0): Promise<PyTarget | undefined> {
    for (const ancestor of (await this.lineage(cls, hops)).classes) {
      const binding = classBindings(ancestor).bindings.get(name);
      if (binding === undefined) continue;
      if (binding.kind === 'definition' && binding.node.type === 'function_definition') {
        return { kind: 'function', name: `${ancestor.name}.${name}`, node: binding.node, scope: ancestor.scope, owner: cls };
      }
      return this.bound(binding, name, ancestor.scope, hops + 1);
    }
    return undefined;
  }

  /** The class and its base classes in the repository, nearest first, and the bases that are outside it. */
  async lineage(cls: PyClassTarget, hops = 0): Promise<{ readonly classes: readonly PyClassTarget[]; readonly external: readonly string[]; readonly unresolved: readonly string[] }> {
    const classes: PyClassTarget[] = [];
    const external: string[] = [];
    const unresolved: string[] = [];
    const queue: PyClassTarget[] = [cls];
    while (queue.length > 0 && classes.length < 32) {
      const current = queue.shift() as PyClassTarget;
      if (classes.some((seen) => seen.node === current.node)) continue;
      classes.push(current);
      for (const base of current.node.field('superclasses')?.kids ?? []) {
        if (base.type === 'keyword_argument') continue;
        const target = await this.resolve(base, current.scope, hops + 1);
        if (target.kind === 'class') queue.push(target);
        else if (target.kind === 'external') external.push(target.name);
        else unresolved.push(clip(base.text));
      }
    }
    return { classes, external, unresolved };
  }

  /** The repository file a module name refers to from `fromFile`. */
  private moduleFile(fromFile: string, specifier: string): string | undefined {
    const direct = resolvePythonModule(fromFile, specifier, this.files);
    if (direct !== undefined || specifier.startsWith('.')) return direct;
    // The import root is a directory above the importing file: `services/api/src`
    // holds the package `app` that services/api/src/app/main.py imports from.
    for (let dir = path.posix.dirname(fromFile); dir !== '.' && dir !== '/'; dir = path.posix.dirname(dir)) {
      const base = `${dir}/${specifier.split('.').join('/')}`;
      for (const candidate of [`${base}.py`, `${base}/__init__.py`]) if (this.files.has(candidate)) return candidate;
    }
    return undefined;
  }
}

/** The names a class body binds: methods, nested classes and class attributes. */
export function classBindings(cls: PyClassTarget): PyScope {
  return readBindings(cls.node.field('body')?.kids ?? [], { file: cls.scope.file, parent: cls.scope });
}

/** Decorator expressions on a definition. */
export function decoratorsOf(definition: PyNode): readonly PyNode[] {
  const wrapper = definition.parent;
  if (wrapper?.type !== 'decorated_definition') return [];
  return wrapper.kids.filter((kid) => kid.type === 'decorator').flatMap((kid) => kid.kids.slice(0, 1));
}

/** A method's first parameter is the instance or class, which a call does not pass. */
export function implicitParameters(target: PyFunctionTarget): 0 | 1 {
  return target.owner !== undefined && !decoratorsOf(target.node).some((decorator) => decorator.text === 'staticmethod') ? 1 : 0;
}

export function clip(text: string, limit = 80): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function readBindings(
  statements: readonly PyNode[],
  at: { readonly file: string; readonly parent?: PyScope; readonly owner?: PyClassTarget; readonly bound?: ReadonlyMap<string, Binding> },
): PyScope {
  const bindings = new Map<string, Binding>(at.bound ?? []);
  const conditional = new Set<string>();
  const stars: string[] = [];
  const scope: PyScope = {
    file: at.file,
    ...(at.parent === undefined ? {} : { parent: at.parent }),
    ...(at.owner === undefined ? {} : { owner: at.owner }),
    bindings,
    stars,
  };
  const bind = (name: string, binding: Binding, nested: boolean): void => {
    // The last of several plain bindings wins, as at runtime. When one of them
    // sits in an `if` or `try`, which one holds is not known.
    const already = bindings.has(name);
    if (nested) conditional.add(name);
    bindings.set(name, already && conditional.has(name) ? { kind: 'ambiguous' } : binding);
  };
  const read = (node: PyNode, nested: boolean): void => {
    switch (node.type) {
      case 'decorated_definition': {
        const definition = node.field('definition');
        if (definition !== undefined) read(definition, nested);
        return;
      }
      case 'function_definition':
      case 'class_definition': {
        const name = node.field('name')?.text;
        if (name !== undefined) bind(name, { kind: 'definition', node, scope }, nested);
        return;
      }
      case 'expression_statement':
        for (const kid of node.kids) read(kid, nested);
        return;
      case 'assignment': {
        const left = node.field('left');
        const right = node.field('right');
        if (left?.type === 'identifier' && right !== undefined) bind(left.text, { kind: 'value', node: right, scope }, nested);
        else if (left !== undefined && left.type !== 'identifier') {
          for (const target of within(left)) if (target.type === 'identifier' && target.parent?.type !== 'attribute') bind(target.text, { kind: 'ambiguous' }, nested);
        }
        return;
      }
      case 'type_alias_statement': {
        const name = node.field('left')?.text;
        const value = node.field('right');
        if (name !== undefined && value !== undefined) bind(name.replace(/\[.*$/s, ''), { kind: 'value', node: value, scope }, nested);
        return;
      }
      case 'import_from_statement': {
        const module = node.field('module_name')?.text ?? '';
        if (node.kids.some((kid) => kid.type === 'wildcard_import')) stars.push(module);
        for (const item of node.fieldAll('name')) {
          const imported = (item.type === 'aliased_import' ? item.field('name') : item)?.text ?? '';
          const local = (item.type === 'aliased_import' ? item.field('alias') : item)?.text ?? '';
          bind(local, { kind: 'import', module: module.replace(/\s+/g, ''), name: imported }, nested);
        }
        return;
      }
      case 'import_statement':
        for (const item of node.fieldAll('name')) {
          if (item.type === 'aliased_import') bind(item.field('alias')?.text ?? '', { kind: 'import', module: item.field('name')?.text ?? '' }, nested);
          else {
            // `import app.auth` binds `app`; several such imports bind the same package.
            const head = item.text.split('.')[0] as string;
            if (bindings.get(head)?.kind !== 'import') bind(head, { kind: 'import', module: head }, nested);
          }
        }
        return;
      case 'if_statement':
      case 'try_statement':
      case 'with_statement':
      case 'for_statement':
      case 'while_statement':
      case 'elif_clause':
      case 'else_clause':
      case 'except_clause':
      case 'finally_clause':
      case 'block':
        for (const kid of node.kids) read(kid, nested || node.type !== 'block');
        return;
      default:
    }
  };
  for (const statement of statements) read(statement, false);
  return scope;
}
