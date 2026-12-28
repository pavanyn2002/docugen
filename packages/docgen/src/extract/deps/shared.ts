import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { ModuleCoverage, ModuleEntry, ModuleLanguage } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { readRepoText } from '../../util/repo-files.js';
import { compareStrings } from '../../util/sort.js';
import fg from '../../util/glob.js';

/** What a language reader is given: globs and file text, both through the run's shared view. */
export interface LanguageContext {
  /** Repo-relative POSIX paths matching the patterns, minus the configured excludes, sorted. */
  glob(patterns: readonly string[]): Promise<readonly string[]>;
  /** File text, or undefined when it cannot be read. */
  read(file: string): Promise<string | undefined>;
}

/** One language's part of the module graph. */
export interface LanguageModules {
  /** Provider id for `detected`, e.g. `python-imports`. */
  readonly provider: string;
  readonly entries: readonly ModuleEntry[];
  readonly gaps: readonly Gap[];
  readonly coverage: readonly ModuleCoverage[];
}

export function languageContext(root: string, exclude: readonly string[]): LanguageContext {
  return {
    async glob(patterns) {
      const files = await fg([...patterns], { cwd: root, ignore: [...exclude], onlyFiles: true });
      return files.map(toPosix).sort(compareStrings);
    },
    async read(file) {
      try {
        return await readRepoText(path.join(root, file));
      } catch {
        return undefined;
      }
    },
  };
}

/** `''` for a file at the repository root. */
export function directoryOf(file: string): string {
  const dir = path.posix.dirname(file);
  return dir === '.' ? '' : dir;
}

/** `dir/name`, without a leading slash when `dir` is the root. */
export function under(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

/** Collects one module's internal imports, keeping the first place each is written. */
export class ImportCollector {
  readonly #targets = new Map<string, { source: SourceRef; inferred: boolean }>();

  constructor(private readonly self: string) {}

  add(target: string, source: SourceRef, inferred = false): void {
    if (target === this.self) return;
    const known = this.#targets.get(target);
    // A declared import of the same target outranks a conventional one.
    if (known === undefined || (known.inferred && !inferred)) this.#targets.set(target, { source, inferred });
  }

  get size(): number {
    return this.#targets.size;
  }

  fields(): Pick<ModuleEntry, 'imports' | 'importSources' | 'inferredImports'> {
    const sorted = [...this.#targets].sort(([a], [b]) => compareStrings(a, b));
    const inferred = sorted.filter(([, value]) => value.inferred).map(([target]) => target);
    return {
      imports: sorted.map(([target]) => target),
      importSources: sorted.map(([, value]) => value.source),
      ...(inferred.length === 0 ? {} : { inferredImports: inferred }),
    };
  }
}

export function moduleEntry(args: {
  readonly module: string;
  readonly language: ModuleLanguage;
  readonly source: SourceRef;
  readonly imports: ImportCollector;
  readonly unit?: 'package' | 'project';
  readonly files?: readonly string[];
}): ModuleEntry {
  return {
    id: `module:${args.module}`,
    source: args.source,
    extractionMethod: args.unit === 'project' ? 'manifest' : 'ast',
    certainty: 'high',
    module: args.module,
    ...args.imports.fields(),
    externals: [],
    language: args.language,
    ...(args.unit === undefined ? {} : { unit: args.unit }),
    ...(args.files === undefined ? {} : { files: args.files.map((file) => ({ file })) }),
  };
}

/** One gap per file, naming the imports: that is what tells a typo from generated code. */
export function unresolvedImportGap(file: string, specifiers: readonly string[], line?: number): Gap {
  const names = [...new Set(specifiers)].sort();
  return {
    extractor: 'deps',
    kind: 'import-unresolved',
    message:
      `${specifiers.length} import(s) do not resolve to a scanned source file: ` +
      `${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}.`,
    source: { file, ...(line === undefined ? {} : { line }) },
  };
}

export function countInternal(entries: readonly ModuleEntry[]): number {
  return entries.reduce((total, entry) => total + entry.imports.length, 0);
}
