import type { Gap } from '../../types/core.js';
import type { ShapeRef } from '../../types/entries.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import { parentNameOf } from '../php-classes.js';
import type { PhpClassLocator } from '../php-classes.js';
import { argumentAt, attributesOf, docCommentOf, evaluate, importsOf, namespaceOf, resolveClassName, stringListOf, stringOf, variableCallChain } from '../php-tree.js';
import type { PhpArgument, PhpAttribute, PhpEvalContext, PhpValue } from '../php-tree.js';
import { annotationArgument, annotationMap, annotationString, annotationStrings, parseAnnotations } from './symfony-annotations.js';
import type { Annotation, AnnotationValue } from './symfony-annotations.js';
import type { LocalizedPath } from './symfony-config.js';

/**
 * Symfony controllers: `#[Route]` attributes (and `@Route` annotations) on a
 * class and its methods, read the way Symfony's AttributeClassLoader does.
 * A class-level route is a prefix (path, name, requirements, defaults,
 * methods) for every routed method, including public methods inherited from
 * a parent the repository holds; an invokable class with a class-level route
 * and no routed method is routed to `__invoke`. Abstract classes are skipped.
 *
 * Guards come from `#[IsGranted]` (Symfony 6.2+ and SensioFrameworkExtraBundle),
 * `#[Security]`, their annotation forms, and an unconditional
 * `$this->denyAccessUnlessGranted(...)` at the top of the action.
 */

export interface AttributeRoute {
  readonly className: string;
  /** The explicit route name, with the class-level name prefix; undefined when Symfony would generate one. */
  readonly name?: string;
  readonly method: string;
  readonly paths: LocalizedPath;
  readonly methods: readonly string[];
  readonly requirements: ReadonlyMap<string, string>;
  readonly defaults: ReadonlyMap<string, string>;
  readonly guards: readonly string[];
  readonly conditional: boolean;
  /** The route attribute or annotation. */
  readonly file: string;
  readonly line: number;
  readonly handler: { readonly file: string; readonly line: number };
  readonly requestShape?: ShapeRef;
}

const ROUTE_NAMESPACES = ['Symfony\\Component\\Routing\\Attribute\\', 'Symfony\\Component\\Routing\\Annotation\\'];
const GUARD_NAMESPACES = ['Symfony\\Component\\Security\\Http\\Attribute\\', 'Sensio\\Bundle\\FrameworkExtraBundle\\Configuration\\'];
const FOS_REST = 'FOS\\RestBundle\\Controller\\Annotations\\';
/** FOSRestBundle attributes that declare routes. */
const FOS_REST_ROUTES: ReadonlySet<string> = new Set(['Route', 'Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options', 'Link', 'Unlink', 'Copy', 'Lock', 'Unlock', 'Move', 'Mkcol', 'PropFind', 'PropPatch']);
const API_PLATFORM = ['ApiPlatform\\Metadata\\', 'ApiPlatform\\Core\\Annotation\\'];

/** A route declaration on one class or method, before class globals are applied. */
interface Declared {
  readonly paths: LocalizedPath;
  readonly name?: string;
  readonly methods: readonly string[];
  readonly requirements: ReadonlyMap<string, string>;
  readonly defaults: ReadonlyMap<string, string>;
  readonly conditional: boolean;
  /** `env:` other than prod: the route exists only in that environment. */
  readonly env?: string;
  readonly line: number;
}

interface MethodFacts {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly routes: readonly Declared[];
  readonly guards: readonly string[];
  readonly requestShape?: ShapeRef;
  readonly isPublic: boolean;
}

interface ClassFacts {
  readonly className: string;
  readonly file: string;
  readonly abstract: boolean;
  readonly parent?: string;
  readonly classRoute?: Declared;
  readonly classRoutes: readonly Declared[];
  readonly guards: readonly string[];
  readonly methods: readonly MethodFacts[];
}

export class SymfonyControllers {
  readonly gaps: Gap[] = [];
  private readonly classes = new Map<string, ClassFacts | undefined>();

  constructor(private readonly locator: PhpClassLocator) {}

