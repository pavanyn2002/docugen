import path from 'node:path';
import picomatch from 'picomatch';
import type { Gap } from '../../types/core.js';
import type { ModuleEntry } from '../../types/entries.js';
import { ImportCollector, countInternal, directoryOf, moduleEntry, unresolvedImportGap } from './shared.js';
import type { LanguageContext, LanguageModules } from './shared.js';

/**
 * .NET project references.
 *
 * `using X` names a namespace, which any number of files and projects may
 * declare, so it does not say which file is used. A `ProjectReference` does
 * say which project another one is built against, so projects are the nodes.
 */

export interface ProjectReference {
  readonly include: string;
  readonly line: number;
}

/** `Include` of every `ProjectReference`, with XML comments left out and line numbers kept. */
export function readProjectReferences(xml: string): readonly ProjectReference[] {
  const text = xml.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
  const references: ProjectReference[] = [];
  let line = 1;
  let seen = 0;
  for (const match of text.matchAll(/<ProjectReference\b([^<>]*)>/g)) {
    const include = /\bInclude\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(match[1] as string);
    for (let at = text.indexOf('\n', seen); at !== -1 && at < match.index; at = text.indexOf('\n', at + 1)) line += 1;
    seen = match.index;
    for (const part of (include?.[1] ?? include?.[2] ?? '').split(';')) {
      if (part.trim() !== '') references.push({ include: part.trim(), line });
    }
  }
  return references;
}

const PROJECT_GLOBS = ['**/*.csproj', '**/*.fsproj', '**/*.vbproj'];

export async function readDotnetModules(context: LanguageContext): Promise<LanguageModules | undefined> {
  const sources = await context.glob(['**/*.cs', '**/*.fs', '**/*.vb']);
  const projects = await context.glob(PROJECT_GLOBS);
  const csharp = sources.filter((file) => file.endsWith('.cs'));
  if (projects.length === 0 && csharp.length === 0) return undefined;

  const byLowerCase = new Map(projects.map((file) => [file.toLowerCase(), file]));
  const projectsIn = new Map<string, string[]>();
  for (const project of projects) {
    const dir = directoryOf(project);
    projectsIn.set(dir, [...(projectsIn.get(dir) ?? []), project]);
  }
  // SDK projects compile every source below them, up to a nested project.
  const filesOf = new Map<string, string[]>(projects.map((project) => [project, []]));
  for (const file of sources) {
    for (let dir = directoryOf(file); ; dir = directoryOf(dir)) {
      const owners = projectsIn.get(dir);
      if (owners !== undefined) {
        for (const project of owners) filesOf.get(project)?.push(file);
        break;
      }
      if (dir === '') break;
    }
  }

  const entries: ModuleEntry[] = [];
  const gaps: Gap[] = [];
  let unresolvedCount = 0;
  for (const project of projects) {
    const text = await context.read(project);
    if (text === undefined) continue;
    const collector = new ImportCollector(project);
    const unresolved: ProjectReference[] = [];
    for (const reference of readProjectReferences(text)) {
      const targets = resolveProject(project, reference.include, projects, byLowerCase);
      if (targets.length === 0) unresolved.push(reference);
      for (const target of targets) collector.add(target, { file: project, line: reference.line });
    }
    if (unresolved.length > 0) {
      unresolvedCount += unresolved.length;
      gaps.push(unresolvedImportGap(project, unresolved.map((item) => item.include), unresolved[0]?.line));
    }
    entries.push(moduleEntry({
      module: project, language: 'csharp', unit: 'project', source: { file: project, line: 1 },
      files: filesOf.get(project) ?? [], imports: collector,
    }));
  }

  for (const shared of await context.glob(['**/Directory.Build.props', '**/Directory.Build.targets'])) {
    const references = readProjectReferences((await context.read(shared)) ?? '');
    if (references.length === 0) continue;
    gaps.push({
      extractor: 'deps',
      kind: 'project-references-not-applied',
      message:
        `${references.length} ProjectReference(s) declared here apply to every project below, subject to MSBuild ` +
        'conditions that are not evaluated. They are not in the module graph.',
      source: { file: shared, line: references[0]?.line ?? 1 },
    });
  }

  return {
    provider: 'dotnet-project-references',
    entries,
    gaps,
    coverage: [{
      language: 'C# / .NET', status: 'read', files: sources.length, modules: entries.length,
      internal: countInternal(entries), external: 0, unresolved: unresolvedCount,
      note: projects.length === 0
        ? 'No project file was found. Dependencies are read from `ProjectReference`, because `using` names a namespace and not a file.'
        : 'Each module is a project and each dependency a `ProjectReference`. `using` directives are not shown, because they name a namespace and not a file.',
    }],
  };
}

function resolveProject(from: string, include: string, projects: readonly string[], byLowerCase: ReadonlyMap<string, string>): readonly string[] {
  // Both properties are the directory of the file being evaluated.
  const relative = include.replace(/\\/g, '/').replace(/^\$\(MSBuild(?:ThisFile|Project)Directory\)\/?/, './');
  if (relative.includes('$(')) return [];
  const target = path.posix.normalize(path.posix.join(directoryOf(from), relative));
  if (target.startsWith('../')) return [];
  if (/[*?]/.test(target)) {
    const matches = picomatch(target, { nocase: true });
    return projects.filter((project) => project !== from && matches(project));
  }
  // MSBuild on Windows and macOS ignores case, so projects are often written with another one.
  const found = projects.includes(target) ? target : byLowerCase.get(target.toLowerCase());
  return found === undefined ? [] : [found];
}
