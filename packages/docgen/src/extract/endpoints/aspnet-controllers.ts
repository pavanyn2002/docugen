import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../types/entries.js';
import { withAnonymousOverride } from './aspnet-auth.js';
import type { Authorization } from './aspnet-auth.js';
import { conventionalEntries } from './aspnet-conventional.js';
import { excludedByAttributes } from './aspnet-handlers.js';
import { chainMethods, classChain, guardLabels } from './aspnet-mapped.js';
import type { ConventionalRoute } from './aspnet-minimal-output.js';
import type { Model } from './aspnet-model.js';
import { actionRouteName, aspNetParams, combineTemplates, controllerRouteName, replaceRouteTokens } from './aspnet-routes.js';
import { controllerRequestShape, responseShape } from './aspnet-shapes.js';
import type { CsAttribute, CsExpr, CsFunction, CsType } from './aspnet-syntax.js';
import { evaluateString, isTrue, named, positional } from './aspnet-values.js';

/**
 * ASP.NET Core MVC / Web API controllers.
 *
 * As in Spring, an attribute route is two templates composed: one on the
 * controller class and one on the action. The class half usually contains
 * `[controller]`, is often a constant, and is routinely declared once on a
 * base controller in another file, so it is resolved through the class chain
 * before any URL is printed. Actions a base controller declares are served by
 * every concrete controller deriving from it, under that controller's name.
 *
 * A controller without attribute routes is reachable through the
 * conventional patterns its project maps (`MapControllerRoute`,
 * `MapDefaultControllerRoute`); see aspnet-conventional.ts.
 */

export interface ControllerResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

export interface ControllerInputs {
  readonly conventional: readonly ConventionalRoute[];
  /** `MapControllers().RequireAuthorization(…)` labels by project. */
  readonly conventions: readonly { readonly project: string; readonly label: string }[];
}

const HTTP_ATTRIBUTES: ReadonlyMap<string, HttpMethod> = new Map([
  ['HttpGet', 'GET'],
  ['HttpPost', 'POST'],
  ['HttpPut', 'PUT'],
  ['HttpPatch', 'PATCH'],
  ['HttpDelete', 'DELETE'],
  ['HttpHead', 'HEAD'],
  ['HttpOptions', 'OPTIONS'],
]);
const FRAMEWORK_BASES: ReadonlySet<string> = new Set(['ControllerBase', 'Controller', 'ODataController', 'ApiController']);
const HTTP_METHOD_NAMES: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
/** Public members of the framework base classes an action-shaped override can be; never actions. */
const FRAMEWORK_HOOKS: ReadonlySet<string> = new Set(['OnActionExecuting', 'OnActionExecuted', 'OnActionExecutionAsync', 'Dispose']);

interface TemplateSite {
  readonly expression: CsExpr | undefined;
  readonly line: number;
  readonly owner: string;
  /** The attribute's arguments as written, for messages. */
  readonly text: string;
}

/** What a controller is, resolved through its class chain once. */
export interface ControllerInfo {
  readonly isController: boolean;
  /** The nearest class-level `[Route]`s in the chain. */
  readonly routes: readonly TemplateSite[];
  readonly area?: string;
  readonly apiController: boolean;
  readonly guards: readonly string[];
  readonly specExcluded: boolean;
  /** The chain left the repository through this base class, which may declare a route prefix. */
  readonly unresolvedBase?: string;
  readonly chain: readonly (readonly CsType[])[];
}

export function isRouteAttribute(name: string): boolean {
  return HTTP_ATTRIBUTES.has(name) || name === 'Route' || name === 'AcceptVerbs';
}

export function analyseControllers(model: Model, auth: Authorization, inputs: ControllerInputs): ControllerResult {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const done = new Set<CsType>();

  for (const file of model.files) {
    for (const type of file.types) {
      if (done.has(type)) continue;
      if (type.keyword === 'interface' || type.keyword === 'struct') continue;
      const parts = model.partsOf(type);
      for (const part of parts) done.add(part);
      const result = readType(model, auth, inputs, type, parts);
      entries.push(...result.entries);
      gaps.push(...result.gaps);
    }
  }
  return { entries, gaps };
}

