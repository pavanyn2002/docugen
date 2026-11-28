import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { RunResult } from '../pipeline.js';
import type { ConfigResult, EndpointsResult } from '../types/entries.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import { parseMakeTargets, parsePackageRuns, readMakefiles } from './audit-commands.js';
import type { AuditFinding } from './audit-types.js';
import { isReadableEvidence } from './evidence.js';

/**
 * The checks that need no model.
 *
 * They come in two strengths, and the difference is shown on the page.
 *
 * An *exact* check has a yes-or-no answer on disk: a relative link either
 * resolves to a file or it does not, and a script named after `npm run` is
 * either defined in a package.json or it is not. Those are facts.
 *
 * A *search* check asks whether something could be found: an endpoint among
 * the ones extraction read, a variable name anywhere else in the repository.
 * Extraction is not exhaustive, least of all on stacks read heuristically, so
 * "not found" is reported as exactly that and never as "does not exist".
 *
 * Both kinds are deliberately conservative. A false "this is wrong" teaches a
 * reader to ignore the whole report, so a reference is raised only when the
 * document is plainly talking about this repository.
 */

/** What the repository offers that a document might refer to. */
export interface RepoReferences {
  readonly root: string;
  /** Script names from every package.json, with where each is first defined. */
  readonly scripts: ReadonlyMap<string, string>;
  /** Script names per workspace directory ('' for the root). */
  readonly scriptsByDir: ReadonlyMap<string, ReadonlySet<string>>;
  /** Package name, directory, or directory basename to workspace directory. */
  readonly workspaceDirs: ReadonlyMap<string, string>;
  readonly hasPackageJson: boolean;
  /** Targets from every Makefile, or undefined when the repository has none. */
  readonly makeTargets: ReadonlySet<string> | undefined;
  /** Pattern rules (`%.o: %.c`) as matchers. */
  readonly makePatterns: readonly RegExp[];
  /** True when some targets are computed, so a missing name proves nothing. */
  readonly makeDynamic: boolean;
  /** `METHOD shape` keys of every extracted endpoint. */
  readonly endpointKeys: ReadonlySet<string>;
  readonly endpointCount: number;
  /** First literal path segment of each extracted endpoint, e.g. `api`. */
  readonly endpointFirstSegments: ReadonlySet<string>;
  /** Every env var or flag name the config extractor recorded. */
  readonly envNames: ReadonlySet<string>;
  /** True when the extractor demonstrably reads env usage from this repo's code. */
  readonly envReadsKnown: boolean;
  /** Every UPPER_SNAKE word in the repository outside its documentation. */
  readonly repoTokens: ReadonlySet<string>;
  /** Whether the word search covered the whole repository, and how many files. */
  readonly repoScan: { readonly complete: boolean; readonly files: number };
  /** Names of the directories at the repository root. */
  readonly topLevelDirs: ReadonlySet<string>;
  /** Generated output directory; references into it are not checked. */
  readonly outDir: string;
}

/** A `RepoReferences` with nothing in it, for building one by hand. */
export function emptyRepoReferences(overrides: Partial<RepoReferences> = {}): RepoReferences {
  return {
    root: '.',
    scripts: new Map(),
    scriptsByDir: new Map(),
    workspaceDirs: new Map(),
    hasPackageJson: false,
    makeTargets: undefined,
    makePatterns: [],
    makeDynamic: false,
    endpointKeys: new Set(),
    endpointCount: 0,
    endpointFirstSegments: new Set(),
    envNames: new Set(),
    envReadsKnown: false,
    repoTokens: new Set(),
    repoScan: { complete: false, files: 0 },
    topLevelDirs: new Set(),
    outDir: 'docs/generated',
    ...overrides,
  };
}

export type ReferenceKind = 'path' | 'script' | 'endpoint' | 'env';

/** One checkable reference found on a line of a document. */
export interface DocReference {
  readonly kind: ReferenceKind;
  readonly line: number;
  /** The text as it appears in the document. */
  readonly quote: string;
  /** The normalised subject: a path, a script name, `METHOD /path`, or a variable name. */
  readonly subject: string;
  /** Whether the repository has it. */
  readonly present: boolean;
  /** `exact`: settled on disk. `search`: looked for and not found. */
  readonly certainty: 'exact' | 'search';
  /** What was checked and what the answer was. */
  readonly detail: string;
}