  /** Routes declared by the classes in `file`. */
  routesOf(file: string): readonly AttributeRoute[] {
    const text = this.locator.read(file);
    if (text === undefined || !/Route|Rest\\|ApiResource/.test(text)) return [];
    const classNames = withTreeSync('php', text, (root) => {
      const syntax = syntaxErrorGap('endpoints', file, root, 'Routes');
      if (syntax !== undefined) this.gaps.push(syntax);
      const namespace = namespaceOf(root);
      return descendants(root, 'class_declaration')
        .map((node) => field(node, 'name')?.text)
        .filter((name): name is string => name !== undefined)
        .map((name) => [namespace, name].filter((part) => part.length > 0).join('\\'));
    });
    const routes: AttributeRoute[] = [];
    for (const className of classNames) routes.push(...this.routesOfClass(className, file));
    return routes;
  }

  /**
   * The handler, guards and request shape of `Class::method` for a route
   * declared in configuration: `#[IsGranted]` applies however the route was declared.
   */
  action(className: string, method: string): { handler?: { file: string; line: number }; guards: readonly string[]; requestShape?: ShapeRef } {
    const facts = this.facts(className);
    if (facts === undefined) return { guards: [] };
    const found = this.methodsOf(facts).find((candidate) => candidate.name === method);
    if (found === undefined) return { guards: facts.guards };
    return {
      handler: { file: found.file, line: found.line },
      guards: [...new Set([...facts.guards, ...found.guards])],
      ...(found.requestShape === undefined ? {} : { requestShape: found.requestShape }),
    };
  }

  private routesOfClass(className: string, file: string): readonly AttributeRoute[] {
    const facts = this.facts(className, file);
    if (facts === undefined || facts.abstract) return [];
    const globals = facts.classRoute;
    const methods = this.methodsOf(facts);
    const routes: AttributeRoute[] = [];
    for (const method of methods) {
      for (const declared of method.routes) {
        if (declared.env !== undefined) {
          this.gaps.push({
            extractor: 'endpoints',
            kind: 'symfony-route-env-skipped',
            message: `The route on ${className}::${method.name} exists only in the '${declared.env}' environment, so it is not documented.`,
            source: { file: method.file, line: declared.line },
          });
          continue;
        }
        routes.push(this.combine(facts, globals, declared, method));
      }
    }
    // An invokable controller whose only route is on the class.
    if (routes.length === 0 && facts.classRoutes.length > 0) {
      const invoke = methods.find((method) => method.name === '__invoke');
      if (invoke !== undefined) for (const declared of facts.classRoutes) routes.push(this.combine(facts, undefined, declared, invoke));
    }
    return routes;
  }

  private combine(facts: ClassFacts, globals: Declared | undefined, declared: Declared, method: MethodFacts): AttributeRoute {
    const paths = new Map<string, string>();
    const prefixes = globals?.paths ?? new Map([['', '']]);
    for (const [locale, path] of declared.paths) {
      for (const [prefixLocale, prefix] of prefixes) {
        if (locale !== '' && prefixLocale !== '' && locale !== prefixLocale) continue;
        paths.set(locale === '' ? prefixLocale : locale, prefix + path);
      }
    }
    return {
      className: facts.className,
      ...(declared.name === undefined ? {} : { name: (globals?.name ?? '') + declared.name }),
      method: method.name,
      paths,
      methods: [...new Set([...(globals?.methods ?? []), ...declared.methods])],
      requirements: new Map([...(globals?.requirements ?? []), ...declared.requirements]),
      defaults: new Map([...(globals?.defaults ?? []), ...declared.defaults]),
      guards: [...new Set([...facts.guards, ...method.guards])],
      conditional: declared.conditional || globals?.conditional === true,
      file: method.file,
      line: declared.line,
      handler: { file: method.file, line: method.line },
      ...(method.requestShape === undefined ? {} : { requestShape: method.requestShape }),
    };
  }

  /** Public methods, the class's own first, then those inherited from parents in the repository. */
  private methodsOf(facts: ClassFacts): readonly MethodFacts[] {
    const methods = new Map<string, MethodFacts>();
    const seen = new Set<string>();
    let current: ClassFacts | undefined = facts;
    while (current !== undefined && !seen.has(current.className)) {
      seen.add(current.className);
      for (const method of current.methods) if (!methods.has(method.name) && method.isPublic) methods.set(method.name, method);
      current = current.parent === undefined ? undefined : this.facts(current.parent);
    }
    return [...methods.values()];
  }

