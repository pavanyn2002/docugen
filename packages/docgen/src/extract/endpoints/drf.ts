import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { lineOf, readPythonImports, resolvePythonModule, stripPythonComments } from './python.js';

/**
 * Django REST Framework: routers, ViewSets, generic views, permission classes.
 *
 * A DRF router generates its URLs at runtime from the ViewSets registered on
 * it, so none of them appear in any urlconf. They are still derivable: the
 * router's URL scheme is fixed, and which of its routes exist is decided by
 * which actions the ViewSet class provably has — through a mixin, a known DRF
 * base, or a method in its body. Anything that cannot be proven that way is a
 * gap, never an assumed CRUD set.
 */

type Action = 'list' | 'create' | 'retrieve' | 'update' | 'partial_update' | 'destroy';

const ALL_ACTIONS: readonly Action[] = ['list', 'create', 'retrieve', 'update', 'partial_update', 'destroy'];

/** Actions each DRF base class contributes. Keyed by the class's own name. */
const DRF_ACTIONS: Readonly<Record<string, readonly Action[]>> = Object.freeze({
  ModelViewSet: ALL_ACTIONS,
  ReadOnlyModelViewSet: ['list', 'retrieve'],
  ListModelMixin: ['list'],
  CreateModelMixin: ['create'],
  RetrieveModelMixin: ['retrieve'],
  UpdateModelMixin: ['update', 'partial_update'],
  DestroyModelMixin: ['destroy'],
});

/** Verbs each DRF generic view binds on its own, with no handler method written. */
const DRF_GENERIC_VERBS: Readonly<Record<string, readonly HttpMethod[]>> = Object.freeze({
  ListAPIView: ['GET'],
  CreateAPIView: ['POST'],
  RetrieveAPIView: ['GET'],
  DestroyAPIView: ['DELETE'],
  UpdateAPIView: ['PUT', 'PATCH'],
  ListCreateAPIView: ['GET', 'POST'],
  RetrieveUpdateAPIView: ['GET', 'PUT', 'PATCH'],
  RetrieveDestroyAPIView: ['GET', 'DELETE'],
  RetrieveUpdateDestroyAPIView: ['GET', 'PUT', 'PATCH', 'DELETE'],
});

/** Framework bases that contribute nothing and are not a reason for a gap. */
const DRF_NEUTRAL: ReadonlySet<string> = new Set([
  'GenericViewSet',
  'ViewSet',
  'ViewSetMixin',
  'GenericAPIView',
  'APIView',
  'View',
  'object',
  // `class OrderViewSet(Generic[T], ...)`: typing only.
  'Generic',
  'Protocol',
]);

const HTTP_VERBS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

const ACTION_ROUTES: Readonly<Record<Action, { readonly method: HttpMethod; readonly detail: boolean }>> =
  Object.freeze({
    list: { method: 'GET', detail: false },
    create: { method: 'POST', detail: false },
    retrieve: { method: 'GET', detail: true },
    update: { method: 'PUT', detail: true },
    partial_update: { method: 'PATCH', detail: true },
    destroy: { method: 'DELETE', detail: true },
  });

// ── class reading ────────────────────────────────────────────────────────────

interface ExtraAction {
  readonly name: string;
  readonly detail: boolean | undefined;
  readonly methods: readonly HttpMethod[];
  /** Undefined when `url_path` is not a pattern that can be written as a path. */
  readonly urlPath: string | undefined;
  readonly permissions?: readonly string[];
}

interface RouteMapping { readonly detail: boolean; readonly method: HttpMethod; readonly action: string }

interface PyClass {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly bases: readonly string[];
  readonly methods: readonly string[];
  readonly extraActions: readonly ExtraAction[];
  readonly lookup?: string;
  readonly permissions?: readonly string[];
  /** `http_method_names`: the upper-case verbs listed, or 'computed' when not a literal. */
  readonly allowedVerbs?: readonly string[] | 'computed';
  /** `self.routes[0].mapping.update({'delete': 'bulk_destroy'})` in a router class: verbs it adds to DRF's list (0) or detail (2) route. */
  readonly routeMappings?: readonly RouteMapping[];
  /** Django access control: `LoginRequiredMixin`-style bases and `@method_decorator(login_required)`. */
  readonly accessControls?: readonly string[];
}

/**
 * Django's own access mixins, and the custom ones named the same way
 * (`TeamMemberRequiredMixin`). They gate every verb of a class-based view the
 * way `permission_classes` does for DRF.
 */
const ACCESS_MIXIN = /(?:Required|Permission|Access|UserPassesTest)Mixin$/;

