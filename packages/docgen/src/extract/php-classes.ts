import fs from 'node:fs';
import path from 'node:path';
import type { SyntaxNode } from '../parse/tree-sitter.js';
import { field, namedChildren, withTreeSync } from '../parse/tree-sitter.js';
import { compareStrings } from '../util/sort.js';
import { evaluate, importsOf, namespaceOf, normalisePath, resolveClassName } from './php-tree.js';
import type { PhpEvalContext, PhpValue } from './php-tree.js';

/**
 * Finding a PHP class's file the way Composer's PSR-4 autoloader does, and
 * reading what other readers need from a class: its parent, and the literal
 * value of a class constant (`User::ROLE_ADMIN`).
 *
 * Files are read lazily and synchronously, only inside the repository, and
 * cached; nothing is executed.
 */

export type Psr4Map = readonly (readonly [prefix: string, dir: string])[];

/** PSR-4 prefixes from composer.json `autoload`, longest first. `fallback` when none are declared. */
export function readPsr4(composerText: string, appDir: string, fallback: Psr4Map): Psr4Map {
  const inApp = (relative: string): string => normalisePath(appDir === '' ? relative : `${appDir}/${relative}`) + '/';
  let declared: (readonly [string, string])[] = [];
  try {
    const composer: unknown = JSON.parse(composerText);
    const autoload = (composer as { autoload?: { 'psr-4'?: Record<string, unknown> } }).autoload?.['psr-4'];
    if (autoload !== undefined && autoload !== null && typeof autoload === 'object') {
      for (const [prefix, dirs] of Object.entries(autoload)) {
        for (const dir of Array.isArray(dirs) ? dirs : [dirs]) {
          if (typeof dir === 'string') declared.push([prefix, inApp(dir)]);
        }
      }
    }
  } catch {
    // No or invalid composer.json: the framework's default mapping stands.
  }
  if (declared.length === 0) declared = [...fallback];
  return declared.sort((a, b) => b[0].length - a[0].length || compareStrings(a[0], b[0]) || compareStrings(a[1], b[1]));
}

export interface ClassFacts {
  readonly file: string;
  /** Fully qualified parent class, when the class extends one. */
  readonly parent?: string;
  readonly abstract: boolean;
}

export class PhpClassLocator {
  private readonly texts = new Map<string, string | undefined>();
  private readonly facts = new Map<string, ClassFacts | undefined>();
  private readonly constants = new Map<string, PhpValue | undefined>();

  constructor(
    private readonly root: string,
    private readonly psr4: Psr4Map,
    preloaded: ReadonlyMap<string, string> = new Map(),
  ) {
    for (const [file, text] of preloaded) this.texts.set(file, text);
  }

  /** Text of a repo-relative file, or undefined when absent or outside the repository. */
  read(file: string): string | undefined {
    const normal = normalisePath(file);
    if (this.texts.has(normal)) return this.texts.get(normal);
    let text: string | undefined;
    const absolute = path.resolve(this.root, normal);
    if (normal.length > 0 && !path.relative(this.root, absolute).startsWith('..')) {
      try {
        text = fs.readFileSync(absolute, 'utf8');
      } catch {
        text = undefined;
      }
    }
    this.texts.set(normal, text);
    return text;
  }

  /** The repo-relative file declaring a class, through PSR-4. */
  fileOf(className: string): string | undefined {
    for (const [prefix, dir] of this.psr4) {
      if (!className.startsWith(prefix)) continue;
      const file = `${dir}${className.slice(prefix.length).replace(/\\/g, '/')}.php`;
      if (this.read(file) !== undefined) return file;
    }
    return undefined;
  }

