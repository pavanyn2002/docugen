import type { Gap } from '../../../types/core.js';
import type { EndpointEntry, EndpointProtocol, HttpMethod, ShapeRef } from '../../../types/entries.js';
import type { JvmAnnotation, JvmFile, JvmMethod, JvmType } from './model.js';
import type { JvmProgram, Scope } from './program.js';
import { annotationArg, elementsOf, exprText } from './program.js';

/** Shared pieces of the JVM endpoint readers: guards, shapes, path parameters, entries. */

export interface ReaderOutput {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

/** Method-security annotations, Spring and Jakarta (JSR-250), plus Quarkus `@Authenticated`. */
export const SECURITY_ANNOTATIONS: ReadonlySet<string> = new Set([
  'PreAuthorize',
  'PostAuthorize',
  'Secured',
  'RolesAllowed',
  'PermitAll',
  'DenyAll',
  'Authenticated',
]);

/** Micronaut's `SecurityRule` constants, which stand for these expressions. */
const SECURITY_RULE_CONSTANTS: ReadonlyMap<string, string> = new Map([
  ['SecurityRule.IS_AUTHENTICATED', 'isAuthenticated()'],
  ['SecurityRule.IS_ANONYMOUS', 'isAnonymous()'],
  ['SecurityRule.DENY_ALL', 'denyAll()'],
]);

/**
 * `@PreAuthorize("hasRole('ADMIN')")` → `PreAuthorize(hasRole('ADMIN'))`,
 * `@Secured({"ROLE_A", "ROLE_B"})` → `Secured(ROLE_A, ROLE_B)`.
 */
export function describeGuard(annotation: JvmAnnotation, program: JvmProgram, scope: Scope): string {
  if (annotation.args.length === 0) return annotation.name;
  const value = annotationArg(annotation, 'value');
  if (value === undefined) return `${annotation.name}(${annotation.args.map((arg) => exprText(arg.value)).join(', ')})`;
  const parts = elementsOf(value).map((element) => {
    if (element.kind === 'name') {
      const known = SECURITY_RULE_CONSTANTS.get(element.path.slice(-2).join('.'));
      if (known !== undefined) return known;
    }
    return program.evalString(element, scope) ?? exprText(element);
  });
  return `${annotation.name}(${parts.join(', ')})`;
}

export function guardsOf(annotations: readonly JvmAnnotation[], program: JvmProgram, scope: Scope): string[] {
  return annotations.filter((annotation) => SECURITY_ANNOTATIONS.has(annotation.name)).map((annotation) => describeGuard(annotation, program, scope));
}

/**
 * True when springdoc / swagger is told to leave the operation out of the
 * generated spec: `@Hidden`, `@Operation(hidden = true)`, `@ApiIgnore`,
 * `@ApiOperation(hidden = true)`.
 */
export function hiddenFromSpec(annotations: readonly JvmAnnotation[]): boolean {
  return annotations.some((annotation) => {
    if (annotation.name === 'Hidden' || annotation.name === 'ApiIgnore') return true;
    if (annotation.name !== 'Operation' && annotation.name !== 'ApiOperation') return false;
    const hidden = annotationArg(annotation, 'hidden');
    return hidden?.kind === 'name' && hidden.path.join('.') === 'true';
  });
}

/** Wrappers whose single type argument is the payload actually sent. */
const PAYLOAD_WRAPPERS: ReadonlySet<string> = new Set([
  'ResponseEntity',
  'HttpEntity',
  'Mono',
  'CompletableFuture',
  'CompletionStage',
  'DeferredResult',
  'Callable',
  'WebAsyncTask',
  'ListenableFuture',
  'Optional',
  'Uni',
  'RestResponse',
  'HttpResponse',
  'MutableHttpResponse',
  'Single',
  'Maybe',
]);

/** Return types that say nothing about the payload. */
const OPAQUE_TYPES: ReadonlySet<string> = new Set(['void', 'Void', 'Unit', 'Object', 'Any', 'Response', 'ModelAndView', 'View', 'Nothing']);

/** `ResponseEntity<List<OrderDto>>` → `List<OrderDto>`; `void`, raw wrappers and wildcards → undefined. */
export function payloadType(written: string | undefined): string | undefined {
  let type = written?.replace(/\s+/g, ' ').trim().replace(/\?$/, '');
  for (let guard = 0; type !== undefined && guard < 4; guard += 1) {
    const open = type.indexOf('<');
    const base = (open === -1 ? type : type.slice(0, open)).split('.').pop()?.trim() ?? '';
    if (!PAYLOAD_WRAPPERS.has(base)) break;
    if (open === -1 || !type.endsWith('>')) return undefined;
    const inner = type.slice(open + 1, -1).trim();
    if (topLevelComma(inner)) return undefined;
    type = inner.replace(/^(?:out|in)\s+/, '').replace(/\?$/, '');
  }
  if (type === undefined || type === '' || type === '?' || type === '*' || type.startsWith('? ')) return undefined;
  const base = type.replace(/<.*$/s, '').split('.').pop() ?? type;
  return OPAQUE_TYPES.has(base) ? undefined : type;
}

function topLevelComma(text: string): boolean {
  let depth = 0;
  for (const char of text) {
    if (char === '<') depth += 1;
    else if (char === '>') depth -= 1;
    else if (char === ',' && depth === 0) return true;
  }
  return false;
}

export function shape(type: string | undefined, file: JvmFile): ShapeRef | undefined {
  if (type === undefined || type === '') return undefined;
  return { name: type.replace(/\s+/g, ' '), kind: file.language };
}

/** `{id}`, `{id:\\d+}` and `{*rest}` — anywhere in a segment, as Spring allows. */
export function springParams(routePath: string): readonly string[] {
  return [...routePath.matchAll(/\{\*?\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::(?:[^{}]|\{[^{}]*\})*)?\}/g)].map(
    (match) => match[1] as string,
  );
}

