import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { evaluateCSharpString, mergeCSharpConstants, readCSharpConstants } from '../csharp-constants.js';
import type { CSharpConstants } from '../csharp-constants.js';
import {
  attributeArguments,
  compact,
  enclosingType,
  matchingBracket,
  partsOf,
  simpleTypeName,
  splitArguments,
} from '../csharp-source.js';
import type { CSharpAttribute, CSharpSource, CSharpTypeDecl } from '../csharp-source.js';
import {
  actionRouteName,
  aspNetParams,
  combineTemplates,
  controllerRouteName,
  replaceRouteTokens,
} from './aspnet-routes.js';

/**
 * ASP.NET Core MVC / Web API controllers with attribute routing.
 *
 * As in Spring, a route is two templates composed: one on the controller class
 * and one on the action. Three things make the class half less simple than it
 * looks, and each is resolved before any URL is printed: the template usually
 * contains `[controller]`, it is often a constant, and it is routinely declared
 * once on a base controller that every real controller inherits.
 *
 * Only attribute-routed actions are documented. An action reachable solely
 * through a conventional pattern (`{controller}/{action}/{id?}`) is reported,
 * not expanded: which methods are actions under that pattern is a runtime
 * decision this reader cannot make.
 */

export interface ControllerResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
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
/** Parameter attributes that say a value does not come from the request body. */
const NON_BODY_SOURCES: ReadonlySet<string> = new Set([
  'FromQuery', 'FromRoute', 'FromHeader', 'FromForm', 'FromServices', 'FromKeyedServices', 'AsParameters',
]);
const SIMPLE_TYPES: ReadonlySet<string> = new Set([
  'int', 'long', 'short', 'byte', 'uint', 'ulong', 'bool', 'string', 'char', 'decimal', 'double', 'float',
  'Guid', 'DateTime', 'DateTimeOffset', 'DateOnly', 'TimeOnly', 'TimeSpan', 'CancellationToken', 'object',
  'IFormFile', 'IFormFileCollection', 'IFormCollection', 'HttpContext', 'HttpRequest', 'HttpResponse',
  'ClaimsPrincipal', 'Stream', 'PipeReader', 'Uri', 'Int32', 'Int64', 'String', 'Boolean',
]);
const MAX_SIGNATURE_LENGTH = 4000;

interface TemplateSite {
  readonly expression: string;
  readonly line: number;
}

/** What a controller inherits from its base classes, resolved once per class. */
interface ControllerInfo {
  readonly isController: boolean;
  readonly routes: readonly TemplateSite[];
  /** The class that declared `routes`, for resolving its constants. */
  readonly routesOwner?: { readonly source: CSharpSource; readonly decl: CSharpTypeDecl };
  readonly area?: string;
  readonly apiController: boolean;
  readonly authorize: readonly string[];
  readonly anonymous: boolean;
  /** A base class outside the repository may carry the route prefix. */
  readonly unresolvedBase?: string;
}

interface Located {
  readonly source: CSharpSource;
  readonly decl: CSharpTypeDecl;
}

export function analyseControllers(sources: readonly CSharpSource[], shared: CSharpConstants): ControllerResult {
  const byName = new Map<string, Located[]>();
  for (const source of sources) {
    for (const decl of source.types) {
      if (decl.keyword !== 'class' && decl.keyword !== 'record') continue;
      byName.set(decl.name, [...(byName.get(decl.name) ?? []), { source, decl }]);
    }
  }

  const localConstants = new Map<CSharpSource, CSharpConstants>();
  const constantsOf = (source: CSharpSource): CSharpConstants => {
    let known = localConstants.get(source);
    if (known === undefined) {
      // A constant declared in this file wins over a same-named one elsewhere.
      known = new Map([...shared, ...readCSharpConstants(source)]);
      localConstants.set(source, known);
    }
    return known;
  };

  const infos = new Map<CSharpTypeDecl, ControllerInfo>();
  const describe = (located: Located, visiting: ReadonlySet<CSharpTypeDecl>): ControllerInfo => {
    const cached = infos.get(located.decl);
    if (cached !== undefined) return cached;
    const info = describeController(located, byName, constantsOf, (parent) =>
      visiting.has(parent.decl) ? undefined : describe(parent, new Set([...visiting, located.decl])),
    );
    infos.set(located.decl, info);
    return info;
  };

  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];

  for (const source of sources) {
    const classLevel = new Set(source.types.flatMap((type) => type.attributes));
    const runsByOwner = new Map<CSharpTypeDecl, CSharpAttribute[][]>();
    for (const run of attributeRuns(source)) {
      if (run.some((attribute) => classLevel.has(attribute))) continue;
      if (!run.some((attribute) => isRouteAttribute(attribute.name))) continue;
      const owner = enclosingType(source, (run[0] as CSharpAttribute).start);
      if (owner === undefined) continue;
      runsByOwner.set(owner, [...(runsByOwner.get(owner) ?? []), run]);
    }

    for (const [decl, runs] of runsByOwner) {
      // An interface carrying these attributes is a typed client or a contract, never a server.
      if (decl.keyword === 'interface' || decl.keyword === 'struct') continue;
      const info = describe({ source, decl }, new Set());
      const where = { file: source.file, line: decl.line };

      if (!info.isController) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-route-outside-controller',
          message:
            `'${decl.name}' carries routing attributes but is not a controller docgen can establish ` +
            '(no [ApiController], no ControllerBase ancestry). Its methods are not documented.',
          source: where,
        });
        continue;
      }
      if (decl.isAbstract) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'aspnet-inherited-actions-not-extracted',
          message:
            `'${decl.name}' is an abstract controller that declares ${runs.length} action(s). Each controller ` +
            'deriving from it serves them under its own route, which docgen does not expand.',
          source: where,
        });
        continue;
      }
      const result = readController({ source, decl }, info, runs, constantsOf);
      entries.push(...result.entries);
      gaps.push(...result.gaps);
    }

    for (const decl of source.types) {
      if (!isFastEndpoint(source, decl)) continue;
      gaps.push({
        extractor: 'endpoints',
        kind: 'aspnet-fastendpoints-not-extracted',
        message: `'${decl.name}' is a FastEndpoints endpoint. Routes configured in its Configure() method are not documented.`,
        source: { file: source.file, line: decl.line },
      });
    }
  }

  return { entries, gaps };
}

