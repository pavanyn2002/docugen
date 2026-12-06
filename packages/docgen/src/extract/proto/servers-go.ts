import path from 'node:path';
import type { SourceRef } from '../../types/core.js';
import type { GatewayRegistration, GrpcImplementation, ScanResult } from './implementation.js';
import { bracketed, interceptorLabel, lineAt, methodKey, splitArguments, stripComments } from './source-text.js';

/**
 * Go gRPC servers.
 *
 * protoc-gen-go-grpc generates `RegisterGreeterServer(s grpc.ServiceRegistrar,
 * srv GreeterServer)`; a server calls it as `pb.RegisterGreeterServer(s,
 * &server{})`. The package alias leads to the generated package's import path,
 * which the `.proto` file names in `option go_package`; that is how two
 * services named `Greeter` are told apart. The second argument's type gives
 * the handler of each method (`func (s *server) SayHello(...)`), and the
 * `grpc.NewServer(...)` call that created `s` gives the interceptors.
 * grpc-gateway's `RegisterGreeterHandlerFromEndpoint(ctx, mux, ...)` says the
 * transcoded HTTP routes are served from that file.
 */

const GENERATED = /(?:\.pb\.go|\.pb\.gw\.go|_grpc\.pb\.go|\.pb\.micro\.go)$/;

export interface GoSource {
  readonly file: string;
  readonly text: string;
}

interface GoFile {
  readonly file: string;
  readonly code: string;
  readonly imports: ReadonlyMap<string, string>;
}

/** `module x/y` of every go.mod, by directory. */
export function goModules(sources: readonly GoSource[]): ReadonlyMap<string, string> {
  const modules = new Map<string, string>();
  for (const source of sources) {
    if (path.posix.basename(source.file) !== 'go.mod') continue;
    const name = /^\s*module\s+("?)([^\s"]+)\1/m.exec(source.text)?.[2];
    if (name !== undefined) modules.set(path.posix.dirname(source.file) === '.' ? '' : path.posix.dirname(source.file), name);
  }
  return modules;
}

function goImports(code: string): ReadonlyMap<string, string> {
  const imports = new Map<string, string>();
  const add = (alias: string | undefined, importPath: string): void => {
    if (alias === '_' || alias === '.') return;
    const segments = importPath.split('/');
    let last = segments[segments.length - 1] ?? importPath;
    if (/^v\d+$/.test(last) && segments.length > 1) last = segments[segments.length - 2] as string;
    imports.set(alias ?? last.replace(/[-.]/g, '_'), importPath);
  };
  for (const block of code.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
    for (const line of (block[1] as string).matchAll(/(?:^|\n)\s*(\w+|\.|_)?\s*"([^"]+)"/g)) add(line[1], line[2] as string);
  }
  for (const single of code.matchAll(/\bimport\s+(\w+|\.|_)?\s*"([^"]+)"/g)) add(single[1], single[2] as string);
  return imports;
}

/**
 * Scan Go sources for registrations.
 *
 * @param candidates files that mention both `Register` and gRPC, with their text
 * @param goFiles every Go file of the repository (for handler lookup)
 * @param read synchronous reader for files outside `candidates`, cached by the caller
 * @param modules go.mod module path by directory ('' for the root)
 */
