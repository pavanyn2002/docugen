import { workspaceLabel } from '../../detect/ownership.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { EndpointEntry } from '../../types/entries.js';
import type { EvidenceRequest, PlanContext } from '../types.js';
import { findFiles } from './shared.js';

/**
 * Helpers for the cross-cutting page planners.
 *
 * Everything here selects files or prints facts already established by the
 * static lane. Nothing interprets: a planner that summarised what a file
 * "is for" would be making the model's claim for it, without a citation.
 */

/** Source files worth reading as an application entrypoint. */
const CODE_FILE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|java|kt|rb|php|cs)$/;

/** Generated dependency pins: large, and they say nothing a manifest does not. */
const LOCKFILE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|uv\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum|packages\.lock\.json)$/;

export function isLockfile(file: string): boolean {
  return LOCKFILE.test(toPosix(file));
}

export function isCodeFile(file: string): boolean {
  return CODE_FILE.test(file);
}

/**
 * De-duplicate evidence by file, keeping first-requested order, and cap it.
 *
 * Order is priority: when a unit has more candidates than it may send, the
 * ones listed first survive. A whole-file request absorbs line requests for
 * the same file; line requests for one file are merged.
 */
export function capEvidence(requests: readonly EvidenceRequest[], maxFiles: number): readonly EvidenceRequest[] {
  const merged = new Map<string, { whole: boolean; lines: Set<number> }>();
  for (const request of requests) {
    const file = toPosix(request.file).replace(/^\.\//, '');
    if (isLockfile(file)) continue;
    const existing = merged.get(file);
    if (existing === undefined) {
      if (merged.size >= maxFiles) continue;
      merged.set(file, { whole: request.lines === undefined, lines: new Set(request.lines ?? []) });
      continue;
    }
    if (request.lines === undefined) existing.whole = true;
    else for (const line of request.lines) existing.lines.add(line);
  }
  return [...merged.entries()].map(([file, value]) =>
    value.whole ? { file } : { file, lines: [...value.lines].sort((a, b) => a - b) },
  );
}

export function whole(files: readonly string[]): readonly EvidenceRequest[] {
  return files.map((file) => ({ file }));
}

export function maxFilesPerUnit(context: PlanContext): number {
  return context.run.config.document.maxFilesPerUnit;
}

/** READMEs at the root and in workspaces, shallowest first. */
export function findReadmes(context: PlanContext, limit = 4): Promise<readonly string[]> {
  return findFiles(context, ['README*', '*/README*', '*/*/README*'], { limit });
}

const MANIFEST_NAMES = [
  'package.json',
  'pyproject.toml',
  'requirements.txt',
  'Pipfile',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'go.mod',
  'composer.json',
  'Gemfile',
  'Cargo.toml',
  '*.csproj',
];

/** Project manifests at the root and one level into workspaces. */
export function findManifests(context: PlanContext, limit = 5): Promise<readonly string[]> {
  return findFiles(context, [...MANIFEST_NAMES, ...MANIFEST_NAMES.map((name) => `*/${name}`)], { limit });
}

/**
 * Directories whose `main.*` / `index.*` configures a tool rather than starting
 * the application: `.storybook/main.ts`, `docs/index.js`, `scripts/server.js`.
 * Any hidden directory counts, since none holds an application's entrypoint.
 */
const TOOLING_DIRECTORY =
  /(?:^|\/)(?:\.[^/]+|stories|storybook|docs?|examples?|samples?|scripts|bench(?:marks?)?|vendor|third[-_]party|mocks?|__mocks__)\//i;

export function isToolingPath(file: string): boolean {
  return TOOLING_DIRECTORY.test(toPosix(file));
}

/** Application entrypoints, found by each stack's naming convention. */
export async function findEntrypoints(context: PlanContext, limit = 4): Promise<readonly string[]> {
  const bases = ['main', 'index', 'app', 'server'];
  const conventional = bases.flatMap((base) => [
    `src/${base}.*`,
    `${base}.*`,
    `*/src/${base}.*`,
    `*/${base}.*`,
    `app/${base}.*`,
    `*/app/${base}.*`,
  ]);
  const found = await findFiles(
    context,
    [
      ...conventional,
      'cmd/*/main.go',
      'manage.py',
      '*/manage.py',
      '**/*Application.java',
      '**/*Application.kt',
      '**/Program.cs',
      '**/Startup.cs',
      'config/application.rb',
      'bootstrap/app.php',
      '**/asgi.py',
      '**/wsgi.py',
    ],
    { limit: 40, deep: 8 },
  );
  return found.filter((file) => isCodeFile(file) && !isToolingPath(file)).slice(0, limit);
}

export function findComposeFiles(context: PlanContext, limit = 2): Promise<readonly string[]> {
  return findFiles(
    context,
    ['docker-compose*.yml', 'docker-compose*.yaml', 'compose.yml', 'compose.yaml', '*/docker-compose*.yml', '*/docker-compose*.yaml'],
    { limit },
  );
}

export function findDockerfiles(context: PlanContext, limit = 4): Promise<readonly string[]> {
  return findFiles(context, ['Dockerfile', 'Dockerfile.*', '*.Dockerfile', '*/Dockerfile', '*/*/Dockerfile'], { limit });
}

/** Source files that register endpoints, busiest first. */
export function routerFiles(endpoints: readonly EndpointEntry[], limit: number): readonly string[] {
  const counts = new Map<string, number>();
  for (const entry of endpoints) {
    const file = toPosix(entry.source.file);
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0]))
    .slice(0, limit)
    .map(([file]) => file);
}

/** `- Next.js (web framework, in frontend)` for every detected technology. */
export function stackLines(context: PlanContext): readonly string[] {
  return context.run.stack.technologies.map(
    (tech) => `- ${tech.name} (${tech.category}, in ${workspaceLabel(tech.workspace)})`,
  );
}

export function workspaceLines(context: PlanContext): readonly string[] {
  return context.run.stack.workspaces.map(
    (workspace) => `- ${workspaceLabel(workspace.dir)}: ${workspace.manifests.join(', ') || 'no manifest'}`,
  );
}

/** A facts block: heading plus lines, or nothing when there are no lines. */
export function factBlock(heading: string, lines: readonly string[]): string {
  return lines.length === 0 ? '' : `**${heading}**\n\n${lines.join('\n')}\n`;
}

export function joinFacts(blocks: readonly string[]): string {
  return blocks.filter((block) => block.trim().length > 0).join('\n');
}
