import type { Gap, Skip } from '../../types/core.js';
import type { DepsResult, ModuleCoverage, ModuleEntry } from '../../types/entries.js';
import type { Extractor, ExtractorContext } from '../types.js';
import { inapplicable, skip } from '../types.js';
import { compareStrings } from '../../util/sort.js';
import { languageContext } from './shared.js';
import type { LanguageContext, LanguageModules } from './shared.js';
import { readJavaScriptModules } from './javascript.js';
import { readPythonModules } from './python.js';
import { readJvmModules } from './jvm.js';
import { readGoModules } from './go.js';
import { readDotnetModules } from './dotnet.js';

export { packageNameOf } from './javascript.js';

/**
 * The internal module dependency graph.
 *
 * Only imports that resolve to a file in the repo become edges; bare package
 * specifiers are recorded separately as externals, since a graph mixing the two
 * is unreadable and answers neither question well.
 *
 * Every edge is an import or a project reference written in the source. None
 * says that one service calls another at run time.
 */

/** Languages with imports that no reader handles, so a repository written in one is told so. */
const UNSUPPORTED: readonly { readonly language: string; readonly extensions: readonly string[] }[] = [
  { language: 'Ruby', extensions: ['rb'] },
  { language: 'PHP', extensions: ['php'] },
  { language: 'Rust', extensions: ['rs'] },
  { language: 'Scala', extensions: ['scala'] },
  { language: 'Swift', extensions: ['swift'] },
  { language: 'Dart', extensions: ['dart'] },
  { language: 'Elixir', extensions: ['ex', 'exs'] },
  { language: 'C / C++', extensions: ['c', 'cc', 'cpp', 'cxx', 'h', 'hpp'] },
  { language: 'Vue / Svelte / Astro components', extensions: ['vue', 'svelte', 'astro'] },
];

export const depsExtractor: Extractor<ModuleEntry> = {
  id: 'deps',
  title: 'Module dependency graph',

  async run(context: ExtractorContext): Promise<DepsResult> {
    const startedAt = Date.now();
    const languages = languageContext(context.root, context.config.effectiveExclude);

    const read: LanguageModules[] = [];
    for (const reader of [
      (ctx: LanguageContext) => readJavaScriptModules(context.root, ctx),
      readPythonModules,
      readJvmModules,
      readGoModules,
      readDotnetModules,
    ]) {
      const found = await reader(languages);
      if (found !== undefined) read.push(found);
    }

    const unsupported = await unsupportedLanguages(languages);
    const coverage = [...read.flatMap((language) => language.coverage), ...unsupported]
      .sort((a, b) => b.files - a.files || compareStrings(a.language, b.language));
    const skips: Skip[] = unsupported.map((item) =>
      skip('deps', 'language-not-read', `Imports in ${item.language} are not read (${item.files} file(s)).`));

    if (read.length === 0) {
      return {
        ...inapplicable<ModuleEntry>(
          'deps',
          [skip('deps', 'no-source-files', 'No JavaScript, TypeScript, Python, Java, Kotlin, Go or C# source files were found.'), ...skips],
          Date.now() - startedAt,
        ),
        cycles: [],
        ...(coverage.length === 0 ? {} : { coverage }),
      };
    }

    const entries = read.flatMap((language) => language.entries);
    const gaps: Gap[] = read.flatMap((language) => language.gaps);
    const cycles = findCycles(entries);
    const languageOf = new Map(entries.map((entry) => [entry.module, entry.language]));
    // Reported only where every import runs at load time. A Python cycle is often
    // one `if TYPE_CHECKING` or function-level import, a Java or C# cycle is legal,
    // and Go refuses to compile one; those are listed with the module graph.
    const scriptCycles = cycles.filter((cycle) => languageOf.get(cycle[0] ?? '') === undefined);
    if (scriptCycles.length > 0) {
      gaps.push({
        extractor: 'deps',
        kind: 'import-cycle',
        message:
          `${scriptCycles.length} import cycle(s) found. The shortest is: ` +
          `${(scriptCycles[0] ?? []).join(' → ')}. Cycles make module initialisation order significant ` +
          'and are a common source of undefined-at-import bugs.',
      });
    }

    return {
      extractor: 'deps',
      applicable: true,
      detected: read.map((language) => language.provider),
      entries: entries.sort((a, b) => compareStrings(a.module, b.module)),
      gaps: gaps.sort(
        (a, b) => compareStrings(a.kind, b.kind) || compareStrings(a.source?.file ?? '', b.source?.file ?? '') || compareStrings(a.message, b.message),
      ),
      skips,
      cycles,
      coverage,
      durationMs: Date.now() - startedAt,
    };
  },
};

async function unsupportedLanguages(context: LanguageContext): Promise<readonly ModuleCoverage[]> {
  const files = await context.glob([`**/*.{${UNSUPPORTED.flatMap((item) => item.extensions).join(',')}}`]);
  return UNSUPPORTED.flatMap((item): readonly ModuleCoverage[] => {
    const count = files.filter((file) => item.extensions.includes(file.slice(file.lastIndexOf('.') + 1))).length;
    return count === 0 ? [] : [{ language: item.language, status: 'unsupported', files: count, modules: 0, internal: 0, external: 0, unresolved: 0 }];
  });
}

/**
 * Find import cycles with an iterative depth-first search.
 *
 * Iterative rather than recursive because a deep module graph would overflow
 * the stack on a large repo. Each cycle is reported once, keyed by its member
 * set, and returned in a canonical rotation so output stays deterministic.
 */
export function findCycles(entries: readonly ModuleEntry[]): readonly (readonly string[])[] {
  const graph = new Map<string, readonly string[]>();
  for (const entry of entries) graph.set(entry.module, entry.imports);

  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const colour = new Map<string, number>();
  const found = new Map<string, readonly string[]>();

  for (const start of [...graph.keys()].sort()) {
    if ((colour.get(start) ?? WHITE) !== WHITE) continue;

    const stack: { node: string; index: number }[] = [{ node: start, index: 0 }];
    const pathStack: string[] = [start];
    colour.set(start, GREY);

    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as { node: string; index: number };
      const neighbours = graph.get(frame.node) ?? [];

      if (frame.index >= neighbours.length) {
        colour.set(frame.node, BLACK);
        stack.pop();
        pathStack.pop();
        continue;
      }

      const next = neighbours[frame.index] as string;
      frame.index += 1;
      if (!graph.has(next)) continue;

      const state = colour.get(next) ?? WHITE;
      if (state === GREY) {
        const at = pathStack.lastIndexOf(next);
        if (at === -1) continue;
        const cycle = pathStack.slice(at);
        const key = [...cycle].sort().join('|');
        if (!found.has(key)) found.set(key, canonicalRotation(cycle));
        continue;
      }
      if (state === BLACK) continue;

      colour.set(next, GREY);
      pathStack.push(next);
      stack.push({ node: next, index: 0 });
    }
  }

  return [...found.values()].sort(
    (a, b) => a.length - b.length || compareStrings(a.join('|'), b.join('|')),
  );
}

/** Rotate a cycle to start at its lexically smallest member, so it is stable. */
function canonicalRotation(cycle: readonly string[]): readonly string[] {
  let smallest = 0;
  for (let index = 1; index < cycle.length; index += 1) {
    if ((cycle[index] as string) < (cycle[smallest] as string)) smallest = index;
  }
  return [...cycle.slice(smallest), ...cycle.slice(0, smallest)];
}