function readType(model: Model, auth: Authorization, inputs: ControllerInputs, type: CsType, parts: readonly CsType[]): ControllerResult {
  const fastEndpoint = parts.some((part) => /^(?:Endpoint|EndpointWithoutRequest|EndpointWithMapping)$/.test(part.bases[0]?.simple ?? '') && part.methods.some((fn) => fn.name === 'Configure'));
  if (fastEndpoint) {
    return {
      entries: [],
      gaps: [
        {
          extractor: 'endpoints',
          kind: 'aspnet-fastendpoints-not-extracted',
          message: `'${type.name}' is a FastEndpoints endpoint. Routes configured in its Configure() method are not documented.`,
          source: { file: type.file, line: type.line },
        },
      ],
    };
  }
  const routed = parts.flatMap((part) => part.methods.filter((fn) => fn.attributes.some((attribute) => isRouteAttribute(attribute.name))));
  const info = describeController(model, auth, type);
  const where = { file: (routed[0] ?? type).file, line: type.line };
  const isAbstract = parts.some((part) => part.modifiers.includes('abstract'));

  if (!info.isController) {
    if (routed.length > 0) {
      const owner = parts.find((part) => part.methods.includes(routed[0] as CsFunction)) ?? type;
      return {
        entries: [],
        gaps: [
          {
            extractor: 'endpoints',
            kind: 'aspnet-route-outside-controller',
            message:
              `'${type.name}' carries routing attributes but is not a controller docgen can establish ` +
              '(no [ApiController], no ControllerBase ancestry). Its methods are not documented.',
            source: { file: owner.file, line: owner.line },
          },
        ],
      };
    }
    const looksLikeOne = type.name.endsWith('Controller') && !isAbstract && model.files.some((file) => file.file === type.file && file.usesMvc);
    return looksLikeOne && parts.some((part) => part.methods.some(isActionShaped))
      ? { entries: [], gaps: [notRead(type, 'its name and imports say it is a controller, but docgen could not establish one (no [ApiController], no ControllerBase ancestry)')] }
      : { entries: [], gaps: [] };
  }

  if (isAbstract) {
    const derived = model.derivedOf(type);
    if (routed.length === 0 || derived.length > 0) return { entries: [], gaps: [] };
    return {
      entries: [],
      gaps: [
        {
          extractor: 'endpoints',
          kind: 'aspnet-inherited-actions-not-extracted',
          message:
            `'${type.name}' is an abstract controller that declares ${routed.length} action(s), and no controller deriving ` +
            'from it is declared in this repository. Each one deriving from it elsewhere serves them under its own route.',
          source: where,
        },
      ],
    };
  }
  const result = readController(model, auth, inputs, type, info);
  if (result.entries.length === 0 && result.gaps.length === 0 && info.chain.some((level) => level.some((part) => part.methods.some(isActionShaped)))) {
    return { entries: [], gaps: [notRead(type, 'none of its public methods could be read as an action')] };
  }
  return result;
}

function notRead(type: CsType, why: string): Gap {
  return {
    extractor: 'endpoints',
    kind: 'aspnet-controller-not-read',
    message: `'${type.name}' looks like a controller, but ${why}. Its endpoints are not documented.`,
    source: { file: type.file, line: type.line },
  };
}

/** A public instance method ASP.NET would consider as an action. */
function isActionShaped(fn: CsFunction): boolean {
  return (
    fn.kind === 'method' &&
    fn.modifiers.includes('public') &&
    !fn.modifiers.includes('static') &&
    !fn.modifiers.includes('abstract') &&
    !fn.isGeneric &&
    fn.hasBody &&
    !(fn.modifiers.includes('override') && FRAMEWORK_HOOKS.has(fn.name)) &&
    !fn.attributes.some((attribute) => attribute.name === 'NonAction')
  );
}

