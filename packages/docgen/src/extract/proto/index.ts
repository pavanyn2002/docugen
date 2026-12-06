import fg from 'fast-glob';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import { JS_TEST_SOURCE_GLOBS, JVM_TEST_GLOBS, PYTHON_TEST_GLOBS } from '../test-sources.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { GatewayRegistration, GrpcImplementation } from './implementation.js';
import { loadProtoModel } from './model.js';
import type { ProtoModel } from './model.js';
import { goModules, scanGoServers } from './servers-go.js';
import { scanJvmServers } from './servers-jvm.js';
import { scanNodeServers } from './servers-node.js';
import { scanPythonServers } from './servers-python.js';

/**
 * gRPC: the `.proto` contracts of a repository, and the servers in it that
 * implement them. Entries are built from both by `buildGrpcEndpoints`
 * (endpoints.ts), after the other endpoint readers ran, so that services an
 * ASP.NET reader found are reconciled with the same contracts.
 */

export interface GrpcExtraction {
  /** True when the repository declares or implements any gRPC service. */
  readonly found: boolean;
  readonly model: ProtoModel;
  readonly implementations: readonly GrpcImplementation[];
  readonly gateways: readonly GatewayRegistration[];
  readonly gaps: readonly Gap[];
}

/** `.proto` files in test directories are fixtures, not the repository's contract. */
const PROTO_TEST_GLOBS = ['**/test/**', '**/tests/**', '**/testdata/**', '**/__tests__/**', '**/fixtures/**'];

const SOURCE_GLOBS = ['**/*.go', '**/go.mod', '**/*.py', '**/*.java', '**/*.kt', '**/*.ts', '**/*.js', '**/*.mjs', '**/*.cjs'];

export async function extractGrpc(args: { root: string; exclude: readonly string[] }): Promise<GrpcExtraction> {
  const model = await loadProtoModel(args.root, [...args.exclude, ...PROTO_TEST_GLOBS]);
  const gaps: Gap[] = [];
  for (const file of model.files) {
    for (const error of file.errors) {
      gaps.push({
        extractor: 'endpoints',
        kind: 'proto-syntax-error',
        message:
          `${file.file} could not be parsed at line ${error.line}: ${error.message}. Declarations after this point in the ` +
          'same block were skipped, so services, rpcs or message fields there may be missing.',
        source: { file: file.file, line: error.line, column: error.column },
      });
    }
  }

  const files = (await fg(SOURCE_GLOBS, {
    cwd: args.root,
    ignore: [...args.exclude, ...PYTHON_TEST_GLOBS, ...JVM_TEST_GLOBS, ...JS_TEST_SOURCE_GLOBS, '**/*.d.ts'],
    onlyFiles: true,
  })).map(toPosix).sort(compareStrings);

  const go: { file: string; text: string }[] = [];
  const goMods: { file: string; text: string }[] = [];
  const python: { file: string; text: string }[] = [];
  const jvm: { file: string; text: string }[] = [];
  const node: { file: string; text: string }[] = [];
  for (const file of files) {
    let text: string;
    try {
      text = await fs.readFile(path.join(args.root, file), 'utf8');
    } catch {
      continue;
    }
    // Only files that can hold a registration are kept in memory.
    if (file.endsWith('go.mod')) goMods.push({ file, text });
    else if (file.endsWith('.go')) {
      if (text.includes('Register') && /grpc/i.test(text)) go.push({ file, text });
    } else if (file.endsWith('.py')) {
      if (text.includes('Servicer_to_server')) python.push({ file, text });
    } else if (file.endsWith('.java') || file.endsWith('.kt')) {
      if (text.includes('ImplBase')) jvm.push({ file, text });
    } else if (text.includes('addService') || text.includes('@Grpc') || text.includes('Transport.GRPC')) {
      node.push({ file, text });
    }
  }

  const known = new Set(model.services.map((service) => service.name));
  const goFiles = files.filter((file) => file.endsWith('.go'));
  const goCache = new Map<string, string | undefined>();
  const readGo = (file: string): string | undefined => {
    if (goCache.has(file)) return goCache.get(file);
    let text: string | undefined;
    try {
      text = readFileSync(path.join(args.root, file), 'utf8');
    } catch {
      text = undefined;
    }
    goCache.set(file, text);
    return text;
  };
  const goScan = go.length === 0 ? { implementations: [], gateways: [] } : scanGoServers(go, goFiles, readGo, goModules(goMods), known);
  const nodeScan = scanNodeServers(node);
  gaps.push(...nodeScan.gaps);
  const implementations = [
    ...goScan.implementations,
    ...scanPythonServers(python),
    ...scanJvmServers(jvm),
    ...nodeScan.implementations,
  ];
  const ownServices = model.services.some((service) => !model.foreign.has(service.file));
  return {
    found: ownServices || implementations.length > 0 || gaps.length > 0,
    model,
    implementations,
    gateways: goScan.gateways,
    gaps,
  };
}
