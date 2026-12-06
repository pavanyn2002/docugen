import type { SourceRef } from '../../types/core.js';
import type { GrpcImplementation } from './implementation.js';
import { bracketed, interceptorLabel, lineAt, methodKey, splitArguments, stripComments } from './source-text.js';

/**
 * Python gRPC servers (grpcio, grpc.aio).
 *
 * grpcio-tools generates `helloworld_pb2_grpc.add_GreeterServicer_to_server(
 * servicer, server)` from `helloworld.proto`, so the module name names the
 * `.proto` file. The servicer's class (`class Greeter(
 * helloworld_pb2_grpc.GreeterServicer)`) gives the handler of each method, and
 * `grpc.server(..., interceptors=[...])` the interceptors.
 */

export interface PythonSource {
  readonly file: string;
  readonly text: string;
}

const REGISTRATION = /(?:\b(\w+)\.)?\badd_(\w+)Servicer_to_server\s*\(/g;

/** Local name → module name of `*_pb2_grpc` imports. */
function grpcModules(code: string): ReadonlyMap<string, string> {
  const modules = new Map<string, string>();
  for (const match of code.matchAll(/^[ \t]*import[ \t]+([\w.]+_pb2_grpc)(?:[ \t]+as[ \t]+(\w+))?/gm)) {
    const module = (match[1] as string).split('.').pop() as string;
    modules.set(match[2] ?? (match[1] as string), module);
  }
  for (const match of code.matchAll(/^[ \t]*from[ \t]+([\w.]+)[ \t]+import[ \t]+\(?([^)\n]+)/gm)) {
    const from = match[1] as string;
    for (const item of (match[2] as string).split(',')) {
      const parts = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(item);
      if (parts === null) continue;
      const name = parts[1] as string;
      if (name.endsWith('_pb2_grpc')) modules.set(parts[2] ?? name, name);
      // `from x.helloworld_pb2_grpc import add_GreeterServicer_to_server`.
      else if (from.endsWith('_pb2_grpc')) modules.set(parts[2] ?? name, from.split('.').pop() as string);
    }
  }
  return modules;
}

interface PythonClass {
  readonly file: string;
  readonly line: number;
  readonly methods: ReadonlyMap<string, SourceRef>;
}

/** Classes declared in a file, with their direct methods. */
function classes(file: string, code: string): ReadonlyMap<string, PythonClass> {
  const out = new Map<string, PythonClass>();
  const lines = code.split('\n');
  lines.forEach((line, index) => {
    const declared = /^([ \t]*)class[ \t]+(\w+)/.exec(line);
    if (declared === null) return;
    const indent = (declared[1] as string).length;
    const methods = new Map<string, SourceRef>();
    let methodIndent: number | undefined;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const text = lines[cursor] as string;
      if (text.trim() === '') continue;
      const own = (/^[ \t]*/.exec(text)?.[0] ?? '').length;
      if (own <= indent) break;
      const method = /^([ \t]*)(?:async[ \t]+)?def[ \t]+(\w+)/.exec(text);
      if (method === null) continue;
      methodIndent ??= (method[1] as string).length;
      if ((method[1] as string).length === methodIndent) methods.set(methodKey(method[2] as string), { file, line: cursor + 1 });
    }
    out.set(declared[2] as string, { file, line: index + 1, methods });
  });
  return out;
}

export function scanPythonServers(sources: readonly PythonSource[]): readonly GrpcImplementation[] {
  const relevant = sources.filter((source) => source.text.includes('Servicer'));
  const parsed = relevant.map((source) => {
    const code = stripComments(source.text, 'python');
    return { file: source.file, code, classes: classes(source.file, code), modules: grpcModules(code) };
  });
  const allClasses = new Map<string, PythonClass[]>();
  for (const file of parsed) {
    for (const [name, declared] of file.classes) allClasses.set(name, [...(allClasses.get(name) ?? []), declared]);
  }

  const implementations: GrpcImplementation[] = [];
  for (const file of parsed) {
    for (const match of file.code.matchAll(REGISTRATION)) {
      const offset = match.index ?? 0;
      const args = splitArguments(bracketed(file.code, offset + match[0].length - 1) ?? '');
      if (args.length < 2) continue;
      const service = match[2] as string;
      const module = match[1] === undefined ? file.modules.get(`add_${service}Servicer_to_server`) : file.modules.get(match[1]);
      const className = /^(\w+)\s*\(/.exec(args[0] as string)?.[1];
      const candidates = className === undefined ? [] : file.classes.has(className)
        ? [file.classes.get(className) as PythonClass]
        : allClasses.get(className) ?? [];
      const servicer = candidates.length === 1 ? candidates[0] : undefined;
      implementations.push({
        language: 'python',
        service,
        hints: module === undefined ? {} : { protoFiles: [`${module.replace(/_pb2_grpc$/, '')}.proto`] },
        site: { file: file.file, line: lineAt(file.code, offset) },
        handlers: servicer?.methods ?? new Map(),
        guards: interceptors(file.code, (args[1] as string).trim()),
      });
    }
  }
  return implementations;
}

/** `server = grpc.server(..., interceptors=[AuthInterceptor(), log])` → `AuthInterceptor()`, `log`. */
function interceptors(code: string, serverVariable: string): readonly string[] {
  if (!/^\w+$/.test(serverVariable)) return [];
  const created = new RegExp(`\\b${serverVariable}\\s*=\\s*(?:await\\s+)?grpc(?:\\.aio)?\\.server\\s*\\(`).exec(code);
  if (created === null) return [];
  const args = splitArguments(bracketed(code, (created.index ?? 0) + created[0].length - 1) ?? '');
  const keyword = args.find((arg) => /^interceptors\s*=/.test(arg));
  if (keyword === undefined) return [];
  const list = /^interceptors\s*=\s*[[(]([\s\S]*)[\])]$/.exec(keyword);
  if (list === null) return [];
  return splitArguments(list[1] as string).map(interceptorLabel).filter((label): label is string => label !== undefined);
}
