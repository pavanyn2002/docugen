import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { ancestor, descendants, field, lineOf, namedChildren, walk } from '../../parse/tree-sitter.js';
import {
  argumentValue,
  attributesOf,
  baseTextsOf,
  compact,
  memberPath,
  modifiersOf,
  namespaceOf,
  nullableDirectives,
  simpleTypeName,
  stringExpr,
  typeText,
} from '../csharp-tree.js';
import type { CsAttribute, NullableDirective, StringExpr } from '../csharp-tree.js';

/**
 * The first of two passes over an EF Core model, on the C# syntax tree.
 *
 * An EF entity is a plain class: nothing on it says "table". What makes it one
 * is a `DbSet<T>` on a context, or a call to `modelBuilder.Entity<T>()`, usually
 * in another file. So this pass records three unjudged things — the classes and
 * their public properties, the sets a context declares, and the fluent
 * configuration written for each entity (as call chains) — and efcore.ts
 * decides what they mean once all of them have been read.
 */

export interface EfProperty {
  readonly name: string;
  /** The type as written, whitespace removed: `string?`, `ICollection<Order>`. */
  readonly type: string;
  readonly attributes: readonly CsAttribute[];
  readonly isStatic: boolean;
  /** EF maps a property by convention only when it can also write it. */
  readonly hasSetter: boolean;
  readonly file: string;
  readonly line: number;
  /**
   * The  state in force at the property, when a directive in the
   * file sets it; otherwise the project's setting applies.
   */
  readonly nullableDirective?: 'enable' | 'disable';
}

export interface EfClass {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  /** Simple names of the base types. */
  readonly bases: readonly string[];
  /**
   * The bases as written, qualifier kept: `Core.Vault.Entities.Cipher`. The
   * qualifier is what tells a base apart from the class itself when both have
   * the same simple name.
   */
  readonly baseTexts: readonly string[];
  /** Declared with type parameters; `Foo` and `Foo<T>` are different classes. */
  readonly isGeneric: boolean;
  readonly isAbstract: boolean;
  readonly attributes: readonly CsAttribute[];
  readonly properties: readonly EfProperty[];
  /** Declared `partial`: other declarations of the name in the same namespace are the same class. */
  readonly isPartial: boolean;
  readonly namespace?: string;
}

export interface EfDbSet {
  readonly entity: string;
  readonly property: string;
  readonly file: string;
  readonly line: number;
}

/** One argument of a fluent call, reduced to the shapes the fluent API is written in. */
export interface FluentArg {
  /** `name: "x"`: the argument name. */
  readonly name?: string;
  /**
   * `string`: a string expression (literal, constant, `nameof`); `member`: a
   * lambda selecting one member (`x => x.Name`); `members`: a lambda building an
   * anonymous object of members (`x => new { x.A, x.B }`); `lambda`: any other
   * lambda; `bool`: `true` / `false`; `other`: anything else.
   */
  readonly kind: 'string' | 'member' | 'members' | 'lambda' | 'bool' | 'other';
  readonly text: string;
  readonly expr: StringExpr;
  readonly member?: string;
  readonly members?: readonly string[];
}

export interface FluentLink {
  /** Method name: `ToTable`, `Property`. */
  readonly name: string;
  /** Type arguments as written, whitespace removed: `int` for `Property<int>(...)`. */
  readonly typeArgs?: string;
  readonly args: readonly FluentArg[];
}

/** One call chain: `b.Property(x => x.Name).HasColumnName("n").IsRequired()`. */
export interface FluentChain {
  /** The identifier the chain starts from (`b`, `modelBuilder`), when it is one. */
  readonly receiver?: string;
  readonly links: readonly FluentLink[];
  readonly line: number;
}

/** Fluent configuration for one entity, as the call chains that make it up. */
export interface EfConfigScope {
  readonly entity: string;
  readonly file: string;
  readonly chains: readonly FluentChain[];
}

