import { field, namedChildren, withTreeSync } from '../../parse/tree-sitter.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { argumentsOf, expr } from './aspnet-syntax.js';
import type { CsArg, CsAttribute, CsExpr, CsFile, CsFunction, CsType } from './aspnet-syntax.js';

/**
 * Routing attributes a project defines itself.
 *
 * ASP.NET Core takes routes from any attribute that implements
 * `IRouteTemplateProvider` or `IActionHttpMethodProvider`, or derives from
 * `HttpGetAttribute` and its siblings:
 *
 *     class V3ApiControllerAttribute(string resource = "[controller]") : VersionedApiControllerAttribute(3, resource)
 *     class RestGetByIdAttribute : Attribute, IActionHttpMethodProvider, IRouteTemplateProvider
 *
 * What such an attribute means is read from its class: the `Template` and
 * `HttpMethods` it defines, computed from the arguments it is used with. Each
 * use is then given the standard attributes it stands for, so every reader
 * after this one sees ordinary `[Route]` and `[HttpGet]`. A template that
 * cannot be computed becomes one that cannot be resolved, and is reported.
 */

interface AttributeClass {
  readonly name: string;
  readonly bases: readonly string[];
  readonly constructors: readonly { readonly params: readonly { readonly name: string; readonly fallback?: CsExpr }[]; readonly baseArgs?: readonly CsArg[]; readonly sets: ReadonlyMap<string, CsExpr> }[];
  readonly properties: ReadonlyMap<string, CsExpr>;
}

interface Meaning {
  /** Undefined when the attribute has no template at all. */
  readonly template?: CsExpr;
  readonly methods: readonly string[] | 'unknown';
  readonly apiController: boolean;
  /** It takes part in routing. */
  readonly routes: boolean;
}

const UNKNOWN: CsExpr = { k: 'other', inner: [] };
const VERBS: ReadonlyMap<string, string> = new Map(['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options'].map((verb) => [`Http${verb}`, verb.toUpperCase()]));
const ATTRIBUTE_CLASS = /\bclass\s+\w+Attribute\b/;
const strip = (name: string): string => (name.length > 9 && name.endsWith('Attribute') ? name.slice(0, -9) : name);

/** Files that declare an attribute class, among those worth parsing for endpoints. */
export function expandCustomAttributes(files: readonly CsFile[], sources: readonly (readonly [string, string])[]): readonly CsFile[] {
  const classes = new Map<string, AttributeClass | undefined>();
  for (const [, text] of sources) {
    if (!ATTRIBUTE_CLASS.test(text)) continue;
    for (const found of readAttributeClasses(text)) classes.set(strip(found.name), classes.has(strip(found.name)) ? undefined : found);
  }
  if (classes.size === 0) return files;

  const expand = (attributes: readonly CsAttribute[]): readonly CsAttribute[] => {
    if (!attributes.some((attribute) => classes.get(attribute.name) !== undefined)) return attributes;
    return attributes.flatMap((attribute) => {
      const declared = classes.get(attribute.name);
      const meaning = declared === undefined ? undefined : meaningOf(classes, declared, attribute.args, 0);
      return meaning === undefined || !meaning.routes ? [attribute] : [...standard(attribute, meaning), attribute];
    });
  };
  const method = (fn: CsFunction): CsFunction => {
    const attributes = expand(fn.attributes);
    return attributes === fn.attributes ? fn : { ...fn, attributes };
  };
  const type = (item: CsType): CsType => ({ ...item, attributes: expand(item.attributes), methods: item.methods.map(method) });
  return files.map((file) => ({ ...file, types: file.types.map(type) }));
}

function standard(attribute: CsAttribute, meaning: Meaning): CsAttribute[] {
  const args: readonly CsArg[] = meaning.template === undefined ? [] : [{ value: meaning.template }];
  const make = (name: string, own: readonly CsArg[] = args): CsAttribute => ({ ...attribute, name, generic: [], args: own });
  const routing = meaning.methods === 'unknown'
    ? [make('AcceptVerbs', [{ value: UNKNOWN }])]
    : meaning.methods.length === 0
    ? meaning.template === undefined ? [] : [make('Route')]
    : [...VERBS].filter(([, verb]) => meaning.methods.includes(verb)).map(([name]) => make(name));
  return meaning.apiController ? [make('ApiController', []), ...routing] : routing;
}

