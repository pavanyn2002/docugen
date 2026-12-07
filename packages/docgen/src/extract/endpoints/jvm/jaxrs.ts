import type { Gap } from '../../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../../types/entries.js';
import { joinPath } from '../paths.js';
import { annotationFrom, endpoint, guardsOf, hasAnnotation, hiddenFromSpec, payloadType, shape } from './common.js';
import type { ReaderOutput } from './common.js';
import { collectHandlers } from './handlers.js';
import type { Handler } from './handlers.js';
import type { JvmAnnotation, JvmFile, JvmMethod, JvmType } from './model.js';
import type { JvmProgram, Scope, TypeRef } from './program.js';
import { annotationArg, exprText } from './program.js';
import { CLIENT_ANNOTATIONS } from './spring-mvc.js';

/**
 * JAX-RS resources (Jakarta REST and javax.ws.rs): Jersey, RESTEasy, and
 * Quarkus (RESTEasy Reactive / Quarkus REST).
 *
 * A root resource is a class whose `@Path` (own, or on an interface it
 * implements, as RESTEasy and Quarkus allow) gives the prefix; each method with
 * an HTTP-method annotation is an endpoint at the class path joined with the
 * method's own `@Path`. A method with `@Path` and no verb is a sub-resource
 * locator: its routes are decided by the object it returns at runtime, so it is
 * reported, not followed. `@ApplicationPath` on the application class prefixes
 * every resource of its module.
 */

const VERBS: ReadonlyMap<string, HttpMethod> = new Map([
  ['GET', 'GET'],
  ['POST', 'POST'],
  ['PUT', 'PUT'],
  ['DELETE', 'DELETE'],
  ['PATCH', 'PATCH'],
  ['HEAD', 'HEAD'],
  ['OPTIONS', 'OPTIONS'],
]);

export const JAXRS_VERBS: ReadonlySet<string> = new Set(VERBS.keys());

/** Parameter annotations that do not bind the request entity. */
const NON_BODY_PARAMS: ReadonlySet<string> = new Set([
  'PathParam', 'QueryParam', 'HeaderParam', 'CookieParam', 'MatrixParam', 'FormParam', 'BeanParam', 'Context', 'Suspended',
  'RestPath', 'RestQuery', 'RestHeader', 'RestCookie', 'RestMatrix', 'RestForm', 'MultipartForm', 'DefaultValue',
]);

/** Types RESTEasy Reactive injects without an annotation. */
const INJECTED_TYPES: ReadonlySet<string> = new Set([
  'SecurityContext', 'UriInfo', 'HttpHeaders', 'Request', 'AsyncResponse', 'Sse', 'SseEventSink', 'RoutingContext',
  'HttpServerRequest', 'HttpServerResponse', 'ResourceInfo', 'Providers', 'Application', 'ServerRequestContext',
]);

const BODY_METHODS: ReadonlySet<HttpMethod> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isJaxrs(file: JvmFile, annotation: JvmAnnotation): boolean {
  return annotationFrom(file, annotation, 'jakarta.ws.rs') || annotationFrom(file, annotation, 'javax.ws.rs');
}

export function usesJaxrs(file: JvmFile): boolean {
  return file.imports.some((entry) => entry.path.startsWith('jakarta.ws.rs') || entry.path.startsWith('javax.ws.rs'));
}

function pathOf(file: JvmFile, annotations: readonly JvmAnnotation[]): JvmAnnotation | undefined {
  return annotations.find((annotation) => annotation.name === 'Path' && isJaxrs(file, annotation));
}

function isVerbMapped(method: JvmMethod, owner: TypeRef): boolean {
  return method.annotations.some((annotation) => JAXRS_VERBS.has(annotation.name) && isJaxrs(owner.file, annotation));
}

export interface JaxrsResult extends ReaderOutput {
  readonly servedTypes: ReadonlySet<JvmType>;
}