  /** Parent and abstractness of a class in the repository. */
  factsOf(className: string): ClassFacts | undefined {
    if (this.facts.has(className)) return this.facts.get(className);
    this.facts.set(className, undefined);
    const file = this.fileOf(className);
    const text = file === undefined ? undefined : this.read(file);
    if (file === undefined || text === undefined) return undefined;
    const facts = withTreeSync('php', text, (root) => {
      const declaration = classDeclaration(root, className);
      if (declaration === undefined) return undefined;
      const parentName = parentNameOf(declaration);
      const context = { namespace: namespaceOf(root), imports: importsOf(root), self: className };
      const parent = parentName === undefined ? undefined : resolveClassName(parentName, context);
      const result: ClassFacts = {
        file,
        ...(parent === undefined ? {} : { parent }),
        abstract: declaration.children.some((child) => child?.type === 'abstract_modifier'),
      };
      return result;
    });
    this.facts.set(className, facts);
    return facts;
  }

  /**
   * True when the class, or a parent the repository holds, extends one of
   * `targets` (fully qualified). A parent outside the repository that is not a
   * target ends the search with false.
   */
  extendsAny(className: string, targets: ReadonlySet<string>): boolean {
    const seen = new Set<string>();
    let current: string | undefined = className;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const facts = this.factsOf(current);
      if (facts?.parent === undefined) return false;
      if (targets.has(facts.parent)) return true;
      current = facts.parent;
    }
    return false;
  }

  /** The literal value of `Class::NAME`, through parents in the repository. */
  constantOf(className: string, name: string): PhpValue | undefined {
    const key = `${className}::${name}`;
    if (this.constants.has(key)) return this.constants.get(key);
    this.constants.set(key, undefined);
    const file = this.fileOf(className);
    const text = file === undefined ? undefined : this.read(file);
    if (file === undefined || text === undefined) return undefined;
    const value = withTreeSync('php', text, (root): PhpValue | undefined => {
      const declaration = classDeclaration(root, className) ?? interfaceDeclaration(root, className);
      if (declaration === undefined) return undefined;
      const context: PhpEvalContext = {
        file,
        appDir: '',
        namespace: namespaceOf(root),
        imports: importsOf(root),
        env: new Map(),
        self: className,
        classConstant: (owner, constant) => this.constantOf(owner, constant),
      };
      for (const element of declaration.descendantsOfType('const_element')) {
        if (element === null) continue;
        const [constName, valueNode] = namedChildren(element);
        if (constName?.text !== name) continue;
        const result = evaluate(valueNode, context);
        return result.kind === 'unknown' ? undefined : stripNodes(result);
      }
      const parentName = parentNameOf(declaration);
      const parent = parentName === undefined ? undefined : resolveClassName(parentName, context);
      return parent === undefined ? undefined : this.constantOf(parent, name);
    });
    this.constants.set(key, value);
    return value;
  }
}

/** Constant values must outlive the tree: keep only plain data. */
function stripNodes(value: PhpValue): PhpValue | undefined {
  switch (value.kind) {
    case 'closure':
    case 'unknown':
      return undefined;
    case 'array': {
      const items = [];
      for (const item of value.items) {
        const plain = stripNodes(item.value);
        const key = item.key === undefined ? undefined : stripNodes(item.key);
        if (plain === undefined || (item.key !== undefined && key === undefined)) return undefined;
        items.push({ ...(key === undefined ? {} : { key }), value: plain });
      }
      return { kind: 'array', items };
    }
    default:
      return value;
  }
}

/** The class declaration of `className` (by short name) in a file. */
export function classDeclaration(root: SyntaxNode, className: string): SyntaxNode | undefined {
  const short = className.split('\\').pop();
  for (const node of root.descendantsOfType(['class_declaration', 'enum_declaration'])) {
    if (node !== null && field(node, 'name')?.text === short) return node;
  }
  return undefined;
}

function interfaceDeclaration(root: SyntaxNode, className: string): SyntaxNode | undefined {
  const short = className.split('\\').pop();
  for (const node of root.descendantsOfType(['interface_declaration', 'trait_declaration'])) {
    if (node !== null && field(node, 'name')?.text === short) return node;
  }
  return undefined;
}

/** The parent class as written in `extends`. */
export function parentNameOf(declaration: SyntaxNode): string | undefined {
  const base = namedChildren(declaration).find((child) => child.type === 'base_clause');
  return base === undefined ? undefined : namedChildren(base)[0]?.text;
}
