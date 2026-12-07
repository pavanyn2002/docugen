import type { Gap } from '../../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../../types/entries.js';
import { joinPath } from '../paths.js';
import {
  endpoint,
  guardsOf,
  hasAnnotation,
  hiddenFromSpec,
  payloadType,
  placeholderGaps,
  shape,
} from './common.js';
import type { ReaderOutput } from './common.js';
import type { JvmAnnotation, JvmFile, JvmMethod, JvmType } from './model.js';
import type { JvmProgram, Scope, TypeRef } from './program.js';
import { annotationArg, elementsOf, exprText, lastName } from './program.js';
import { isMicronautController } from './micronaut.js';
import { collectHandlers, unexplainedOverrides } from './handlers.js';
import type { Handler } from './handlers.js';

/**
 * Spring MVC (and annotated WebFlux) controllers, from the syntax tree.
 *
 * A Spring route is two annotations composed: a prefix on the controller type
 * and a mapping on the method. Spring finds both through the type hierarchy,
 * so this reader does too: a controller's prefix may sit on an interface it
 * implements or a class it extends, and in API-first projects the method
 * mappings themselves sit on a generated interface the controller implements.
 * When those types are in the repository they are read; when they are not, a
 * gap says where the routes may be hiding.
 *
 * `@FeignClient` / `@HttpExchange` interfaces reuse the mapping annotations to
 * describe calls they make, and serve nothing.
 */

const MAPPING_VERBS: ReadonlyMap<string, HttpMethod | undefined> = new Map([
  ['GetMapping', 'GET'],
  ['PostMapping', 'POST'],
  ['PutMapping', 'PUT'],
  ['PatchMapping', 'PATCH'],
  ['DeleteMapping', 'DELETE'],
  ['RequestMapping', undefined],
]);

export const SPRING_MAPPINGS: ReadonlySet<string> = new Set(MAPPING_VERBS.keys());
const CONTROLLER_ANNOTATIONS: ReadonlySet<string> = new Set(['RestController', 'Controller']);
export const CLIENT_ANNOTATIONS: ReadonlySet<string> = new Set(['FeignClient', 'HttpExchange', 'RegisterRestClient', 'Client']);
const REQUEST_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
/** Interfaces no controller method is served through. */
const PLAIN_INTERFACES: ReadonlySet<string> = new Set(['Serializable', 'Cloneable', 'AutoCloseable', 'Closeable', 'InitializingBean', 'DisposableBean', 'ApplicationContextAware', 'BeanNameAware']);

/** A Spring controller: `@RestController` / `@Controller`, not Micronaut's `@Controller`. */
export function isSpringController(file: JvmFile, type: JvmType): boolean {
  if (type.kind !== 'class' && type.kind !== 'object') return false;
  if (!hasAnnotation(type.annotations, CONTROLLER_ANNOTATIONS)) return false;
  return !isMicronautController(file, type);
}

export function isClientType(type: JvmType): boolean {
  return hasAnnotation(type.annotations, CLIENT_ANNOTATIONS);
}

export interface SpringMvcResult extends ReaderOutput {
  /** Types whose mappings were served through a controller (directly or inherited). */
  readonly servedTypes: ReadonlySet<JvmType>;
}

export function readSpringMvc(program: JvmProgram): SpringMvcResult {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const servedTypes = new Set<JvmType>();

  for (const file of program.files) {
    for (const type of file.types) {
      if (!isSpringController(file, type)) continue;
      const controller: TypeRef = { file, type };
      servedTypes.add(type);
      const output = readController(program, controller, servedTypes);
      entries.push(...output.entries);
      gaps.push(...output.gaps);
    }
  }
  return { entries, gaps, servedTypes };
}

function readController(program: JvmProgram, controller: TypeRef, servedTypes: Set<JvmType>): ReaderOutput {
  const gaps: Gap[] = [];
  const handlers = springHandlers(program, controller, servedTypes, gaps);
  if (handlers.length === 0) return { entries: [], gaps };

  const prefixes = classPrefixes(program, controller, gaps);
  if (prefixes === undefined) return { entries: [], gaps };
  gaps.push(
    ...placeholderGaps(prefixes, `The class-level prefix of '${controller.type.name}'`, {
      file: controller.file.file,
      line: controller.type.line,
    }),
  );

  const entries: EndpointEntry[] = [];
  for (const handler of handlers) {
    for (const annotation of handler.declared.annotations) {
      if (!MAPPING_VERBS.has(annotation.name)) continue;
      entries.push(...readMapping(program, controller, handler, annotation, prefixes, gaps));
    }
  }
  return { entries, gaps };
}