/** `moduleOf` scopes `@ApplicationPath` to the build module that declares it. */
export function readJaxrs(program: JvmProgram, moduleOf: (file: string) => string): JaxrsResult {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const servedTypes = new Set<JvmType>();
  const applicationPaths = readApplicationPaths(program, moduleOf, gaps);

  for (const file of program.files) {
    if (!usesJaxrs(file)) continue;
    for (const type of file.types) {
      if (type.kind !== 'class' && type.kind !== 'object') continue;
      if (type.modifiers.includes('abstract')) continue;
      const resource: TypeRef = { file, type };
      const classPath = findClassPath(program, resource);
      if (classPath === undefined) continue;
      servedTypes.add(type);
      const scope: Scope = { file: classPath.ref.file, type: classPath.ref.type };
      const prefix = annotationArg(classPath.annotation, 'value');
      const prefixValue = prefix === undefined ? '' : program.evalString(prefix, scope);
      if (prefixValue === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'jaxrs-path-unresolved',
          message:
            `The @Path of '${type.name}' is '${prefix === undefined ? '' : exprText(prefix)}', which is not a string literal or a constant docgen ` +
            'could resolve. Every endpoint of this resource is left out rather than documented under the wrong URL.',
          source: { file: classPath.ref.file.file, line: classPath.annotation.line },
        });
        continue;
      }
      const applicationPath = applicationPaths.get(moduleOf(file.file)) ?? '';
      const result = collectHandlers(program, resource, isVerbMapped);
      for (const contributor of result.contributors) servedTypes.add(contributor);
      for (const handler of result.handlers) {
        entries.push(...readHandler(program, resource, handler, joinPath(applicationPath, prefixValue), gaps));
      }
      gaps.push(...locatorGaps(resource));
    }
  }

  // Resources reachable only through a locator, or interfaces nothing implements.
  for (const file of program.files) {
    if (!usesJaxrs(file)) continue;
    for (const type of file.types) {
      if (servedTypes.has(type) || hasAnnotation(type.annotations, CLIENT_ANNOTATIONS)) continue;
      const mapped = type.methods.find((method) => isVerbMapped(method, { file, type }));
      if (mapped === undefined) continue;
      const own = pathOf(file, type.annotations);
      gaps.push({
        extractor: 'endpoints',
        kind: 'jaxrs-resource-not-root',
        message:
          own === undefined
            ? `'${type.name}' declares JAX-RS resource methods but no class-level @Path. It is served only as a sub-resource ` +
              '(returned by a locator method) or through a class docgen did not find, so its endpoints are not documented.'
            : `'${type.name}' declares JAX-RS resource methods on an ${type.kind === 'interface' ? 'interface' : 'abstract class'} ` +
              'that no resource class in this repository implements, so its endpoints are not documented.',
        source: { file: file.file, line: type.line },
      });
    }
  }
  return { entries, gaps, servedTypes };
}

/** The class's own `@Path`, else one on an interface or superclass it inherits from. */
function findClassPath(program: JvmProgram, resource: TypeRef): { ref: TypeRef; annotation: JvmAnnotation } | undefined {
  const own = pathOf(resource.file, resource.type.annotations);
  if (own !== undefined) return { ref: resource, annotation: own };
  const seen = new Set<JvmType>([resource.type]);
  const queue: TypeRef[] = [resource];
  while (queue.length > 0) {
    const current = queue.shift() as TypeRef;
    for (const ancestor of program.supertypes(current).found) {
      if (seen.has(ancestor.type)) continue;
      seen.add(ancestor.type);
      if (hasAnnotation(ancestor.type.annotations, CLIENT_ANNOTATIONS)) continue;
      const path = pathOf(ancestor.file, ancestor.type.annotations);
      if (path !== undefined) return { ref: ancestor, annotation: path };
      queue.push(ancestor);
    }
  }
  return undefined;
}