const PLACEHOLDER = /\$\{([^}:]*)(?::([^}]*))?\}/g;

/** `${api.prefix:/api}` placeholders in a mapping path, with their defaults. */
export function propertyPlaceholders(routePath: string): readonly { readonly text: string; readonly fallback?: string }[] {
  return [...routePath.matchAll(PLACEHOLDER)].map((match) => ({
    text: match[0],
    ...(match[2] === undefined ? {} : { fallback: match[2] }),
  }));
}

export function withoutPlaceholders(routePath: string): string {
  return routePath.replace(PLACEHOLDER, '');
}

/**
 * A path holding `${property}` is only known once the application is
 * configured. It is kept as written and flagged, never substituted.
 */
export function placeholderGaps(paths: readonly string[], subject: string, source: { file: string; line: number }): readonly Gap[] {
  const placeholders = paths.flatMap((routePath) => propertyPlaceholders(routePath));
  if (placeholders.length === 0) return [];
  const described = [
    ...new Set(
      placeholders.map((placeholder) =>
        placeholder.fallback === undefined ? placeholder.text : `${placeholder.text} (default '${placeholder.fallback}')`,
      ),
    ),
  ];
  return [
    {
      extractor: 'endpoints',
      kind: 'spring-path-from-property',
      message:
        `${subject} uses the configuration propert${described.length === 1 ? 'y' : 'ies'} ` +
        `${described.join(', ')}. The real path is set per environment, so it is shown as written and ` +
        'marked unresolved.',
      source,
    },
  ];
}

export interface EntryInput {
  readonly method: HttpMethod;
  readonly path: string;
  readonly file: string;
  readonly line: number;
  readonly handler?: { readonly file: string; readonly line: number };
  readonly middleware: readonly string[];
  readonly params?: readonly string[];
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
  readonly specExcluded?: boolean;
  readonly protocol?: EndpointProtocol;
  readonly finalPathResolved?: boolean;
}

export function endpoint(input: EntryInput): EndpointEntry {
  const fromProperty = propertyPlaceholders(input.path).length > 0;
  const unresolved = input.finalPathResolved === false || fromProperty;
  return {
    id: `endpoint:${input.method}:${input.path}`,
    source: { file: input.file, line: input.line },
    extractionMethod: 'ast',
    certainty: 'high',
    method: input.method,
    path: input.path,
    params: input.params ?? springParams(withoutPlaceholders(input.path)),
    ...(unresolved ? { finalPathResolved: false } : {}),
    ...(input.handler === undefined ? {} : { handler: input.handler }),
    middleware: dedupe(input.middleware),
    ...(input.requestShape === undefined ? {} : { requestShape: input.requestShape }),
    ...(input.responseShape === undefined ? {} : { responseShape: input.responseShape }),
    ...(input.specExcluded === true ? { specExcluded: true } : {}),
    ...(input.protocol === undefined ? {} : { protocol: input.protocol }),
  };
}

function dedupe(values: readonly string[]): string[] {
  return values.filter((value, index) => values.indexOf(value) === index);
}

/** Two methods are the same operation when name and arity agree (an override). */
export function sameSignature(a: JvmMethod, b: JvmMethod): boolean {
  return a.name === b.name && a.params.length === b.params.length;
}

export function hasAnnotation(annotations: readonly JvmAnnotation[], names: ReadonlySet<string> | string): boolean {
  return annotations.some((annotation) => (typeof names === 'string' ? annotation.name === names : names.has(annotation.name)));
}

/** True when the file imports from, or names annotations in, a package. */
export function usesPackage(file: JvmFile, prefix: string): boolean {
  return file.imports.some((entry) => entry.path.startsWith(prefix));
}

export function annotationFrom(file: JvmFile, annotation: JvmAnnotation, packagePrefix: string): boolean {
  if (annotation.written.includes('.')) return annotation.written.startsWith(packagePrefix);
  return file.imports.some(
    (entry) =>
      entry.path.startsWith(packagePrefix) &&
      (entry.wildcard || entry.path.endsWith(`.${annotation.name}`)),
  );
}

export function typeScope(file: JvmFile, type: JvmType): Scope {
  return { file, type };
}
