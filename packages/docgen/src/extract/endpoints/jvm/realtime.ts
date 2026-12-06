import type { Gap } from '../../../types/core.js';
import type { EndpointEntry } from '../../../types/entries.js';
import { compareStrings } from '../../../util/sort.js';
import { joinPath } from '../paths.js';
import { annotationFrom, endpoint, guardsOf, hasAnnotation, springParams } from './common.js';
import type { ReaderOutput } from './common.js';
import type { JvmAnnotation, JvmFile, JvmType } from './model.js';
import type { JvmProgram, Scope } from './program.js';
import type { ModuleScope } from './security-apply.js';
import { annotationArg, elementsOf, exprText } from './program.js';
import { isSpringController } from './spring-mvc.js';
import type { CallExpr } from './walk.js';
import { statementExprs, visitExprs } from './walk.js';

/**
 * WebSocket and STOMP endpoints in Spring and Jakarta:
 *
 * - `registerStompEndpoints`: `registry.addEndpoint("/ws")` → `WS`, protocol `stomp`.
 * - `@MessageMapping("/chat")` / `@SubscribeMapping` on a `@Controller` →
 *   `EVENT` at `<application destination prefix>#/chat`, the prefix read from
 *   `setApplicationDestinationPrefixes(...)` in the same build module (empty
 *   when none is configured).
 * - `registerWebSocketHandlers`: `registry.addHandler(handler, "/x")` and
 *   Jakarta `@ServerEndpoint("/x")` → `WS`, protocol `websocket`.
 *
 * `@MessageMapping` is also how Spring declares RSocket handlers. A controller
 * is read as STOMP only when a STOMP broker configuration
 * (`@EnableWebSocketMessageBroker`, `registerStompEndpoints` or
 * `configureMessageBroker`) is in a build module its own module reaches;
 * otherwise a gap says its handlers were not documented.
 */

const MESSAGE_MAPPINGS: ReadonlySet<string> = new Set(['MessageMapping', 'SubscribeMapping']);

export interface RealtimeResult extends ReaderOutput {
  readonly servedTypes: ReadonlySet<JvmType>;
}

export function readRealtime(program: JvmProgram, modules: ModuleScope): RealtimeResult {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const servedTypes = new Set<JvmType>();
  const prefixes = new Map<string, string[]>();
  const stompModules = new Set<string>();
  const moduleOf = (file: string): string => modules.moduleOf(file);

  for (const file of program.files) {
    for (const type of file.types) {
      const scope: Scope = { file, type };
      if (type.annotations.some((annotation) => annotation.name === 'EnableWebSocketMessageBroker')) stompModules.add(moduleOf(file.file));
      for (const method of type.methods) {
        if (method.name === 'configureMessageBroker' || method.name === 'registerStompEndpoints') stompModules.add(moduleOf(file.file));
        if (method.body === undefined) continue;
        if (method.name === 'configureMessageBroker') {
          for (const call of callsNamed(method.body, 'setApplicationDestinationPrefixes')) {
            const values = program.evalStrings({ kind: 'array', items: call.args.map((arg) => arg.value), line: call.line }, scope);
            if (values === undefined) {
              gaps.push(gap('stomp-prefix-unresolved', file, call.line, 'The STOMP application destination prefix is not a literal or constant docgen could resolve, so @MessageMapping destinations are shown without it.'));
              continue;
            }
            const module = moduleOf(file.file);
            prefixes.set(module, [...(prefixes.get(module) ?? []), ...values]);
          }
        } else if (method.name === 'registerStompEndpoints') {
          for (const call of callsNamed(method.body, 'addEndpoint')) {
            for (const arg of call.args) addSocket(program, scope, arg.value, call, 'stomp', entries, gaps);
          }
        } else if (method.name === 'registerWebSocketHandlers') {
          for (const call of callsNamed(method.body, 'addHandler')) {
            for (const arg of call.args.slice(1)) addSocket(program, scope, arg.value, call, 'websocket', entries, gaps);
          }
        }
      }
      const serverEndpoint = type.annotations.find((annotation) => annotation.name === 'ServerEndpoint');
      if (serverEndpoint !== undefined && (annotationFrom(file, serverEndpoint, 'jakarta.websocket') || annotationFrom(file, serverEndpoint, 'javax.websocket'))) {
        const value = program.evalString(annotationArg(serverEndpoint, 'value'), scope);
        if (value === undefined) gaps.push(gap('websocket-path-unresolved', file, serverEndpoint.line, `@ServerEndpoint on '${type.name}' is not a literal or constant docgen could resolve, so this WebSocket endpoint is not documented.`));
        else entries.push(endpoint({ method: 'WS', path: value, file: file.file, line: serverEndpoint.line, middleware: [], protocol: 'websocket' }));
      }
    }
  }

  for (const file of program.files) {
    for (const type of file.types) {
      if (!type.methods.some((method) => hasAnnotation(method.annotations, MESSAGE_MAPPINGS))) continue;
      if (!isSpringController(file, type)) continue;
      servedTypes.add(type);
      const module = moduleOf(file.file);
      const reached = [...stompModules].filter((stompModule) => modules.reaches(module, stompModule)).sort(compareStrings);
      if (reached.length === 0) {
        gaps.push(
          gap(
            'message-mapping-not-stomp',
            file,
            type.line,
            `'${type.name}' has @MessageMapping handlers, but no STOMP broker configuration (@EnableWebSocketMessageBroker, registerStompEndpoints) is in a build module it reaches. They are probably RSocket handlers, or the broker is configured outside this repository; docgen does not document them.`,
          ),
        );
        continue;
      }
      const modulePrefixes = reached.flatMap((stompModule) => prefixes.get(stompModule) ?? []);
      entries.push(...messageHandlers(program, file, type, modulePrefixes.length === 0 ? [''] : [...new Set(modulePrefixes)], gaps));
    }
  }
  return { entries, gaps, servedTypes };
}

