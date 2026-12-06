import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractSpringEndpoints } from '../../src/extract/endpoints/spring.js';
import type { SpringResult } from '../../src/extract/endpoints/spring.js';

/** Temporary JVM repositories for the endpoint tests; call {@link cleanRepos} in `afterAll`. */
const roots: string[] = [];

export async function cleanRepos(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
}

export async function jvmRepo(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-jvm-'));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return root;
}

export async function extract(files: Readonly<Record<string, string>>): Promise<SpringResult> {
  return extractSpringEndpoints({ root: await jvmRepo(files), exclude: [] });
}

/** `METHOD path` per entry, sorted. */
export function routes(result: SpringResult): string[] {
  return result.entries.map((entry) => `${entry.method} ${entry.path}`).sort();
}

/** `METHOD path -> middleware | ...` per entry, sorted. */
export function guarded(result: SpringResult): string[] {
  return result.entries.map((entry) => `${entry.method} ${entry.path} -> ${entry.middleware.join(' | ')}`).sort();
}

export function gapKinds(result: SpringResult): string[] {
  return result.gaps.map((gap) => gap.kind).sort();
}

/** Join lines with newlines; keeps Java and Kotlin sources readable in tests. */
export function src(...lines: string[]): string {
  return `${lines.join('\n')}\n`;
}