/**
 * Decorators that restrict who may call a Django function view:
 * `login_required`, `permission_required(...)`, `staff_member_required`,
 * `user_passes_test(...)`, `superuser_required`, and custom `*_required`.
 * `require_GET` / `require_http_methods` limit verbs, not callers, and are not
 * access control.
 */
function isAccessDecorator(name: string): boolean {
  const last = name.split('.').pop() ?? name;
  if (/^require_/.test(last)) return false;
  return /^(?:login_required|permission_required|staff_member_required|user_passes_test|superuser_required)$/.test(last) || /_required$/.test(last);
}

/** The decorator as shown: its name, plus arguments when short (`permission_required('shop.change_order')`). */
function decoratorLabel(text: string): string {
  const compact = text.replace(/^@/, '').replace(/\s+/g, ' ').trim();
  return compact.length > 80 ? `${compact.slice(0, 79)}…` : compact;
}

/** Access decorators in a block of decorator lines (the text directly above a def or class). */
function accessDecorators(block: string): string[] {
  const out: string[] = [];
  for (const match of block.matchAll(/^[ \t]*@([\w.]+)(\s*\((?:[^()]|\([^()]*\))*\))?/gm)) {
    const name = match[1] as string;
    const args = match[2] ?? '';
    if (isAccessDecorator(name)) {
      out.push(decoratorLabel(`${name}${args}`));
      continue;
    }
    // `@method_decorator(login_required, name="dispatch")` on a class.
    if ((name.split('.').pop() ?? name) === 'method_decorator') {
      const inner = /^\s*\(\s*([\w.]+)(\s*\((?:[^()]|\([^()]*\))*\))?/.exec(args);
      if (inner !== null && isAccessDecorator(inner[1] as string)) out.push(decoratorLabel(`${inner[1]}${inner[2] ?? ''}`));
    }
  }
  return out;
}

/** Every Python file of the repository, with classes and imports read on demand. */
export class PythonIndex {
  private readonly classes = new Map<string, ReadonlyMap<string, PyClass>>();
  private readonly imports = new Map<string, ReadonlyMap<string, string>>();
  private readonly stripped = new Map<string, string>();

  constructor(
    readonly sources: ReadonlyMap<string, string>,
    readonly files: ReadonlySet<string>,
  ) {}

  strippedSource(file: string): string | undefined {
    const raw = this.sources.get(file);
    if (raw === undefined) return undefined;
    let value = this.stripped.get(file);
    if (value === undefined) {
      value = stripPythonComments(raw.replace(/\r\n/g, '\n'));
      this.stripped.set(file, value);
    }
    return value;
  }

  importsOf(file: string): ReadonlyMap<string, string> {
    let value = this.imports.get(file);
    if (value === undefined) {
      value = readPythonImports(this.strippedSource(file) ?? '');
      this.imports.set(file, value);
    }
    return value;
  }

  classesOf(file: string): ReadonlyMap<string, PyClass> {
    let value = this.classes.get(file);
    if (value === undefined) {
      value = scanClasses(file, this.strippedSource(file) ?? '');
      this.classes.set(file, value);
    }
    return value;
  }

  /**
   * The class a reference names, seen from `fromFile`: `Name`, `module.Name`.
   * `alsoTry` lists further files to look in, for the Django convention of a
   * `views.py` beside the urlconf.
   */
  resolveClass(
    fromFile: string,
    reference: string,
    alsoTry: readonly string[] = [],
    visited: Set<string> = new Set(),
  ): PyClass | undefined {
    if (visited.has(`${fromFile}\0${reference}`)) return undefined;
    visited.add(`${fromFile}\0${reference}`);
    const parts = reference.split('.');
    const name = parts[parts.length - 1] as string;
    const candidates: string[] = [];

    if (parts.length === 1) {
      candidates.push(fromFile);
      const specifier = this.importsOf(fromFile).get(name);
      if (specifier !== undefined) {
        const module = specifier.slice(0, Math.max(specifier.lastIndexOf('.'), 0)) || '.';
        const resolved = resolvePythonModule(fromFile, module, this.files);
        if (resolved !== undefined) candidates.push(resolved);
      }
    } else {
      const specifier = this.importsOf(fromFile).get(parts[0] as string);
      if (specifier !== undefined) {
        const resolved = resolvePythonModule(fromFile, specifier, this.files);
        if (resolved !== undefined) candidates.push(resolved);
      }
    }

    const searched = [...candidates, ...alsoTry];
    for (const candidate of searched) {
      const found = this.classesOf(candidate).get(name);
      if (found !== undefined) return found;
    }
    // A package `__init__.py` (or any module) that only re-exports the name,
    // `from .actionable_items import ActionableItemsEndpoint`, is followed to the
    // module that defines it. Bounded by `visited`, so import cycles terminate.
    for (const candidate of searched) {
      if (candidate === fromFile || !this.importsOf(candidate).has(name)) continue;
      const found = this.resolveClass(candidate, name, [], visited);
      if (found !== undefined) return found;
    }
    return undefined;
  }
}

const CLASS_HEADER = /^class[ \t]+(\w+)[ \t]*(?:\(([\s\S]*?)\))?[ \t]*:/gm;

function scanClasses(file: string, source: string): ReadonlyMap<string, PyClass> {
  const classes = new Map<string, PyClass>();
  CLASS_HEADER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLASS_HEADER.exec(source)) !== null) {
    const bodyStart = match.index + match[0].length;
    // The body runs to the next statement that starts in column 0.
    const next = /\n(?=\S)/.exec(source.slice(bodyStart));
    const body = source.slice(bodyStart, next === null ? source.length : bodyStart + next.index);
    const name = match[1] as string;
    if (classes.has(name)) continue;

    const lookup =
      /^[ \t]+lookup_url_kwarg[ \t]*=[ \t]*(["'])([^"']+)\1/m.exec(body)?.[2] ??
      /^[ \t]+lookup_field[ \t]*=[ \t]*(["'])([^"']+)\1/m.exec(body)?.[2];
    const permissions = bracketedValue(body, /^[ \t]+permission_classes[ \t]*=[ \t]*[[(]/m);
    const allowedVerbs = readAllowedVerbs(body);
    const routeMappings = readRouteMappings(body);
    const bases = splitArguments(match[2] ?? '')
      .filter((base) => !/^\w+\s*=/.test(base))
      // `ModelViewSet[Document]` is `ModelViewSet` with a type parameter for
      // the checker (django-stubs, PEP 560). It changes nothing at runtime,
      // and read literally it is a base nobody has heard of.
      .map((base) => base.replace(/\s*\[[\s\S]*\]\s*$/, ''));
    // The decorator block is the run of non-blank lines directly above the class.
    const decoratorBlock = source.slice(0, match.index).split('\n\n').pop() ?? '';
    const accessControls = [
      ...bases.map((base) => base.split('.').pop() as string).filter((base) => ACCESS_MIXIN.test(base)),
      ...accessDecorators(decoratorBlock),
    ];

    classes.set(name, {
      file,
      name,
      line: lineOf(source, match.index),
      bases,
      methods: [...body.matchAll(/^(?: {4}|\t)(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/gm)].map(
        (entry) => entry[1] as string,
      ),
      extraActions: readExtraActions(body),
      ...(lookup === undefined ? {} : { lookup }),
      ...(permissions === undefined ? {} : { permissions: identifierNames(permissions) }),
      ...(allowedVerbs === undefined ? {} : { allowedVerbs }),
      ...(routeMappings.length === 0 ? {} : { routeMappings }),
      ...(accessControls.length === 0 ? {} : { accessControls }),
    });
  }
  return classes;
}

/**
 * `http_method_names = ['get', 'head']` on a view class.
 *
 * DRF refuses every verb not listed, whatever the base class implements, so a
 * ModelViewSet carrying it has no write routes. A value that is not a literal
 * list cannot be read and is reported as such rather than ignored.
 */
function readAllowedVerbs(body: string): readonly string[] | 'computed' | undefined {
  if (!/^(?: {4}|\t)http_method_names[ \t]*=/m.test(body)) return undefined;
  const list = bracketedValue(body, /^(?: {4}|\t)http_method_names[ \t]*=[ \t]*[[(]/m);
  if (list === undefined) return 'computed';
  const verbs = splitArguments(list).map((item) => /^(["'])(\w+)\1$/.exec(item)?.[2]?.toUpperCase());
  return verbs.some((verb) => verb === undefined) ? 'computed' : (verbs as string[]);
}

function readRouteMappings(body: string): readonly RouteMapping[] {
  const found: RouteMapping[] = [];
  const add = (route: string, verb: string, action: string): void => {
    if (HTTP_VERBS.has(verb)) found.push({ detail: route === '2', method: verb.toUpperCase() as HttpMethod, action });
  };
  for (const match of body.matchAll(/\broutes\[([02])\]\.mapping\.update\(\s*\{([^{}]*)\}\s*,?\s*\)/g)) {
    for (const pair of (match[2] as string).matchAll(/(["'])(\w+)\1\s*:\s*(["'])(\w+)\3/g)) add(match[1] as string, pair[2] as string, pair[4] as string);
  }
  for (const match of body.matchAll(/\broutes\[([02])\]\.mapping\[(["'])(\w+)\2\]\s*=\s*(["'])(\w+)\4/g)) add(match[1] as string, match[3] as string, match[5] as string);
  return found;
}

/** The text inside the bracket a pattern ends on, balanced across nested calls. */
function bracketedValue(source: string, opening: RegExp): string | undefined {
  const match = opening.exec(source);
  return match === null ? undefined : balancedArguments(source, match.index + match[0].length);
}

/** `@action(...)` decorated methods of a class body. */
function readExtraActions(body: string): readonly ExtraAction[] {
  const actions: ExtraAction[] = [];
  const pattern = /^(?: {4}|\t)@(?:\w+\.)*action[ \t]*\(/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const args = balancedArguments(body, match.index + match[0].length);
    if (args === undefined) continue;
    const name = /(?:async[ \t]+)?def[ \t]+(\w+)/.exec(body.slice(match.index + match[0].length + args.length))?.[1];
    if (name === undefined) continue;

    const detail = /\bdetail\s*=\s*(True|False)\b/.exec(args)?.[1];
    const methods = /\bmethods\s*=\s*[[(]([^\])]*)[\])]/.exec(args)?.[1];
    const verbs =
      methods === undefined
        ? ['get']
        : [...methods.matchAll(/["'](\w+)["']/g)].map((entry) => (entry[1] as string).toLowerCase());
    const permissions = bracketedValue(args, /\bpermission_classes\s*=\s*[[(]/);

    actions.push({
      name,
      detail: detail === undefined ? undefined : detail === 'True',
      methods: verbs.filter((verb) => HTTP_VERBS.has(verb)).map((verb) => verb.toUpperCase() as HttpMethod),
      urlPath: actionPath(args, name),
      ...(permissions === undefined ? {} : { permissions: identifierNames(permissions) }),
    });
  }
  return actions;
}

/** `url_path=r"by-uuid/(?P<uuid>[0-9a-f-]+)"` as `by-uuid/<uuid>`; the method's name when there is none. */
function actionPath(args: string, name: string): string | undefined {
  const value = splitArguments(args).find((arg) => /^url_path\s*=/.test(arg))?.replace(/^url_path\s*=\s*/, '');
  if (value === undefined) return name;
  const literal = /^[rRuU]?(["'])((?:(?!\1)[\s\S])*)\1$/.exec(value)?.[2];
  if (literal === undefined) return undefined;
  const written = literal.replace(/^\^|\$$/g, '').replace(/\(\?P<(\w+)>(?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)/g, '<$1>');
  return /[()[\]\\*+?|]/.test(written) ? undefined : written;
}

/** Text of a call's arguments, from just after its opening paren to the matching close. */
function balancedArguments(source: string, start: number): string | undefined {
  let depth = 1;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    if (depth === 0) return source.slice(start, index);
  }
  return undefined;
}

function splitArguments(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(' || char === '[') depth += 1;
    else if (char === ')' || char === ']') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

/**
 * `IsAuthenticated, permissions.IsAdminUser, HasScope('write')` -> the names.
 *
 * Only the leading name of each element is taken. Reading every identifier
 * turned `HasScope('write')` into a permission class called `write`.
 */
function identifierNames(list: string): readonly string[] {
  return splitArguments(list)
    .map((item) => /^((?:\w+\.)*)([A-Za-z_]\w*)/.exec(item)?.[2])
    .filter((name): name is string => name !== undefined);
}

// ── inheritance ──────────────────────────────────────────────────────────────

interface Capabilities {
  readonly actions: ReadonlySet<Action>;
  readonly verbs: ReadonlySet<HttpMethod>;
  readonly extraActions: readonly ExtraAction[];
  /** Every method defined by the class and the bases found in this repository. */
  readonly methods: ReadonlySet<string>;
  readonly lookup?: string;
  readonly permissions?: readonly string[];
  readonly allowedVerbs?: readonly string[] | 'computed';
  /** Own and inherited Django access controls; they all apply, unlike `permission_classes`. */
  readonly accessControls: readonly string[];
  readonly unresolvedBases: readonly string[];
}

/** Everything a class has, own and inherited. The nearest declaration wins. */
function capabilitiesOf(index: PythonIndex, cls: PyClass, visiting: ReadonlySet<PyClass> = new Set()): Capabilities {
  const actions = new Set<Action>();
  const verbs = new Set<HttpMethod>();
  const extraActions = new Map<string, ExtraAction>();
  const unresolvedBases: string[] = [];
  const methods = new Set(cls.methods);
  let lookup = cls.lookup;
  let permissions = cls.permissions;
  let allowedVerbs = cls.allowedVerbs;
  const accessControls = new Set<string>(cls.accessControls ?? []);

  for (const base of cls.bases) {
    const baseName = base.split('.').pop() as string;
    const parent = index.resolveClass(cls.file, base);
    if (parent !== undefined && parent !== cls && !visiting.has(parent)) {
      const inherited = capabilitiesOf(index, parent, new Set([...visiting, cls]));
      for (const action of inherited.actions) actions.add(action);
      for (const verb of inherited.verbs) verbs.add(verb);
      for (const method of inherited.methods) methods.add(method);
      for (const extra of inherited.extraActions) if (!extraActions.has(extra.name)) extraActions.set(extra.name, extra);
      lookup ??= inherited.lookup;
      permissions ??= inherited.permissions;
      allowedVerbs ??= inherited.allowedVerbs;
      for (const control of inherited.accessControls) accessControls.add(control);
      unresolvedBases.push(...inherited.unresolvedBases);
      continue;
    }
    if (ACCESS_MIXIN.test(baseName)) continue;
    const known = DRF_ACTIONS[baseName];
    const generic = DRF_GENERIC_VERBS[baseName];
    if (known !== undefined) for (const action of known) actions.add(action);
    if (generic !== undefined) for (const verb of generic) verbs.add(verb);
    if (known === undefined && generic === undefined && !DRF_NEUTRAL.has(baseName)) unresolvedBases.push(base);
  }

  for (const method of cls.methods) {
    if ((ALL_ACTIONS as readonly string[]).includes(method)) actions.add(method as Action);
    if (HTTP_VERBS.has(method)) verbs.add(method.toUpperCase() as HttpMethod);
  }
  for (const extra of cls.extraActions) extraActions.set(extra.name, extra);

  return {
    actions,
    verbs,
    methods,
    extraActions: [...extraActions.values()],
    ...(lookup === undefined ? {} : { lookup }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(allowedVerbs === undefined ? {} : { allowedVerbs }),
    accessControls: [...accessControls],
    unresolvedBases,
  };
}

/** Whether `http_method_names` lets a verb through; true when it is absent or unreadable. */
function verbAllowed(facts: Capabilities, method: HttpMethod): boolean {
  return (
    facts.allowedVerbs === undefined ||
    facts.allowedVerbs === 'computed' ||
    facts.allowedVerbs.includes(method)
  );
}

// ── class-based and function views ───────────────────────────────────────────

/** Verbs and permission classes of a class-based view, through its bases. */
export function classViewFacts(
  index: PythonIndex,
  fromFile: string,
  reference: string,
  alsoTry: readonly string[],
):
  | {
      readonly verbs: readonly HttpMethod[];
      readonly permissions: readonly string[];
      /** Verbs `http_method_names` rules out, whatever else declares them. */
      readonly allowedVerbs?: readonly string[];
    }
  | undefined {
  const cls = index.resolveClass(fromFile, reference, alsoTry);
  if (cls === undefined) return undefined;
  const facts = capabilitiesOf(index, cls);
  return {
    verbs: [...facts.verbs].filter((verb) => verbAllowed(facts, verb)),
    permissions: [...(facts.permissions ?? []), ...facts.accessControls],
    ...(Array.isArray(facts.allowedVerbs) ? { allowedVerbs: facts.allowedVerbs as readonly string[] } : {}),
  };
}

/** `@permission_classes([IsAdminUser])` stacked above a function view. */
export function functionViewPermissions(source: string, viewName: string): readonly string[] {
  const stripped = stripPythonComments(source.replace(/\r\n/g, '\n'));
  const definition = new RegExp(`^(?:async[ \\t]+)?def[ \\t]+${viewName.replace(/[^\w]/g, '')}[ \\t]*\\(`, 'm').exec(stripped);
  if (definition === null) return [];
  // The decorator block is the run of non-blank lines directly above the def.
  const above = stripped.slice(0, definition.index).split('\n\n').pop() ?? '';
  const match = /@permission_classes\s*\(\s*[[(]([^\])]*)[\])]/.exec(above);
  // Django's own decorators (`@login_required`) gate a plain function view
  // the way permission_classes gates a DRF one; they were not read at all.
  return [...(match?.[1] === undefined ? [] : identifierNames(match[1])), ...accessDecorators(above)];
}

// ── routers ──────────────────────────────────────────────────────────────────

interface Registration {
  readonly prefix: string | undefined;
  readonly viewSet: string | undefined;
  readonly line: number;
}

interface Router {
  readonly trailingSlash: boolean;
  readonly registrations: readonly Registration[];
  /** drf-nested-routers: `NestedSimpleRouter(parent, 'orders', lookup='order')`. */
  readonly nestedIn?: { readonly parent: string | undefined; readonly prefix: string | undefined; readonly lookup: string | undefined; readonly line: number };
  /** A router class defined in this repository on top of DRF's, which may add routes of its own. */
  readonly customClass?: { readonly name: string; readonly file: string; readonly line: number; readonly mappings: readonly RouteMapping[] };
}

/** `router = DefaultRouter(...)`, `routers.SimpleRouter()`, or any class call, checked below. */
const ROUTER_DECL = /^[ \t]*(\w+)[ \t]*=[ \t]*((?:\w+\.)*(\w+Router))[ \t]*\(([^)]*)\)/gm;
const DRF_ROUTERS: ReadonlySet<string> = new Set(['DefaultRouter', 'SimpleRouter', 'NestedDefaultRouter', 'NestedSimpleRouter']);
const NESTED_ROUTERS: ReadonlySet<string> = new Set(['NestedDefaultRouter', 'NestedSimpleRouter']);

/**
 * Whether a router class is DRF's, or a class in this repository that extends
 * it (`class NetBoxRouter(DefaultRouter)`). Returns the subclass when there is one.
 */
function drfRouterClass(
  index: PythonIndex,
  file: string,
  reference: string,
): { readonly drf: boolean; readonly custom?: PyClass } {
  const name = reference.split('.').pop() as string;
  if (DRF_ROUTERS.has(name)) return { drf: true };
  const custom = index.resolveClass(file, reference);
  if (custom === undefined) return { drf: false };
  const seen = new Set<PyClass>();
  const extendsDrf = (cls: PyClass): boolean => {
    if (seen.has(cls)) return false;
    seen.add(cls);
    return cls.bases.some((base) => {
      if (DRF_ROUTERS.has(base.split('.').pop() as string)) return true;
      const parent = index.resolveClass(cls.file, base);
      return parent !== undefined && extendsDrf(parent);
    });
  };
  return extendsDrf(custom) ? { drf: true, custom } : { drf: false };
}

/** The mappings of a router class and of the classes it extends. */
function routeMappingsOf(index: PythonIndex, cls: PyClass, depth = 0): readonly RouteMapping[] {
  if (depth > 6) return [];
  const parents = cls.bases.flatMap((base) => {
    const parent = index.resolveClass(cls.file, base);
    return parent === undefined || parent === cls ? [] : routeMappingsOf(index, parent, depth + 1);
  });
  return [...parents, ...(cls.routeMappings ?? [])];
}

const REGISTER = /^[ \t]*(\w+)\.register[ \t]*\(/gm;

/** Routers declared in a file, with what is registered on each. */
export function routersOf(index: PythonIndex, file: string): ReadonlyMap<string, Router> {
  const source = index.strippedSource(file) ?? '';
  const registrations = new Map<string, Registration[]>();
  const routers = new Map<string, Router>();

  REGISTER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REGISTER.exec(source)) !== null) {
    const args = splitArguments(balancedArguments(source, match.index + match[0].length) ?? '');
    const prefix = /^r?(["'])([^"']*)\1$/.exec(args[0] ?? '')?.[2];
    const viewSet = /^[\w.]+$/.test(args[1] ?? '') ? args[1] : undefined;
    const bucket = registrations.get(match[1] as string) ?? [];
    bucket.push({ prefix, viewSet, line: lineOf(source, match.index) });
    registrations.set(match[1] as string, bucket);
  }

  ROUTER_DECL.lastIndex = 0;
  while ((match = ROUTER_DECL.exec(source)) !== null) {
    const kind = drfRouterClass(index, file, match[2] as string);
    if (!kind.drf) continue;
    routers.set(match[1] as string, {
      trailingSlash: !/\btrailing_slash\s*=\s*False\b/.test(match[4] as string),
      registrations: registrations.get(match[1] as string) ?? [],
      ...(kind.custom === undefined
        ? {}
        : { customClass: { name: kind.custom.name, file: kind.custom.file, line: kind.custom.line, mappings: routeMappingsOf(index, kind.custom) } }),
      ...(NESTED_ROUTERS.has(match[3] as string) ? { nestedIn: nestedArguments(match[4] as string, lineOf(source, match.index)) } : {}),
    });
  }
  return routers;
}

function nestedArguments(text: string, line: number): NonNullable<Router['nestedIn']> {
  const args = splitArguments(text);
  const value = (name: string, index: number): string | undefined => {
    const named = args.find((arg) => new RegExp(`^${name}\\s*=`).test(arg));
    if (named !== undefined) return named.replace(/^\w+\s*=\s*/, '');
    const positional = args[index];
    return positional === undefined || /^\w+\s*=/.test(positional) ? undefined : positional;
  };
  const literal = (item: string | undefined): string | undefined => /^r?(["'])([^"']*)\1$/.exec(item ?? '')?.[2];
  const parent = value('parent_router', 0);
  return {
    parent: parent !== undefined && /^\w+$/.test(parent) ? parent : undefined,
    prefix: literal(value('parent_prefix', 1)),
    // drf-nested-routers' own default is `nested_<n>`, a counter that says nothing.
    lookup: literal(value('lookup', 2)),
    line,
  };
}

/**
 * Where a nested router's own prefixes start: `/orders/<order_pk>` for
 * `NestedSimpleRouter(router, 'orders', lookup='order')`. The parameter is the
 * parent ViewSet's lookup, so the parent registration has to be found.
 */
function nestedBase(index: PythonIndex, file: string, router: Router, depth = 0): string | undefined {
  const nested = router.nestedIn;
  if (nested === undefined) return '';
  if (nested.parent === undefined || nested.prefix === undefined || depth > 6) return undefined;
  const parent = findRouter(index, file, nested.parent);
  if (parent === undefined) return undefined;
  const above = nestedBase(index, parent.file, parent.router, depth + 1);
  const registration = parent.router.registrations.find((item) => item.prefix === nested.prefix);
  if (above === undefined || registration === undefined) return undefined;
  const cls = registration.viewSet === undefined ? undefined : index.resolveClass(parent.file, registration.viewSet, [path.posix.join(path.posix.dirname(parent.file), 'views.py')]);
  const lookup = cls === undefined ? 'pk' : (capabilitiesOf(index, cls).lookup ?? 'pk');
  const own = nested.prefix.replace(/^\/+|\/+$/g, '');
  return `${above}${own === '' ? '' : `/${own}`}/<${nested.lookup === undefined ? '' : `${nested.lookup}_`}${lookup}>`;
}

/** `router` in `include(router.urls)`, `urlpatterns = router.urls`, `urlpatterns += router.urls`. */
export function routerNameOfInclude(target: string): string | undefined {
  return /^\s*include\s*\(\s*(\w+)\.urls\b/.exec(target)?.[1];
}

/**
 * Routers whose `.urls` are added to `urlpatterns` directly, in any of the
 * shapes people write: `= router.urls`, `+= router.urls`,
 * `= [...] + router.urls`, `= router.urls + [...]`, `.extend(router.urls)`.
 * A `router.urls` inside `include(...)` is a url row, handled with the rows.
 */
export function routersAssignedToUrlpatterns(source: string): readonly { readonly name: string; readonly index: number }[] {
  const found: { name: string; index: number }[] = [];
  for (const statement of source.matchAll(/^[ \t]*urlpatterns[ \t]*(?:\+?=|\.extend[ \t]*\()/gm)) {
    const text = statementText(source, statement.index);
    for (const use of text.matchAll(/(?<![\w.])(\w+)\.urls\b/g)) {
      // `include(router.urls)` is preceded by the call; anything else is a direct use.
      if (/include\s*\(\s*$/.test(text.slice(0, use.index))) continue;
      // `path('admin/', admin.site.urls)` is an argument to a row, not a router.
      if (/,\s*$/.test(text.slice(0, use.index))) continue;
      found.push({ name: use[1] as string, index: statement.index + use.index });
    }
  }
  return found;
}

/** One logical statement: to the first line end outside any bracket. */
function statementText(source: string, start: number): string {
  let depth = 0;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    else if (char === '\n' && depth <= 0) return source.slice(start, index);
  }
  return source.slice(start);
}

/** A router by name: declared in this file, or imported from another. */
export function findRouter(
  index: PythonIndex,
  file: string,
  name: string,
): { readonly router: Router; readonly file: string } | undefined {
  const local = routersOf(index, file).get(name);
  if (local !== undefined) return { router: local, file };

  const specifier = index.importsOf(file).get(name);
  if (specifier === undefined) return undefined;
  const module = specifier.slice(0, Math.max(specifier.lastIndexOf('.'), 0)) || '.';
  const resolved = resolvePythonModule(file, module, index.files);
  const imported = resolved === undefined ? undefined : routersOf(index, resolved).get(specifier.split('.').pop() as string);
  return imported === undefined || resolved === undefined ? undefined : { router: imported, file: resolved };
}

export interface RouterRoute {
  readonly method: HttpMethod;
  /** Path below the router's mount point, in Django `<name>` parameter syntax. */
  readonly path: string;
  readonly source: SourceRef;
  readonly handler: SourceRef;
  readonly middleware: readonly string[];
}

/**
 * The routes a router serves.
 *
 * DefaultRouter also serves an API root view at its mount point. That is a
 * browsable index DRF generates, not an endpoint the application wrote, so it
 * is not emitted.
 */
export function expandRouter(
  index: PythonIndex,
  routerFile: string,
  router: Router,
): { readonly routes: readonly RouterRoute[]; readonly gaps: readonly Gap[] } {
  const routes: RouterRoute[] = [];
  const gaps: Gap[] = [];
  const slash = router.trailingSlash ? '/' : '';
  const siblingViews = [path.posix.join(path.posix.dirname(routerFile), 'views.py')];

  const above = nestedBase(index, routerFile, router);
  if (above === undefined) {
    return {
      routes,
      gaps: [{
        extractor: 'endpoints',
        kind: 'drf-nested-router-unresolved',
        message: 'This router is nested in another one, but docgen could not find the parent router or the ViewSet registered on it, so the URLs below it are not documented.',
        source: { file: routerFile, line: router.nestedIn?.line ?? 1 },
      }],
    };
  }

  if (router.customClass !== undefined && router.registrations.length > 0) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'drf-custom-router',
      message:
        `${router.customClass.name} (${router.customClass.file}:${router.customClass.line}) extends DRF's ` +
        (router.customClass.mappings.length === 0
          ? 'router. The standard ViewSet routes are listed; any routes it adds or changes in its own code are not.'
          : 'router. The standard ViewSet routes and the methods it maps onto them are listed; anything else it changes in its own code is not.'),
      source: { file: routerFile, line: router.registrations[0]?.line ?? 1 },
    });
  }

  for (const registration of router.registrations) {
    const source = { file: routerFile, line: registration.line };
    const cls =
      registration.viewSet === undefined
        ? undefined
        : index.resolveClass(routerFile, registration.viewSet, siblingViews);

    if (registration.prefix === undefined || cls === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'drf-router-registration-unresolved',
        message:
          registration.prefix === undefined
            ? 'A router.register(...) prefix is not a string literal, so the URLs of that ViewSet are not documented.'
            : `router.register('${registration.prefix}', ${registration.viewSet ?? '…'}) names a ViewSet that ` +
              'could not be found in this repository, so its URLs are not documented.',
        source,
      });
      continue;
    }

    const facts = capabilitiesOf(index, cls);
    if (facts.unresolvedBases.length > 0) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'drf-viewset-base-unresolved',
        message:
          `${cls.name} inherits from ${[...new Set(facts.unresolvedBases)].sort(compareStrings).join(', ')}, ` +
          'which is not defined in this repository and is not a known DRF class. Only the routes its own ' +
          'code proves are listed; inherited ones may be missing.',
        source: { file: cls.file, line: cls.line },
      });
    }

    if (facts.allowedVerbs === 'computed') {
      gaps.push({
        extractor: 'endpoints',
        kind: 'drf-http-method-names-unresolved',
        message:
          `${cls.name} sets http_method_names to a value that is not a literal list, so the routes ` +
          'listed are everything its class supports; some of them may be refused at runtime.',
        source: { file: cls.file, line: cls.line },
      });
    }

    const own = registration.prefix.replace(/^\/+|\/+$/g, '');
    const base = own === '' && above !== '' ? above : `${above}/${own}`;
    const detailBase = `${base}/<${facts.lookup ?? 'pk'}>`;
    const handler = { file: cls.file, line: cls.line };
    const classPermissions = [...(facts.permissions ?? []), ...facts.accessControls];

    for (const action of ALL_ACTIONS) {
      if (!facts.actions.has(action)) continue;
      const route = ACTION_ROUTES[action];
      if (!verbAllowed(facts, route.method)) continue;
      routes.push({
        method: route.method,
        path: `${route.detail ? detailBase : base}${slash}`,
        source,
        handler,
        middleware: classPermissions,
      });
    }

    for (const mapping of router.customClass?.mappings ?? []) {
      if (!facts.methods.has(mapping.action) || !verbAllowed(facts, mapping.method)) continue;
      routes.push({ method: mapping.method, path: `${mapping.detail ? detailBase : base}${slash}`, source, handler, middleware: classPermissions });
    }

    for (const extra of facts.extraActions) {
      if (extra.urlPath === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'drf-action-unresolved',
          message: `@action on ${cls.name}.${extra.name} has a url_path that could not be read as a path, so its URL is not documented.`,
          source: handler,
        });
        continue;
      }
      if (extra.detail === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'drf-action-unresolved',
          message:
            `@action on ${cls.name}.${extra.name} does not state detail=True or detail=False literally, ` +
            'so its URL is not documented.',
          source: handler,
        });
        continue;
      }
      for (const method of extra.methods) {
        if (!verbAllowed(facts, method)) continue;
        routes.push({
          method,
          path: `${extra.detail ? detailBase : base}/${extra.urlPath.replace(/^\/+|\/+$/g, '')}${slash}`,
          source,
          handler,
          middleware: extra.permissions ?? classPermissions,
        });
      }
    }
  }

  return { routes, gaps };
}