function springHandlers(program: JvmProgram, controller: TypeRef, servedTypes: Set<JvmType>, gaps: Gap[]): readonly Handler[] {
  const result = collectHandlers(program, controller, isSpringMapped);
  for (const type of result.contributors) servedTypes.add(type);
  // Overrides with no mapping anywhere visible: their mapping may be on a
  // supertype that is not in the repository (often generated at build time).
  const unexplained = unexplainedOverrides(controller, result, isSpringMapped);
  const missingInterfaces = result.missing.filter((name) => name !== controller.type.superclass && !PLAIN_INTERFACES.has(name));
  if (unexplained.length > 0 && missingInterfaces.length > 0) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-interface-not-in-repository',
      message:
        `'${controller.type.name}' implements ${missingInterfaces.map((name) => `'${name}'`).join(', ')}, not declared in ` +
        `this repository, and overrides ${unexplained.length} method(s) without a mapping of their own ` +
        `(${unexplained.slice(0, 5).map((method) => method.name).join(', ')}${unexplained.length > 5 ? ', ...' : ''}). ` +
        'If the interface declares their request mappings (as an OpenAPI-generated API interface does), those endpoints ' +
        'are served but cannot be documented from source.',
      source: { file: controller.file.file, line: controller.type.line },
    });
  }
  return result.handlers;
}

function isSpringMapped(method: JvmMethod): boolean {
  return method.annotations.some((annotation) => MAPPING_VERBS.has(annotation.name));
}

/**
 * The type-level `@RequestMapping` paths: the controller's own, else the
 * first found on its interfaces, then its superclass chain (Spring's
 * type-hierarchy search order), else `['']`.
 */
function classPrefixes(program: JvmProgram, controller: TypeRef, gaps: Gap[]): readonly string[] | undefined {
  const search = (ref: TypeRef, seen: Set<JvmType>): { ref: TypeRef; mapping: JvmAnnotation } | 'missing-superclass' | undefined => {
    const own = ref.type.annotations.find((annotation) => annotation.name === 'RequestMapping');
    if (own !== undefined) return { ref, mapping: own };
    const { found, missing } = program.supertypes(ref);
    const interfaces = found.filter((candidate) => candidate.type.kind === 'interface');
    for (const candidate of interfaces) {
      if (seen.has(candidate.type)) continue;
      seen.add(candidate.type);
      const result = search(candidate, seen);
      if (result !== undefined && result !== 'missing-superclass') return result;
    }
    const superclass = ref.type.superclass;
    if (superclass === undefined) return undefined;
    if (missing.includes(superclass)) return 'missing-superclass';
    const parent = found.find((candidate) => candidate.type.name === superclass);
    if (parent === undefined || seen.has(parent.type)) return undefined;
    seen.add(parent.type);
    return search(parent, seen);
  };

  const result = search(controller, new Set([controller.type]));
  if (result === undefined) return [''];
  if (result === 'missing-superclass') {
    const missingName = missingSuperclass(program, controller);
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-base-controller-unresolved',
      message:
        `'${controller.type.name}' extends '${missingName}', which is not declared in this repository. If that class ` +
        'carries a type-level @RequestMapping, these endpoints are served under a prefix that is not shown.',
      source: { file: controller.file.file, line: controller.type.line },
    });
    return [''];
  }

  const { ref, mapping } = result;
  const scope: Scope = { file: ref.file, type: ref.type };
  const expression = annotationArg(mapping, 'value', 'path');
  if (expression === undefined) return [''];
  const values: string[] = [];
  for (const element of elementsOf(expression)) {
    const value = program.evalString(element, scope);
    if (value === undefined) {
      const inherited = ref.type !== controller.type;
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-path-unresolved',
        message: inherited
          ? `'${controller.type.name}' inherits its @RequestMapping prefix from '${ref.type.name}', where it is ` +
            `'${exprText(element)}', not a string literal or a constant docgen could resolve. Every endpoint in this ` +
            'controller is left out rather than documented under the wrong URL.'
          : `The @RequestMapping prefix of '${controller.type.name}' is '${exprText(element)}', which is not a ` +
            'string literal or a constant docgen could resolve. Every endpoint in this controller is ' +
            'left out rather than documented under the wrong URL.',
        source: inherited ? { file: controller.file.file, line: controller.type.line } : { file: ref.file.file, line: mapping.line },
      });
      return undefined;
    }
    values.push(value);
  }
  return values;
}

