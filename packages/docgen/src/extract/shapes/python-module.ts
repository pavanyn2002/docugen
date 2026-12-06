import fs from 'node:fs/promises';
import path from 'node:path';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { field, lineOf, namedChildren, walk, withTreeSync } from '../../parse/tree-sitter.js';
import { resolvePythonModule } from '../endpoints/python.js';

/**
 * A Python module reduced to what shape resolution reads, copied out of the
 * syntax tree (which is freed at once): imports, classes with their class-level
 * assignments, and decorated functions with their parameters.
 */

/** A call written in the source: `serializers.CharField(required=False)`. */
export interface PyCall {
  /** Callee as written: `serializers.CharField`, `Field`. */
  readonly callee: string;
  readonly args: readonly string[];
  readonly kwargs: ReadonlyMap<string, string>;
}

/** `name: annotation = value` or `name = value` in a class body. */
export interface PyAssignment {
  readonly name: string;
  readonly annotation?: string;
  readonly value?: string;
  readonly call?: PyCall;
  /** For a list or tuple literal value: its string elements, when every element is a string. */
  readonly strings?: readonly string[];
  readonly line: number;
}

export interface PyClass {
  readonly name: string;
  readonly line: number;
  /** Base classes as written, keyword arguments (`metaclass=`) excluded. */
  readonly bases: readonly string[];
  readonly assignments: readonly PyAssignment[];
  /** Methods defined in the body, by name. */
  readonly methods: readonly string[];
  /** `@action(...)` decorators on methods (Django REST framework). */
  readonly actions: readonly PyCall[];
  readonly inner: ReadonlyMap<string, PyClass>;
}

export interface PyParameter {
  readonly name: string;
  readonly annotation?: string;
  readonly default?: string;
}

/** A function and the decorators above it. */
export interface PyFunction {
  readonly name: string;
  /** Lines of each decorator, and of the `def`. */
  readonly lines: readonly number[];
  readonly decorators: readonly PyCall[];
  readonly parameters: readonly PyParameter[];
  readonly returns?: string;
}

export interface PyModule {
  readonly file: string;
  /** Local name → `{ module, name }`; `name` is undefined for `import a.b`. */
  readonly imports: ReadonlyMap<string, { readonly module: string; readonly name?: string }>;
  /** Modules imported with `from x import *`, in order. */
  readonly starImports: readonly string[];
  readonly classes: ReadonlyMap<string, PyClass>;
  readonly functions: readonly PyFunction[];
}

const text = (node: SyntaxNode | undefined | null): string => (node === undefined || node === null ? '' : node.text.replace(/\s+/g, ' ').trim());

function readCall(node: SyntaxNode): PyCall | undefined {
  if (node.type !== 'call') return undefined;
  const args: string[] = [];
  const kwargs = new Map<string, string>();
  for (const argument of namedChildren(field(node, 'arguments') ?? node)) {
    if (argument.type === 'keyword_argument') kwargs.set(text(field(argument, 'name')), text(field(argument, 'value')));
    else if (argument.type !== 'comment') args.push(text(argument));
  }
  return { callee: text(field(node, 'function')), args, kwargs };
}

function stringValue(node: SyntaxNode): string | undefined {
  if (node.type !== 'string') return undefined;
  const parts = namedChildren(node).filter((child) => child.type === 'string_content');
  if (namedChildren(node).some((child) => child.type === 'interpolation')) return undefined;
  return parts.map((part) => part.text).join('');
}

function readAssignment(node: SyntaxNode): PyAssignment | undefined {
  const left = field(node, 'left');
  if (left === undefined || left.type !== 'identifier') return undefined;
  const type = field(node, 'type');
  const right = field(node, 'right');
  const call = right === undefined ? undefined : readCall(right);
  const strings = right !== undefined && (right.type === 'list' || right.type === 'tuple')
    ? namedChildren(right).map(stringValue) : undefined;
  return {
    name: left.text,
    ...(type === undefined ? {} : { annotation: text(type) }),
    ...(right === undefined ? {} : { value: text(right) }),
    ...(call === undefined ? {} : { call }),
    ...(strings !== undefined && strings.every((value): value is string => value !== undefined) ? { strings } : {}),
    line: lineOf(node),
  };
}

