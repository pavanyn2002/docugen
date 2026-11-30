import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const pkgDir = path.join(import.meta.dirname, '..');
const repoRoot = path.join(pkgDir, '..', '..');

describe('package binaries', () => {
  it('installs the CLI as both docgen and docugen', () => {
    // The unscoped npm name `docugen` belongs to an unrelated package, so a bare
    // `npx docugen` fetches that. With this package installed, npx prefers the
    // local bin of the same name, which must be this CLI.
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    expect(pkg.bin).toEqual({ docgen: './dist/cli.js', docugen: './dist/cli.js' });
  });

  it('never tells a user to run the unscoped package', () => {
    const userDocs = [
      path.join(repoRoot, 'README.md'),
      path.join(pkgDir, 'README.md'),
      ...fs.readdirSync(path.join(repoRoot, 'docs'))
        .filter((name) => name.endsWith('.md'))
        .map((name) => path.join(repoRoot, 'docs', name)),
    ];
    const offending: string[] = [];
    for (const file of userDocs) {
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        // `npx docugen`, `npx -y docugen`, `npx --yes docugen@1.2.3`; the scoped
        // `npx @pavanyn/docugen` does not match. A line warning about the
        // look-alike names it as unrelated and is allowed.
        if (/\bnpx(?:\s+(?:-y|--yes|--no-install))*\s+docugen(?:@|\s|$|`)/.test(line) && !line.includes('unrelated')) {
          offending.push(`${path.relative(repoRoot, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offending).toEqual([]);
  });
});
