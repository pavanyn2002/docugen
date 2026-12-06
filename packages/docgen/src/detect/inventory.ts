import fg from '../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SourceRef } from '../types/core.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import {
  classifyImage,
  helmChart,
  kubernetesKinds,
  parseCompose,
  parseDockerfile,
  terraformProviders,
  workflowName,
} from './inventory-infra.js';
import { maskCredentials, readDeclaredVersions, readManifest, VERSION_FILES } from './inventory-manifests.js';
import type { ManifestDependency } from './inventory-manifests.js';
import { TECH_SIGNATURES } from './signatures.js';
import { normalizeDependencyName } from './stack.js';
import type { StackReport } from './stack.js';
import { MANIFEST_FILES } from './workspaces.js';
import { readRepoText } from '../util/repo-files.js';

/**
 * The technology inventory behind `tech-stack.md`.
 *
 * Stack detection answers "which readers apply". This answers the question a
 * new engineer asks on day one: what is this built with, at what versions, and
 * where does it run. Everything is read from a file in the repository and
 * carries that file as its source; nothing is resolved, executed or fetched.
 */

export interface LanguageRow {
  readonly name: string;
  readonly files: number;
}

export interface VersionRow {
  readonly language: string;
  readonly value: string;
  readonly declaredAs: string;
  readonly source: SourceRef;
  /** Other files declaring exactly the same thing, folded into this row. */
  readonly alsoIn: number;
}

export interface TechnologyRow {
  readonly name: string;
  readonly category: string;
  /** '' for the repository root. */
  readonly workspace: string;
  readonly version?: string;
  readonly managed?: boolean;
  readonly source: SourceRef;
}

export interface ManifestRow {
  /** Repo-relative manifest path. */
  readonly file: string;
  readonly runtimeCount: number;
  readonly devCount: number;
  /** Runtime dependencies, sorted, capped at {@link DEPENDENCY_CAP}. */
  readonly runtime: readonly ManifestDependency[];
  readonly omitted: number;
}

export interface DataStoreRow {
  readonly name: string;
  readonly kind: string;
  /** How it is known: a client library, or a Compose service and its image. */
  readonly detail: string;
  readonly source: SourceRef;
}

export interface ToolRow {
  readonly name: string;
  readonly kind: string;
  readonly version?: string;
  readonly source: SourceRef;
}

export interface DockerfileRow {
  readonly file: string;
  readonly stages: readonly { readonly image: string; readonly alias?: string; readonly line: number }[];
}

export interface ComposeRow {
  readonly file: string;
  readonly services: readonly { readonly name: string; readonly image?: string; readonly built: boolean; readonly line?: number }[];
}

export interface CiRow {
  readonly system: string;
  readonly name?: string;
  readonly file: string;
}

export interface PlatformRow {
  readonly name: string;
  readonly detail?: string;
  readonly source: SourceRef;
}

export interface InventoryNote {
  readonly kind: string;
  readonly message: string;
  readonly source?: SourceRef;
}

export interface Inventory {
  readonly languages: readonly LanguageRow[];
  readonly versions: readonly VersionRow[];
  readonly technologies: readonly TechnologyRow[];
  readonly manifests: readonly ManifestRow[];
  readonly dataStores: readonly DataStoreRow[];
  readonly tooling: readonly ToolRow[];
  readonly dockerfiles: readonly DockerfileRow[];
  readonly compose: readonly ComposeRow[];
  readonly ci: readonly CiRow[];
  readonly platforms: readonly PlatformRow[];
  /** Things seen but not read, and caps that were hit. */
  readonly notes: readonly InventoryNote[];
}

/** Runtime dependencies listed per manifest before the rest are counted. */
export const DEPENDENCY_CAP = 40;