function readClass(node: SyntaxNode): PyClass {
  const superclasses = field(node, 'superclasses');
  const bases = superclasses === undefined ? [] : namedChildren(superclasses)
    .filter((base) => base.type !== 'keyword_argument' && base.type !== 'comment')
    .map((base) => text(base));
  const assignments: PyAssignment[] = [];
  const methods: string[] = [];
  const actions: PyCall[] = [];
  const inner = new Map<string, PyClass>();
  for (const statement of namedChildren(field(node, 'body') ?? node)) {
    if (statement.type === 'expression_statement') {
      const assignment = namedChildren(statement)[0];
      const read = assignment?.type === 'assignment' ? readAssignment(assignment) : undefined;
      if (read !== undefined) assignments.push(read);
    } else if (statement.type === 'class_definition') {
      inner.set(text(field(statement, 'name')), readClass(statement));
    } else if (statement.type === 'function_definition') {
      methods.push(text(field(statement, 'name')));
    } else if (statement.type === 'decorated_definition') {
      const definition = field(statement, 'definition');
      if (definition?.type === 'function_definition') methods.push(text(field(definition, 'name')));
      if (definition?.type === 'class_definition') inner.set(text(field(definition, 'name')), readClass(definition));
      for (const decorator of namedChildren(statement).filter((child) => child.type === 'decorator')) {
        const call = namedChildren(decorator)[0];
        const read = call === undefined ? undefined : readCall(call);
        if (read !== undefined && /(^|\.)action$/.test(read.callee)) actions.push({ ...read, kwargs: new Map([...read.kwargs, ['__name__', text(field(definition ?? statement, 'name'))]]) });
      }
    }
  }
  return { name: text(field(node, 'name')), line: lineOf(node), bases, assignments, methods, actions, inner };
}

function readFunction(node: SyntaxNode): PyFunction | undefined {
  const definition = field(node, 'definition');
  if (definition === undefined || definition.type !== 'function_definition') return undefined;
  const decorators: PyCall[] = [];
  const lines: number[] = [];
  for (const decorator of namedChildren(node).filter((child) => child.type === 'decorator')) {
    lines.push(lineOf(decorator));
    const expression = namedChildren(decorator)[0];
    const call = expression === undefined ? undefined : readCall(expression);
    decorators.push(call ?? { callee: text(expression), args: [], kwargs: new Map() });
  }
  lines.push(lineOf(definition));
  const parameters: PyParameter[] = [];
  for (const parameter of namedChildren(field(definition, 'parameters') ?? definition)) {
    if (parameter.type === 'identifier') parameters.push({ name: parameter.text });
    else if (parameter.type === 'typed_parameter') {
      const name = namedChildren(parameter).find((child) => child.type === 'identifier');
      parameters.push({ name: text(name), annotation: text(field(parameter, 'type')) });
    } else if (parameter.type === 'default_parameter' || parameter.type === 'typed_default_parameter') {
      const type = field(parameter, 'type');
      parameters.push({ name: text(field(parameter, 'name')), ...(type === undefined ? {} : { annotation: text(type) }), default: text(field(parameter, 'value')) });
    }
  }
  const returns = field(definition, 'return_type');
  return { name: text(field(definition, 'name')), lines, decorators, parameters, ...(returns === undefined ? {} : { returns: text(returns) }) };
}