function messageHandlers(program: JvmProgram, file: JvmFile, type: JvmType, prefixes: readonly string[], gaps: Gap[]): EndpointEntry[] {
  const scope: Scope = { file, type };
  const classMapping = type.annotations.find((annotation) => annotation.name === 'MessageMapping');
  const classDestinations = classMapping === undefined ? [''] : destinations(program, scope, classMapping, file, gaps);
  if (classDestinations === undefined) return [];
  const entries: EndpointEntry[] = [];
  for (const method of type.methods) {
    for (const annotation of method.annotations) {
      if (!MESSAGE_MAPPINGS.has(annotation.name)) continue;
      const own = destinations(program, scope, annotation, file, gaps);
      if (own === undefined) continue;
      const middleware = [...guardsOf(type.annotations, program, scope), ...guardsOf(method.annotations, program, scope)];
      for (const base of classDestinations) {
        for (const destination of own) {
          const full = base === '' ? destination : destination === '' ? base : joinPath(base, destination);
          for (const prefix of prefixes) {
            entries.push(
              endpoint({
                method: 'EVENT',
                path: `${prefix}#${full}`,
                file: file.file,
                line: annotation.line,
                handler: { file: file.file, line: method.line },
                middleware,
                params: springParams(full),
                protocol: 'stomp',
              }),
            );
          }
        }
      }
    }
  }
  return entries;
}

function destinations(program: JvmProgram, scope: Scope, annotation: JvmAnnotation, file: JvmFile, gaps: Gap[]): string[] | undefined {
  const expression = annotationArg(annotation, 'value');
  if (expression === undefined) return [''];
  const values: string[] = [];
  for (const element of elementsOf(expression)) {
    const value = program.evalString(element, scope);
    if (value === undefined) {
      gaps.push(gap('stomp-destination-unresolved', file, annotation.line, `@${annotation.name}(${exprText(element)}) is not a literal or constant docgen could resolve, so this message handler is not documented.`));
      return undefined;
    }
    values.push(value);
  }
  return values;
}

function addSocket(
  program: JvmProgram,
  scope: Scope,
  arg: CallExpr['args'][number]['value'],
  call: CallExpr,
  protocol: 'stomp' | 'websocket',
  entries: EndpointEntry[],
  gaps: Gap[],
): void {
  const values = program.evalStrings(arg, scope);
  if (values === undefined) {
    gaps.push(gap('websocket-path-unresolved', scope.file, call.line, `${call.name}(...) registers a WebSocket path '${exprText(arg)}' docgen could not resolve, so it is not documented.`));
    return;
  }
  for (const value of values) {
    entries.push(endpoint({ method: 'WS', path: value, file: scope.file.file, line: call.line, middleware: [], protocol }));
  }
}

function callsNamed(body: Parameters<typeof statementExprs>[0], name: string): CallExpr[] {
  const found: CallExpr[] = [];
  visitExprs(statementExprs(body), (expr) => {
    if (expr.kind === 'call' && expr.name === name) found.push(expr);
    return false;
  });
  return found;
}

function gap(kind: string, file: JvmFile, line: number, message: string): Gap {
  return { extractor: 'endpoints', kind, message, source: { file: file.file, line } };
}