function describeController(model: Model, auth: Authorization, type: CsType): ControllerInfo {
  const { chain, reached, unresolved, base } = classChain(model, type, (candidate) => FRAMEWORK_BASES.has(candidate.simple));
  const own = (level: readonly CsType[], name: string): CsAttribute[] => level.flatMap((part) => part.attributes.filter((attribute) => attribute.name === name));

  // Whether each level is a controller, from the base end of the chain inwards.
  let isController = false;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const level = chain[index] as readonly CsType[];
    const name = (level[0] as CsType).name;
    const looksLikeController = name.endsWith('Controller');
    const last = index === chain.length - 1;
    const frameworkBase = last && reached;
    const externalBase = last && !reached && unresolved !== undefined ? (base?.simple ?? '') : undefined;
    isController =
      own(level, 'NonController').length === 0 &&
      (own(level, 'ApiController').length > 0 ||
        frameworkBase ||
        isController ||
        (externalBase !== undefined && !/^I[A-Z]/.test(externalBase) && (looksLikeController || /Controller(?:Base)?$/.test(externalBase))) ||
        (looksLikeController && own(level, 'Route').length > 0));
  }

  const routeLevel = chain.find((level) => own(level, 'Route').length > 0);
  const routes = routeLevel === undefined
    ? []
    : routeLevel.flatMap((part) =>
        part.attributes
          .filter((attribute) => attribute.name === 'Route')
          .map((attribute): TemplateSite => ({ expression: positional(attribute.args) ?? named(attribute.args, 'Template'), line: attribute.line, owner: part.name, text: attribute.argsText })),
      );
  const areaLevel = chain.find((level) => own(level, 'Area').length > 0);
  const areaAttribute = areaLevel === undefined ? undefined : own(areaLevel, 'Area')[0];
  const area = areaAttribute === undefined ? undefined : evaluateString(positional(areaAttribute.args), model.constants, (areaLevel?.[0] as CsType).name);
  const explorer = chain.find((level) => own(level, 'ApiExplorerSettings').some((attribute) => named(attribute.args, 'IgnoreApi') !== undefined));
  const guards = [...chain]
    .reverse()
    .flatMap((level) => level.flatMap((part) => guardLabels(part.attributes, part.file, model, auth)));
  return {
    isController,
    routes,
    ...(area === undefined ? {} : { area }),
    apiController: chain.some((level) => own(level, 'ApiController').length > 0),
    guards,
    specExcluded: explorer !== undefined && own(explorer, 'ApiExplorerSettings').some((attribute) => isTrue(named(attribute.args, 'IgnoreApi'))),
    ...(routes.length === 0 && !reached && unresolved !== undefined && !/^I[A-Z]/.test(base?.simple ?? '') ? { unresolvedBase: unresolved } : {}),
    chain,
  };
}

interface Mapping {
  readonly method: HttpMethod;
  readonly expression: CsExpr | undefined;
  readonly attribute: CsAttribute;
}

