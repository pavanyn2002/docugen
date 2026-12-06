import fg from '../util/glob.js';
import path from 'node:path';
import type { ExtractorId, SourceRef } from '../types/core.js';
import { DocgenError, describeUnknownError } from '../util/errors.js';
import { toPosix } from '../util/paths.js';
import { SIGNATURE_ECOSYSTEM, TECH_SIGNATURES } from './signatures.js';
import type { Ecosystem, TechCategory } from './signatures.js';
import { findWorkspaces, readIfPresent } from './workspaces.js';
import type { Workspace } from './workspaces.js';
import { compareStrings } from '../util/sort.js';
import { detectGateways } from '../extract/gateway/discover.js';

export interface DetectedTechnology {
  readonly id: string;
  readonly name: string;
  readonly category: TechCategory;
  /** Workspace directory it was found in. '' for the repo root. */
  readonly workspace: string;
  /** The manifest or file that proves it. */
  readonly evidence: SourceRef;
  /** Extractors that can document it. Empty means docgen sees it but cannot parse it. */
  readonly covers: readonly ExtractorId[];
  readonly unsupportedNote?: string;
}

export interface StackReport {
  readonly workspaces: readonly Workspace[];
  readonly technologies: readonly DetectedTechnology[];
  /** Technologies found that no extractor handles. The honest gap in coverage. */
  readonly unsupported: readonly DetectedTechnology[];
}

/**
 * Extract dependency names from a manifest.
 *
 * Best-effort and format-specific. A manifest docgen cannot read yields no
 * names rather than an error — except package.json, whose corruption would
 * silently disable detection for the whole repo.
 */