  private facts(className: string, knownFile?: string): ClassFacts | undefined {
    if (this.classes.has(className)) return this.classes.get(className);
    this.classes.set(className, undefined);
    const file = knownFile ?? this.locator.fileOf(className);
    const text = file === undefined ? undefined : this.locator.read(file);
    if (file === undefined || text === undefined) return undefined;
    const facts = withTreeSync('php', text, (root) => this.readClass(root, className, file));
    this.classes.set(className, facts);
    return facts;
  }

  private readClass(root: SyntaxNode, className: string, file: string): ClassFacts | undefined {
    const short = className.split('\\').pop();
    const declaration = descendants(root, 'class_declaration').find((node) => field(node, 'name')?.text === short);
    if (declaration === undefined) return undefined;
    const context: PhpEvalContext = {
      file,
      appDir: '',
      namespace: namespaceOf(root),
      imports: importsOf(root),
      env: new Map(),
      self: className,
      classConstant: (owner, constant) => this.locator.constantOf(owner, constant),
    };
    const full = (written: string): string => resolveClassName(written, context) ?? written;
    const inNamespace = (written: string, namespaces: readonly string[]): boolean => namespaces.some((namespace) => full(written).startsWith(namespace));
    const shortName = (written: string): string => full(written).split('\\').pop() as string;

    const attributes = attributesOf(declaration);
    const annotations = annotationsOf(declaration);
    this.reportUnread(className, file, declaration, attributes, inNamespace, shortName);

    const classRoutes = [
      ...attributes.filter((attribute) => shortName(attribute.name) === 'Route' && inNamespace(attribute.name, ROUTE_NAMESPACES)).map((attribute) => this.fromAttribute(attribute, context, file, className)),
      ...annotations.filter((item) => isAnnotation(item.annotation, 'Route', ROUTE_NAMESPACES, context)).map((item) => this.fromAnnotation(item.annotation, item.line, context, file, className)),
    ].filter((route): route is Declared => route !== undefined);

    const body = field(declaration, 'body');
    const methods: MethodFacts[] = [];
    for (const member of body === undefined ? [] : namedChildren(body)) {
      if (member.type !== 'method_declaration') continue;
      const nameNode = field(member, 'name');
      if (nameNode === undefined) continue;
      const modifiers = member.children.filter((child): child is SyntaxNode => child !== null && child.type === 'visibility_modifier');
      const isPublic = modifiers.length === 0 || modifiers.some((modifier) => modifier.text === 'public');
      const isStatic = member.children.some((child) => child?.type === 'static_modifier');
      const methodAttributes = attributesOf(member);
      const methodAnnotations = annotationsOf(member);
      const routes = [
        ...methodAttributes.filter((attribute) => shortName(attribute.name) === 'Route' && inNamespace(attribute.name, ROUTE_NAMESPACES)).map((attribute) => this.fromAttribute(attribute, context, file, className)),
        ...methodAnnotations
          .filter((item) => isAnnotation(item.annotation, 'Route', ROUTE_NAMESPACES, context))
          .map((item) => this.fromAnnotation(item.annotation, item.line, context, file, className, methodAnnotations.map((other) => other.annotation))),
      ].filter((route): route is Declared => route !== undefined);
      methods.push({
        name: nameNode.text,
        file,
        line: lineOf(nameNode),
        routes,
        guards: [
          ...this.guards(methodAttributes, methodAnnotations, context, file, className, inNamespace, shortName),
          ...deniedUnlessGranted(member, context),
        ],
        ...requestShapeOf(member, context, this.locator),
        isPublic: isPublic && !isStatic,
      });
    }

    const parentName = parentNameOf(declaration);
    const parent = parentName === undefined ? undefined : resolveClassName(parentName, context);
    return {
      className,
      file,
      abstract: declaration.children.some((child) => child?.type === 'abstract_modifier'),
      ...(parent === undefined ? {} : { parent }),
      ...(classRoutes[0] === undefined ? {} : { classRoute: classRoutes[0] }),
      classRoutes,
      guards: this.guards(attributes, annotations, context, file, className, inNamespace, shortName),
      methods,
    };
  }