/** Every class and record in the file, with its public properties. */
export function scanEfClasses(file: string, root: SyntaxNode): readonly EfClass[] {
  return descendants(root, ['class_declaration', 'record_declaration']).flatMap((decl) => {
    const name = field(decl, 'name')?.text;
    if (name === undefined) return [];
    const baseTexts = baseTextsOf(decl);
    const modifiers = new Set(modifiersOf(decl));
    const namespace = namespaceOf(decl, root);
    const directives = nullableDirectives(root);
    return [
      {
        file,
        name,
        line: lineOf(field(decl, 'name') ?? decl),
        bases: baseTexts.map(simpleTypeName),
        baseTexts,
        isGeneric: namedChildren(decl).some((child) => child.type === 'type_parameter_list'),
        isAbstract: modifiers.has('abstract'),
        attributes: attributesOf(decl),
        properties: readProperties(file, decl, directives),
        isPartial: modifiers.has('partial'),
        ...(namespace === undefined ? {} : { namespace }),
      },
    ];
  });
}

/**
 * Public properties declared directly in the type's body, and the positional
 * parameters of a record, which are public init-only properties.
 */
function readProperties(file: string, decl: SyntaxNode, directives: readonly NullableDirective[]): readonly EfProperty[] {
  const nullableAt = (line: number): Pick<EfProperty, 'nullableDirective'> => {
    const state = directives.filter((directive) => directive.line < line).at(-1)?.state;
    return state === undefined || state === 'restore' ? {} : { nullableDirective: state };
  };
  const properties: EfProperty[] = [];
  if (decl.type === 'record_declaration') {
    const parameters = namedChildren(decl).find((child) => child.type === 'parameter_list');
    for (const parameter of parameters === undefined ? [] : namedChildren(parameters)) {
      const name = field(parameter, 'name')?.text;
      if (parameter.type !== 'parameter' || name === undefined) continue;
      properties.push({
        name: name.replace(/^@/, ''),
        type: typeText(field(parameter, 'type')),
        attributes: attributesOf(parameter),
        isStatic: false,
        hasSetter: true,
        file,
        line: lineOf(parameter),
        ...nullableAt(lineOf(parameter)),
      });
    }
  }
  const body = field(decl, 'body');
  for (const member of body === undefined ? [] : namedChildren(body)) {
    if (member.type !== 'property_declaration') continue;
    const modifiers = namedChildren(member).filter((child) => child.type === 'modifier');
    if (!modifiers.some((modifier) => modifier.text === 'public')) continue;
    const name = field(member, 'name')?.text;
    if (name === undefined) continue;
    const accessors = field(member, 'accessors');
    const accessorText = accessors === undefined ? '' : accessors.text;
    properties.push({
      name: name.replace(/^@/, ''),
      type: typeText(field(member, 'type')),
      attributes: attributesOf(member),
      isStatic: modifiers.some((modifier) => modifier.text === 'static'),
      // `=> expression` has no setter; `{ get; private set; }` and `init` do.
      hasSetter: /\bget\b/.test(accessorText) && /\b(?:set|init)\b/.test(accessorText),
      file,
      line: lineOf(modifiers[0] ?? member),
      ...nullableAt(lineOf(member)),
    });
  }
  return properties;
}

/** `DbSet<T>` properties and fields of every class that derives from a DbContext. */
export function scanDbSets(file: string, root: SyntaxNode): readonly EfDbSet[] {
  const sets: EfDbSet[] = [];
  for (const decl of descendants(root, 'class_declaration')) {
    if (!baseTextsOf(decl).some((base) => /DbContext$/.test(simpleTypeName(base)))) continue;
    const body = field(decl, 'body');
    for (const member of body === undefined ? [] : namedChildren(body)) {
      if (member.type === 'property_declaration') {
        const set = dbSetEntity(field(member, 'type'));
        const name = field(member, 'name')?.text;
        if (set !== undefined && name !== undefined) {
          sets.push({ entity: set.entity, property: name, file, line: set.line });
        }
      } else if (member.type === 'field_declaration') {
        const variables = namedChildren(member).find((child) => child.type === 'variable_declaration');
        const set = dbSetEntity(variables === undefined ? undefined : field(variables, 'type'));
        if (set === undefined || variables === undefined) continue;
        for (const declarator of namedChildren(variables).filter((child) => child.type === 'variable_declarator')) {
          const name = field(declarator, 'name')?.text;
          if (name !== undefined) sets.push({ entity: set.entity, property: name, file, line: set.line });
        }
      }
    }
  }
  return sets;
}

