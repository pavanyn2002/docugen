import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { ConfigEntry, ConfigResult } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import type { Extractor, ExtractorContext } from '../types.js';
import { inapplicable, skip } from '../types.js';
import { ALWAYS_EXCLUDE } from '../../config/schema.js';
import { owningWorkspace, workspaceLabel } from '../../detect/ownership.js';
import { isSecretLikeName } from '../../privacy/redact.js';
import { isPlainlyBenignDefault } from '../../privacy/benign.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Environment variables and feature flags.
 *
 * Both halves matter and they answer different questions: where a value is read
 * tells you what breaks without it, and where it is declared tells you whether
 * anyone remembered to set it. Comparing the two produces the two gap lists
 * SPEC 6.4 asks for — declared-but-never-read, and read-but-never-declared.
 *
 * Values are never recorded, only names and locations. A `.env` file is full of
 * secrets, and a documentation tool that copies them into a committed markdown
 * file would be a security incident.
 */
export const configExtractor: Extractor<ConfigEntry> = {
  id: 'config',
  title: 'Environment and configuration',

  async run(context: ExtractorContext): Promise<ConfigResult> {
    const startedAt = Date.now();
    const exclude = context.config.effectiveExclude;

    const reads = new Map<string, SourceRef[]>();
    const declarations = new Map<string, SourceRef[]>();
    const defaults = new Map<string, string>();
    const detected = new Set<string>();
    const identity = (workspace: string, name: string): string => `${workspace}\u0000${name}`;
    const workspaces = context.workspaces ?? [{ dir: '', manifests: [] }];

    // ── reads, from code ──────────────────────────────────────────────────────
    const sourceFiles = (
      await fg(['**/*.{ts,tsx,js,jsx,mjs,cjs}'], { cwd: context.root, ignore: [...exclude], onlyFiles: true })
    )
      .map(toPosix)
      .sort();

    for (const relative of sourceFiles) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      if (!contents.includes('process.env') && !contents.includes('import.meta.env')) continue;

      detected.add('code');
      const fileReads = new Map<string, SourceRef[]>();
      const fileDefaults = new Map<string, string>();
      collectEnvReads(relative, contents, fileReads, fileDefaults);
      const workspace = owningWorkspace(relative, workspaces);
      for (const [name, refs] of fileReads) {
        const key = identity(workspace, name);
        reads.set(key, [...(reads.get(key) ?? []), ...refs]);
      }
      for (const [name, value] of fileDefaults) defaults.set(identity(workspace, name), value);
    }

    // ── reads, from other languages ───────────────────────────────────────────
    const otherFiles = (
      await fg([`**/*.{${Object.keys(ENV_READS).join(',')}}`], { cwd: context.root, ignore: [...exclude], onlyFiles: true })
    )
      .map(toPosix)
      .sort();

    for (const relative of otherFiles) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      const language = ENV_READS[path.posix.extname(relative).slice(1)] as EnvLanguage;
      if (!language.hint.test(contents)) continue;

      const fileReads = new Map<string, SourceRef[]>();
      collectOtherEnvReads(relative, contents, fileReads);
      // `ENV` and `env` are ordinary words elsewhere; only Python's hint names the module.
      if (fileReads.size === 0 && language.name !== 'python') continue;
      detected.add(language.name);
      const workspace = owningWorkspace(relative, workspaces);
      for (const [name, refs] of fileReads) {
        const key = identity(workspace, name);
        reads.set(key, [...(reads.get(key) ?? []), ...refs]);
      }
    }

    // ── declarations, from .env files ─────────────────────────────────────────
    const templateFiles = await fg(['**/.env.example', '**/.env.template', '**/.env.defaults'], {
      cwd: context.root, ignore: [...ALWAYS_EXCLUDE, ...context.config.exclude, `${context.config.outDir}/**`],
      onlyFiles: true, dot: true,
    });
    const envFiles = [...new Set([
      ...templateFiles,
      ...await fg(['**/.env', '**/.env.*'], {
        cwd: context.root,
        ignore: [...exclude],
        onlyFiles: true,
        dot: true,
      }),
    ])]
      .map(toPosix)
      .sort();

    for (const relative of envFiles) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      detected.add('dotenv');
      const fileDeclarations = new Map<string, SourceRef[]>();
      collectEnvDeclarations(relative, contents, fileDeclarations);
      const workspace = owningWorkspace(relative, workspaces);
      for (const [name, refs] of fileDeclarations) {
        const key = identity(workspace, name);
        declarations.set(key, [...(declarations.get(key) ?? []), ...refs]);
      }
    }

    if (detected.size === 0) {
      return inapplicable<ConfigEntry>(
        'config',
        [skip('config', 'no-config-source-detected', 'No .env file was found, and no environment variable read by its literal name in JavaScript, TypeScript, ' +
          'Python, Ruby, Go, Java, Kotlin, PHP, C# or Rust.')],
        Date.now() - startedAt,
      );
    }

    const names = new Set([...reads.keys(), ...declarations.keys()]);
    const entries: ConfigEntry[] = [];
    const gaps: Gap[] = [];

    for (const scopedName of [...names].sort()) {
      const separator = scopedName.indexOf('\u0000');
      const workspace = scopedName.slice(0, separator);
      const name = scopedName.slice(separator + 1);
      const readSites = reads.get(scopedName) ?? [];
      const declarationSites = declarations.get(scopedName) ?? [];
      const defaultValue = defaults.get(scopedName);
      const secretLike = isSecretLikeName(name);
      const scoped = workspaces.length > 1;

      entries.push({
        id: scoped ? `config:env:${workspace || '.'}:${name}` : `config:env:${name}`,
        source: (readSites[0] ?? declarationSites[0]) as SourceRef,
        extractionMethod: 'ast',
        certainty: 'high',
        name,
        kind: 'env',
        ...(scoped ? { workspace } : {}),
        reads: readSites,
        declarations: declarationSites,
        ...(defaultValue === undefined || secretLike || !isPlainlyBenignDefault(name, defaultValue)
          ? {}
          : { defaultValue }),
        isSecretLike: secretLike,
      });
    }

    // SPEC 6.4: the two gap lists that surface real rot immediately.
    const unread = entries.filter(
      (entry) => entry.reads.length === 0 && entry.declarations.length > 0,
    );
    if (unread.length > 0) {
      gaps.push({
        extractor: 'config',
        kind: 'env-declared-never-read',
        message:
          `${unread.length} variable(s) are declared but never read: ` +
          `${unread.slice(0, 12).map(scopedConfigLabel).join(', ')}${unread.length > 12 ? ', …' : ''}.`,
      });
    }

    const undeclared = entries.filter(
      (entry) => entry.reads.length > 0 && entry.declarations.length === 0,
    );
    if (undeclared.length > 0) {
      gaps.push({
        extractor: 'config',
        kind: 'env-read-never-declared',
        message:
          `${undeclared.length} variable(s) are read but declared in no .env file: ` +
          `${undeclared.slice(0, 12).map(scopedConfigLabel).join(', ')}${undeclared.length > 12 ? ', …' : ''}. ` +
          'These may be supplied by the deployment environment, or they may be missing.',
      });
    }

    return {
      extractor: 'config',
      applicable: true,
      detected: [...detected].sort(),
      entries,
      gaps,
      skips: [],
      durationMs: Date.now() - startedAt,
    };
  },
};