/** Files read per infrastructure category, so a vast repo stays quick. */
const FILE_CAP = 60;

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  go: 'Go',
  java: 'Java',
  kt: 'Kotlin',
  kts: 'Kotlin',
  scala: 'Scala',
  groovy: 'Groovy',
  rb: 'Ruby',
  php: 'PHP',
  cs: 'C#',
  fs: 'F#',
  vb: 'Visual Basic',
  rs: 'Rust',
  swift: 'Swift',
  dart: 'Dart',
  c: 'C',
  h: 'C',
  cc: 'C++',
  cpp: 'C++',
  hpp: 'C++',
  ex: 'Elixir',
  exs: 'Elixir',
  vue: 'Vue',
  svelte: 'Svelte',
  sql: 'SQL',
  sh: 'Shell',
  ps1: 'PowerShell',
  tf: 'HCL (Terraform)',
  html: 'HTML',
  css: 'CSS',
  scss: 'CSS',
  less: 'CSS',
});

/** Tools recognisable from a dependency name. `kind` is the table's grouping. */
const TOOLS: readonly { readonly name: string; readonly kind: string; readonly dependencies: readonly string[] }[] = [
  { name: 'TypeScript', kind: 'Compiler', dependencies: ['typescript'] },
  { name: 'Babel', kind: 'Compiler', dependencies: ['@babel/core'] },
  { name: 'SWC', kind: 'Compiler', dependencies: ['@swc/core'] },
  { name: 'Vite', kind: 'Bundler', dependencies: ['vite'] },
  { name: 'webpack', kind: 'Bundler', dependencies: ['webpack'] },
  { name: 'esbuild', kind: 'Bundler', dependencies: ['esbuild'] },
  { name: 'Rollup', kind: 'Bundler', dependencies: ['rollup'] },
  { name: 'tsup', kind: 'Bundler', dependencies: ['tsup'] },
  { name: 'Parcel', kind: 'Bundler', dependencies: ['parcel'] },
  { name: 'Turbopack / Turborepo', kind: 'Build orchestration', dependencies: ['turbo'] },
  { name: 'Nx', kind: 'Build orchestration', dependencies: ['nx'] },
  { name: 'Jest', kind: 'Test runner', dependencies: ['jest'] },
  { name: 'Vitest', kind: 'Test runner', dependencies: ['vitest'] },
  { name: 'Mocha', kind: 'Test runner', dependencies: ['mocha'] },
  { name: 'Playwright', kind: 'Test runner', dependencies: ['@playwright/test', 'playwright'] },
  { name: 'Cypress', kind: 'Test runner', dependencies: ['cypress'] },
  { name: 'Testing Library', kind: 'Test library', dependencies: ['@testing-library/react', '@testing-library/dom', '@testing-library/vue'] },
  { name: 'pytest', kind: 'Test runner', dependencies: ['pytest'] },
  { name: 'tox', kind: 'Test runner', dependencies: ['tox'] },
  { name: 'JUnit', kind: 'Test runner', dependencies: ['junit', 'junit-jupiter', 'org.junit.jupiter:junit-jupiter', 'spring-boot-starter-test', 'org.springframework.boot:spring-boot-starter-test'] },
  { name: 'Mockito', kind: 'Test library', dependencies: ['mockito-core', 'org.mockito:mockito-core'] },
  { name: 'Testcontainers', kind: 'Test library', dependencies: ['testcontainers', 'org.testcontainers:testcontainers', 'Testcontainers', 'spring-boot-testcontainers'] },
  { name: 'RSpec', kind: 'Test runner', dependencies: ['rspec', 'rspec-rails'] },
  { name: 'PHPUnit', kind: 'Test runner', dependencies: ['phpunit/phpunit'] },
  { name: 'Pest', kind: 'Test runner', dependencies: ['pestphp/pest'] },
  { name: 'xUnit', kind: 'Test runner', dependencies: ['xunit', 'xunit.v3'] },
  { name: 'NUnit', kind: 'Test runner', dependencies: ['NUnit'] },
  { name: 'MSTest', kind: 'Test runner', dependencies: ['MSTest', 'MSTest.TestFramework'] },
  { name: 'testify', kind: 'Test library', dependencies: ['github.com/stretchr/testify'] },
  { name: 'ESLint', kind: 'Linter', dependencies: ['eslint'] },
  { name: 'Biome', kind: 'Linter', dependencies: ['@biomejs/biome'] },
  { name: 'Prettier', kind: 'Formatter', dependencies: ['prettier'] },
  { name: 'Ruff', kind: 'Linter', dependencies: ['ruff'] },
  { name: 'Black', kind: 'Formatter', dependencies: ['black'] },
  { name: 'mypy', kind: 'Type checker', dependencies: ['mypy'] },
  { name: 'Pyright', kind: 'Type checker', dependencies: ['pyright'] },
  { name: 'Flake8', kind: 'Linter', dependencies: ['flake8'] },
  { name: 'RuboCop', kind: 'Linter', dependencies: ['rubocop'] },
  { name: 'PHPStan', kind: 'Type checker', dependencies: ['phpstan/phpstan', 'larastan/larastan'] },
  { name: 'Laravel Pint', kind: 'Formatter', dependencies: ['laravel/pint'] },
];