const SCAN_LIMITS = Object.freeze({ files: 6000, bytesPerFile: 1_000_000, totalBytes: 96_000_000 });
const DOC_FILE = /\.(?:md|mdx|markdown|rst|adoc)$|(?:^|\/)(?:README|CONTRIBUTING|CHANGELOG|HISTORY)[^/]*$/i;
const UPPER_SNAKE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;

export async function collectRepoReferences(run: RunResult): Promise<RepoReferences> {
  const root = run.config.root;
  const outDir = toPosix(run.config.outDir).replace(/\/+$/, '');
  const scripts = new Map<string, string>();
  const scriptsByDir = new Map<string, Set<string>>();
  const workspaceDirs = new Map<string, string>();
  let hasPackageJson = false;

  const dirs = [...new Set(['', ...run.stack.workspaces.map((workspace) => workspace.dir)])].sort(compareStrings);
  for (const dir of dirs) {
    const relative = dir === '' ? 'package.json' : `${dir}/package.json`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(path.join(root, relative), 'utf8'));
    } catch {
      continue;
    }
    hasPackageJson = true;
    const record = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    if (dir !== '') {
      workspaceDirs.set(dir, dir);
      workspaceDirs.set(path.posix.basename(dir), dir);
    }
    if (typeof record['name'] === 'string') workspaceDirs.set(record['name'], dir);

    const names = new Set<string>();
    const section = record['scripts'];
    if (section !== null && typeof section === 'object') {
      for (const name of Object.keys(section as Record<string, unknown>)) {
        names.add(name);
        if (!scripts.has(name)) scripts.set(name, relative);
      }
    }
    scriptsByDir.set(dir, names);
  }

  const make = await readMakefiles(root, run.config.effectiveExclude);
  const endpoints = (run.results.get('endpoints') as EndpointsResult | undefined)?.entries ?? [];
  const config = (run.results.get('config') as ConfigResult | undefined)?.entries ?? [];
  const scan = await scanRepoTokens(root, [...run.config.effectiveExclude, `${outDir}/**`]);

  let topLevelDirs = new Set<string>();
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    topLevelDirs = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  } catch {
    topLevelDirs = new Set();
  }

  return {
    root,
    scripts,
    scriptsByDir,
    workspaceDirs,
    hasPackageJson,
    makeTargets: make?.targets,
    makePatterns: make?.patterns ?? [],
    makeDynamic: make?.dynamic ?? false,
    endpointKeys: new Set(endpoints.map((entry) => `${entry.method} ${endpointShape(entry.path)}`)),
    endpointCount: endpoints.length,
    endpointFirstSegments: new Set(
      endpoints.flatMap((entry) => {
        const first = endpointShape(entry.path).split('/')[1];
        return first === undefined || first === '' || first === ':param' ? [] : [first];
      }),
    ),
    envNames: new Set(config.map((entry) => entry.name)),
    envReadsKnown: config.some((entry) => entry.reads.length > 0),
    repoTokens: scan.tokens,
    repoScan: { complete: scan.complete, files: scan.files },
    topLevelDirs,
    outDir,
  };
}

/**
 * Every UPPER_SNAKE word in the repository, outside its documentation.
 *
 * A variable can be consumed in ways no extractor reads: destructured from
 * `process.env`, read through an alias, used by a container image, set in a CI
 * file. Looking for the bare word anywhere is the only search whose "nowhere"
 * means something. Files that hold secrets are skipped; only names are kept.
 */
