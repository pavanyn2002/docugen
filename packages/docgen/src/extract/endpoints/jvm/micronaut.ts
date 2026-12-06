import type { Gap } from '../../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../../types/entries.js';
import { joinPath } from '../paths.js';
import { annotationFrom, endpoint, guardsOf, hasAnnotation, hiddenFromSpec, payloadType, shape } from './common.js';
import type { ReaderOutput } from './common.js';
import { collectHandlers } from './handlers.js';
import type { Handler } from './handlers.js';
import type { JvmAnnotation, JvmFile, JvmMethod, JvmType } from './model.js';
import type { JvmProgram, Scope, TypeRef } from './program.js';
import { annotationArg, elementsOf, exprText } from './program.js';

/**
 * Micronaut controllers: `@Controller("/pets")` with `@Get("/{id}")`,
 * `@Post`, ... on methods, inherited from interfaces as Micronaut allows.
 *
 * Micronaut's `@Controller` shares its simple name with Spring's, so the
 * annotation is attributed by import (`io.micronaut.http.annotation`).
 * Micronaut URI templates are RFC 6570: `{?max,offset}` is a query string and
 * is dropped from the path, `{/id}` is an optional segment.
 */

const VERBS: ReadonlyMap<string, HttpMethod> = new Map([
  ['Get', 'GET'],
  ['Post', 'POST'],
  ['Put', 'PUT'],
  ['Delete', 'DELETE'],
  ['Patch', 'PATCH'],
  ['Head', 'HEAD'],
  ['Options', 'OPTIONS'],
]);

export const MICRONAUT_VERBS: ReadonlySet<string> = new Set([...VERBS.keys(), 'Trace', 'CustomHttpMethod']);

export function isMicronautFile(file: JvmFile): boolean {
  return file.imports.some((entry) => entry.path.startsWith('io.micronaut.'));
}

export function isMicronautController(file: JvmFile, type: JvmType): boolean {
  const controller = type.annotations.find((annotation) => annotation.name === 'Controller');
  return controller !== undefined && annotationFrom(file, controller, 'io.micronaut.');
}

function isMicronautMapped(file: JvmFile): (method: JvmMethod) => boolean {
  return (method) => method.annotations.some((annotation) => MICRONAUT_VERBS.has(annotation.name) && annotationFrom(file, annotation, 'io.micronaut.'));
}

export interface MicronautResult extends ReaderOutput {
  readonly servedTypes: ReadonlySet<JvmType>;
}

export function readMicronaut(program: JvmProgram): MicronautResult {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const servedTypes = new Set<JvmType>();
  for (const file of program.files) {
    if (!isMicronautFile(file)) continue;
    for (const type of file.types) {
      if (type.kind !== 'class' && type.kind !== 'object') continue;
      if (!isMicronautController(file, type)) continue;
      servedTypes.add(type);
      const controller: TypeRef = { file, type };
      const result = collectHandlers(program, controller, (method, owner) => isMicronautMapped(owner.file)(method));
      for (const contributor of result.contributors) servedTypes.add(contributor);
      const prefix = controllerPrefix(program, controller, gaps);
      if (prefix === undefined) continue;
      for (const handler of result.handlers) entries.push(...readHandler(program, controller, handler, prefix, gaps));
    }
  }
  return { entries, gaps, servedTypes };
}

function controllerPrefix(program: JvmProgram, controller: TypeRef, gaps: Gap[]): string | undefined {
  const annotation = controller.type.annotations.find((candidate) => candidate.name === 'Controller') as JvmAnnotation;
  const expression = annotationArg(annotation, 'value');
  if (expression === undefined) return '/';
  const value = program.evalString(expression, { file: controller.file, type: controller.type });
  if (value === undefined) {
    gaps.push({
      extractor: 'endpoints',
      kind: 'micronaut-path-unresolved',
      message:
        `The @Controller path of '${controller.type.name}' is '${exprText(expression)}', which is not a string literal ` +
        'or a constant docgen could resolve. Every endpoint in this controller is left out rather than documented under the wrong URL.',
      source: { file: controller.file.file, line: annotation.line },
    });
    return undefined;
  }
  return value;
}

function readHandler(program: JvmProgram, controller: TypeRef, handler: Handler, prefix: string, gaps: Gap[]): EndpointEntry[] {
  const entries: EndpointEntry[] = [];
  const declaredFile = handler.declaredIn.file;
  const scope: Scope = { file: declaredFile, type: handler.declaredIn.type };
  const classScope: Scope = { file: controller.file, type: controller.type };
  const implementation = handler.override ?? handler.declared;
  const implementationFile = handler.override === undefined ? declaredFile : controller.file;
  const middleware = [
    ...guardsOf(controller.type.annotations, program, classScope),
    ...(handler.override === undefined ? [] : guardsOf(handler.override.annotations, program, classScope)),
    ...guardsOf(handler.declared.annotations, program, scope),
  ];
  const specExcluded = hiddenFromSpec(controller.type.annotations) || hiddenFromSpec(handler.declared.annotations);
  const bodyIndex = handler.declared.params.findIndex((param) => {
    const body = param.annotations.find((annotation) => annotation.name === 'Body');
    return body !== undefined && body.args.length === 0;
  });
  const requestShape = bodyIndex === -1 ? undefined : shape(implementation.params[bodyIndex]?.type ?? handler.declared.params[bodyIndex]?.type, implementationFile);
  const responseShape = shape(payloadType(implementation.returnType ?? handler.declared.returnType), implementationFile);

  for (const annotation of handler.declared.annotations) {
    if (!MICRONAUT_VERBS.has(annotation.name)) continue;
    const method = VERBS.get(annotation.name);
    if (method === undefined) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'micronaut-method-not-read',
        message: `@${annotation.name} in '${controller.type.name}' declares a request method docgen does not model, so this endpoint is not documented.`,
        source: { file: declaredFile.file, line: annotation.line },
      });
      continue;
    }
    const expression = annotationArg(annotation, 'value', 'uri') ?? annotationArg(annotation, 'uris');
    const paths: string[] = [];
    if (expression === undefined) paths.push('');
    for (const element of expression === undefined ? [] : elementsOf(expression)) {
      const value = program.evalString(element, scope);
      if (value === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'micronaut-path-unresolved',
          message: `@${annotation.name}(${exprText(element)}) in '${controller.type.name}' does not use a string literal or a constant docgen could resolve, so this endpoint is not documented.`,
          source: { file: declaredFile.file, line: annotation.line },
        });
        continue;
      }
      paths.push(value);
    }
    for (const routePath of paths) {
      const fullPath = joinPath(normaliseTemplate(prefix), normaliseTemplate(routePath));
      entries.push(
        endpoint({
          method,
          path: fullPath,
          file: declaredFile.file,
          line: annotation.line,
          handler: { file: implementationFile.file, line: implementation.line },
          middleware,
          ...(requestShape === undefined ? {} : { requestShape }),
          ...(responseShape === undefined || hasAnnotation(implementation.annotations, 'View') ? {} : { responseShape }),
          specExcluded,
        }),
      );
    }
  }
  return entries;
}

/** RFC 6570 → path: drop `{?query}` / `{&query}`, `{/id}` → `/{id}`, `{+path}` → `{path}`. */
export function normaliseTemplate(template: string): string {
  return template
    .replace(/\{[?&][^}]*\}/g, '')
    .replace(/\{\/([^}]+)\}/g, '/{$1}')
    .replace(/\{\+([^}]+)\}/g, '{$1}');
}