/** `process.env.FOO`, `process.env['FOO']`, and `import.meta.env.FOO`. */
export function collectEnvReads(
  file: string,
  contents: string,
  reads: Map<string, SourceRef[]>,
  defaults: Map<string, string>,
): void {
  const source = parseSourceFile(file, contents);

  walk(source, (node) => {
    let name: string | undefined;
    let target: ts.Node | undefined;

    if (ts.isPropertyAccessExpression(node) && isEnvObject(node.expression)) {
      name = node.name.text;
      target = node;
    } else if (ts.isElementAccessExpression(node) && isEnvObject(node.expression)) {
      const argument = node.argumentExpression;
      if (ts.isStringLiteral(argument)) {
        name = argument.text;
        target = node;
      }
    }

    if (name === undefined || target === undefined) return;
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return;

    const bucket = reads.get(name) ?? [];
    bucket.push(positionOf(source, target, file));
    reads.set(name, bucket);

    // `process.env.PORT ?? '3000'` and `|| 3000` document the fallback.
    const parent = target.parent;
    if (
      parent !== undefined &&
      ts.isBinaryExpression(parent) &&
      parent.left === target &&
      (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      !defaults.has(name)
    ) {
      const value = parent.right.getText(source).slice(0, 60);
      // Kept only when plainly harmless by shape; see privacy/benign.ts for why
      // recognising secrets is the wrong question to ask of a default.
      if (isPlainlyBenignDefault(name, value)) defaults.set(name, value);
    }
  });
}

function isEnvObject(node: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    const text = node.getText();
    return text === 'process.env' || text === 'import.meta.env';
  }
  return false;
}