async function scanRepoTokens(
  root: string,
  exclude: readonly string[],
): Promise<{ tokens: ReadonlySet<string>; complete: boolean; files: number }> {
  const tokens = new Set<string>();
  let files: string[];
  try {
    files = (
      await fg(['**/*'], {
        cwd: root,
        ignore: [...exclude, '**/.git/**', '**/node_modules/**', '**/docs/.*/**'],
        onlyFiles: true,
        dot: true,
        followSymbolicLinks: false,
      })
    )
      .map(toPosix)
      .filter((file) => !DOC_FILE.test(file) && isReadableEvidence(file))
      .sort(compareStrings);
  } catch {
    return { tokens, complete: false, files: 0 };
  }

  let complete = files.length <= SCAN_LIMITS.files;
  let total = 0;
  let read = 0;
  for (const file of files.slice(0, SCAN_LIMITS.files)) {
    let contents: string;
    try {
      const stat = await fs.stat(path.join(root, file));
      if (stat.size > SCAN_LIMITS.bytesPerFile) {
        // Too large to search: the name could be in there.
        complete = false;
        continue;
      }
      if (total + stat.size > SCAN_LIMITS.totalBytes) {
        complete = false;
        break;
      }
      contents = await fs.readFile(path.join(root, file), 'utf8');
      total += stat.size;
    } catch {
      continue;
    }
    read += 1;
    if (contents.includes('\u0000')) continue;
    for (const match of contents.matchAll(UPPER_SNAKE)) tokens.add(match[0]);
  }
  return { tokens, complete, files: read };
}

/**
 * A path with parameter names, literal ids and any query string erased, so
 * `/users/:id`, `/users/{id}`, `/users/<int:id>` and `/users/42?full=1`
 * compare equal. Documentation rarely repeats a framework's own syntax.
 */