function readController(model: Model, auth: Authorization, inputs: ControllerInputs, type: CsType, info: ControllerInfo): ControllerResult {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const unresolved = (what: string, file: string, line: number): void => {
    gaps.push({
      extractor: 'endpoints',
      kind: 'aspnet-route-unresolved',
      message: `${what} could not be resolved to a literal, so the endpoints under it are not documented.`,
      source: { file, line },
    });
  };

  const prefixes: string[] = [];
  for (const route of info.routes) {
    const value = evaluateString(route.expression, model.constants, route.owner);
    if (value === undefined) {
      unresolved(`The route template [Route(${route.text})] of '${type.name}'`, type.file, type.line);
      return { entries, gaps };
    }
    prefixes.push(value);
  }
  const hasClassRoute = prefixes.length > 0;
  if (!hasClassRoute) prefixes.push('');

  if (info.unresolvedBase !== undefined) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'aspnet-base-controller-unresolved',
      message:
        `'${type.name}' extends '${info.unresolvedBase}', which is not defined in this repository (or is defined more than once) and may ` +
        'declare a [Route] prefix. Its endpoints are listed without one.',
      source: { file: type.file, line: type.line },
    });
  }

  const project = model.projectOf(type.file);
  const conventions = inputs.conventions.filter((item) => item.project === project).map((item) => item.label);
  const conventionalActions: { fn: CsFunction; methods: readonly HttpMethod[]; middleware: readonly string[]; attributes: readonly CsAttribute[] }[] = [];

  for (const { fn, level } of chainMethods(info.chain, (candidate) => isActionShaped(candidate) || candidate.attributes.some((attribute) => isRouteAttribute(attribute.name)))) {
    if (fn.attributes.some((attribute) => attribute.name === 'NonAction')) continue;
    const attributes = routeAttributesOf(fn, info.chain.slice(level + 1));
    const middleware = withAnonymousOverride([...conventions, ...info.guards, ...guardLabels(fn.attributes, fn.file, model, auth)]);
    const methodExplorer = fn.attributes.find((attribute) => attribute.name === 'ApiExplorerSettings' && named(attribute.args, 'IgnoreApi') !== undefined);
    const specExcluded = methodExplorer === undefined ? info.specExcluded : excludedByAttributes([methodExplorer]);
    const requestShape = controllerRequestShape(fn.params, info.apiController);
    const response = responseShape(fn.returnType, fn.attributes);
    const actionName = actionNameOf(fn, model);

    const mappings = mappingsOf(attributes, fn, (what, line) => unresolved(what, fn.file, line));
    const routedHere = attributes.some((attribute) => attribute.name === 'Route' || ((HTTP_ATTRIBUTES.has(attribute.name) || attribute.name === 'AcceptVerbs') && templateOf(attribute) !== undefined));
    if (!hasClassRoute && !routedHere) {
      if (!isActionShaped(fn)) continue;
      const verbs = [...new Set(mappings.map((mapping) => mapping.method))];
      conventionalActions.push({ fn, methods: verbs.length === 0 ? ['ALL'] : verbs, middleware, attributes });
      continue;
    }
    // On an attribute-routed controller, an action without a route attribute answers every method at the controller's route.
    const effective: readonly Mapping[] = mappings.length > 0 ? mappings : isActionShaped(fn) ? [{ method: 'ALL', expression: undefined, attribute: { name: '', generic: [], args: [], argsText: '', line: fn.line } }] : [];

    for (const mapping of effective) {
      const template = mapping.expression === undefined ? undefined : evaluateString(mapping.expression, model.constants, fn.ownerType);
      if (mapping.expression !== undefined && template === undefined) {
        unresolved(`The route template [${mapping.attribute.name}(${mapping.attribute.argsText})] on '${type.name}.${fn.name}'`, fn.file, mapping.attribute.line);
        continue;
      }
      if (!hasClassRoute && template === undefined) continue;
      const absolute = template !== undefined && (template.startsWith('/') || template.startsWith('~/'));
      for (const prefix of absolute ? [''] : prefixes) {
        const replaced = replaceRouteTokens(combineTemplates(prefix, template), {
          controller: controllerRouteName(type.name),
          action: actionName,
          ...(info.area === undefined ? {} : { area: info.area }),
        });
        if (!replaced.ok) {
          unresolved(`The ${replaced.token} token in the route of '${type.name}.${fn.name}'`, fn.file, mapping.attribute.line);
          continue;
        }
        entries.push({
          id: `endpoint:${mapping.method}:${replaced.template}`,
          source: { file: fn.file, line: mapping.attribute.name === '' ? fn.line : mapping.attribute.line },
          extractionMethod: 'ast',
          certainty: 'high',
          method: mapping.method,
          path: replaced.template,
          params: aspNetParams(replaced.template),
          handler: { file: fn.file, line: fn.line },
          middleware,
          ...(requestShape === undefined ? {} : { requestShape }),
          ...(response === undefined ? {} : { responseShape: response }),
          ...(info.unresolvedBase !== undefined && !absolute ? { finalPathResolved: false } : {}),
          ...(specExcluded ? { specExcluded: true } : {}),
        });
      }
    }
  }

  if (conventionalActions.length > 0) {
    const conventional = conventionalEntries(type, info, conventionalActions, inputs.conventional.filter((route) => route.project === project), (fn) => actionNameOf(fn, model), {
      requestShape: (fn) => controllerRequestShape(fn.params, info.apiController),
      responseShape: (fn) => responseShape(fn.returnType, fn.attributes),
    });
    entries.push(...conventional.entries);
    gaps.push(...conventional.gaps);
  }
  return { entries, gaps };
}

