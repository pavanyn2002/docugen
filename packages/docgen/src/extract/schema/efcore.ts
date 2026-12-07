import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, loadGrammar, namedChildren, syntaxErrorGap, withTreeSync } from '../../parse/tree-sitter.js';
import {
  CSHARP_TREE_IGNORE_GLOBS,
  fileNamespace,
  readPendingConstants,
  resolveConstants,
  simpleTypeName,
  typeText,
  usingsOf,
} from '../csharp-tree.js';
import type { CSharpConstants, CsUsing } from '../csharp-tree.js';
import { EfModel } from './efcore-model.js';
import { PROJECT_FILE_GLOBS, nullableProjects } from './efcore-projects.js';
import type { NamespaceIndex } from './efcore-model.js';
import { scanConfigScopes, scanDbSets, scanEfClasses } from './efcore-scan.js';
import type { EfClass, EfConfigScope, EfDbSet } from './efcore-scan.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Entity Framework Core models, from the C# syntax tree (tree-sitter).
 *
 * An EF model is declared three regular ways — `DbSet<T>` properties,
 * data-annotation attributes, and fluent calls (`OnModelCreating`,
 * `IEntityTypeConfiguration<T>`) — and each is read from the tree, so every
 * entry is `ast` / high certainty.
 *
 * What it cannot be is complete on its own terms: EF finishes the model at
 * runtime with conventions (shadow foreign keys, join tables, discriminators,
 * naming plugins). Wherever a convention decides something this reader does not
 * model, the entry omits it and a gap names it.
 */