export function endpointShape(routePath: string): string {
  const trimmed = routePath.replace(/[?#].*$/, '').replace(/[.,;:!)]+$/, '').replace(/\/+$/, '');
  const segments = (trimmed === '' ? '/' : trimmed).split('/').map((segment) => {
    if (/^(?::|\{|<|\[|\*)/.test(segment) || /[}>\]]$/.test(segment)) return ':param';
    if (/^\d+$/.test(segment) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':param';
    return segment.toLowerCase();
  });
  return segments.join('/') || '/';
}

/**
 * Whether an endpoint the document names is one extraction found.
 *
 * A mount prefix is tolerated in both directions: documentation written from a
 * router file says `/users` where the application serves `/api/users`, and
 * documentation written from a gateway says `/v1/users` where the code declares
 * `/users`. `method` undefined means any method.
 */
export function endpointKnown(repo: RepoReferences, method: string | undefined, routePath: string): boolean {
  const wanted = endpointShape(routePath);
  for (const key of repo.endpointKeys) {
    const space = key.indexOf(' ');
    const keyMethod = key.slice(0, space);
    const keyPath = key.slice(space + 1);
    if (method !== undefined && keyMethod !== method && keyMethod !== 'ALL') continue;
    if (keyPath === wanted) return true;
    if (wanted === '/' || keyPath === '/') continue;
    if (keyPath.endsWith(wanted) || wanted.endsWith(keyPath)) return true;
  }
  return false;
}

/** Whether a variable name is known to extraction or appears anywhere outside the documentation. */
export function envKnown(repo: RepoReferences, name: string): boolean {
  return repo.envNames.has(name) || repo.repoTokens.has(name);
}

const METHOD = '(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)';
const ENDPOINT_MENTION = new RegExp(`\\b${METHOD}\\s+\`?(/[A-Za-z0-9_\\-./:{}<>*\\[\\]?=&%]*)`, 'g');
const INLINE_CODE = /`([^`\n]+)`/g;
const LINK_TARGET = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^)]*)?\)/g;
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const ENV_ASSIGNMENT = /^\s*(?:export\s+|set\s+|\$env:)?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)=/;

/**
 * Variables that belong to the platform, a toolchain or a provider's own
 * tooling rather than to this application's code. Their absence from the code
 * says nothing about the document.
 */
const AMBIENT_ENV = /^(?:NODE_(?:ENV|OPTIONS|PATH)|PATH|HOME|USER|SHELL|LANG|LC_[A-Z]+|TZ|CI|DEBUG|PORT|HOST|TMPDIR|PWD|GITHUB_[A-Z_]+|ANTHROPIC_[A-Z_]+|OPENAI_[A-Z_]+|AWS_[A-Z_]+|GOOGLE_[A-Z_]+|DOCKER_[A-Z_]+|NPM_[A-Z_]+|PYTHON[A-Z_]+|JAVA_[A-Z_]+|GO[A-Z]+|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|[A-Z0-9]+_(?:OK|ERROR|NOT_FOUND|FAILED))$/;

/** A URL on a host that is not this machine: the text around it is about someone else's API. */
const FOREIGN_HOST =
  /\bhttps?:\/\/(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?:[:/]|\b))(?![<{$])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/i;
const FOREIGN_WORDS =
  /\b(?:github|gitlab|bitbucket|stripe|paypal|slack|twilio|sendgrid|mailgun|auth0|okta|firebase|openai|anthropic|salesforce|shopify|external|third[- ]party|upstream|downstream|vendor'?s?|partner'?s?|provider'?s?)\b/i;
const OWN_API_HEADING = /\b(?:api|endpoints?|routes?|rest|http|reference)\b/i;
const LOCAL_CALL = /\b(?:curl|http|https|wget|fetch)\b[^\n]*(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\$\{?[A-Z_]*(?:URL|HOST|BASE)[A-Z_]*\}?)/i;

interface LineContext {
  /** Headings above this line, outermost first. */
  readonly headings: readonly string[];
  /** The paragraph, or the whole fenced block, this line belongs to. */
  readonly block: string;
  readonly inFence: boolean;
}

/** For every line: the headings above it and the block of text it sits in. */
function lineContexts(lines: readonly string[]): readonly LineContext[] {
  const contexts: LineContext[] = [];
  const headings: { level: number; text: string }[] = [];
  let inFence = false;

  // First pass: block boundaries. A fence is one block; so is a paragraph.
  const blockOf = new Array<number>(lines.length).fill(-1);
  const blocks: string[][] = [];
  let current = -1;
  let fenced = false;
  for (const [index, text] of lines.entries()) {
    const isFence = /^\s*(?:```|~~~)/.test(text);
    if (isFence) {
      if (!fenced) {
        current = blocks.push([]) - 1;
        fenced = true;
      } else {
        fenced = false;
        blockOf[index] = current;
        current = -1;
        continue;
      }
    }
    if (!fenced && text.trim() === '') {
      current = -1;
      continue;
    }
    if (current === -1) current = blocks.push([]) - 1;
    blockOf[index] = current;
    (blocks[current] as string[]).push(text);
  }

  for (const [index, text] of lines.entries()) {
    const isFence = /^\s*(?:```|~~~)/.test(text);
    if (isFence) inFence = !inFence;
    const heading = inFence || isFence ? null : /^(#{1,6})\s+(.*)$/.exec(text);
    if (heading !== null) {
      const level = (heading[1] as string).length;
      while (headings.length > 0 && (headings.at(-1)?.level ?? 0) >= level) headings.pop();
      headings.push({ level, text: heading[2] as string });
    }
    const block = blockOf[index] ?? -1;
    contexts.push({
      headings: headings.map((item) => item.text),
      block: block === -1 ? text : (blocks[block] as string[]).join('\n'),
      inFence: inFence && !isFence,
    });
  }
  return contexts;
}

/** Find every checkable reference in a document and say whether the repository has it. */
export async function findDocReferences(args: {
  file: string;
  contents: string;
  repo: RepoReferences;
}): Promise<readonly DocReference[]> {
  const { repo } = args;
  const lines = args.contents.replace(/\r\n/g, '\n').split('\n');
  const contexts = lineContexts(lines);
  const references: DocReference[] = [];
  const existence = new Map<string, boolean>();

  const exists = async (relative: string): Promise<boolean> => {
    const cached = existence.get(relative);
    if (cached !== undefined) return cached;
    let found = false;
    const target = path.resolve(repo.root, relative);
    const relation = path.relative(path.resolve(repo.root), target);
    if (relation !== '' && !relation.startsWith('..') && !path.isAbsolute(relation)) {
      try {
        await fs.stat(target);
        found = true;
      } catch {
        found = false;
      }
    } else {
      // Outside the repository: not ours to judge.
      found = true;
    }
    existence.set(relative, found);
    return found;
  };

  for (const [index, text] of lines.entries()) {
    const line = index + 1;
    const context = contexts[index] as LineContext;
    if (/^\s*(?:```|~~~)/.test(text)) continue;
    const spans = [...text.matchAll(INLINE_CODE)].map((match) => (match[1] as string).trim());

    // ── scripts: exact ─────────────────────────────────────────────────────
    if (repo.hasPackageJson) {
      for (const run of parsePackageRuns(text)) {
        if (run.ifPresent) continue;
        const dir = run.workspace === undefined ? undefined : repo.workspaceDirs.get(run.workspace.replace(/^\.\//, ''));
        const present =
          dir === undefined ? repo.scripts.has(run.script) : (repo.scriptsByDir.get(dir)?.has(run.script) ?? false);
        references.push({
          kind: 'script',
          line,
          quote: run.quote,
          subject: run.script,
          present,
          certainty: 'exact',
          detail:
            dir === undefined
              ? `No package.json in this repository defines a script named \`${run.script}\`.`
              : `\`${dir === '' ? 'package.json' : `${dir}/package.json`}\` defines no script named \`${run.script}\`.`,
        });
      }
    }

    if (repo.makeTargets !== undefined && !repo.makeDynamic) {
      // Prose says "make sure"; a command is in a code span or a fenced block.
      for (const command of context.inFence ? [text] : spans) {
        for (const target of parseMakeTargets(command)) {
          const present = repo.makeTargets.has(target) || repo.makePatterns.some((pattern) => pattern.test(target));
          references.push({
            kind: 'script',
            line,
            quote: `make ${target}`,
            subject: `make ${target}`,
            present,
            certainty: 'exact',
            detail: `No Makefile in this repository has a target named \`${target}\`.`,
          });
        }
      }
    }

    // ── endpoints: search ──────────────────────────────────────────────────
    if (repo.endpointCount > 0) {
      const around = `${context.headings.at(-1) ?? ''}\n${context.block}`;
      const foreign = FOREIGN_HOST.test(around) || FOREIGN_WORDS.test(around);
      const ownSection = context.headings.some((heading) => OWN_API_HEADING.test(heading)) || LOCAL_CALL.test(context.block);
      for (const match of text.matchAll(ENDPOINT_MENTION)) {
        const method = match[1] as string;
        const routePath = (match[2] as string).replace(/[.,;:!)]+$/, '').replace(/[?#].*$/, '');
        if (routePath === '' || foreign) continue;
        const first = endpointShape(routePath).split('/')[1] ?? '';
        // Raised only where the document is plainly describing this service.
        if (!ownSection && !repo.endpointFirstSegments.has(first)) continue;
        references.push({
          kind: 'endpoint',
          line,
          quote: match[0].replace(/`/g, '').replace(/[?#].*$/, '').replace(/[.,;:!)]+$/, ''),
          subject: `${method} ${routePath}`,
          present: endpointKnown(repo, method, routePath),
          certainty: 'search',
          detail:
            `${method} ${routePath} could not be found among the ${repo.endpointCount} endpoints extracted from the code ` +
            '(compared without parameter names, with and without a mount prefix).',
        });
      }
    }

    // ── environment variables: search ──────────────────────────────────────
    const envCandidates = new Set<string>();
    for (const token of spans) {
      if (ENV_NAME.test(token)) envCandidates.add(token);
      const viaRuntime = /(?:process\.env\.|os\.environ\[\s*["']|os\.getenv\(\s*["']|ENV\[\s*["'])([A-Z][A-Z0-9_]*)/.exec(token);
      if (viaRuntime?.[1] !== undefined) envCandidates.add(viaRuntime[1]);
    }
    if (context.inFence) {
      const assigned = ENV_ASSIGNMENT.exec(text)?.[1];
      if (assigned !== undefined) envCandidates.add(assigned);
    }
    // "Nowhere" only means something when everywhere was searched.
    if (repo.repoScan.complete) {
      for (const name of [...envCandidates].sort(compareStrings)) {
        if (AMBIENT_ENV.test(name)) continue;
        references.push({
          kind: 'env',
          line,
          quote: name,
          subject: name,
          present: envKnown(repo, name),
          certainty: 'search',
          detail:
            `\`${name}\` is not referenced anywhere else in this repository ` +
            '(every file outside the documentation was searched for the name).',
        });
      }
    }

    // ── paths: exact ───────────────────────────────────────────────────────
    const pathCandidates: { quote: string; candidates: readonly string[]; link: boolean }[] = [];
    for (const token of spans) {
      if (looksLikeRepoPath(token, repo)) {
        pathCandidates.push({ quote: token, candidates: [stripPathDecoration(token)], link: false });
      }
    }
    for (const match of text.matchAll(LINK_TARGET)) {
      const raw = (match[1] as string).replace(/^<|>$/g, '');
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw) || raw.includes('\\') || /[*{}<>$]/.test(raw)) continue;
      const target = raw.split('#')[0]?.split('?')[0] ?? '';
      if (target === '' || target.startsWith('/')) continue;
      let decoded = target;
      try {
        decoded = decodeURIComponent(target);
      } catch {
        decoded = target;
      }
      // A link resolves from the document's own folder.
      pathCandidates.push({
        quote: raw,
        candidates: [path.posix.normalize(path.posix.join(path.posix.dirname(args.file), decoded))],
        link: true,
      });
    }

    for (const candidate of pathCandidates) {
      const resolved = candidate.candidates.map((item) => item.replace(/^\.\//, '').replace(/\/+$/, ''));
      // Inline code is usually written from the repository root, sometimes from
      // the document's folder. Either one existing means the reference holds.
      const direct = [
        ...resolved,
        ...(candidate.link
          ? []
          : resolved.map((item) => path.posix.normalize(path.posix.join(path.posix.dirname(args.file), item)))),
      ].filter((item) => item !== '' && item !== '.' && !item.startsWith('../'));
      if (direct.length === 0) continue;
      if (direct.some((item) => item === repo.outDir || item.startsWith(`${repo.outDir}/`) || /(?:^|\/)(?:node_modules|dist|build|coverage|target|out|\.git)(?:\/|$)/.test(item))) {
        continue;
      }
      // A site generator serves `guide.md` as `guide.html` or `guide/`.
      const alternatives = candidate.link ? direct.flatMap(publishedForms) : direct;
      let present = false;
      for (const item of alternatives) {
        if (await exists(item)) {
          present = true;
          break;
        }
      }
      references.push({
        kind: 'path',
        line,
        quote: candidate.quote,
        subject: resolved[0] as string,
        present,
        certainty: 'exact',
        detail: `\`${resolved[0] as string}\` does not exist in this repository.`,
      });
    }
  }

  return references;
}

/** The source files a link to a published page could have come from. */
function publishedForms(target: string): readonly string[] {
  const forms = [target];
  const withoutHtml = target.replace(/\.html?$/i, '');
  if (withoutHtml !== target) forms.push(`${withoutHtml}.md`, `${withoutHtml}.mdx`);
  if (!/\.[A-Za-z0-9]{1,8}$/.test(target)) {
    forms.push(`${target}.md`, `${target}.mdx`, `${target}/index.md`, `${target}/README.md`);
  }
  return forms;
}

/**
 * Whether a backticked token is unambiguously a path into this repository.
 *
 * `os/exec.Command`, `application/json`, `v1/charges` and `github.com/x/y` all
 * contain a slash and none is a file here. A token qualifies only when it says
 * so itself (`./scripts/run.sh`) or when it starts in a directory that exists
 * at the repository root.
 */
function looksLikeRepoPath(token: string, repo: RepoReferences): boolean {
  if (token.length > 200 || /\s/.test(token)) return false;
  if (/[*?<>{}$|=,;"'()%]/.test(token)) return false;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/|~|@|\.\.\/)/i.test(token)) return false;
  const explicit = token.startsWith('./');
  const bare = stripPathDecoration(token);
  if (!bare.includes('/') && !(explicit && bare.length > 0)) return false;
  if (explicit) return true;
  const first = bare.split('/')[0] ?? '';
  return repo.topLevelDirs.has(first);
}

/** `src/app.ts:42` and `src/app.ts#L42` name the file `src/app.ts`. */
function stripPathDecoration(token: string): string {
  return token.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, '').replace(/^\.\//, '');
}

/** Mechanical findings: every reference the repository does not have. */
export function mechanicalFindings(references: readonly DocReference[]): readonly AuditFinding[] {
  const seen = new Set<string>();
  const findings: AuditFinding[] = [];
  for (const reference of references) {
    if (reference.present) continue;
    const key = `${reference.line}\u0000${reference.kind}\u0000${reference.subject}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({
      line: reference.line,
      quote: reference.quote,
      // Only an exact check can say a thing is gone; a search can say it was not found.
      kind: reference.certainty === 'exact' ? 'stale-reference' : 'unverifiable',
      origin: 'mechanical',
      certainty: reference.certainty,
      explanation: reference.detail,
    });
  }
  return findings;
}