/** Tools and package managers proven by a file's presence alone. */
const PRESENCE: readonly { readonly file: string; readonly name: string; readonly kind: string }[] = [
  { file: 'package-lock.json', name: 'npm', kind: 'Package manager' },
  { file: 'pnpm-lock.yaml', name: 'pnpm', kind: 'Package manager' },
  { file: 'yarn.lock', name: 'Yarn', kind: 'Package manager' },
  { file: 'bun.lockb', name: 'Bun', kind: 'Package manager' },
  { file: 'bun.lock', name: 'Bun', kind: 'Package manager' },
  { file: 'poetry.lock', name: 'Poetry', kind: 'Package manager' },
  { file: 'uv.lock', name: 'uv', kind: 'Package manager' },
  { file: 'Pipfile.lock', name: 'Pipenv', kind: 'Package manager' },
  { file: 'go.sum', name: 'Go modules', kind: 'Package manager' },
  { file: 'Gemfile.lock', name: 'Bundler', kind: 'Package manager' },
  { file: 'composer.lock', name: 'Composer', kind: 'Package manager' },
  { file: 'Cargo.lock', name: 'Cargo', kind: 'Package manager' },
  { file: 'gradlew', name: 'Gradle wrapper', kind: 'Build tool' },
  { file: 'mvnw', name: 'Maven wrapper', kind: 'Build tool' },
  { file: 'Makefile', name: 'Make', kind: 'Build tool' },
  { file: 'justfile', name: 'just', kind: 'Build tool' },
  { file: 'Taskfile.yml', name: 'Task', kind: 'Build tool' },
  { file: 'turbo.json', name: 'Turborepo', kind: 'Monorepo tool' },
  { file: 'nx.json', name: 'Nx', kind: 'Monorepo tool' },
  { file: 'lerna.json', name: 'Lerna', kind: 'Monorepo tool' },
  { file: 'pnpm-workspace.yaml', name: 'pnpm workspaces', kind: 'Monorepo tool' },
  { file: '.golangci.yml', name: 'golangci-lint', kind: 'Linter' },
  { file: '.golangci.yaml', name: 'golangci-lint', kind: 'Linter' },
  { file: 'tox.ini', name: 'tox', kind: 'Test runner' },
  { file: '.pre-commit-config.yaml', name: 'pre-commit', kind: 'Git hooks' },
];

/** Deployment and platform configuration recognisable by file name. */
const PLATFORM_FILES: readonly { readonly file: string; readonly name: string }[] = [
  { file: 'vercel.json', name: 'Vercel' },
  { file: 'netlify.toml', name: 'Netlify' },
  { file: 'render.yaml', name: 'Render' },
  { file: 'fly.toml', name: 'Fly.io' },
  { file: 'Procfile', name: 'Procfile (Heroku-style)' },
  { file: 'serverless.yml', name: 'Serverless Framework' },
  { file: 'serverless.yaml', name: 'Serverless Framework' },
  { file: 'app.yaml', name: 'Google App Engine' },
  { file: 'railway.json', name: 'Railway' },
  { file: 'wrangler.toml', name: 'Cloudflare Workers' },
  { file: 'wrangler.jsonc', name: 'Cloudflare Workers' },
  { file: 'firebase.json', name: 'Firebase' },
  { file: 'skaffold.yaml', name: 'Skaffold' },
  { file: '.env.example', name: 'Environment template' },
];

