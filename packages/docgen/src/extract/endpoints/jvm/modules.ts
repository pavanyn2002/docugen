import path from 'node:path';
import { compareStrings } from '../../../util/sort.js';
import type { ModuleScope } from './security-apply.js';

/**
 * Build modules of a Maven or Gradle repository, and which depend on which.
 *
 * A security chain or an `@ApplicationPath` applies to the application that
 * loads it. In a multi-module build, a `SecurityConfig` in a shared
 * `app-security` module applies to every application module that depends on
 * it, and not to a sibling service that does not. Modules are directories
 * holding a `pom.xml` or `build.gradle(.kts)`; dependencies are the
 * `<dependency>` artifactIds and Gradle `project(":x")` references that name
 * another module of the same repository.
 */

export interface BuildFile {
  /** Repository-relative POSIX path. */
  readonly path: string;
  readonly contents: string;
}

export const SINGLE_MODULE: ModuleScope = {
  moduleOf: () => '',
  reaches: () => true,
};

export function buildModuleScope(buildFiles: readonly BuildFile[]): ModuleScope {
  if (buildFiles.length === 0) return SINGLE_MODULE;
  const dirs: string[] = [];
  const names = new Map<string, string>();
  const dependsOn = new Map<string, string[]>();
  const rawDeps = new Map<string, string[]>();
  for (const file of [...buildFiles].sort((a, b) => compareStrings(a.path, b.path))) {
    const dir = path.posix.dirname(file.path) === '.' ? '' : path.posix.dirname(file.path);
    if (!dirs.includes(dir)) dirs.push(dir);
    const base = dir === '' ? '' : path.posix.basename(dir);
    if (base !== '' && !names.has(base)) names.set(base, dir);
    if (file.path.endsWith('pom.xml')) {
      const own = mavenArtifactId(file.contents);
      if (own !== undefined && !names.has(own)) names.set(own, dir);
      rawDeps.set(dir, [...(rawDeps.get(dir) ?? []), ...mavenDependencies(file.contents)]);
    } else {
      rawDeps.set(dir, [...(rawDeps.get(dir) ?? []), ...gradleDependencies(file.contents)]);
    }
  }
  for (const [dir, deps] of rawDeps) {
    dependsOn.set(dir, deps.map((name) => names.get(name)).filter((target): target is string => target !== undefined && target !== dir));
  }
  const byLength = [...dirs].sort((a, b) => b.length - a.length || compareStrings(a, b));
  const reachCache = new Map<string, Set<string>>();
  const reachable = (from: string): Set<string> => {
    const cached = reachCache.get(from);
    if (cached !== undefined) return cached;
    const seen = new Set<string>([from]);
    const queue = [from];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      for (const next of dependsOn.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    reachCache.set(from, seen);
    return seen;
  };
  return {
    moduleOf(file: string): string {
      return byLength.find((dir) => dir === '' || file === dir || file.startsWith(`${dir}/`)) ?? '';
    },
    reaches(from: string, to: string): boolean {
      return reachable(from).has(to);
    },
  };
}

function strip(xml: string, tag: string): string {
  return xml.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, 'g'), '');
}

function mavenArtifactId(xml: string): string | undefined {
  const own = strip(strip(strip(strip(xml.replace(/<!--[\s\S]*?-->/g, ''), 'parent'), 'dependencies'), 'dependencyManagement'), 'build');
  return /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(own)?.[1];
}

function mavenDependencies(xml: string): string[] {
  const body = strip(strip(strip(xml.replace(/<!--[\s\S]*?-->/g, ''), 'dependencyManagement'), 'build'), 'exclusions');
  return [...body.matchAll(/<dependency>[\s\S]*?<artifactId>\s*([^<\s]+)\s*<\/artifactId>[\s\S]*?<\/dependency>/g)].map((match) => match[1] as string);
}

function gradleDependencies(script: string): string[] {
  const projects = [...script.matchAll(/project\(\s*(?:path\s*[:=]\s*)?["']([^"']+)["']/g)].map((match) => (match[1] as string).split(':').pop() as string);
  const accessors = [...script.matchAll(/\bprojects\.([A-Za-z][\w.]*)/g)].map((match) =>
    ((match[1] as string).split('.').pop() as string).replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase(),
  );
  return [...projects, ...accessors];
}