interface EnvLanguage {
  readonly name: string;
  /** Cheap test that a file may hold a read at all. */
  readonly hint: RegExp;
  /** Each captures a variable name written as a literal. */
  readonly reads: readonly RegExp[];
  /** A line that is only a comment. */
  readonly comment?: RegExp;
}

const SLASHES = /^\s*(?:\/\/|\/?\*)/;
const RUBY: EnvLanguage = {
  name: 'ruby',
  hint: /\bENV\b/,
  reads: [/\bENV\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g, /\bENV\.(?:fetch|key\?|has_key\?|include\?)[(\s]\s*["']([A-Z][A-Z0-9_]*)["']/g],
  comment: /^\s*#/,
};
const JVM_READS = [/\bSystem\.getenv\(\s*"([A-Z][A-Z0-9_]*)"/g];

/** Languages other than JavaScript whose environment reads are listed, by file extension. */
const ENV_READS: Readonly<Record<string, EnvLanguage>> = {
  py: {
    name: 'python',
    hint: /os\.(?:environ|getenv)/,
    reads: [
      /os\.environ\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g,
      /os\.environ\.get\(\s*["']([A-Z][A-Z0-9_]*)["']/g,
      /os\.getenv\(\s*["']([A-Z][A-Z0-9_]*)["']/g,
    ],
  },
  rb: RUBY,
  rake: RUBY,
  ru: RUBY,
  go: { name: 'go', hint: /\bos\.(?:Getenv|LookupEnv)\b/, reads: [/\bos\.(?:Getenv|LookupEnv)\(\s*["`]([A-Z][A-Z0-9_]*)["`]/g], comment: SLASHES },
  java: { name: 'java', hint: /System\.getenv/, reads: JVM_READS, comment: SLASHES },
  kt: { name: 'kotlin', hint: /System\.getenv/, reads: JVM_READS, comment: SLASHES },
  php: {
    name: 'php',
    hint: /env\s*\(|\$_ENV/,
    reads: [/(?<![\w>:$])(?:getenv|env)\(\s*["']([A-Z][A-Z0-9_]*)["']/g, /\$_ENV\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g],
    comment: /^\s*(?:\/\/|#|\/?\*)/,
  },
  cs: { name: 'csharp', hint: /GetEnvironmentVariable/, reads: [/\bEnvironment\.GetEnvironmentVariable\(\s*"([A-Z][A-Z0-9_]*)"/g], comment: SLASHES },
  rs: { name: 'rust', hint: /\benv\b/, reads: [/\benv::var(?:_os)?\(\s*"([A-Z][A-Z0-9_]*)"/g, /\b(?:option_)?env!\(\s*"([A-Z][A-Z0-9_]*)"/g], comment: SLASHES },
};

/** Environment variables a file reads, in a language of {@link ENV_READS}. */
export function collectOtherEnvReads(
  file: string,
  contents: string,
  reads: Map<string, SourceRef[]>,
): void {
  const language = ENV_READS[path.posix.extname(file).slice(1)];
  if (language === undefined) return;

  contents.split(/\r?\n/).forEach((line, index) => {
    if (language.comment?.test(line) === true) return;
    for (const pattern of language.reads) {
      for (const match of line.matchAll(pattern)) {
        const name = match[1];
        if (name === undefined) continue;
        const bucket = reads.get(name) ?? [];
        bucket.push({ file, line: index + 1 });
        reads.set(name, bucket);
      }
    }
  });
}

/**
 * Names declared in a `.env` file.
 *
 * Only the name and its line are recorded. The value is deliberately never
 * read: these files hold credentials, and copying one into generated
 * documentation would leak it into version control.
 */
export function collectEnvDeclarations(
  file: string,
  contents: string,
  declarations: Map<string, SourceRef[]>,
): void {
  contents.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) return;

    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
    const name = match?.[1];
    if (name === undefined) return;

    const bucket = declarations.get(name) ?? [];
    bucket.push({ file, line: index + 1 });
    declarations.set(name, bucket);
  });
}

/** Names that look like credentials, so a renderer can avoid echoing anything near them. */
export function isSecretLike(name: string): boolean {
  return isSecretLikeName(name);
}

function scopedConfigLabel(entry: ConfigEntry): string {
  return entry.workspace === undefined ? entry.name : `${workspaceLabel(entry.workspace)}:${entry.name}`;
}
