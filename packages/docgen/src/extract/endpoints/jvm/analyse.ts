import type { Gap } from '../../../types/core.js';
import type { EndpointEntry } from '../../../types/entries.js';
import { compareStrings } from '../../../util/sort.js';
import { annotationFrom, hasAnnotation } from './common.js';
import { readFunctionalRoutes } from './functional-routes.js';
import { readJaxrs } from './jaxrs.js';
import { readKtor } from './ktor.js';
import { MICRONAUT_VERBS, isMicronautController, readMicronaut } from './micronaut.js';
import type { JvmFile, JvmType } from './model.js';
import { JvmProgram } from './program.js';
import { readRealtime } from './realtime.js';
import { applySecurity } from './security-apply.js';
import type { ModuleScope } from './security-apply.js';
import { SPRING_MAPPINGS, isClientType, readSpringMvc } from './spring-mvc.js';
import { readSecurityConfig } from './spring-security.js';

/**
 * Every JVM endpoint reader over one set of parsed files, plus the checks
 * that make a miss visible: a mapping annotation on a type that no reader
 * turned into endpoints is a gap, never silence.
 */

export interface JvmAnalysis {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  /** Frameworks that produced entries or gaps: `spring`, `spring-functional`, `jax-rs`, `micronaut`, `ktor`, `spring-websocket`. */
  readonly frameworks: readonly string[];
  /** True when a Spring Security configuration was found and read. */
  readonly securityRead: boolean;
}

export function analyseJvm(files: readonly JvmFile[], modules: ModuleScope): JvmAnalysis {
  const program = new JvmProgram(files);
  const moduleOf = (file: string): string => modules.moduleOf(file);
  const spring = readSpringMvc(program);
  const micronaut = readMicronaut(program);
  const jaxrs = readJaxrs(program, moduleOf);
  const functional = readFunctionalRoutes(program);
  const ktor = readKtor(program);
  const realtime = readRealtime(program, moduleOf);
  const security = readSecurityConfig(program);

  const frameworks: string[] = [];
  const note = (name: string, output: { entries: readonly unknown[]; gaps: readonly unknown[] }): void => {
    if (output.entries.length > 0 || output.gaps.length > 0) frameworks.push(name);
  };
  note('spring', spring);
  note('spring-functional', functional);
  note('jax-rs', jaxrs);
  note('micronaut', micronaut);
  note('ktor', ktor);
  note('spring-websocket', realtime);

  const raw = [...spring.entries, ...micronaut.entries, ...jaxrs.entries, ...functional.entries, ...ktor.entries, ...realtime.entries];
  const applied = applySecurity(raw, security.chains, modules);
  const served = new Set<JvmType>([...spring.servedTypes, ...micronaut.servedTypes, ...jaxrs.servedTypes, ...realtime.servedTypes]);

  const gaps: Gap[] = [
    ...spring.gaps,
    ...micronaut.gaps,
    ...jaxrs.gaps,
    ...functional.gaps,
    ...ktor.gaps,
    ...realtime.gaps,
    ...security.gaps,
    ...applied.gaps,
    ...auditUnserved(program, served),
    ...files.flatMap((file) => (file.syntaxGap === undefined ? [] : [file.syntaxGap])),
  ];

  const entries = [...applied.entries].sort(
    (a, b) =>
      compareStrings(a.source.file, b.source.file) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      compareStrings(a.path, b.path) ||
      compareStrings(a.method, b.method),
  );
  return { entries, gaps, frameworks, securityRead: security.chains.length > 0 };
}

/**
 * A type declaring request mappings that no reader served: not a controller,
 * not inherited by one, not an outbound client.
 */
function auditUnserved(program: JvmProgram, served: ReadonlySet<JvmType>): Gap[] {
  const gaps: Gap[] = [];
  for (const file of program.files) {
    for (const type of file.types) {
      if (served.has(type) || isClientType(type)) continue;
      const springMapped = type.methods.some((method) => hasAnnotation(method.annotations, SPRING_MAPPINGS));
      const messageMapped = type.methods.some((method) => hasAnnotation(method.annotations, 'MessageMapping') || hasAnnotation(method.annotations, 'SubscribeMapping'));
      const micronautMapped = isMicronautSource(file) && type.methods.some((method) => method.annotations.some((annotation) => MICRONAUT_VERBS.has(annotation.name) && annotationFrom(file, annotation, 'io.micronaut.')));
      if (springMapped && !isMicronautController(file, type)) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'spring-mapping-outside-controller',
          message:
            `'${type.name}' declares request mappings but is not annotated @Controller or @RestController, and no controller ` +
            'in this repository implements or extends it (or it is a composed annotation), so they are not documented.',
          source: { file: file.file, line: type.line },
        });
      } else if (messageMapped) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'stomp-mapping-outside-controller',
          message: `'${type.name}' declares @MessageMapping handlers but is not a @Controller, so they are not documented.`,
          source: { file: file.file, line: type.line },
        });
      } else if (micronautMapped) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'micronaut-mapping-outside-controller',
          message: `'${type.name}' declares Micronaut route annotations but is not a @Controller, and no controller in this repository implements or extends it, so they are not documented.`,
          source: { file: file.file, line: type.line },
        });
      }
    }
  }
  return gaps;
}

function isMicronautSource(file: JvmFile): boolean {
  return file.imports.some((entry) => entry.path.startsWith('io.micronaut.'));
}