/** `[ActionName("x")]`, else the method name without an `Async` suffix. */
function actionNameOf(fn: CsFunction, model: Model): string {
  const renamed = fn.attributes.find((attribute) => attribute.name === 'ActionName');
  const value = renamed === undefined ? undefined : evaluateString(positional(renamed.args), model.constants, fn.ownerType);
  return value ?? actionRouteName(fn.name);
}

/** An override without route attributes inherits those of the declaration it overrides. */
function routeAttributesOf(fn: CsFunction, deeper: readonly (readonly CsType[])[]): readonly CsAttribute[] {
  if (fn.attributes.some((attribute) => isRouteAttribute(attribute.name)) || !fn.modifiers.includes('override')) return fn.attributes;
  for (const level of deeper) {
    for (const part of level) {
      const overridden = part.methods.find((candidate) => candidate.name === fn.name && candidate.params.length === fn.params.length);
      if (overridden !== undefined && overridden.attributes.some((attribute) => isRouteAttribute(attribute.name))) return [...overridden.attributes, ...fn.attributes];
    }
  }
  return fn.attributes;
}

function templateOf(attribute: CsAttribute): CsExpr | undefined {
  if (attribute.name === 'AcceptVerbs') return named(attribute.args, 'Route');
  return positional(attribute.args) ?? named(attribute.args, 'template') ?? named(attribute.args, 'Template');
}

/** The (method, template) pairs an action's attributes declare. */
function mappingsOf(attributes: readonly CsAttribute[], fn: CsFunction, unresolved: (what: string, line: number) => void): Mapping[] {
  const routeTemplates = attributes.filter((attribute) => attribute.name === 'Route').map((attribute) => ({ attribute, expression: templateOf(attribute) }));
  const mappings: Mapping[] = [];
  const spread = (method: HttpMethod, own: CsExpr | undefined, attribute: CsAttribute): void => {
    if (own !== undefined || routeTemplates.length === 0) mappings.push({ method, expression: own, attribute });
    else for (const route of routeTemplates) mappings.push({ method, expression: route.expression, attribute });
  };
  for (const attribute of attributes) {
    const verb = HTTP_ATTRIBUTES.get(attribute.name);
    if (verb !== undefined) spread(verb, templateOf(attribute), attribute);
    if (attribute.name !== 'AcceptVerbs') continue;
    const verbs = attribute.args
      .filter((arg) => arg.name === undefined)
      .flatMap((arg) => (arg.value.k === 'array' ? arg.value.items : [arg.value]))
      .map((item) => (item.k === 'str' ? item.value.toUpperCase() : undefined));
    if (verbs.length === 0 || verbs.some((item) => item === undefined || !HTTP_METHOD_NAMES.has(item))) {
      unresolved(`The verbs of [AcceptVerbs(${attribute.argsText})] on '${fn.name}'`, attribute.line);
      continue;
    }
    for (const item of verbs) spread(item as HttpMethod, templateOf(attribute), attribute);
  }
  // `[Route("x")]` with no verb attribute answers every HTTP method.
  if (mappings.length === 0) for (const route of routeTemplates) mappings.push({ method: 'ALL', expression: route.expression, attribute: route.attribute });
  return mappings;
}