function meaningOf(classes: ReadonlyMap<string, AttributeClass | undefined>, declared: AttributeClass, args: readonly CsArg[], depth: number): Meaning {
  // `[X("a", Name = "b")]`: `=` sets a property, `name:` fills a parameter.
  const constructor = declared.constructors.find((item) => positionalCount(args, item.params) <= item.params.length) ?? declared.constructors[0];
  const env = new Map<string, CsExpr>();
  const positional = args.filter((arg) => arg.name === undefined);
  constructor?.params.forEach((param, index) => {
    const given = args.find((arg) => arg.name === param.name) ?? positional[index];
    env.set(param.name, given?.value ?? param.fallback ?? UNKNOWN);
  });
  const fill = (value: CsExpr | undefined, level = 0): CsExpr | undefined => (value === undefined ? undefined : substitute(value, env, level));
  const properties = new Map<string, CsExpr>();
  for (const [name, value] of constructor?.sets ?? []) properties.set(name, value);
  for (const [name, value] of declared.properties) if (!properties.has(name)) properties.set(name, value);
  for (const arg of args) if (arg.name !== undefined && !env.has(arg.name)) properties.set(arg.name, arg.value);
  for (const [name, value] of properties) if (!env.has(name)) env.set(name, value);

  let inherited: Meaning = { methods: [], apiController: false, routes: false };
  const base = declared.bases[0] === undefined ? undefined : strip(declared.bases[0]);
  const baseArgs = (constructor?.baseArgs ?? []).map((arg) => ({ ...arg, value: fill(arg.value) ?? UNKNOWN }));
  if (base !== undefined) {
    const verb = VERBS.get(base);
    const template = baseArgs.find((arg) => arg.name === undefined || arg.name === 'template')?.value;
    const own = classes.get(base);
    if (verb !== undefined || base === 'Route') inherited = { ...(template === undefined ? {} : { template }), methods: verb === undefined ? [] : [verb], apiController: false, routes: true };
    else if (base === 'ApiController') inherited = { methods: [], apiController: true, routes: true };
    else if (own !== undefined && own !== declared && depth < 6) inherited = meaningOf(classes, own, baseArgs, depth + 1);
  }

  const provides = (name: string): boolean => declared.bases.some((item) => item === name);
  const isTemplate = provides('IRouteTemplateProvider');
  const isMethods = provides('IActionHttpMethodProvider');
  const template = isTemplate ? fill(properties.get('Template') ?? UNKNOWN) : inherited.template;
  const methods = isMethods ? methodNames(fill(properties.get('HttpMethods'))) : inherited.methods;
  // `public string Template => null`: it takes part, but adds nothing to the path.
  const nothing = template?.k === 'name' && template.path.join('.') === 'null';
  return {
    ...(template === undefined || nothing ? {} : { template }),
    methods,
    apiController: inherited.apiController || provides('IApiBehaviorMetadata'),
    routes: inherited.routes || isTemplate || isMethods || provides('IApiBehaviorMetadata'),
  };
}

function positionalCount(args: readonly CsArg[], params: readonly { readonly name: string }[]): number {
  return args.filter((arg) => arg.name === undefined || params.some((param) => param.name === arg.name)).length;
}

function methodNames(value: CsExpr | undefined): readonly string[] | 'unknown' {
  const items = value?.k === 'array' ? value.items : value?.k === 'new' ? value.items : undefined;
  if (items === undefined || items.length === 0) return 'unknown';
  const names = items.map((item) => (item.k === 'str' ? item.value.toUpperCase() : undefined));
  return names.every((name): name is string => name !== undefined && [...VERBS.values()].includes(name)) ? names : 'unknown';
}

/** Put the known values in place of the names that stand for them. */
function substitute(value: CsExpr, env: ReadonlyMap<string, CsExpr>, level: number): CsExpr {
  if (level > 8) return UNKNOWN;
  const next = (item: CsExpr): CsExpr => substitute(item, env, level + 1);
  switch (value.k) {
    case 'name': {
      const name = value.path.length === 1 ? value.path[0] : value.path.length === 2 && value.path[0] === 'this' ? value.path[1] : undefined;
      const known = name === undefined ? undefined : env.get(name);
      return known === undefined || known === value ? value : next(known);
    }
    case 'int':
      return { k: 'str', value: String(value.value) };
    case 'interp':
      return { k: 'interp', parts: value.parts.map((part) => (typeof part === 'string' ? part : next(part))) };
    case 'binary':
      return { ...value, left: next(value.left), right: next(value.right) };
    default:
      return value;
  }
}

