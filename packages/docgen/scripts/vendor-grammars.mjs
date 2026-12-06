#!/usr/bin/env node
/**
 * Vendors the tree-sitter grammars docgen parses with, as WebAssembly.
 *
 * Why WebAssembly and why vendored:
 * - The native grammar packages declare conflicting `tree-sitter` peer ranges
 *   (^0.21 to ^0.25). npm refuses to install a tree with conflicting peers, so
 *   depending on them would break `npm install @pavanyn/docugen` for users.
 * - A `.wasm` grammar needs no C++ toolchain and no prebuilt binary for the
 *   user's platform, and runs the same everywhere.
 *
 * Each grammar is pinned to an exact version and its `.wasm` to a SHA-256.
 * `npm pack` verifies the tarball against the registry's integrity hash; the
 * SHA-256 here pins the extracted file, so a republished version cannot slip in.
 *
 * Usage:
 *   node scripts/vendor-grammars.mjs           # fetch, verify, write grammars/
 *   node scripts/vendor-grammars.mjs --check   # verify grammars/ only (CI)
 *   node scripts/vendor-grammars.mjs --update  # refetch and print new hashes
 */
import { createHash } from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '..', 'grammars');

/** language id → package, version, file inside the package, pinned in grammars/MANIFEST.json. */
export const GRAMMARS = [
  { language: 'java', pkg: 'tree-sitter-java', version: '0.23.5', file: 'tree-sitter-java.wasm' },
  { language: 'kotlin', pkg: '@tree-sitter-grammars/tree-sitter-kotlin', version: '1.1.0', file: 'tree-sitter-kotlin.wasm' },
  { language: 'go', pkg: 'tree-sitter-go', version: '0.25.0', file: 'tree-sitter-go.wasm' },
  { language: 'ruby', pkg: 'tree-sitter-ruby', version: '0.23.1', file: 'tree-sitter-ruby.wasm' },
  { language: 'php', pkg: 'tree-sitter-php', version: '0.24.2', file: 'tree-sitter-php.wasm' },
  { language: 'c_sharp', pkg: 'tree-sitter-c-sharp', version: '0.24.0', file: 'tree-sitter-c_sharp.wasm' },
  { language: 'python', pkg: 'tree-sitter-python', version: '0.25.0', file: 'tree-sitter-python.wasm' },
];

const MANIFEST = 'MANIFEST.json';

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readManifest() {
  const file = path.join(outDir, MANIFEST);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { grammars: [] };
}

function check() {
  const manifest = readManifest();
  let failed = false;
  for (const grammar of GRAMMARS) {
    const entry = manifest.grammars.find((candidate) => candidate.language === grammar.language);
    const file = path.join(outDir, `${grammar.language}.wasm`);
    if (!entry || !fs.existsSync(file)) {
      console.error(`missing  ${grammar.language}`);
      failed = true;
      continue;
    }
    if (entry.pkg !== grammar.pkg || entry.version !== grammar.version) {
      console.error(`stale    ${grammar.language}: manifest has ${entry.pkg}@${entry.version}, script pins ${grammar.pkg}@${grammar.version}`);
      failed = true;
      continue;
    }
    const actual = sha256(file);
    if (actual !== entry.sha256) {
      console.error(`mismatch ${grammar.language}: ${actual} != ${entry.sha256}`);
      failed = true;
      continue;
    }
    console.log(`ok       ${grammar.language} ${grammar.pkg}@${grammar.version}`);
  }
  if (failed) process.exit(1);
}

function fetchAll() {
  const previous = readManifest();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'docgen-grammars-'));
  fs.mkdirSync(outDir, { recursive: true });
  const entries = [];
  try {
    for (const grammar of GRAMMARS) {
      const spec = `${grammar.pkg}@${grammar.version}`;
      // `spec` comes from the pinned table above, never from input.
      const tarball = execSync(`npm pack ${spec} --silent --pack-destination "${work}"`, { encoding: 'utf8' }).trim().split(/\r?\n/).pop();
      const extractDir = path.join(work, grammar.language);
      fs.mkdirSync(extractDir);
      // Relative paths: GNU tar on Windows reads `C:` in an argument as a remote host.
      execFileSync('tar', ['xzf', tarball, '-C', grammar.language], { cwd: work });
      const source = path.join(extractDir, 'package', grammar.file);
      const licenseFile = ['LICENSE', 'LICENSE.md', 'LICENSE.txt']
        .map((name) => path.join(extractDir, 'package', name))
        .find((candidate) => fs.existsSync(candidate));
      const pkgJson = JSON.parse(fs.readFileSync(path.join(extractDir, 'package', 'package.json'), 'utf8'));
      const digest = sha256(source);
      const pinned = previous.grammars.find((candidate) => candidate.language === grammar.language);
      if (!process.argv.includes('--update') && pinned && pinned.version === grammar.version && pinned.sha256 !== digest) {
        throw new Error(`${spec}: ${grammar.file} hash changed (${digest}, pinned ${pinned.sha256}). Refusing.`);
      }
      fs.copyFileSync(source, path.join(outDir, `${grammar.language}.wasm`));
      if (licenseFile) fs.copyFileSync(licenseFile, path.join(outDir, `${grammar.language}.LICENSE`));
      entries.push({
        language: grammar.language,
        pkg: grammar.pkg,
        version: grammar.version,
        license: pkgJson.license ?? 'UNKNOWN',
        sha256: digest,
      });
      console.log(`vendored ${grammar.language} ${spec} ${digest}`);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  fs.writeFileSync(
    path.join(outDir, MANIFEST),
    `${JSON.stringify({ $comment: 'Generated by scripts/vendor-grammars.mjs. Do not edit.', grammars: entries }, null, 2)}\n`,
  );
}

if (process.argv.includes('--check')) check();
else fetchAll();