export const efCoreProvider: SchemaProvider = {
  id: 'efcore',
  name: 'EF Core entities',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg(['**/*.cs'], {
        cwd: context.root,
        ignore: [...context.exclude, ...CSHARP_TREE_IGNORE_GLOBS, '**/Migrations/**'],
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort(compareStrings);
    if (files.length === 0) return EMPTY_RESULT;

    const contents = new Map<string, string>();
    for (const relative of files) {
      try {
        contents.set(relative, await readRepoText(path.join(context.root, relative)));
      } catch {
        continue;
      }
    }
    if (![...contents.values()].some((text) => CONTEXT_HINT.test(text))) return EMPTY_RESULT;
    const projects = new Map<string, string>();
    const projectFiles = await fg([...PROJECT_FILE_GLOBS], {
      cwd: context.root,
      ignore: [...context.exclude, '**/bin/**', '**/obj/**', '**/node_modules/**'],
      onlyFiles: true,
    });
    for (const relative of projectFiles.map(toPosix).sort(compareStrings)) {
      try {
        projects.set(relative, await readRepoText(path.join(context.root, relative)));
      } catch {
        continue;
      }
    }
    await loadGrammar('c_sharp');
    return analyseEfCoreSources(contents, projects);
  },
};

const CONTEXT_HINT = /\bDbSet\s*<|\b(?:DbContext|IdentityDbContext|ApiAuthorizationDbContext)\b/;
const MODEL_HINT =
  /\bDbSet\s*<|\b(?:DbContext|IdentityDbContext|ApiAuthorizationDbContext)\b|\bIEntityTypeConfiguration\b|\.\s*Entity\s*</;
/** A cheap index of where a type might be declared; the tree confirms it. */
const DECLARED_TYPE = /\b(class|record|struct|enum)\s+([A-Za-z_]\w*)/g;

/** Everything this reader takes from one file, read from its tree once. */
interface FileFacts {
  readonly classes: readonly EfClass[];
  readonly dbSets: readonly EfDbSet[];
  readonly scopes: readonly EfConfigScope[];
  readonly identityContexts: readonly IdentityContext[];
  readonly enums: readonly string[];
  readonly namespace?: string;
  readonly usings: readonly CsUsing[];
  readonly constants: CSharpConstants;
  readonly snakeCase: boolean;
  readonly syntaxGap?: Gap;
}

function readFacts(file: string, text: string, isModelFile: boolean): FileFacts {
  return withTreeSync('c_sharp', text, (root) => {
    const namespace = fileNamespace(root);
    const syntaxGap = syntaxErrorGap('schema', file, root, 'Entities, DbSets and fluent configuration');
    return {
      classes: scanEfClasses(file, root),
      dbSets: isModelFile ? scanDbSets(file, root) : [],
      scopes: isModelFile ? scanConfigScopes(file, root) : [],
      identityContexts: isModelFile ? scanIdentityContexts(file, root) : [],
      enums: descendants(root, 'enum_declaration')
        .map((decl) => field(decl, 'name')?.text)
        .filter((name): name is string => name !== undefined),
      ...(namespace === undefined ? {} : { namespace }),
      usings: usingsOf(root),
      constants: resolveConstants(readPendingConstants(root)),
      snakeCase: text.includes('UseSnakeCaseNamingConvention') && callsMethod(root, 'UseSnakeCaseNamingConvention'),
      ...(syntaxGap === undefined ? {} : { syntaxGap }),
    };
  });
}

function callsMethod(root: SyntaxNode, name: string): boolean {
  return descendants(root, 'invocation_expression').some((call) => {
    const fn = field(call, 'function');
    const method = fn?.type === 'member_access_expression' ? field(fn, 'name') : fn;
    return method?.text === name;
  });
}

/**
 * Analyse C# sources already in memory: repo-relative path → contents.
 * `projectFiles` holds the `.csproj` and `Directory.Build.props` files, whose
 * `<Nullable>` setting decides what a `string` written without `?` means.
 * Synchronous: the `c_sharp` grammar must have been loaded with `loadGrammar`.
 */
export function analyseEfCoreSources(
  files: ReadonlyMap<string, string>,
  projectFiles: ReadonlyMap<string, string> = new Map(),
): SchemaProviderResult {
  const sorted = [...files].sort(([a], [b]) => compareStrings(a, b));
  if (!sorted.some(([, text]) => CONTEXT_HINT.test(text))) return EMPTY_RESULT;

  const factsCache = new Map<string, FileFacts>();
  // Files whose declarations the model is built from; a syntax error in one of
  // them may hide part of the model. (Files read only for enums or usings are not.)
  const relevant = new Set<string>();
  const factsOf = (file: string): FileFacts => {
    let facts = factsCache.get(file);
    if (facts === undefined) {
      const text = files.get(file) ?? '';
      facts = readFacts(file, text, MODEL_HINT.test(text));
      factsCache.set(file, facts);
    }
    return facts;
  };

  const dbSets: EfDbSet[] = [];
  const scopes: EfConfigScope[] = [];
  const identityContexts: IdentityContext[] = [];
  let snakeCaseNames = false;
  for (const [file, text] of sorted) {
    if (text.includes('UseSnakeCaseNamingConvention') && factsOf(file).snakeCase) snakeCaseNames = true;
    if (!MODEL_HINT.test(text)) continue;
    relevant.add(file);
    const facts = factsOf(file);
    dbSets.push(...facts.dbSets);
    scopes.push(...facts.scopes);
    identityContexts.push(...facts.identityContexts);
  }
  if (dbSets.length === 0 && scopes.length === 0 && identityContexts.length === 0) {
    return withSyntaxGaps(EMPTY_RESULT, factsCache, relevant);
  }

  // A cheap index of every declared type name, so only the files that hold an
  // entity (or a type one of its properties uses) are ever parsed.
  const declaredIn = new Map<string, string[]>();
  const enumCandidates = new Set<string>();
  for (const [file, text] of sorted) {
    DECLARED_TYPE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DECLARED_TYPE.exec(text)) !== null) {
      if (match[1] === 'enum') enumCandidates.add(file);
      else declaredIn.set(match[2] as string, [...new Set([...(declaredIn.get(match[2] as string) ?? []), file])]);
    }
  }
  const enums = new Set([...enumCandidates].sort(compareStrings).flatMap((file) => factsOf(file).enums));

  const classCache = new Map<string, readonly EfClass[]>();
  const classesNamed = (name: string): readonly EfClass[] => {
    let found = classCache.get(name);
    if (found === undefined) {
      found = mergePartialClasses(
        (declaredIn.get(name) ?? []).flatMap((file) => {
          relevant.add(file);
          return factsOf(file).classes.filter((candidate) => candidate.name === name);
        }),
      );
      classCache.set(name, found);
    }
    return found;
  };

  const identityGaps = identityContexts.map((context) => identityGap(context, classesNamed));
  if (dbSets.length === 0 && scopes.length === 0) return withSyntaxGaps({ entries: [], gaps: identityGaps }, factsCache, relevant);

  const model = new EfModel({
    dbSets,
    scopes,
    classesNamed,
    enums,
    snakeCaseNames,
    constantsOf: (file) => factsOf(file).constants,
    namespaces: indexNamespaces(sorted, factsOf),
    projectNullable: nullableProjects(projectFiles),
  });
  const built = model.build();
  return withSyntaxGaps({ entries: built.entries, gaps: [...built.gaps, ...identityGaps] }, factsCache, relevant);
}

/** Add one gap per file read that did not parse completely, and sort the gaps. */
function withSyntaxGaps(
  result: SchemaProviderResult,
  facts: ReadonlyMap<string, FileFacts>,
  relevant: ReadonlySet<string>,
): SchemaProviderResult {
  const syntaxGaps = [...relevant]
    .sort(compareStrings)
    .flatMap((file) => {
      const gap = facts.get(file)?.syntaxGap;
      return gap === undefined ? [] : [gap];
    });
  if (syntaxGaps.length === 0 && result.gaps.length === 0) return result;
  return {
    entries: result.entries,
    gaps: [...result.gaps, ...syntaxGaps].sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    ),
  };
}

/**
 * One class per partial type: the parts of `partial class Order` in one
 * namespace are a single class, with the properties and attributes of them all.
 * Left separate they looked like two competing classes and the entity was
 * reported as ambiguous.
 */