export function scanGoServers(
  candidates: readonly GoSource[],
  goFiles: readonly string[],
  read: (file: string) => string | undefined,
  modules: ReadonlyMap<string, string>,
  knownServices: ReadonlySet<string>,
): ScanResult {
  const byDir = new Map<string, string[]>();
  for (const file of goFiles) {
    if (file.endsWith('_test.go') || GENERATED.test(file)) continue;
    const dir = path.posix.dirname(file);
    byDir.set(dir, [...(byDir.get(dir) ?? []), file]);
  }
  const texts = new Map(candidates.map((source) => [source.file, source.text]));
  const parsed = new Map<string, GoFile>();
  const load = (fileName: string): GoFile | undefined => {
    const cached = parsed.get(fileName);
    if (cached !== undefined) return cached;
    const text = texts.get(fileName) ?? read(fileName);
    if (text === undefined) return undefined;
    const code = stripComments(text, 'c');
    const file = { file: fileName, code, imports: goImports(code) };
    parsed.set(fileName, file);
    return file;
  };
  /** Directory of an in-repository import path, through the go.mod that owns it. */
  const dirOf = (importPath: string): string | undefined => {
    for (const [dir, name] of [...modules].sort((a, b) => b[1].length - a[1].length)) {
      if (importPath === name) return dir === '' ? '.' : dir;
      if (importPath.startsWith(`${name}/`)) return path.posix.join(dir === '' ? '.' : dir, importPath.slice(name.length + 1));
    }
    return undefined;
  };

  const implementations: GrpcImplementation[] = [];
  const gateways: GatewayRegistration[] = [];
  for (const source of candidates) {
    if (source.file.endsWith('_test.go') || GENERATED.test(source.file)) continue;
    const file = load(source.file);
    if (file === undefined) continue;
    const { code } = file;
    const site = (offset: number): SourceRef & { line: number } => ({ file: file.file, line: lineAt(code, offset) });

    for (const match of code.matchAll(/(?<!func\s+)\b(?:(\w+)\.)?Register(\w+?)Server\s*\(/g)) {
      const args = splitArguments(bracketed(code, (match.index ?? 0) + match[0].length - 1) ?? '');
      let service = match[2] as string;
      const goImport = match[1] === undefined ? undefined : file.imports.get(match[1]);
      if (service.endsWith('Handler') && !knownServices.has(service) && knownServices.has(service.slice(0, -'Handler'.length))) {
        // grpc-gateway's in-process `RegisterGreeterHandlerServer(ctx, mux, srv)`.
        gateways.push({ service: service.slice(0, -'Handler'.length), hints: goImport === undefined ? {} : { goImport }, site: site(match.index ?? 0) });
        continue;
      }
      if (args.length < 2) continue;
      implementations.push(implementation(file, service, goImport, args[0] as string, args[1] as string, site(match.index ?? 0)));
    }
    // Hand-written registration with the generated descriptor.
    for (const match of code.matchAll(/\.RegisterService\s*\(\s*&?(?:(\w+)\.)?(\w+)_ServiceDesc\s*,/g)) {
      const args = splitArguments(bracketed(code, code.indexOf('(', match.index ?? 0)) ?? '');
      const receiver = /(\w+)\s*\.RegisterService/.exec(code.slice(Math.max(0, (match.index ?? 0) - 40), (match.index ?? 0) + 17))?.[1] ?? '';
      const goImport = match[1] === undefined ? undefined : file.imports.get(match[1]);
      implementations.push(implementation(file, match[2] as string, goImport, receiver, args[1] ?? '', site(match.index ?? 0)));
    }
    for (const match of code.matchAll(/(?<!func\s+)\b(?:(\w+)\.)?Register(\w+?)Handler(?:FromEndpoint|Client)?\s*\(/g)) {
      const goImport = match[1] === undefined ? undefined : file.imports.get(match[1]);
      gateways.push({ service: match[2] as string, hints: goImport === undefined ? {} : { goImport }, site: site(match.index ?? 0) });
    }
  }
  return { implementations, gateways };

  function implementation(
    file: GoFile,
    service: string,
    goImport: string | undefined,
    serverExpression: string,
    implExpression: string,
    registration: SourceRef & { line: number },
  ): GrpcImplementation {
    const type = implType(file, implExpression.trim(), 0);
    const handlers = new Map<string, SourceRef>();
    if (type !== undefined) {
      const dir = type.alias === undefined
        ? path.posix.dirname(file.file)
        : dirOf(file.imports.get(type.alias) ?? '');
      for (const candidate of dir === undefined ? [] : byDir.get(dir) ?? []) {
        const code = load(candidate)?.code ?? '';
        const pattern = new RegExp(`\\bfunc\\s*\\(\\s*\\w*\\s*\\*?\\s*${type.name}\\s*\\)\\s*(\\w+)\\s*\\(`, 'g');
        for (const method of code.matchAll(pattern)) {
          handlers.set(methodKey(method[1] as string), { file: candidate, line: lineAt(code, method.index ?? 0) });
        }
      }
    }
    return {
      language: 'go',
      service,
      hints: goImport === undefined ? {} : { goImport },
      site: registration,
      handlers,
      guards: interceptors(file.code, serverExpression.trim()),
    };
  }

  /** The type of the value passed as the implementation: `&server{}`, `new(T)`, `NewT(...)`, or a variable set to one. */
  function implType(file: GoFile, expression: string, depth: number): { alias?: string; name: string } | undefined {
    const literal = /^&?\s*(?:(\w+)\.)?(\w+)\s*\{/.exec(expression) ?? /^new\(\s*(?:(\w+)\.)?(\w+)\s*\)$/.exec(expression);
    if (literal !== null) return { ...(literal[1] === undefined ? {} : { alias: literal[1] }), name: literal[2] as string };
    const constructor = /^(?:(\w+)\.)?(\w+)\s*\(/.exec(expression);
    if (constructor !== null) {
      const alias = constructor[1];
      const dir = alias === undefined ? path.posix.dirname(file.file) : dirOf(file.imports.get(alias) ?? '');
      for (const candidate of dir === undefined ? [] : byDir.get(dir) ?? []) {
        const code = load(candidate)?.code ?? '';
        const declared = new RegExp(`\\bfunc\\s+${constructor[2] as string}\\s*\\([^)]*\\)\\s*\\(?\\s*\\*?\\s*([\\w.]+)`).exec(code);
        if (declared === null) continue;
        const returned = declared[1] as string;
        // A constructor typed as the generated interface (`examples.EchoServiceServer`)
        // names no implementation; its `return &echoServer{}` / `new(echoServer)` does.
        if (returned.includes('.') || returned.endsWith('Server')) {
          const body = code.slice(declared.index ?? 0).split(/\nfunc\s/)[0] as string;
          const concrete = /\breturn\s+(?:&\s*(\w+)\s*\{|new\(\s*(\w+)\s*\))/.exec(body);
          if (concrete !== null) return { ...(alias === undefined ? {} : { alias }), name: (concrete[1] ?? concrete[2]) as string };
          if (returned.includes('.')) return undefined;
        }
        return { ...(alias === undefined ? {} : { alias }), name: returned };
      }
      return undefined;
    }
    if (depth > 1 || !/^\w+$/.test(expression)) return undefined;
    const assigned = new RegExp(`\\b${expression}\\s*(?::=|=)\\s*([^\\n;]+)`).exec(file.code);
    return assigned === null ? undefined : implType(file, (assigned[1] as string).trim(), depth + 1);
  }
}

/**
 * Interceptors of the `grpc.NewServer(...)` call that created the server
 * variable: `grpc.UnaryInterceptor(auth)`, `grpc.ChainUnaryInterceptor(a, b)`,
 * the stream forms, and go-grpc-middleware's `WithUnaryServerChain`. When the
 * options are passed as a slice (`grpc.NewServer(opts...)`), every such option
 * built in the same file is taken.
 */
function interceptors(code: string, serverVariable: string): readonly string[] {
  if (!/^\w+$/.test(serverVariable)) return [];
  const created = new RegExp(`\\b${serverVariable}\\s*(?::=|=)\\s*grpc\\.NewServer\\s*\\(`).exec(code);
  if (created === null) return [];
  const args = bracketed(code, (created.index ?? 0) + created[0].length - 1) ?? '';
  const scope = splitArguments(args).some((arg) => /^\w+\.\.\.$/.test(arg)) ? code : args;
  const labels: string[] = [];
  const option = /\b(?:grpc\.(?:Chain)?(?:Unary|Stream)Interceptor|\w+\.With(?:Unary|Stream)ServerChain)\s*\(/g;
  for (const match of scope.matchAll(option)) {
    const inner = bracketed(scope, (match.index ?? 0) + match[0].length - 1) ?? '';
    for (const argument of splitArguments(inner)) {
      const label = interceptorLabel(argument);
      if (label !== undefined && !labels.includes(label)) labels.push(label);
    }
  }
  return labels;
}
