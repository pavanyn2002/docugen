import fg from '../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';

/**
 * PHP applications that depend on one of `packages`, by their composer.json
 * (`require` or `require-dev`). Returns each application's directory, `''`
 * for the repository root or `dir/` otherwise, so a reader only walks the
 * applications that can use the library it reads instead of every PHP file.
 * A composer.json that is not valid JSON is skipped.
 */
export async function composerAppsRequiring(
  root: string,
  ignore: readonly string[],
  packages: readonly string[],
): Promise<readonly string[]> {
  const manifests = (await fg(['composer.json', '**/composer.json'], { cwd: root, ignore: [...ignore], onlyFiles: true }))
    .map(toPosix)
    .sort(compareStrings);
  const apps: string[] = [];
  for (const manifest of [...new Set(manifests)]) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(path.join(root, manifest), 'utf8'));
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    const required = [record.require, record['require-dev']].flatMap((section) =>
      typeof section === 'object' && section !== null ? Object.keys(section) : [],
    );
    if (!packages.some((name) => required.includes(name))) continue;
    const dir = path.posix.dirname(manifest);
    apps.push(dir === '.' ? '' : `${dir}/`);
  }
  // A nested application inside another is covered by the outer one's walk.
  return apps.filter((app) => !apps.some((other) => other !== app && app.startsWith(other)));
}