function dbSetEntity(type: SyntaxNode | undefined): { entity: string; line: number } | undefined {
  if (type === undefined) return undefined;
  const generic = type.type === 'qualified_name' ? field(type, 'name') : type;
  if (generic?.type !== 'generic_name' || namedChildren(generic)[0]?.text !== 'DbSet') return undefined;
  const argumentList = namedChildren(generic).find((child) => child.type === 'type_argument_list');
  const args = argumentList === undefined ? [] : namedChildren(argumentList);
  if (args.length !== 1) return undefined;
  return { entity: simpleTypeName(typeText(args[0])), line: lineOf(type) };
}

/** Calls whose lambda configures a different type; their contents are not about this entity. */
const NESTED_BUILDERS: ReadonlySet<string> = new Set(['OwnsOne', 'OwnsMany', 'ComplexProperty', 'UsingEntity']);

/**
 * Fluent configuration, grouped by the entity it is about: the statement that
 * calls `modelBuilder.Entity<T>(...)` (with the statements made later on a
 * variable it is assigned to), and the body of every
 * `IEntityTypeConfiguration<T>` class.
 */
export function scanConfigScopes(file: string, root: SyntaxNode): readonly EfConfigScope[] {
  const scopes: EfConfigScope[] = [];
  const covered: SyntaxNode[] = [];

  for (const call of descendants(root, 'invocation_expression')) {
    const entity = entityCallTarget(call);
    if (entity === undefined) continue;
    if (covered.some((region) => region.startIndex <= call.startIndex && call.endIndex <= region.endIndex)) continue;
    const top = chainTop(call);
    covered.push(top);
    const chains = [...chainsIn(top)];
    // `var eCipher = builder.Entity<Cipher>();` then `eCipher.ToTable(...)`,
    // `eCipher.HasIndex(...)` as separate statements: bitwarden's DbContext
    // configures every entity this way.
    if (top.parent?.type === 'variable_declarator') {
      const variable = field(top.parent, 'name')?.text;
      if (variable !== undefined) chains.push(...variableChains(top, variable));
    }
    scopes.push({ entity, file, chains });
  }

  for (const decl of descendants(root, ['class_declaration', 'record_declaration'])) {
    const body = field(decl, 'body');
    if (body === undefined) continue;
    const list = namedChildren(decl).find((child) => child.type === 'base_list');
    for (const base of list === undefined ? [] : namedChildren(list)) {
      const generic = base.type === 'qualified_name' ? field(base, 'name') : base;
      if (generic?.type !== 'generic_name' || namedChildren(generic)[0]?.text !== 'IEntityTypeConfiguration') continue;
      const argumentList = namedChildren(generic).find((child) => child.type === 'type_argument_list');
      const target = argumentList === undefined ? undefined : namedChildren(argumentList)[0];
      if (target === undefined) continue;
      scopes.push({ entity: simpleTypeName(typeText(target)), file, chains: chainsIn(body) });
    }
  }
  return scopes;
}

/** `X.Entity<T>(...)` or `Entity<T>(...)`: the simple name of T. */
function entityCallTarget(call: SyntaxNode): string | undefined {
  const fn = field(call, 'function');
  const name = fn?.type === 'member_access_expression' ? field(fn, 'name') : fn;
  if (name?.type !== 'generic_name' || namedChildren(name)[0]?.text !== 'Entity') return undefined;
  const argumentList = namedChildren(name).find((child) => child.type === 'type_argument_list');
  const args = argumentList === undefined ? [] : namedChildren(argumentList);
  return args.length === 1 ? simpleTypeName(typeText(args[0])) : undefined;
}

/** The outermost call of the chain a call belongs to: `a.B().C()` for `a.B()`. */
export function chainTop(call: SyntaxNode): SyntaxNode {
  let current = call;
  for (;;) {
    const parent = current.parent;
    if (parent?.type !== 'member_access_expression' || field(parent, 'expression')?.id !== current.id) return current;
    const grand = parent.parent;
    if (grand?.type !== 'invocation_expression' || field(grand, 'function')?.id !== parent.id) return current;
    current = grand;
  }
}

/** Every call chain inside `region`, except what a nested builder (`OwnsOne(..., b => ...)`) configures. */
export function chainsIn(region: SyntaxNode): FluentChain[] {
  const chains: FluentChain[] = [];
  walk(region, (node) => {
    if (node.type === 'argument' && isNestedBuilderArgument(node)) return false;
    if (node.type === 'invocation_expression' && chainTop(node).id === node.id) chains.push(readChain(node));
    return true;
  });
  return chains;
}