function readApplicationPaths(program: JvmProgram, moduleOf: (file: string) => string, gaps: Gap[]): Map<string, string> {
  const byModule = new Map<string, { value: string; file: string; line: number }[]>();
  for (const file of program.files) {
    for (const type of file.types) {
      const annotation = type.annotations.find((candidate) => candidate.name === 'ApplicationPath' && isJaxrs(file, candidate));
      if (annotation === undefined) continue;
      const value = program.evalString(annotationArg(annotation, 'value'), { file, type });
      if (value === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'jaxrs-path-unresolved',
          message: `@ApplicationPath on '${type.name}' is not a string literal or a constant docgen could resolve, so the prefix it adds to every resource is not shown.`,
          source: { file: file.file, line: annotation.line },
        });
        continue;
      }
      const module = moduleOf(file.file);
      byModule.set(module, [...(byModule.get(module) ?? []), { value, file: file.file, line: annotation.line }]);
    }
  }
  const result = new Map<string, string>();
  for (const [module, found] of byModule) {
    const distinct = [...new Set(found.map((item) => item.value))];
    if (distinct.length === 1) {
      result.set(module, distinct[0] as string);
      continue;
    }
    const first = found[0] as { file: string; line: number };
    gaps.push({
      extractor: 'endpoints',
      kind: 'jaxrs-application-path-ambiguous',
      message: `Several @ApplicationPath values (${distinct.join(', ')}) are declared in one module; which applies to each resource depends on registration, so none is shown.`,
      source: { file: first.file, line: first.line },
    });
  }
  return result;
}

function readHandler(program: JvmProgram, resource: TypeRef, handler: Handler, prefix: string, gaps: Gap[]): EndpointEntry[] {
  const declaredFile = handler.declaredIn.file;
  const scope: Scope = { file: declaredFile, type: handler.declaredIn.type };
  const classScope: Scope = { file: resource.file, type: resource.type };
  const implementation = handler.override ?? handler.declared;
  const implementationFile = handler.override === undefined ? declaredFile : resource.file;
  const methodPath = pathOf(declaredFile, handler.declared.annotations) ??
    (handler.override === undefined ? undefined : pathOf(resource.file, handler.override.annotations));
  let routePath = '';
  if (methodPath !== undefined) {
    const value = program.evalString(annotationArg(methodPath, 'value'), scope);
    if (value === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'jaxrs-path-unresolved',
        message: `@Path on '${resource.type.name}.${handler.declared.name}' is not a string literal or a constant docgen could resolve, so this endpoint is not documented.`,
        source: { file: declaredFile.file, line: methodPath.line },
      });
      return [];
    }
    routePath = value;
  }
  const classGuards = guardsOf(resource.type.annotations, program, classScope);
  const middleware = [
    ...classGuards,
    ...(handler.override === undefined ? [] : guardsOf(handler.override.annotations, program, classScope)),
    ...guardsOf(handler.declared.annotations, program, scope),
  ];
  const specExcluded = hiddenFromSpec(resource.type.annotations) || hiddenFromSpec(handler.declared.annotations);
  const responseShape = shape(payloadType(implementation.returnType ?? handler.declared.returnType), implementationFile);
  const fullPath = joinPath(prefix, routePath);

  const entries: EndpointEntry[] = [];
  for (const annotation of handler.declared.annotations) {
    const method = VERBS.get(annotation.name);
    if (method === undefined || !isJaxrs(declaredFile, annotation)) continue;
    const requestShape = BODY_METHODS.has(method) ? shape(entityType(implementation), implementationFile) : undefined;
    entries.push(
      endpoint({
        method,
        path: fullPath,
        file: declaredFile.file,
        line: annotation.line,
        handler: { file: implementationFile.file, line: implementation.line },
        middleware,
        ...(requestShape === undefined ? {} : { requestShape }),
        ...(responseShape === undefined ? {} : { responseShape }),
        specExcluded,
      }),
    );
  }
  return entries;
}

/** The unannotated parameter JAX-RS binds the request entity to. */
function entityType(method: JvmMethod): string | undefined {
  const entity = method.params.find(
    (param) =>
      !param.annotations.some((annotation) => NON_BODY_PARAMS.has(annotation.name)) &&
      param.type !== undefined &&
      !INJECTED_TYPES.has(param.type.replace(/<.*$/s, '').split('.').pop() ?? ''),
  );
  return entity?.type;
}

function locatorGaps(resource: TypeRef): Gap[] {
  return resource.type.methods
    .filter((method) => pathOf(resource.file, method.annotations) !== undefined && !isVerbMapped(method, resource))
    .map((method) => ({
      extractor: 'endpoints' as const,
      kind: 'jaxrs-subresource-locator',
      message:
        `'${resource.type.name}.${method.name}' is a sub-resource locator (@Path without an HTTP method). The routes under ` +
        'it are those of the object it returns at runtime, which docgen does not follow, so they are not documented.',
      source: { file: resource.file.file, line: method.line },
    }));
}