function readImports(root: SyntaxNode): { imports: Map<string, { module: string; name?: string }>; stars: string[] } {
  const out = new Map<string, { module: string; name?: string }>();
  const stars: string[] = [];
  for (const statement of namedChildren(root)) {
    if (statement.type === 'import_from_statement') {
      const module = text(field(statement, 'module_name'));
      if (namedChildren(statement).some((child) => child.type === 'wildcard_import')) stars.push(module);
      for (const name of statement.childrenForFieldName('name')) {
        if (name === null) continue;
        if (name.type === 'aliased_import') out.set(text(field(name, 'alias')), { module, name: text(field(name, 'name')) });
        else out.set(name.text, { module, name: name.text });
      }
    } else if (statement.type === 'import_statement') {
      for (const name of statement.childrenForFieldName('name')) {
        if (name === null) continue;
        if (name.type === 'aliased_import') out.set(text(field(name, 'alias')), { module: text(field(name, 'name')) });
        else out.set(name.text.split('.')[0] as string, { module: name.text.split('.')[0] as string });
      }
    }
  }
  return { imports: out, stars };
}

/** Parse one file into plain data. The grammar must be loaded (`loadGrammar('python')`). */
export function readPyModule(file: string, source: string): PyModule {
  return withTreeSync('python', source, (root) => {
    const classes = new Map<string, PyClass>();
    for (const statement of namedChildren(root)) {
      const node = statement.type === 'decorated_definition' ? field(statement, 'definition') : statement;
      if (node?.type === 'class_definition') classes.set(text(field(node, 'name')), readClass(node));
    }
    const functions: PyFunction[] = [];
    walk(root, (node) => {
      if (node.type !== 'decorated_definition') return;
      const read = readFunction(node);
      if (read !== undefined) functions.push(read);
    });
    const { imports, stars } = readImports(root);
    return { file, imports, starImports: stars, classes, functions };
  });
}

/** Loads and caches Python modules, and follows imports between them. */
export class PyProject {
  private readonly modules = new Map<string, PyModule | undefined>();

  constructor(private readonly root: string, readonly files: ReadonlySet<string>) {}

  async module(file: string): Promise<PyModule | undefined> {
    if (this.modules.has(file)) return this.modules.get(file);
    let module: PyModule | undefined;
    try {
      module = readPyModule(file, await fs.readFile(path.join(this.root, file), 'utf8'));
    } catch {
      module = undefined;
    }
    this.modules.set(file, module);
    return module;
  }

  /** The class `name` refers to from `module` (`Item`, `schemas.Item`), following imports and package re-exports. */
  async findClass(module: PyModule, name: string, hops = 0): Promise<{ module: PyModule; cls: PyClass } | undefined> {
    if (hops > 8) return undefined;
    const parts = name.split('.');
    if (parts.length === 1) {
      const local = module.classes.get(name);
      if (local !== undefined) return { module, cls: local };
      const imported = module.imports.get(name);
      if (imported !== undefined) {
        if (imported.name === undefined) return undefined;
        // `from pkg import Item`: Item is in pkg (or pkg/__init__.py re-exports it).
        const target = resolvePythonModule(module.file, imported.module, this.files);
        const next = target === undefined ? undefined : await this.module(target);
        return next === undefined ? undefined : this.findClass(next, imported.name, hops + 1);
      }
      // `from .serializers_.sites import *` (netbox's api/serializers.py).
      for (const star of module.starImports) {
        const target = resolvePythonModule(module.file, star, this.files);
        const next = target === undefined ? undefined : await this.module(target);
        const found = next === undefined ? undefined : await this.findClass(next, name, hops + 1);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    // `schemas.Item` with `from app import schemas` or `import app.schemas as schemas`.
    const head = module.imports.get(parts[0] as string);
    if (head === undefined) return undefined;
    const specifier = head.name === undefined ? head.module : `${head.module}${head.module.endsWith('.') ? '' : '.'}${head.name}`;
    const target = resolvePythonModule(module.file, [specifier, ...parts.slice(1, -1)].join('.'), this.files);
    const next = target === undefined ? undefined : await this.module(target);
    return next === undefined ? undefined : this.findClass(next, parts[parts.length - 1] as string, hops + 1);
  }
}