  private reportUnread(
    className: string,
    file: string,
    declaration: SyntaxNode,
    attributes: readonly PhpAttribute[],
    inNamespace: (written: string, namespaces: readonly string[]) => boolean,
    shortName: (written: string) => string,
  ): void {
    const all = [...attributes, ...descendants(declaration, 'method_declaration').flatMap((method) => attributesOf(method))];
    // Only FOSRest's own route attributes declare routes; QueryParam, RequestParam and View sit beside a Symfony #[Route].
    const rest = all.find((attribute) => inNamespace(attribute.name, [FOS_REST]) && FOS_REST_ROUTES.has(shortName(attribute.name)));
    if (rest !== undefined) {
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'symfony-route-declaration-not-read',
        message: `${className} declares routes with FOSRestBundle attributes (#[${rest.name}]), which are not read, so those routes are not documented.`,
        source: { file, line: lineOf(rest.node) },
      });
    }
    const apiResource = attributes.find((attribute) => inNamespace(attribute.name, API_PLATFORM) && shortName(attribute.name) === 'ApiResource');
    if (apiResource !== undefined) {
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'symfony-api-platform-not-read',
        message: `${className} is an API Platform resource (#[ApiResource]); the operations API Platform generates for it are not documented.`,
        source: { file, line: lineOf(apiResource.node) },
      });
    }
  }

  private fromAttribute(attribute: PhpAttribute, context: PhpEvalContext, file: string, className: string): Declared | undefined {
    const value = (name: string, position: number): PhpValue | undefined => {
      const argument: PhpArgument | undefined = argumentAt(attribute.args, position, name);
      return argument === undefined ? undefined : evaluate(argument.value, context);
    };
    const pathValue = value('path', 0) ?? value('localizedPaths', 99);
    const paths = pathValue === undefined ? new Map([['', '']]) : phpPaths(pathValue);
    const methodsValue = value('methods', 6);
    const methods = methodsValue === undefined ? [] : stringListOf(methodsValue);
    const env = value('env', 14);
    const nameValue = value('name', 1);
    const name = nameValue === undefined ? undefined : stringOf(nameValue);
    const envName = env === undefined ? undefined : stringOf(env);
    if (paths === undefined || methods === undefined || (env !== undefined && envName === undefined)) {
      this.unreadable(className, file, attribute.node);
      return undefined;
    }
    return {
      paths,
      methods: methods.map((method) => method.toUpperCase()),
      requirements: phpStringMap(value('requirements', 2)),
      defaults: phpStringMap(value('defaults', 4)),
      conditional: value('condition', 8) !== undefined || value('host', 5) !== undefined,
      ...(envName === undefined || envName === 'prod' ? {} : { env: envName }),
      ...(name === undefined ? {} : { name }),
      line: lineOf(attribute.node),
    };
  }

  private fromAnnotation(
    annotation: Annotation,
    line: number,
    _context: PhpEvalContext,
    file: string,
    className: string,
    siblings: readonly Annotation[] = [],
  ): Declared | undefined {
    const pathValue = annotationArgument(annotation.args, 'path', 0) ?? annotationArgument(annotation.args, 'value');
    const paths = pathValue === undefined ? new Map([['', '']]) : annotationPaths(pathValue);
    const methodsValue = annotationArgument(annotation.args, 'methods');
    // SensioFrameworkExtraBundle's @Method beside @Route.
    const methodAnnotation = siblings.find((other) => other.name.split('\\').pop() === 'Method');
    const sensioMethods = methodAnnotation === undefined ? [] : annotationStrings(annotationArgument(methodAnnotation.args, 'methods', 0));
    const methods = methodsValue === undefined ? [] : annotationStrings(methodsValue);
    if (paths === undefined || methods === undefined || sensioMethods === undefined) {
      this.unreadable(className, file, undefined, line);
      return undefined;
    }
    return {
      paths,
      methods: [...methods, ...sensioMethods].map((method) => method.toUpperCase()),
      requirements: annotationMap(annotationArgument(annotation.args, 'requirements')) ?? new Map(),
      defaults: annotationMap(annotationArgument(annotation.args, 'defaults')) ?? new Map(),
      conditional: annotationArgument(annotation.args, 'condition') !== undefined || annotationArgument(annotation.args, 'host') !== undefined,
      ...(annotationString(annotationArgument(annotation.args, 'name')) === undefined ? {} : { name: annotationString(annotationArgument(annotation.args, 'name')) as string }),
      line,
    };
  }

  private unreadable(className: string, file: string, node: SyntaxNode | undefined, line?: number): void {
    this.gaps.push({
      extractor: 'endpoints',
      kind: 'symfony-route-path-unresolved',
      message: `A route on ${className} has a path or methods that are not literals, so it is not documented.`,
      source: { file, line: node === undefined ? (line ?? 1) : lineOf(node) },
    });
  }

  private guards(
    attributes: readonly PhpAttribute[],
    annotations: readonly { annotation: Annotation; line: number }[],
    context: PhpEvalContext,
    file: string,
    className: string,
    inNamespace: (written: string, namespaces: readonly string[]) => boolean,
    shortName: (written: string) => string,
  ): string[] {
    const labels: string[] = [];
    const unreadable = (line: number, what: string): void => {
      this.gaps.push({
        extractor: 'endpoints',
        kind: 'symfony-guard-unresolved',
        message: `${className} declares ${what} with a value that is not a literal, so the guard is not listed on its routes.`,
        source: { file, line },
      });
    };
    for (const attribute of attributes) {
      if (!inNamespace(attribute.name, GUARD_NAMESPACES)) continue;
      const kind = shortName(attribute.name);
      if (kind === 'IsGranted') {
        const label = isGrantedLabel(argumentAt(attribute.args, 0, 'attribute'), argumentAt(attribute.args, 1, 'subject'), context);
        if (label === undefined) unreadable(lineOf(attribute.node), '#[IsGranted]');
        else labels.push(label);
      } else if (kind === 'Security') {
        const expression = argumentAt(attribute.args, 0, 'expression');
        const text = expression === undefined ? undefined : stringOf(evaluate(expression.value, context));
        if (text === undefined) unreadable(lineOf(attribute.node), '#[Security]');
        else labels.push(`security: ${text}`);
      }
    }
    for (const { annotation, line } of annotations) {
      if (isAnnotation(annotation, 'IsGranted', GUARD_NAMESPACES, context)) {
        const attributeName = annotationString(annotationArgument(annotation.args, 'attributes', 0) ?? annotationArgument(annotation.args, 'value'));
        const subject = annotationString(annotationArgument(annotation.args, 'subject'));
        if (attributeName === undefined) unreadable(line, '@IsGranted');
        else labels.push(`is-granted: ${attributeName}${subject === undefined ? '' : ` (subject: ${subject})`}`);
      } else if (isAnnotation(annotation, 'Security', GUARD_NAMESPACES, context)) {
        const expression = annotationString(annotationArgument(annotation.args, 'expression', 0) ?? annotationArgument(annotation.args, 'value'));
        if (expression === undefined) unreadable(line, '@Security');
        else labels.push(`security: ${expression}`);
      }
    }
    return labels;
  }
}