/** The first superclass in the chain that is not declared in the repository. */
function missingSuperclass(program: JvmProgram, controller: TypeRef): string {
  let current: TypeRef | undefined = controller;
  const seen = new Set<JvmType>();
  while (current !== undefined && !seen.has(current.type)) {
    seen.add(current.type);
    const name: string | undefined = current.type.superclass;
    if (name === undefined) break;
    const parent = program.resolveType(name, { file: current.file, type: current.type });
    if (parent === undefined) return name;
    current = parent;
  }
  return controller.type.superclass ?? '';
}

function readMapping(
  program: JvmProgram,
  controller: TypeRef,
  handler: Handler,
  annotation: JvmAnnotation,
  prefixes: readonly string[],
  gaps: Gap[],
): EndpointEntry[] {
  const declaredFile = handler.declaredIn.file;
  const scope: Scope = { file: declaredFile, type: handler.declaredIn.type };
  const owner = controller.type.name;
  const methods = requestMethods(annotation);
  if (methods === undefined) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'spring-method-unresolved',
      message: `@${annotation.name} in '${owner}' names its HTTP method with an expression docgen could not read, so this endpoint is not documented.`,
      source: { file: declaredFile.file, line: annotation.line },
    });
    return [];
  }

  const implementation = handler.override ?? handler.declared;
  const implementationFile = handler.override === undefined ? declaredFile : controller.file;
  const classScope: Scope = { file: controller.file, type: controller.type };
  const middleware = [
    ...guardsOf(controller.type.annotations, program, classScope),
    ...(handler.override === undefined ? [] : guardsOf(handler.override.annotations, program, classScope)),
    ...guardsOf(handler.declared.annotations, program, scope),
  ];
  const specExcluded =
    hiddenFromSpec(controller.type.annotations) ||
    hiddenFromSpec(handler.declared.annotations) ||
    (handler.override !== undefined && hiddenFromSpec(handler.override.annotations));
  const requestShape = shape(requestBodyType(handler), implementationFile);
  const writesBody =
    hasAnnotation(controller.type.annotations, 'RestController') ||
    hasAnnotation(controller.type.annotations, 'ResponseBody') ||
    hasAnnotation(implementation.annotations, 'ResponseBody') ||
    hasAnnotation(handler.declared.annotations, 'ResponseBody') ||
    /^(?:[\w.]+\.)?(?:ResponseEntity|HttpEntity)\b/.test(implementation.returnType ?? handler.declared.returnType ?? '');
  const responseShape = writesBody
    ? shape(payloadType(implementation.returnType ?? handler.declared.returnType), implementationFile)
    : undefined;

  const expression = annotationArg(annotation, 'value', 'path');
  const elements = expression === undefined ? [] : elementsOf(expression);
  const paths: string[] = [];
  if (expression === undefined) paths.push('');
  for (const element of elements) {
    const value = program.evalString(element, scope);
    if (value === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'spring-path-unresolved',
        message:
          `@${annotation.name}(${exprText(element)}) in '${owner}' does not use a string ` +
          'literal or a constant docgen could resolve, so this endpoint is not documented.',
        source: { file: declaredFile.file, line: annotation.line },
      });
      continue;
    }
    gaps.push(...placeholderGaps([value], `@${annotation.name} in '${owner}'`, { file: declaredFile.file, line: annotation.line }));
    paths.push(value);
  }

  const entries: EndpointEntry[] = [];
  for (const routePath of paths) {
    for (const prefix of prefixes) {
      const fullPath = joinPath(prefix, routePath);
      for (const method of methods) {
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
    }
  }
  return entries;
}

/**
 * `method = RequestMethod.GET` or an array of them. A `@RequestMapping` that
 * names no method answers every verb, which is what `ALL` means here — that is
 * Spring's documented behaviour, not a guess. Undefined when the expression
 * names something that is not a request method.
 */
function requestMethods(annotation: JvmAnnotation): readonly HttpMethod[] | undefined {
  const fixed = MAPPING_VERBS.get(annotation.name);
  if (fixed !== undefined) return [fixed];
  const expression = annotationArg(annotation, 'method');
  if (expression === undefined) return ['ALL'];
  const names = elementsOf(expression).map(lastName);
  if (names.length === 0) return ['ALL'];
  if (names.some((name) => name === undefined || !REQUEST_METHODS.has(name))) return undefined;
  return [...new Set(names as HttpMethod[])].sort();
}

/** The declared type of the `@RequestBody` parameter, on the implementation or the declaration. */
function requestBodyType(handler: Handler): string | undefined {
  for (const method of [handler.override, handler.declared]) {
    if (method === undefined) continue;
    const index = method.params.findIndex((param) => hasAnnotation(param.annotations, 'RequestBody'));
    if (index === -1) continue;
    return (handler.override ?? method).params[index]?.type ?? method.params[index]?.type;
  }
  return undefined;
}
