import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';

/**
 * Dependency declarations, read to decide whether a whole-repository source
 * scan can find anything. A gRPC server needs a gRPC library and a WebSocket
 * server a WebSocket library; when no manifest declares one (and, for gRPC,
 * no `.proto` file exists), scanning every source file only costs time.
 */

const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

async function readAll(root: string, patterns: readonly string[], exclude: readonly string[]): Promise<readonly { file: string; text: string }[]> {
  const files = (await fg([...patterns], { cwd: root, ignore: [...exclude], onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);
  const out: { file: string; text: string }[] = [];
  for (const file of files) {
    try {
      out.push({ file, text: await fs.readFile(path.join(root, file), 'utf8') });
    } catch {
      // An unreadable manifest declares nothing.
    }
  }
  return out;
}

/** npm package names every `package.json` declares as a dependency of any kind (not overrides or resolutions). */
export async function npmDependencies(root: string, exclude: readonly string[]): Promise<{ manifests: number; names: ReadonlySet<string> }> {
  const manifests = await readAll(root, ['**/package.json'], exclude);
  const names = new Set<string>();
  for (const manifest of manifests) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifest.text);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    for (const key of DEPENDENCY_KEYS) {
      const block = (parsed as Record<string, unknown>)[key];
      if (typeof block === 'object' && block !== null) for (const name of Object.keys(block)) names.add(name);
    }
  }
  return { manifests: manifests.length, names };
}

const GRPC_MANIFESTS: readonly { patterns: readonly string[]; name: RegExp; declares: RegExp }[] = [
  { patterns: ['**/go.mod'], name: /^go\.mod$/, declares: /\bgoogle\.golang\.org\/grpc\b/ },
  {
    patterns: ['**/requirements*.txt', '**/pyproject.toml', '**/setup.py', '**/setup.cfg', '**/Pipfile'],
    name: /^(?:requirements.*\.txt|pyproject\.toml|setup\.py|setup\.cfg|Pipfile)$/,
    declares: /\bgrpcio\b/i,
  },
  {
    patterns: ['**/pom.xml', '**/build.gradle', '**/build.gradle.kts', '**/libs.versions.toml'],
    name: /^(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/,
    declares: /\bio\.grpc\b|\bgrpc-(?:kotlin|java|netty|stub|protobuf)\b/,
  },
];

/** True when any Go, Python, JVM or npm manifest declares a gRPC library. */
export async function declaresGrpc(root: string, exclude: readonly string[]): Promise<boolean> {
  const npm = await npmDependencies(root, exclude);
  if ([...npm.names].some((name) => name === 'grpc' || name.startsWith('@grpc/'))) return true;
  // One walk for every other manifest kind.
  const manifests = await readAll(root, GRPC_MANIFESTS.flatMap((kind) => kind.patterns), exclude);
  return manifests.some((manifest) => GRPC_MANIFESTS.some((kind) =>
    kind.name.test(path.posix.basename(manifest.file)) && kind.declares.test(manifest.text)));
}