function isAnnotation(annotation: Annotation, short: string, namespaces: readonly string[], context: PhpEvalContext): boolean {
  if (annotation.name.split('\\').pop() !== short) return false;
  const full = resolveClassName(annotation.name, context) ?? annotation.name;
  return namespaces.some((namespace) => full.startsWith(namespace));
}

function annotationsOf(declaration: SyntaxNode): readonly { annotation: Annotation; line: number }[] {
  const comment = docCommentOf(declaration);
  if (comment === undefined || !comment.includes('@')) return [];
  const previous = declaration.previousNamedSibling;
  const firstLine = previous === null ? lineOf(declaration) : lineOf(previous);
  const result: { annotation: Annotation; line: number }[] = [];
  for (const annotation of parseAnnotations(comment)) {
    if (annotation.args === undefined) continue;
    result.push({ annotation, line: firstLine + annotation.lineOffset });
  }
  return result;
}

/** `#[IsGranted('ROLE_ADMIN')]`, `#[IsGranted('edit', subject: 'post')]`, `#[IsGranted(new Expression('...'))]`. */
function isGrantedLabel(attribute: PhpArgument | undefined, subject: PhpArgument | undefined, context: PhpEvalContext): string | undefined {
  if (attribute === undefined) return undefined;
  let name = stringOf(evaluate(attribute.value, context));
  if (name === undefined && attribute.value.type === 'object_creation_expression') {
    const created = namedChildren(attribute.value).find((child) => child.type === 'name' || child.type === 'qualified_name')?.text;
    const args = namedChildren(attribute.value).find((child) => child.type === 'arguments');
    const first = args === undefined ? undefined : namedChildren(args)[0];
    const expression = first === undefined ? undefined : stringOf(evaluate(namedChildren(first)[0], context));
    if (created?.split('\\').pop() === 'Expression' && expression !== undefined) name = `expression(${expression})`;
  }
  if (name === undefined) return undefined;
  const subjectValue = subject === undefined ? undefined : evaluate(subject.value, context);
  const subjectText = subjectValue === undefined ? undefined : (stringOf(subjectValue) ?? stringListOf(subjectValue)?.join(', '));
  return `is-granted: ${name}${subjectText === undefined ? '' : ` (subject: ${subjectText})`}`;
}