export function parseManifestDependencies(fileName: string, contents: string): readonly string[] {
  if (fileName === 'package.json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(contents);
    } catch (cause) {
      throw new DocgenError({
        code: 'package-json-unparseable',
        message: `package.json is not valid JSON: ${describeUnknownError(cause)}`,
        remedy: 'Fix the JSON syntax so docgen can detect the project stack.',
        file: fileName,
        cause,
      });
    }
    if (parsed === null || typeof parsed !== 'object') return [];
    const names: string[] = [];
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
      const section = (parsed as Record<string, unknown>)[field];
      if (section !== null && typeof section === 'object') names.push(...Object.keys(section));
    }
    return names;
  }

  if (fileName === 'requirements.txt') {
    return contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#') && !line.startsWith('-'))
      // Strip version specifiers and extras: 'fastapi[all]>=0.115.0' -> 'fastapi'
      .map((line) => (line.split(/[[<>=!~;\s]/)[0] ?? '').trim())
      .filter((name) => name.length > 0);
  }

  if (fileName === 'pyproject.toml' || fileName === 'Pipfile') {
    // Dependency lines in either TOML layout, without a full TOML parser. Only
    // tables that hold dependencies are read: a `[project.scripts]` entry
    // `rq = "worker:main"` or a `[tool.x]` key named `flask` is not a package.
    const names = new Set<string>();
    let section = '';
    for (const line of contents.split(/\r?\n/)) {
      const header = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
      if (header?.[1] !== undefined) {
        section = header[1];
        continue;
      }
      if (PYTHON_KEYED_DEPENDENCY_TABLE.test(section)) {
        const keyed = /^\s*["']?([A-Za-z0-9_.-]+)["']?\s*=/.exec(line);
        if (keyed?.[1] !== undefined && keyed[1] !== 'python') names.add(keyed[1]);
      }
      if (PYTHON_LISTED_DEPENDENCY_TABLE.test(section)) {
        // `"fastapi[standard]>=0.115"`, `"flask",` and `"flask"]`, wherever in the line.
        for (const listed of line.matchAll(/["']([A-Za-z0-9_.-]+)\s*(?:[[<>=!~;,\]"']|$)/g)) {
          const after = line.slice((listed.index ?? 0) + listed[0].length - 1);
          // A quoted word followed by `=` is a key, not a requirement string.
          if (listed[1] !== undefined && !/^["']\s*=/.test(after)) names.add(listed[1]);
        }
      }
    }
    return [...names];
  }

  if (fileName === 'go.mod') {
    return contents
      .split(/\r?\n/)
      .map((line) => /^\s*(?:require\s+)?([a-z0-9./-]+\.[a-z]{2,}\/[^\s]+)\s+v/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);
  }

  if (fileName === 'Gemfile') {
    return contents
      .split(/\r?\n/)
      .map((line) => /^\s*gem\s+["']([^"']+)["']/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);
  }

  if (fileName === 'composer.json') {
    try {
      const parsed: unknown = JSON.parse(contents);
      if (parsed === null || typeof parsed !== 'object') return [];
      const names: string[] = [];
      for (const field of ['require', 'require-dev'] as const) {
        const section = (parsed as Record<string, unknown>)[field];
        if (section !== null && typeof section === 'object') names.push(...Object.keys(section));
      }
      return names;
    } catch {
      return [];
    }
  }

  if (fileName === 'pom.xml' || fileName.startsWith('build.gradle')) {
    const names = new Set<string>();
    for (const match of contents.matchAll(/<artifactId>([^<]+)<\/artifactId>/g)) {
      if (match[1] !== undefined) names.add(match[1]);
    }
    for (const match of contents.matchAll(/["']([a-z0-9.]+:[a-z0-9.-]+)(?::[^"']*)?["']/gi)) {
      if (match[1] === undefined) continue;
      names.add(match[1]);
      // Gradle writes `group:artifact`; Maven signatures name the artifact alone.
      const artifact = match[1].split(':')[1];
      if (artifact !== undefined) names.add(artifact);
    }
    return [...names];
  }

  if (fileName === 'Cargo.toml') {
    // Only dependency tables: `[features]` routinely has keys such as `flask = []`.
    const names: string[] = [];
    let inDependencies = false;
    for (const line of contents.split(/\r?\n/)) {
      const header = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line);
      if (header?.[1] !== undefined) {
        inDependencies = /(?:^|\.)(?:dev-|build-)?dependencies$/.test(header[1]);
        continue;
      }
      if (!inDependencies) continue;
      const name = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1];
      if (name !== undefined) names.push(name);
    }
    return names;
  }

  return [];
}

/**
 * Identify every technology in the repo, across all workspaces.
 *
 * The point of detecting technologies docgen cannot parse is that silence is
 * indistinguishable from a clean result. A Rails repo must be told that docgen
 * produced nothing because it has no Rails support, not left to assume the repo
 * has no routes.
 */
export async function detectStack(args: {
  root: string;
  exclude: readonly string[];
}): Promise<StackReport> {
  const workspaces = await findWorkspaces(args.root, args.exclude);
  const found = new Map<string, DetectedTechnology>();

  // Dependency-based signatures, per workspace.
  for (const workspace of workspaces) {
    for (const manifest of workspace.manifests) {
      const relative = workspace.dir === '' ? manifest : `${workspace.dir}/${manifest}`;
      const contents = await readIfPresent(path.join(args.root, relative));
      if (contents === undefined) continue;

      const dependencies = new Set(parseManifestDependencies(manifest, contents).map(normalizeDependencyName));
      if (dependencies.size === 0) continue;

      const ecosystem = MANIFEST_ECOSYSTEM[manifest];
      for (const signature of TECH_SIGNATURES) {
        if (signature.dependencies === undefined) continue;
        // A package named `flask` on npm, or `express` on RubyGems, is not the
        // framework. A name only proves a technology in its own ecosystem.
        const expected = SIGNATURE_ECOSYSTEM[signature.id];
        if (expected !== undefined && ecosystem !== undefined && expected !== ecosystem) continue;
        if (!signature.dependencies.some((name) => dependencies.has(normalizeDependencyName(name)))) continue;

        record(found, {
          id: signature.id,
          name: signature.name,
          category: signature.category,
          workspace: workspace.dir,
          evidence: { file: relative },
          covers: signature.covers,
          ...(signature.unsupportedNote === undefined
            ? {}
            : { unsupportedNote: signature.unsupportedNote }),
        });
      }
    }
  }

  // File-based signatures, across the whole repo.
  const fileSignatures = TECH_SIGNATURES.filter((signature) => signature.files !== undefined);
  if (fileSignatures.length > 0) {
    const patterns = fileSignatures.flatMap((signature) => signature.files ?? []);
    const matches = (
      await fg(patterns, { cwd: args.root, ignore: [...args.exclude], onlyFiles: true, dot: false })
    )
      .map(toPosix)
      .sort();

    for (const signature of fileSignatures) {
      const hit = matches.find((match) =>
        (signature.files ?? []).some((pattern) => matchesGlobish(match, pattern)),
      );
      if (hit === undefined) continue;
      // Already proven by a manifest: a second row for the same technology,
      // pointing at a config file, says nothing new.
      if ([...found.values()].some((tech) => tech.id === signature.id)) continue;

      record(found, {
        id: signature.id,
        name: signature.name,
        category: signature.category,
        workspace: path.posix.dirname(hit) === '.' ? '' : path.posix.dirname(hit),
        evidence: { file: hit },
        covers: signature.covers,
        ...(signature.unsupportedNote === undefined
          ? {}
          : { unsupportedNote: signature.unsupportedNote }),
      });
    }
  }

  // Gateway and proxy configuration: the endpoints extractor reads it and
  // attaches its guards, so each kind found is listed as covered.
  for (const gateway of await detectGateways(args.root, args.exclude)) {
    record(found, {
      id: `gateway-${gateway.kind}`,
      name: gateway.name,
      category: 'gateway',
      workspace: '',
      evidence: { file: gateway.file },
      covers: ['endpoints'],
    });
  }

  const technologies = [...found.values()].sort(
    (a, b) =>compareStrings(a.category, b.category) ||compareStrings(a.id, b.id),
  );

  return {
    workspaces,
    technologies,
    // Only things that declare documentable surfaces represent a coverage gap.
    // A language or a datastore is context: knowing a repo talks to Redis is
    // useful, but "docgen cannot document PostgreSQL" is a meaningless warning
    // that would train users to ignore the ones that matter. A job runner does
    // declare surfaces — Celery tasks are exactly what the Background jobs page
    // claims to list — so an unsupported one has to be named.
    unsupported: technologies.filter(
      (tech) => tech.covers.length === 0 && UNSUPPORTED_IS_A_GAP.has(tech.category),
    ),
  };
}

/** pyproject / Pipfile tables whose keys are package names. */
const PYTHON_KEYED_DEPENDENCY_TABLE =
  /^(?:packages|dev-packages|tool\.poetry\.(?:dev-)?dependencies|tool\.poetry\.group\.[^.]+\.dependencies)$/;

/** pyproject tables whose values are lists of requirement strings. */
const PYTHON_LISTED_DEPENDENCY_TABLE =
  /^(?:project|project\.optional-dependencies|dependency-groups|build-system|tool\.uv|tool\.pdm\.dev-dependencies|tool\.hatch\.envs\..+)$/;

const MANIFEST_ECOSYSTEM: Readonly<Record<string, Ecosystem>> = Object.freeze({
  'package.json': 'npm',
  'requirements.txt': 'python',
  'pyproject.toml': 'python',
  Pipfile: 'python',
  'go.mod': 'go',
  Gemfile: 'ruby',
  'composer.json': 'php',
  'pom.xml': 'jvm',
  'build.gradle': 'jvm',
  'build.gradle.kts': 'jvm',
  'Cargo.toml': 'rust',
});

/**
 * The form in which dependency names are compared.
 *
 * Package indexes do not treat names as case-sensitive, and PyPI additionally
 * treats `-`, `_` and `.` as the same character (PEP 503): `Flask`,
 * `flask` and `Flask_SQLAlchemy` / `flask-sqlalchemy` are one package each.
 * Matching exactly made a repo that pins `Flask==3.0.0` look like it used no
 * web framework at all.
 */
export function normalizeDependencyName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/** Categories whose absence from the output is a coverage gap worth reporting. */
const UNSUPPORTED_IS_A_GAP: ReadonlySet<TechCategory> = new Set([
  'web-framework',
  'api-framework',
  'job-runner',
  'orm',
]);

/** First detection of a technology wins, so evidence points at the outermost workspace. */
function record(into: Map<string, DetectedTechnology>, tech: DetectedTechnology): void {
  const key = `${tech.id}@${tech.workspace}`;
  if (!into.has(key)) into.set(key, tech);
}

/** Cheap suffix/segment match; the glob has already filtered the candidate set. */
function matchesGlobish(file: string, pattern: string): boolean {
  if (!pattern.includes('*')) return file === pattern || file.endsWith(`/${pattern}`);
  const tail = pattern.split('*').pop() ?? '';
  return tail === '' || file.endsWith(tail.replace(/^[/]/, '')) || file.includes(tail);
}
