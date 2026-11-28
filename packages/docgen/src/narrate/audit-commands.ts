import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';

/**
 * Reading the commands a document tells its reader to run.
 *
 * `npm run -s test` runs the script `test`, not a script called `-s`. Getting
 * that wrong produces a finding that is confidently false, so commands are
 * tokenised the way the tools themselves read them, and anything that cannot
 * be read with certainty is left alone.
 */

export interface PackageRun {
  /** The command as far as the script name, for quoting. */
  readonly quote: string;
  readonly script: string;
  /** Workspace named with `--filter`, `-w`, `yarn workspace` or `-C`, when one is. */
  readonly workspace?: string;
  /** `--if-present`: a missing script is not an error. */
  readonly ifPresent: boolean;
}

const MANAGER = /(?<![\w./@-])(npm|pnpm|yarn|bun)(?=\s)([^`\n|&;#]*)/g;
/** Flags that consume the next token as their value. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--filter',
  '-F',
  '-w',
  '--workspace',
  '-C',
  '--dir',
  '--prefix',
  '--cwd',
  '--registry',
  '--loglevel',
  '--userconfig',
  '--cache',
]);
/** Of those, the ones whose value names where the command runs. */
const WORKSPACE_FLAGS: ReadonlySet<string> = new Set(['--filter', '-F', '-w', '--workspace', '-C', '--dir', '--prefix', '--cwd']);
const RUN_COMMANDS: ReadonlySet<string> = new Set(['run', 'run-script', 'rum', 'urn']);
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_./-]*$/;

/**
 * Every `<manager> run <script>` on a line.
 *
 * Only the explicit `run` form, and `npm test`, name a script for certain.
 * `yarn jest` and `pnpm build` may run a script or a binary from
 * `node_modules/.bin`, so a name absent from `scripts` proves nothing and is
 * not returned.
 */
export function parsePackageRuns(text: string): readonly PackageRun[] {
  const runs: PackageRun[] = [];
  for (const match of text.matchAll(MANAGER)) {
    const manager = match[1] as string;
    const tokens = (match[2] as string).trim().split(/\s+/).filter((token) => token.length > 0);
    let index = 0;
    let workspace: string | undefined;
    let wholeRepo = false;
    let ifPresent = false;

    /** Advance past flags; return the next ordinary word, or undefined at `--` or the end. */
    const word = (): string | undefined => {
      while (index < tokens.length) {
        const token = tokens[index] as string;
        if (token === '--') return undefined;
        if (!token.startsWith('-')) {
          index += 1;
          return token;
        }
        const [flag, inline] = token.includes('=') ? (token.split(/=(.*)/s) as [string, string]) : [token, undefined];
        let value = inline;
        if (value === undefined && VALUE_FLAGS.has(flag)) {
          index += 1;
          value = tokens[index];
        }
        if (WORKSPACE_FLAGS.has(flag) && value !== undefined) workspace = unquote(value);
        if (flag === '-r' || flag === '--recursive' || flag === '--workspaces' || flag === '-ws' || flag === '--all') wholeRepo = true;
        if (flag === '--if-present') ifPresent = true;
        index += 1;
      }
      return undefined;
    };

    let command = word();
    if (manager === 'yarn' && command === 'workspace') {
      const name = tokens[index];
      if (name === undefined) continue;
      workspace = unquote(name);
      index += 1;
      command = word();
    }
    if (command === undefined) continue;

    let script: string | undefined;
    if (RUN_COMMANDS.has(command)) script = word();
    else if (manager === 'npm' && (command === 'test' || command === 't' || command === 'tst')) script = 'test';
    if (script === undefined) continue;

    script = script.replace(/[.,;:!)\]]+$/, '');
    if (!SCRIPT_NAME.test(script)) continue;
    // Flags after the script name still belong to the manager when they precede `--`.
    for (const rest of tokens.slice(index)) {
      if (rest === '--') break;
      if (rest === '--if-present') ifPresent = true;
    }

    const target = wholeRepo || workspace === undefined || /[*{}!^.]{2,}|[*{}!^]/.test(workspace) ? undefined : workspace;
    runs.push({
      quote: `${manager} ${tokens.slice(0, index).join(' ')}`.replace(/[.,;:!)\]]+$/, ''),
      script,
      ...(target === undefined ? {} : { workspace: target }),
      ifPresent,
    });
  }
  return runs;
}

function unquote(value: string): string {
  return value.replace(/^["']|["']$/g, '');
}

const MAKE = /(?:^|[\s;&(])make((?:[ \t]+[^\s`|&;#]+)+)/g;
/** `make` flags that consume the next token. */
const MAKE_VALUE_FLAGS: ReadonlySet<string> = new Set(['-C', '-f', '-I', '-o', '-W', '-l', '--directory', '--file', '--makefile']);
const MAKE_TARGET_NAME = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/**
 * The targets a `make` command asks for.
 *
 * `make -C sub build` runs another Makefile, so its targets cannot be checked
 * against this one and nothing is returned for it.
 */
export function parseMakeTargets(command: string): readonly string[] {
  const targets: string[] = [];
  for (const match of command.matchAll(MAKE)) {
    const tokens = (match[1] as string).trim().split(/\s+/);
    const found: string[] = [];
    let elsewhere = false;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index] as string;
      if (token.startsWith('-')) {
        const flag = token.split('=')[0] as string;
        if (flag === '-C' || flag === '--directory' || flag === '-f' || flag === '--file' || flag === '--makefile') elsewhere = true;
        if (MAKE_VALUE_FLAGS.has(token)) index += 1;
        // `-j 4`: the job count is a separate token.
        else if (token === '-j' && /^\d+$/.test(tokens[index + 1] ?? '')) index += 1;
        continue;
      }
      // `VAR=value` sets a variable for the run.
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
      const name = token.replace(/[.,;:!)\]]+$/, '');
      if (MAKE_TARGET_NAME.test(name)) found.push(name);
    }
    if (!elsewhere) targets.push(...found);
  }
  return targets;
}