/** `$this->denyAccessUnlessGranted('ROLE_ADMIN')` as a statement of the action body itself, not inside a branch. */
function deniedUnlessGranted(method: SyntaxNode, context: PhpEvalContext): readonly string[] {
  const body = field(method, 'body');
  const labels: string[] = [];
  for (const statement of body === undefined ? [] : namedChildren(body)) {
    if (statement.type !== 'expression_statement') continue;
    const call = namedChildren(statement)[0];
    const chain = call === undefined ? undefined : variableCallChain(call);
    const link = chain?.links[0];
    if (chain?.variable !== 'this' || link?.name !== 'denyAccessUnlessGranted' || chain.links.length !== 1) continue;
    const label = isGrantedLabel(argumentAt(link.args, 0, 'attribute'), undefined, context);
    if (label !== undefined) labels.push(label);
  }
  return labels;
}

/** `#[MapRequestPayload] CreateUserDto $dto` names the request body's class. */
function requestShapeOf(method: SyntaxNode, context: PhpEvalContext, locator: PhpClassLocator): { requestShape?: ShapeRef } {
  const parameters = field(method, 'parameters');
  for (const parameter of parameters === undefined ? [] : namedChildren(parameters)) {
    const mapped = attributesOf(parameter).find((attribute) => attribute.name.split('\\').pop() === 'MapRequestPayload');
    const type = field(parameter, 'type');
    if (mapped === undefined || type?.type !== 'named_type') continue;
    const className = resolveClassName(type.text, context);
    if (className === undefined) continue;
    const file = locator.fileOf(className);
    return { requestShape: { name: className.split('\\').pop() as string, kind: 'symfony-request-payload', ...(file === undefined ? {} : { source: { file } }) } };
  }
  return {};
}

function phpPaths(value: PhpValue): LocalizedPath | undefined {
  const single = stringOf(value);
  if (single !== undefined) return new Map([['', single]]);
  if (value.kind === 'null') return new Map([['', '']]);
  if (value.kind !== 'array') return undefined;
  const map = new Map<string, string>();
  for (const item of value.items) {
    const key = item.key === undefined ? undefined : stringOf(item.key);
    const path = stringOf(item.value);
    if (key === undefined || path === undefined) return undefined;
    map.set(key, path);
  }
  return map;
}

function annotationPaths(value: AnnotationValue): LocalizedPath | undefined {
  const single = annotationString(value);
  if (single !== undefined) return new Map([['', single]]);
  const map = annotationMap(value);
  return map === undefined || map.size === 0 ? undefined : map;
}

function phpStringMap(value: PhpValue | undefined): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (value?.kind !== 'array') return map;
  for (const item of value.items) {
    const key = item.key === undefined ? undefined : stringOf(item.key);
    const text = stringOf(item.value);
    if (key !== undefined && text !== undefined) map.set(key, text);
  }
  return map;
}
