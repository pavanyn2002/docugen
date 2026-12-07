import type { SourceRef } from '../../types/core.js';
import type { GrpcImplementation } from './implementation.js';
import { bracketed, interceptorLabel, lineAt, methodKey, splitArguments, stripComments } from './source-text.js';

/**
 * Java and Kotlin gRPC services.
 *
 * grpc-java generates `GreeterGrpc.GreeterImplBase`; a service is a class that
 * extends it (grpc-kotlin: `GreeterGrpcKt.GreeterCoroutineImplBase`). Such a
 * class is written to be served: grpc-spring-boot-starter registers every
 * `@GrpcService` bean, and plain servers pass an instance to
 * `ServerBuilder.addService`. The generated class lives in the proto's
 * `java_package` (or its package), which the import names. Methods are the
 * rpc names in lowerCamelCase; `@GrpcService(interceptors = {...})` lists
 * interceptors.
 */

export interface JvmSource {
  readonly file: string;
  readonly text: string;
}

const JAVA_BASE = /\bclass\s+(\w+)(?:<[^>{]*>)?\s+extends\s+((?:[\w]+\.)*)(\w+)Grpc\.(\w+)ImplBase\b/g;
const KOTLIN_BASE = /\bclass\s+(\w+)(?:<[^>{]*>)?(?:\s*\([^)]*\))?\s*:\s*((?:[\w]+\.)*)(\w+)(Grpc|GrpcKt)\.(\w+?)(?:Coroutine)?ImplBase\s*\(/g;

export function scanJvmServers(sources: readonly JvmSource[]): readonly GrpcImplementation[] {
  const implementations: GrpcImplementation[] = [];
  for (const source of sources) {
    if (!source.text.includes('ImplBase')) continue;
    const kotlin = source.file.endsWith('.kt');
    const code = stripComments(source.text, 'c');
    const ownPackage = /^\s*package\s+([\w.]+)/m.exec(code)?.[1];
    const pattern = kotlin ? KOTLIN_BASE : JAVA_BASE;
    for (const match of code.matchAll(pattern)) {
      const offset = match.index ?? 0;
      // `abstract class Base extends GreeterImplBase` is not served by itself.
      const before = code.slice(Math.max(0, offset - 40), offset);
      if (/\babstract\s+$/.test(before)) continue;
      const qualifier = (match[2] as string).replace(/\.$/, '');
      const outer = match[3] as string;
      const service = (kotlin ? match[5] : match[4]) as string;
      const generated = kotlin ? `${outer}${match[4] as string}` : `${outer}Grpc`;
      const imported = new RegExp(`^\\s*import\\s+([\\w.]+)\\.${generated}\\s*;?\\s*$`, 'm').exec(code)?.[1];
      const javaPackage = qualifier !== '' ? qualifier : imported ?? ownPackage;
      const body = bracketed(code, code.indexOf('{', offset));
      const bodyStart = code.indexOf('{', offset) + 1;
      const handlers = new Map<string, SourceRef>();
      if (body !== undefined) {
        const method = kotlin
          ? /\boverride\s+(?:suspend\s+)?fun\s+(\w+)\s*\(/g
          : /\b(?:public|protected)\s+(?:final\s+)?[\w<>[\], ?.]+\s+(\w+)\s*\(/g;
        for (const found of body.matchAll(method)) {
          handlers.set(methodKey(found[1] as string), { file: source.file, line: lineAt(code, bodyStart + (found.index ?? 0)) });
        }
      }
      implementations.push({
        language: kotlin ? 'kotlin' : 'java',
        service,
        hints: javaPackage === undefined ? {} : { javaPackage },
        site: { file: source.file, line: lineAt(code, offset) },
        handlers,
        guards: grpcServiceInterceptors(code.slice(Math.max(0, offset - 600), offset)),
      });
    }
  }
  return implementations;
}

/** Interceptors named in the `@GrpcService(...)` annotation just above the class. */
function grpcServiceInterceptors(header: string): readonly string[] {
  const at = header.lastIndexOf('@GrpcService');
  if (at === -1) return [];
  const open = header.indexOf('(', at);
  if (open === -1 || header.slice(at + '@GrpcService'.length, open).trim() !== '') return [];
  const args = bracketed(header, open);
  // Only the annotation directly on this class: nothing but modifiers between it and the declaration.
  if (args === undefined || /[{};]/.test(header.slice(open + args.length + 2))) return [];
  const labels: string[] = [];
  for (const argument of splitArguments(args)) {
    const named = /^(interceptors|interceptorNames)\s*=\s*([\s\S]*)$/.exec(argument);
    if (named === null) continue;
    const list = (named[2] as string).trim().replace(/^[[{]|[\]}]$/g, '');
    for (const item of splitArguments(list)) {
      const label = interceptorLabel(item.replace(/^"|"$/g, ''));
      if (label !== undefined) labels.push(label);
    }
  }
  return labels;
}