function isRouteAttribute(name: string): boolean {
  return HTTP_ATTRIBUTES.has(name) || name === 'Route' || name === 'AcceptVerbs';
}

function isFastEndpoint(source: CSharpSource, decl: CSharpTypeDecl): boolean {
  const base = decl.bases[0];
  if (base === undefined || !/^(?:Endpoint|EndpointWithoutRequest|EndpointWithMapping)$/.test(base)) return false;
  if (decl.bodyStart === undefined || decl.bodyEnd === undefined) return false;
  return /\bConfigure\s*\(/.test(source.flat.slice(decl.bodyStart, decl.bodyEnd));
}

/** Attribute lists with nothing but whitespace between them belong to one declaration. */
function attributeRuns(source: CSharpSource): readonly CSharpAttribute[][] {
  const runs: CSharpAttribute[][] = [];
  let current: CSharpAttribute[] = [];
  for (const attribute of source.attributes) {
    const previous = current[current.length - 1];
    const continues =
      previous !== undefined &&
      (previous.listStart === attribute.listStart ||
        source.flat.slice(previous.listEnd + 1, attribute.listStart).trim() === '');
    if (!continues && current.length > 0) {
      runs.push(current);
      current = [];
    }
    current.push(attribute);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

function describeController(
  located: Located,
  byName: ReadonlyMap<string, readonly Located[]>,
  constantsOf: (source: CSharpSource) => CSharpConstants,
  describeParent: (parent: Located) => ControllerInfo | undefined,
): ControllerInfo {
  const { decl, source } = located;
  // A partial class is one class: its attributes and base list are the union
  // of every part, wherever each part happens to be written.
  const parts = partsOf(located, byName.get(decl.name) ?? []);
  const partDecls = new Set(parts.map((part) => part.decl));
  const own = (name: string): readonly CSharpAttribute[] =>
    parts.flatMap((part) => part.decl.attributes.filter((attribute) => attribute.name === name));

  const firstBases = parts.flatMap((part) => (part.decl.bases[0] === undefined ? [] : [part.decl.bases[0]]));
  // Only one part names the base class; another may list just an interface.
  const baseName = firstBases.find((base) => !/^I[A-Z]/.test(base)) ?? firstBases[0];
  const candidates =
    baseName === undefined ? [] : (byName.get(baseName) ?? []).filter((candidate) => !partDecls.has(candidate.decl));
  const parent = candidates.length === 1 ? describeParent(candidates[0] as Located) : undefined;
  const frameworkBase = baseName !== undefined && FRAMEWORK_BASES.has(baseName);
  // A leading `I` + capital is an interface by universal convention; it cannot carry a route.
  const externalBase =
    baseName !== undefined && !frameworkBase && parent === undefined && !/^I[A-Z]/.test(baseName) ? baseName : undefined;

  const ownRoutes = own('Route').flatMap((attribute): TemplateSite[] => {
    const expression = attributeArguments(attribute.args).positional[0];
    return expression === undefined ? [] : [{ expression, line: attribute.line }];
  });
  const areaExpression = attributeArguments(own('Area')[0]?.args).positional[0];
  const area = areaExpression === undefined ? undefined : evaluateCSharpString(areaExpression, constantsOf(source), decl.name);

  const looksLikeController = decl.name.endsWith('Controller');
  const isController =
    own('NonController').length === 0 &&
    (own('ApiController').length > 0 ||
      frameworkBase ||
      parent?.isController === true ||
      (externalBase !== undefined && (looksLikeController || /Controller(?:Base)?$/.test(externalBase))) ||
      (looksLikeController && ownRoutes.length > 0));

  const unresolvedBase = ownRoutes.length > 0 ? undefined : (externalBase ?? parent?.unresolvedBase);
  return {
    isController,
    routes: ownRoutes.length > 0 ? ownRoutes : (parent?.routes ?? []),
    ...(ownRoutes.length > 0
      ? { routesOwner: parts.find((part) => part.decl.attributes.some((attribute) => attribute.name === 'Route')) ?? located }
      : parent?.routesOwner === undefined
        ? {}
        : { routesOwner: parent.routesOwner }),
    ...((area ?? parent?.area) === undefined ? {} : { area: (area ?? parent?.area) as string }),
    apiController: own('ApiController').length > 0 || parent?.apiController === true,
    authorize: [...(parent?.authorize ?? []), ...own('Authorize').map(describeGuard)],
    anonymous: own('AllowAnonymous').length > 0 || parent?.anonymous === true,
    ...(unresolvedBase === undefined ? {} : { unresolvedBase }),
  };
}

function describeGuard(attribute: CSharpAttribute): string {
  const args = compact(attribute.args ?? '');
  return args === '' ? attribute.name : `${attribute.name}(${args})`;
}

interface Signature {
  readonly methodName: string;
  readonly line: number;
  readonly parameters: string;
}

/** The method a run of attributes decorates, or undefined when it decorates something else. */
function readSignature(source: CSharpSource, from: number): Signature | undefined {
  const window = source.flat.slice(from, from + MAX_SIGNATURE_LENGTH);
  const shape = /^([^;{}=]*?)\b([A-Za-z_]\w*)\s*(?:<[^<>()]*>)?\s*\(/.exec(window);
  if (shape === null) return undefined;
  if (/\b(?:class|interface|struct|record|enum|delegate)\b/.test(shape[1] as string)) return undefined;
  const open = from + shape[0].length - 1;
  const close = matchingBracket(source.flat, open);
  if (close === -1) return undefined;
  const nameOffset = from + (shape[1] as string).length;
  return {
    methodName: shape[2] as string,
    line: source.lineAt(nameOffset),
    parameters: source.code.slice(open + 1, close),
  };
}

function readController(
  located: Located,
  info: ControllerInfo,
  runs: readonly CSharpAttribute[][],
  constantsOf: (source: CSharpSource) => CSharpConstants,
): ControllerResult {
  const { source, decl } = located;
  const { file } = source;
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const unresolved = (what: string, line: number): void => {
    gaps.push({
      extractor: 'endpoints',
      kind: 'aspnet-route-unresolved',
      message: `${what} could not be resolved to a literal, so the endpoints under it are not documented.`,
      source: { file, line },
    });
  };

  const prefixes: string[] = [];
  for (const route of info.routes) {
    const owner = info.routesOwner ?? located;
    const value = evaluateCSharpString(route.expression, constantsOf(owner.source), owner.decl.name);
    if (value === undefined) {
      unresolved(`The route template [Route(${compact(route.expression)})] of '${decl.name}'`, decl.line);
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
        `'${decl.name}' extends '${info.unresolvedBase}', which is not defined in this repository and may ` +
        'declare a [Route] prefix. Its endpoints are listed without one.',
      source: { file, line: decl.line },
    });
  }

  let conventionalReported = false;
  for (const run of runs) {
    if (run.some((attribute) => attribute.name === 'NonAction')) continue;
    const last = run[run.length - 1] as CSharpAttribute;
    const signature = readSignature(source, last.listEnd + 1);
    if (signature === undefined) continue;

    const routeTemplates = run
      .filter((attribute) => attribute.name === 'Route')
      .map((attribute) => ({ attribute, expression: attributeArguments(attribute.args).positional[0] }));

    const mappings: { method: HttpMethod; expression: string | undefined; attribute: CSharpAttribute }[] = [];
    const spread = (method: HttpMethod, own: string | undefined, attribute: CSharpAttribute): void => {
      if (own !== undefined || routeTemplates.length === 0) mappings.push({ method, expression: own, attribute });
      else for (const route of routeTemplates) mappings.push({ method, expression: route.expression, attribute });
    };
    for (const attribute of run) {
      const verb = HTTP_ATTRIBUTES.get(attribute.name);
      const parsed = attributeArguments(attribute.args);
      if (verb !== undefined) spread(verb, parsed.positional[0] ?? parsed.named.get('template'), attribute);
      if (attribute.name !== 'AcceptVerbs') continue;
      const verbs = parsed.positional.map((item) => /^"([A-Za-z]+)"$/.exec(item)?.[1]?.toUpperCase());
      if (verbs.length === 0 || verbs.some((item) => item === undefined || !HTTP_METHOD_NAMES.has(item))) {
        unresolved(`The verbs of [AcceptVerbs(${compact(attribute.args ?? '')})] on '${signature.methodName}'`, attribute.line);
        continue;
      }
      for (const item of verbs) spread(item as HttpMethod, parsed.named.get('Route'), attribute);
    }
    // `[Route("x")]` with no verb attribute answers every HTTP method.
    if (mappings.length === 0) {
      for (const route of routeTemplates) mappings.push({ method: 'ALL', expression: route.expression, attribute: route.attribute });
    }

    const anonymous = info.anonymous || run.some((attribute) => attribute.name === 'AllowAnonymous');
    const middleware = anonymous
      ? ['AllowAnonymous']
      : [...new Set([...info.authorize, ...run.filter((attribute) => attribute.name === 'Authorize').map(describeGuard)])];
    const requestShape = bodyShape(signature.parameters, info.apiController);

    for (const mapping of mappings) {
      const template =
        mapping.expression === undefined
          ? undefined
          : evaluateCSharpString(mapping.expression, constantsOf(source), decl.name);
      if (mapping.expression !== undefined && template === undefined) {
        unresolved(`The route template ${compact(mapping.expression)} on '${decl.name}.${signature.methodName}'`, mapping.attribute.line);
        continue;
      }
      if (!hasClassRoute && template === undefined) {
        if (!conventionalReported) {
          conventionalReported = true;
          gaps.push({
            extractor: 'endpoints',
            kind: 'aspnet-conventional-routes-not-extracted',
            message:
              `Actions of '${decl.name}' declare an HTTP verb but no route template, and the controller has no ` +
              '[Route]. They are reachable only through a conventional route pattern, which docgen does not expand.',
            source: { file, line: mapping.attribute.line },
          });
        }
        continue;
      }

      const absolute = template !== undefined && (template.startsWith('/') || template.startsWith('~/'));
      for (const prefix of absolute ? [''] : prefixes) {
        const replaced = replaceRouteTokens(combineTemplates(prefix, template), {
          controller: controllerRouteName(decl.name),
          action: actionRouteName(signature.methodName),
          ...(info.area === undefined ? {} : { area: info.area }),
        });
        if (!replaced.ok) {
          unresolved(`The ${replaced.token} token in the route of '${decl.name}.${signature.methodName}'`, mapping.attribute.line);
          continue;
        }
        entries.push({
          id: `endpoint:${mapping.method}:${replaced.template}`,
          source: { file, line: mapping.attribute.line },
          extractionMethod: 'regex',
          certainty: 'low',
          method: mapping.method,
          path: replaced.template,
          params: aspNetParams(replaced.template),
          handler: { file, line: signature.line },
          middleware,
          ...(requestShape === undefined ? {} : { requestShape }),
          ...(info.unresolvedBase !== undefined && !absolute ? { finalPathResolved: false } : {}),
        });
      }
    }
  }
  return { entries, gaps };
}

/**
 * The type bound from the request body: the `[FromBody]` parameter, or — under
 * `[ApiController]`, which infers it — the only complex-typed parameter. Two
 * candidates mean the inference is not ours to make.
 */
function bodyShape(parameters: string, apiController: boolean): ShapeRef | undefined {
  const candidates: string[] = [];
  for (const parameter of splitArguments(parameters)) {
    const attributes = [...parameter.matchAll(/\[\s*([A-Za-z_]\w*)[^\]]*\]/g)].map((match) => match[1] as string);
    const rest = parameter.replace(/\[[^\]]*\]/g, ' ').replace(/=[\s\S]*$/, '').trim();
    const shape = /^(?:(?:ref|out|in|params|this)\s+)*([\s\S]+?)\s+[A-Za-z_@]\w*$/.exec(rest);
    if (shape === null) continue;
    const type = (shape[1] as string).replace(/\s+/g, '');
    if (attributes.includes('FromBody')) return { name: type, kind: 'csharp' };
    if (attributes.some((name) => NON_BODY_SOURCES.has(name))) continue;
    const simple = simpleTypeName(type);
    if (SIMPLE_TYPES.has(simple) || /^I[A-Z]/.test(simple) || /\[\]$/.test(type)) continue;
    candidates.push(type);
  }
  return apiController && candidates.length === 1 ? { name: candidates[0] as string, kind: 'csharp' } : undefined;
}

/** Constants from every source, for references such as `Routes.Orders` that cross files. */
export function sharedConstants(sources: readonly CSharpSource[]): CSharpConstants {
  return mergeCSharpConstants(sources.map((source) => readCSharpConstants(source)));
}