export interface MakeTargets {
  readonly targets: ReadonlySet<string>;
  readonly patterns: readonly RegExp[];
  /** Some target names are computed (`$(VAR):`, `define`, `eval`), so the list is not complete. */
  readonly dynamic: boolean;
}

/** Targets declared by every Makefile and included `.mk` file, or undefined when there is none. */
export async function readMakefiles(root: string, exclude: readonly string[]): Promise<MakeTargets | undefined> {
  let files: string[];
  try {
    files = (
      await fg(['Makefile', 'makefile', 'GNUmakefile', '**/Makefile', '**/makefile', '**/GNUmakefile', '**/*.mk'], {
        cwd: root,
        ignore: [...exclude, '**/node_modules/**', '**/.git/**'],
        onlyFiles: true,
        dot: true,
        deep: 5,
        followSymbolicLinks: false,
      })
    )
      .map(toPosix)
      .sort(compareStrings)
      .slice(0, 60);
  } catch {
    return undefined;
  }
  if (files.length === 0) return undefined;

  const targets = new Set<string>();
  const patterns: RegExp[] = [];
  let dynamic = false;

  // Included files are followed by path, wherever they live: a Makefile often
  // includes fragments from a folder the scan otherwise skips.
  const queue = [...files];
  const seen = new Set(queue);
  while (queue.length > 0 && seen.size <= 120) {
    const file = queue.shift() as string;
    let contents: string;
    try {
      contents = await fs.readFile(path.join(root, file), 'utf8');
    } catch {
      // A named include that cannot be read may hold targets this reader never sees.
      if (!files.includes(file)) dynamic = true;
      continue;
    }
    const lines = contents.replace(/\r\n/g, '\n').replace(/\\\n/g, ' ').split('\n');
    for (const line of lines) {
      // Recipe lines start with a tab and are shell, not rules.
      if (line.startsWith('\t') || /^\s*#/.test(line)) continue;
      if (/^\s*(?:define\b|\$\((?:eval|foreach|call)\b)/.test(line)) dynamic = true;
      const include = /^\s*[-s]?include\s+(.+)$/.exec(line);
      if (include !== null) {
        for (const name of (include[1] ?? '').trim().split(/\s+/)) {
          // An include this reader cannot resolve may bring targets with it.
          if (/[$*?[]/.test(name)) {
            dynamic = true;
            continue;
          }
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(file), toPosix(name)));
          if (resolved.startsWith('../') || seen.has(resolved)) continue;
          seen.add(resolved);
          queue.push(resolved);
        }
        continue;
      }

      const rule = /^([^\s:=#][^:=#]*?)\s*:(?![=:])/.exec(line);
      if (rule === null) continue;
      for (const name of (rule[1] as string).split(/\s+/)) {
        if (name === '') continue;
        if (name.includes('$')) {
          dynamic = true;
          continue;
        }
        if (name === '.PHONY') {
          for (const phony of line.slice(line.indexOf(':') + 1).split(/\s+/)) {
            if (phony.includes('$')) dynamic = true;
            else if (phony !== '') targets.add(phony);
          }
          continue;
        }
        if (name.startsWith('.') && name === name.toUpperCase()) continue;
        if (name.includes('%')) {
          patterns.push(new RegExp(`^${name.split('%').map(escapeRegExp).join('.+')}$`));
          continue;
        }
        targets.add(name);
      }
    }
  }
  return { targets, patterns, dynamic };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