function mergePartialClasses(classes: readonly EfClass[]): readonly EfClass[] {
  const merged: EfClass[] = [];
  for (const cls of classes) {
    const index = cls.isPartial
      ? merged.findIndex((other) => other.isPartial && other.namespace === cls.namespace)
      : -1;
    if (index === -1) {
      merged.push(cls);
      continue;
    }
    const first = merged[index] as EfClass;
    const bases = new Map<string, string>();
    for (const part of [first, cls]) {
      part.bases.forEach((base, at) => {
        if (!bases.has(base)) bases.set(base, part.baseTexts[at] ?? base);
      });
    }
    merged[index] = {
      ...first,
      bases: [...bases.keys()],
      baseTexts: [...bases.values()],
      attributes: [...first.attributes, ...cls.attributes],
      properties: [...first.properties, ...cls.properties],
    };
  }
  return merged;
}

interface IdentityContext {
  readonly file: string;
  readonly line: number;
  readonly contextName: string;
  /** The application's user class, when the context names one. */
  readonly userType?: string;
}

const IDENTITY_TABLES: readonly string[] = Object.freeze([
  'AspNetUsers',
  'AspNetRoles',
  'AspNetUserRoles',
  'AspNetUserClaims',
  'AspNetUserLogins',
  'AspNetUserTokens',
  'AspNetRoleClaims',
]);

/** Contexts deriving from ASP.NET Core Identity's own context. */
function scanIdentityContexts(file: string, root: SyntaxNode): readonly IdentityContext[] {
  const found: IdentityContext[] = [];
  for (const decl of descendants(root, 'class_declaration')) {
    const list = namedChildren(decl).find((child) => child.type === 'base_list');
    const base = (list === undefined ? [] : namedChildren(list)).find((candidate) => {
      const name = simpleTypeName(typeText(candidate));
      return name === 'IdentityDbContext' || name === 'ApiAuthorizationDbContext';
    });
    if (base === undefined) continue;
    const generic = base.type === 'qualified_name' ? field(base, 'name') : base;
    const argumentList =
      generic?.type === 'generic_name' ? namedChildren(generic).find((child) => child.type === 'type_argument_list') : undefined;
    const first = argumentList === undefined ? undefined : namedChildren(argumentList)[0];
    const userType = first === undefined ? undefined : simpleTypeName(typeText(first));
    const nameNode = field(decl, 'name');
    found.push({
      file,
      line: (nameNode ?? decl).startPosition.row + 1,
      contextName: nameNode?.text ?? '',
      ...(userType === undefined || userType === '' ? {} : { userType }),
    });
  }
  return found;
}

/**
 * The Identity tables exist in the database but are declared inside the
 * framework. Their columns are not invented here; the gap names the tables and
 * the columns the application's own user class adds, which the code does show.
 */
function identityGap(context: IdentityContext, classesNamed: (name: string) => readonly EfClass[]): Gap {
  const userClasses = context.userType === undefined ? [] : classesNamed(context.userType);
  const added =
    userClasses.length === 1
      ? (userClasses[0] as EfClass).properties
          .filter((property) => !property.isStatic && property.hasSetter)
          .filter((property) => !property.attributes.some((attribute) => attribute.name === 'NotMapped'))
          .map((property) => property.name)
          .sort(compareStrings)
      : [];
  return {
    extractor: 'schema',
    kind: 'efcore-identity-tables-not-listed',
    message:
      `'${context.contextName}' derives from ASP.NET Core Identity's context, which adds the tables ` +
      `${IDENTITY_TABLES.join(', ')}. They are declared by the framework, so their columns are not listed.` +
      (added.length === 0
        ? ''
        : ` '${context.userType}' adds ${added.length} column(s) to AspNetUsers: ${added.join(', ')}.`),
    source: { file: context.file, line: context.line },
  };
}

function indexNamespaces(
  sorted: readonly (readonly [string, string])[],
  factsOf: (file: string) => FileFacts,
): NamespaceIndex {
  const directoryOf = (file: string): string => file.split('/').slice(0, -1).join('/');
  // A `global using` applies to its whole project. The project is not known
  // here, so it is taken to cover the directory it sits in and everything below.
  const globals: { directory: string; namespace: string }[] = [];
  for (const [file, text] of sorted) {
    if (!text.includes('global using')) continue;
    for (const item of factsOf(file).usings) {
      if (item.isGlobal) globals.push({ directory: directoryOf(file), namespace: item.namespace });
    }
  }

  const of = (file: string): string | undefined => (file === '' ? undefined : factsOf(file).namespace);
  return {
    of,
    visibleFrom(file) {
      const visible = new Set<string>();
      const own = of(file);
      if (own !== undefined) {
        const parts = own.split('.');
        for (let length = parts.length; length > 0; length -= 1) visible.add(parts.slice(0, length).join('.'));
      }
      for (const item of file === '' ? [] : factsOf(file).usings) visible.add(item.namespace);
      const directory = directoryOf(file);
      for (const item of globals) {
        if (item.directory === '' || directory === item.directory || directory.startsWith(`${item.directory}/`)) {
          visible.add(item.namespace);
        }
      }
      return visible;
    },
  };
}