const CI_FILES: readonly { readonly pattern: string; readonly system: string }[] = [
  { pattern: '.github/workflows/*.{yml,yaml}', system: 'GitHub Actions' },
  { pattern: '.gitlab-ci.yml', system: 'GitLab CI' },
  { pattern: 'Jenkinsfile', system: 'Jenkins' },
  { pattern: '.circleci/config.yml', system: 'CircleCI' },
  { pattern: 'azure-pipelines.yml', system: 'Azure Pipelines' },
  { pattern: 'bitbucket-pipelines.yml', system: 'Bitbucket Pipelines' },
  { pattern: '.travis.yml', system: 'Travis CI' },
  { pattern: '.drone.yml', system: 'Drone' },
  { pattern: 'cloudbuild.yaml', system: 'Google Cloud Build' },
  { pattern: 'buildspec.yml', system: 'AWS CodeBuild' },
];

export async function buildInventory(args: {
  root: string;
  /** Source globs from config; languages are counted within these. */
  include: readonly string[];
  exclude: readonly string[];
  stack: StackReport;
}): Promise<Inventory> {
  const { root, stack } = args;
  const exclude = [...args.exclude];
  const notes: InventoryNote[] = [];

  const glob = async (patterns: readonly string[], cap = FILE_CAP, what?: string): Promise<readonly string[]> => {
    const found = (await fg([...patterns], { cwd: root, ignore: exclude, onlyFiles: true, dot: true, followSymbolicLinks: false }))
      .map(toPosix)
      .sort((a, b) => a.split('/').length - b.split('/').length || compareStrings(a, b));
    if (found.length > cap && what !== undefined) {
      notes.push({
        kind: 'inventory-capped',
        message: `${found.length} ${what} were found; only the ${cap} nearest the repository root were read.`,
      });
    }
    return found.slice(0, cap);
  };
  const read = async (relative: string): Promise<string | undefined> => {
    try {
      return await readRepoText(path.join(root, relative));
    } catch {
      return undefined;
    }
  };

  // ── languages ──────────────────────────────────────────────────────────────
  const counts = new Map<string, number>();
  const sources = await fg([...args.include], { cwd: root, ignore: exclude, onlyFiles: true, dot: false, followSymbolicLinks: false });
  for (const file of sources) {
    const language = LANGUAGE_BY_EXTENSION[path.posix.extname(toPosix(file)).slice(1).toLowerCase()];
    if (language !== undefined) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const languages = [...counts.entries()]
    .map(([name, files]) => ({ name, files }))
    .sort((a, b) => b.files - a.files || compareStrings(a.name, b.name));

  // ── manifests, versions, technologies ──────────────────────────────────────
  const manifestFiles = new Set<string>();
  for (const workspace of stack.workspaces) {
    for (const manifest of workspace.manifests) {
      if (!MANIFEST_FILES.includes(manifest)) continue;
      manifestFiles.add(workspace.dir === '' ? manifest : `${workspace.dir}/${manifest}`);
    }
  }
  for (const project of await glob(['**/*.csproj'], FILE_CAP, '.csproj files')) manifestFiles.add(project);

  const dependenciesByFile = new Map<string, readonly ManifestDependency[]>();
  const platformsByFile = new Map<string, readonly ManifestDependency[]>();
  const managedFiles: { file: string; count: number }[] = [];
  const manifests: ManifestRow[] = [];
  for (const file of [...manifestFiles].sort(compareStrings)) {
    const contents = await read(file);
    if (contents === undefined) continue;
    const result = readManifest(path.posix.basename(file), contents);
    for (const problem of result.problems) {
      notes.push({ kind: 'manifest-unreadable', message: `${file} could not be read for dependencies. ${problem}`, source: { file } });
    }
    // Where packages come from is part of the stack. The reader has already
    // masked any credentials in these URLs.
    for (const index of [...new Set(result.indexes ?? [])].sort(compareStrings)) {
      notes.push({
        kind: 'package-index-configured',
        message: `${file} points the package manager at \`${maskCredentials(index)}\`. Versions listed here are resolved from that index.`,
        source: { file },
      });
    }
    dependenciesByFile.set(file, result.dependencies);
    platformsByFile.set(file, result.platforms ?? []);
    if (result.dependencies.length === 0) continue;

    const runtime = result.dependencies
      .filter((item) => item.scope === 'runtime')
      .sort((a, b) => compareStrings(a.name, b.name));
    manifests.push({
      file,
      runtimeCount: runtime.length,
      devCount: result.dependencies.length - runtime.length,
      runtime: runtime.slice(0, DEPENDENCY_CAP),
      omitted: Math.max(0, runtime.length - DEPENDENCY_CAP),
    });
    const managed = result.dependencies.filter((item) => item.managed === true).length;
    if (managed > 0) managedFiles.push({ file, count: managed });
  }

  // One row per file is useful for a few manifests and noise for forty.
  const MANAGED_REASON =
    'from a parent, a BOM, a catalog or a property. Resolving that means evaluating the build, so those versions are shown as managed.';
  if (managedFiles.length > 5) {
    const total = managedFiles.reduce((sum, item) => sum + item.count, 0);
    notes.push({
      kind: 'version-managed-elsewhere',
      message: `${total} dependencies across ${managedFiles.length} manifests take their version ${MANAGED_REASON}`,
    });
  } else {
    for (const item of managedFiles) {
      notes.push({
        kind: 'version-managed-elsewhere',
        message:
          `${item.count} dependenc${item.count === 1 ? 'y' : 'ies'} in ${item.file} take${item.count === 1 ? 's its' : ' their'} version ${MANAGED_REASON}`,
        source: { file: item.file },
      });
    }
  }

  const rawVersions: Omit<VersionRow, 'alsoIn'>[] = [];
  const versionCandidates = new Set<string>();
  for (const workspace of stack.workspaces) {
    for (const name of VERSION_FILES) versionCandidates.add(workspace.dir === '' ? name : `${workspace.dir}/${name}`);
  }
  for (const file of manifestFiles) if (file.endsWith('.csproj')) versionCandidates.add(file);
  for (const file of [...versionCandidates].sort(compareStrings)) {
    const contents = await read(file);
    if (contents === undefined) continue;
    for (const item of readDeclaredVersions(path.posix.basename(file), contents)) {
      rawVersions.push({
        language: item.language,
        value: item.value,
        declaredAs: item.declaredAs,
        source: { file, ...(item.line === undefined ? {} : { line: item.line }) },
      });
    }
  }
  rawVersions.sort(
    (a, b) => compareStrings(a.language, b.language) || compareStrings(a.value, b.value) || compareStrings(a.declaredAs, b.declaredAs) || compareStrings(a.source.file, b.source.file),
  );
  // Thirty projects all targeting net8.0 is one fact, not thirty rows.
  const versions: VersionRow[] = [];
  for (const row of rawVersions) {
    const previous = versions.at(-1);
    if (previous !== undefined && previous.language === row.language && previous.value === row.value && previous.declaredAs === row.declaredAs) {
      versions[versions.length - 1] = { ...previous, alsoIn: previous.alsoIn + 1 };
    } else {
      versions.push({ ...row, alsoIn: 0 });
    }
  }

  const signatureDependencies = new Map(
    TECH_SIGNATURES.map((signature) => [signature.id, (signature.dependencies ?? []).map(normalizeDependencyName)]),
  );
  const technologies: TechnologyRow[] = stack.technologies
    // Data stores are listed in their own section; a client library's version is not the store's.
    .filter((tech) => tech.category !== 'language' && tech.category !== 'datastore' && tech.category !== 'gateway')
    .map((tech) => {
      const wanted = signatureDependencies.get(tech.id) ?? [];
      const matches = [
        ...(dependenciesByFile.get(tech.evidence.file) ?? []),
        ...(platformsByFile.get(tech.evidence.file) ?? []),
      ].filter((item) => {
        const name = normalizeDependencyName(item.name);
        // Gradle names are `group:artifact`; signatures usually name the artifact.
        return wanted.includes(name) || wanted.includes(normalizeDependencyName(item.name.split(':').pop() ?? item.name));
      });
      // A signature lists the technology's own package first and packages that
      // merely imply it after: SQLAlchemy is proven by `Flask-SQLAlchemy` too,
      // but the wrapper's version is not SQLAlchemy's.
      const rank = (item: { name: string }): number => {
        const full = wanted.indexOf(normalizeDependencyName(item.name));
        const short = wanted.indexOf(normalizeDependencyName(item.name.split(':').pop() ?? item.name));
        return Math.min(...[full, short].filter((position) => position >= 0), Number.MAX_SAFE_INTEGER);
      };
      const ranked = [...matches].sort((a, b) => rank(a) - rank(b));
      // A starter with a managed version says less than the parent that manages it.
      const match = ranked.find((item) => item.constraint !== undefined) ?? ranked[0];
      return {
        name: tech.name,
        category: tech.category,
        workspace: tech.workspace,
        ...(match?.constraint === undefined ? {} : { version: match.constraint }),
        ...(match?.managed === true ? { managed: true } : {}),
        source: { file: tech.evidence.file, ...(match?.line === undefined ? {} : { line: match.line }) },
      };
    })
    .sort((a, b) => compareStrings(a.category, b.category) || compareStrings(a.name, b.name) || compareStrings(a.workspace, b.workspace));

  // ── tooling ────────────────────────────────────────────────────────────────
  const tooling: ToolRow[] = [];
  const seenTools = new Set<string>();
  for (const [file, dependencies] of [...dependenciesByFile.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    for (const tool of TOOLS) {
      const wanted = tool.dependencies.map(normalizeDependencyName);
      const match = dependencies.find((item) => wanted.includes(normalizeDependencyName(item.name)));
      const key = `${tool.name}\u0000${path.posix.dirname(file)}`;
      if (match === undefined || seenTools.has(key)) continue;
      seenTools.add(key);
      tooling.push({
        name: tool.name,
        kind: tool.kind,
        ...(match.constraint === undefined ? {} : { version: match.constraint }),
        source: { file, ...(match.line === undefined ? {} : { line: match.line }) },
      });
    }
  }
  const directories = [...new Set(stack.workspaces.map((workspace) => workspace.dir))].sort(compareStrings);
  for (const directory of directories) {
    for (const item of PRESENCE) {
      const file = directory === '' ? item.file : `${directory}/${item.file}`;
      if (!(await isFile(root, file))) continue;
      tooling.push({ name: item.name, kind: item.kind, source: { file } });
    }
  }
  for (const file of [...manifestFiles].filter((item) => item.endsWith('package.json')).sort(compareStrings)) {
    const contents = await read(file);
    if (contents !== undefined && /"workspaces"\s*:/.test(contents)) {
      tooling.push({ name: 'npm / Yarn workspaces', kind: 'Monorepo tool', source: { file } });
    }
  }
  tooling.sort(
    (a, b) => compareStrings(a.kind, b.kind) || compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file),
  );

  // ── containers ─────────────────────────────────────────────────────────────
  const dockerfiles: DockerfileRow[] = [];
  for (const file of await glob(['**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/Containerfile'], FILE_CAP, 'Dockerfiles')) {
    const contents = await read(file);
    if (contents === undefined) continue;
    const stages = parseDockerfile(contents);
    for (const stage of stages.filter((item) => item.unresolved === true)) {
      notes.push({
        kind: 'docker-image-from-argument',
        message: `The base image '${maskCredentials(stage.image)}' is a build argument, so the image actually used is decided at build time.`,
        source: { file, line: stage.line },
      });
    }
    dockerfiles.push({
      file,
      stages: stages.map((stage) => ({ image: maskCredentials(stage.image),...(stage.alias === undefined ? {} : { alias: stage.alias }), line: stage.line })),
    });
  }

  const compose: ComposeRow[] = [];
  const dataStores: DataStoreRow[] = stack.technologies
    .filter((tech) => tech.category === 'datastore')
    .map((tech) => ({
      name: tech.name,
      kind: 'Client library or migrations',
      detail: tech.workspace === '' ? 'repository root' : `${tech.workspace}/`,
      source: tech.evidence,
    }));
  for (const file of await glob(['**/docker-compose*.{yml,yaml}', '**/compose*.{yml,yaml}'], FILE_CAP, 'Compose files')) {
    const contents = await read(file);
    if (contents === undefined) continue;
    const result = parseCompose(contents);
    if (result.problem !== undefined) {
      notes.push({ kind: 'compose-unreadable', message: `${file} could not be read. ${result.problem}`, source: { file } });
      continue;
    }
    if (result.services.length === 0) continue;
    // An image reference can name a registry with credentials in the URL.
    const services = result.services.map((service) => ({
      ...service,
      ...(service.image === undefined ? {} : { image: maskCredentials(service.image) }),
    }));
    compose.push({ file, services });
    for (const service of services) {
      const known = service.image === undefined ? undefined : classifyImage(service.image);
      if (known === undefined || service.image === undefined) continue;
      dataStores.push({
        name: known.name,
        kind: known.kind,
        detail: `Compose service \`${service.name}\`, image \`${service.image}\``,
        source: { file, ...(service.line === undefined ? {} : { line: service.line }) },
      });
    }
  }
  dataStores.sort(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file) || compareStrings(a.detail, b.detail),
  );

  // ── CI and deployment ──────────────────────────────────────────────────────
  const ci: CiRow[] = [];
  for (const { pattern, system } of CI_FILES) {
    for (const file of await glob([pattern], FILE_CAP, `${system} files`)) {
      const name = system === 'GitHub Actions' ? workflowName((await read(file)) ?? '') : undefined;
      ci.push({ system, ...(name === undefined ? {} : { name }), file });
    }
  }
  ci.sort((a, b) => compareStrings(a.system, b.system) || compareStrings(a.file, b.file));

  const platforms: PlatformRow[] = [];
  for (const directory of directories) {
    for (const item of PLATFORM_FILES) {
      const file = directory === '' ? item.file : `${directory}/${item.file}`;
      if (await isFile(root, file)) platforms.push({ name: item.name, source: { file } });
    }
  }
  for (const file of await glob(['**/Chart.yaml'], FILE_CAP, 'Helm charts')) {
    const chart = helmChart((await read(file)) ?? '');
    platforms.push({
      name: 'Helm chart',
      ...(chart.name === undefined ? {} : { detail: `${chart.name}${chart.version === undefined ? '' : ` ${chart.version}`}` }),
      source: { file },
    });
  }
  const manifestGlobs = ['k8s', 'kubernetes', 'kube', 'manifests', 'deploy', 'deployment', 'deployments', 'infra', 'ops'].map(
    (directory) => `**/${directory}/**/*.{yml,yaml}`,
  );
  for (const file of await glob(manifestGlobs, FILE_CAP, 'candidate Kubernetes manifests')) {
    // Helm templates are not valid YAML until rendered; the chart row covers them.
    if (file.includes('/templates/')) continue;
    const kinds = kubernetesKinds((await read(file)) ?? '');
    if (kinds.length > 0) platforms.push({ name: 'Kubernetes manifest', detail: kinds.join(', '), source: { file } });
  }
  // A provider is usually declared once and configured in many modules.
  const seenProviders = new Set<string>();
  for (const file of await glob(['**/*.tf'], FILE_CAP, 'Terraform files')) {
    for (const provider of terraformProviders((await read(file)) ?? '')) {
      const key = `${provider.source ?? provider.name} ${provider.version ?? ''}`;
      if (seenProviders.has(key)) continue;
      seenProviders.add(key);
      platforms.push({
        name: 'Terraform provider',
        detail: `${provider.source ?? provider.name}${provider.version === undefined ? '' : ` ${provider.version}`}`,
        source: { file, line: provider.line },
      });
    }
  }
  // Gateways and proxies are deployment configuration, listed with the platforms.
  for (const tech of stack.technologies) {
    if (tech.category === 'gateway') platforms.push({ name: 'API gateway or proxy', detail: tech.name, source: tech.evidence });
  }
  platforms.sort(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file) || compareStrings(a.detail ?? '', b.detail ?? ''),
  );

  return {
    languages,
    versions,
    technologies,
    manifests,
    dataStores,
    tooling,
    dockerfiles,
    compose,
    ci,
    platforms,
    notes: [...notes].sort(
      (a, b) => compareStrings(a.kind, b.kind) || compareStrings(a.source?.file ?? '', b.source?.file ?? '') || compareStrings(a.message, b.message),
    ),
  };
}

async function isFile(root: string, relative: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(root, relative))).isFile();
  } catch {
    return false;
  }
}