function readAttributeClasses(text: string): readonly AttributeClass[] {
  return withTreeSync('c_sharp', text, (root) =>
    root.descendantsOfType('class_declaration').flatMap((node) => {
      const name = node === null ? undefined : field(node, 'name')?.text;
      return node === null || name === undefined || !name.endsWith('Attribute') ? [] : [readClass(node, name)];
    }));
}

function readClass(node: SyntaxNode, name: string): AttributeClass {
  const children = namedChildren(node);
  const baseList = children.find((child) => child.type === 'base_list');
  const bases: string[] = [];
  let primaryArgs: readonly CsArg[] | undefined;
  for (const base of baseList === undefined ? [] : namedChildren(baseList)) {
    // `class X(string a) : Base(3, a)` writes the base arguments in the base list.
    if (base.type === 'argument_list') { primaryArgs = argumentsOf(base); continue; }
    const type = base.type === 'primary_constructor_base_type' ? (namedChildren(base)[0] ?? base) : base;
    if (type !== base) primaryArgs = argumentsOf(namedChildren(base).find((child) => child.type === 'argument_list'));
    bases.push(type.text.replace(/<[\s\S]*$/, '').split('.').pop()?.trim() ?? type.text);
  }
  const constructors: AttributeClass['constructors'][number][] = [];
  const properties = new Map<string, CsExpr>();
  const primary = children.find((child) => child.type === 'parameter_list');
  if (primary !== undefined || primaryArgs !== undefined) constructors.push({ params: parameters(primary), ...(primaryArgs === undefined ? {} : { baseArgs: primaryArgs }), sets: new Map() });
  const body = field(node, 'body');
  for (const member of body === undefined ? [] : namedChildren(body)) {
    if (member.type === 'property_declaration') {
      const property = field(member, 'name')?.text;
      const value = propertyValue(member);
      if (property !== undefined && value !== undefined) properties.set(property, value);
    } else if (member.type === 'constructor_declaration') {
      const initializer = namedChildren(member).find((child) => child.type === 'constructor_initializer');
      const isBase = initializer !== undefined && /^:\s*base\b/.test(initializer.text);
      const sets = new Map<string, CsExpr>();
      for (const assignment of member.descendantsOfType('assignment_expression')) {
        const left = assignment === null ? undefined : field(assignment, 'left');
        const right = assignment === null ? undefined : field(assignment, 'right');
        if (left === undefined || right === undefined) continue;
        const target = left.text.replace(/^this\./, '');
        // Set twice, or under a condition: not one value.
        const straight = assignment?.parent?.type === 'expression_statement' && assignment.parent.parent?.parent?.id === member.id || assignment?.parent?.type === 'arrow_expression_clause';
        sets.set(target, sets.has(target) || !straight ? UNKNOWN : expr(right));
      }
      constructors.push({
        params: parameters(field(member, 'parameters')),
        ...(isBase ? { baseArgs: argumentsOf(namedChildren(initializer).find((child) => child.type === 'argument_list')) } : {}),
        sets,
      });
    }
  }
  return { name, bases, constructors, properties };
}

function parameters(list: SyntaxNode | undefined): AttributeClass['constructors'][number]['params'] {
  return (list === undefined ? [] : namedChildren(list)).filter((child) => child.type === 'parameter').map((param) => {
    const name = field(param, 'name');
    const at = param.children.findIndex((child) => child?.type === '=');
    const fallback = at === -1 ? undefined : param.children.slice(at + 1).find((child): child is SyntaxNode => child !== null && child.isNamed);
    return { name: name?.text ?? '', ...(fallback === undefined ? {} : { fallback: expr(fallback) }) };
  });
}

/** `=> value`, `{ get; } = value`, or `get => value` / `get { return value; }`. */
function propertyValue(member: SyntaxNode): CsExpr | undefined {
  const children = member.children.filter((child): child is SyntaxNode => child !== null);
  const arrow = member.descendantsOfType('arrow_expression_clause')[0];
  if (arrow !== undefined && arrow !== null) return expr(namedChildren(arrow)[0] ?? arrow);
  const at = children.findIndex((child) => child.type === '=');
  if (at !== -1) {
    const value = children.slice(at + 1).find((child) => child.isNamed);
    return value === undefined ? undefined : expr(value);
  }
  const returned = member.descendantsOfType('return_statement');
  const value = returned.length === 1 && returned[0] ? namedChildren(returned[0])[0] : undefined;
  return value === undefined ? undefined : expr(value);
}