/** An argument after the first of an `OwnsOne` / `OwnsMany` / `ComplexProperty` / `UsingEntity` call. */
function isNestedBuilderArgument(argument: SyntaxNode): boolean {
  const list = argument.parent;
  const call = list?.parent;
  if (list === null || list === undefined || call?.type !== 'invocation_expression') return false;
  const name = methodName(field(call, 'function'));
  if (name === undefined || !NESTED_BUILDERS.has(name)) return false;
  const args = namedChildren(list).filter((child) => child.type === 'argument');
  return args[0]?.id !== argument.id;
}

function methodName(fn: SyntaxNode | undefined): string | undefined {
  const name = fn?.type === 'member_access_expression' ? field(fn, 'name') : fn;
  if (name?.type === 'identifier') return name.text;
  if (name?.type === 'generic_name') return namedChildren(name)[0]?.text;
  return undefined;
}

/** Flatten `a.B(x).C<T>(y)` into its receiver and links, in call order. */
export function readChain(top: SyntaxNode): FluentChain {
  const links: FluentLink[] = [];
  let current: SyntaxNode | undefined = top;
  let receiver: string | undefined;
  while (current !== undefined) {
    if (current.type === 'invocation_expression') {
      const fn = field(current, 'function');
      const nameNode = fn?.type === 'member_access_expression' ? field(fn, 'name') : fn;
      const name = methodName(fn);
      const typeArgs =
        nameNode?.type === 'generic_name'
          ? namedChildren(nameNode).find((child) => child.type === 'type_argument_list')
          : undefined;
      links.unshift({
        name: name ?? compact(fn?.text ?? ''),
        ...(typeArgs === undefined ? {} : { typeArgs: typeText(typeArgs).replace(/^<|>$/g, '') }),
        args: fluentArgs(field(current, 'arguments')),
      });
      current = fn?.type === 'member_access_expression' ? field(fn, 'expression') : undefined;
    } else if (current.type === 'member_access_expression') {
      current = field(current, 'expression');
    } else {
      if (current.type === 'identifier') receiver = current.text;
      current = undefined;
    }
  }
  return { ...(receiver === undefined ? {} : { receiver }), links, line: lineOf(top) };
}

function fluentArgs(list: SyntaxNode | undefined): readonly FluentArg[] {
  if (list === undefined) return [];
  return namedChildren(list)
    .filter((child) => child.type === 'argument')
    .map((argument) => {
      const name = field(argument, 'name')?.text;
      const value = argumentValue(argument);
      const base = { ...(name === undefined ? {} : { name }), text: compact(value?.text ?? ''), expr: stringExpr(value) };
      if (value === undefined) return { ...base, kind: 'other' as const };
      if (value.type === 'boolean_literal') return { ...base, kind: 'bool' as const };
      if (value.type === 'lambda_expression') {
        const body = field(value, 'body');
        if (body?.type === 'member_access_expression') {
          const path = memberPath(body);
          if (path !== undefined && path.length === 2) return { ...base, kind: 'member' as const, member: path[1] as string };
        }
        if (body?.type === 'anonymous_object_creation_expression') {
          const members = descendants(body, 'member_access_expression')
            .map((access) => field(access, 'name')?.text)
            .filter((member): member is string => member !== undefined);
          return { ...base, kind: 'members' as const, members };
        }
        return { ...base, kind: 'lambda' as const };
      }
      return { ...base, kind: base.expr.kind === 'unknown' ? ('other' as const) : ('string' as const) };
    });
}

/**
 * Chains after the declaration that start with `variable.`, up to the end of
 * the enclosing block. A reassignment of the variable ends the search.
 */
function variableChains(declaration: SyntaxNode, variable: string): readonly FluentChain[] {
  const block = ancestor(declaration, 'block');
  if (block === undefined) return [];
  const found: FluentChain[] = [];
  let stopped = false;
  walk(block, (node) => {
    if (stopped || node.endIndex <= declaration.endIndex) return false;
    if (node.type === 'assignment_expression' && field(node, 'left')?.text === variable) {
      stopped = true;
      return false;
    }
    if (node.type !== 'expression_statement') return true;
    const expression = namedChildren(node)[0];
    if (expression?.type !== 'invocation_expression') return true;
    const chain = readChain(expression);
    if (chain.receiver !== variable) return true;
    found.push(...chainsIn(node));
    return false;
  });
  return found;
}
