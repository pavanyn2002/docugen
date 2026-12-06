import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { evaluateCSharpString, mergeCSharpConstants, readCSharpConstants } from '../csharp-constants.js';
import { CSHARP_IGNORE_GLOBS, attributeArguments, readCSharpSource, simpleTypeName, snakeCase } from '../csharp-source.js';
import type { CSharpSource } from '../csharp-source.js';
import { readFluentConfig } from './efcore-fluent.js';
import type { FluentConfig } from './efcore-fluent.js';
import { scanConfigScopes, scanDbSets, scanEfClasses } from './efcore-scan.js';
import type { EfClass, EfConfigScope, EfDbSet, EfProperty } from './efcore-scan.js';
import { EMPTY_RESULT } from './types.js';
import type { SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Entity Framework Core models.
 *
 * Read without a C# parser (see csharp-source.ts), so every entry is `regex` /
 * low certainty and the result says so. What makes it workable is that an EF
 * model is declared three regular ways — `DbSet<T>` properties, data-annotation
 * attributes, and fluent calls — and each is a one-line shape.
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
        ignore: [...context.exclude, ...CSHARP_IGNORE_GLOBS, '**/Migrations/**'],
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
    return analyseEfCoreSources(contents);
  },
};

type Cardinality = NonNullable<SchemaRelation['cardinality']>;

const CONTEXT_HINT = /\bDbSet\s*<|\b(?:DbContext|IdentityDbContext|ApiAuthorizationDbContext)\b/;
const MODEL_HINT =
  /\bDbSet\s*<|\b(?:DbContext|IdentityDbContext|ApiAuthorizationDbContext)\b|\bIEntityTypeConfiguration\b|\.\s*Entity\s*</;
const DECLARED_TYPE = /\b(class|record|struct|enum)\s+([A-Za-z_]\w*)/g;
const COLLECTION =
  /^(?:[\w.]*\.)?(?:ICollection|IList|List|IEnumerable|HashSet|ISet|IReadOnlyCollection|IReadOnlyList|Collection|ObservableCollection)<(.+)>$/;
/** Types that are never null in the database unless written with `?`. */
const VALUE_TYPES: ReadonlySet<string> = new Set([
  'int', 'long', 'short', 'byte', 'sbyte', 'uint', 'ulong', 'ushort', 'bool', 'char', 'decimal', 'double', 'float',
  'Guid', 'DateTime', 'DateTimeOffset', 'DateOnly', 'TimeOnly', 'TimeSpan', 'Int32', 'Int64', 'Boolean', 'Decimal',
]);

/** Analyse C# sources already in memory: repo-relative path → contents. */
export function analyseEfCoreSources(files: ReadonlyMap<string, string>): SchemaProviderResult {
  const sorted = [...files].sort(([a], [b]) => compareStrings(a, b));
  if (!sorted.some(([, text]) => CONTEXT_HINT.test(text))) return EMPTY_RESULT;

  const lexed = new Map<string, CSharpSource>();
  const sourceOf = (file: string): CSharpSource => {
    let source = lexed.get(file);
    if (source === undefined) {
      source = readCSharpSource(file, files.get(file) ?? '');
      lexed.set(file, source);
    }
    return source;
  };

  const dbSets: EfDbSet[] = [];
  const scopes: EfConfigScope[] = [];
  const identityContexts: IdentityContext[] = [];
  let snakeCaseNames = false;
  for (const [file, text] of sorted) {
    if (/UseSnakeCaseNamingConvention/.test(text) && /\bUseSnakeCaseNamingConvention\s*\(/.test(sourceOf(file).masked)) {
      snakeCaseNames = true;
    }
    if (!MODEL_HINT.test(text)) continue;
    dbSets.push(...scanDbSets(sourceOf(file)));
    scopes.push(...scanConfigScopes(sourceOf(file)));
    identityContexts.push(...scanIdentityContexts(sourceOf(file)));
  }
  if (dbSets.length === 0 && scopes.length === 0 && identityContexts.length === 0) return EMPTY_RESULT;

  // A cheap index of every declared type name, so only the files that hold an
  // entity (or a type one of its properties uses) are ever lexed.
  const declaredIn = new Map<string, string[]>();
  const enums = new Set<string>();
  for (const [file, text] of sorted) {
    DECLARED_TYPE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DECLARED_TYPE.exec(text)) !== null) {
      if (match[1] === 'enum') enums.add(match[2] as string);
      else declaredIn.set(match[2] as string, [...new Set([...(declaredIn.get(match[2] as string) ?? []), file])]);
    }
  }

  const classCache = new Map<string, readonly EfClass[]>();
  const classesNamed = (name: string): readonly EfClass[] => {
    let found = classCache.get(name);
    if (found === undefined) {
      found = mergePartialClasses(
        (declaredIn.get(name) ?? []).flatMap((file) =>
          scanEfClasses(sourceOf(file)).filter((candidate) => candidate.name === name),
        ),
      );
      classCache.set(name, found);
    }
    return found;
  };

  const identityGaps = identityContexts.map((context) => identityGap(context, classesNamed));
  if (dbSets.length === 0 && scopes.length === 0) return { entries: [], gaps: identityGaps };

  const model = new EfModel(
    dbSets,
    scopes,
    classesNamed,
    enums,
    snakeCaseNames,
    (file) => readCSharpConstants(sourceOf(file)),
    indexNamespaces(files),
  );
  const built = model.build();
  if (identityGaps.length === 0) return built;
  return {
    entries: built.entries,
    gaps: [...built.gaps, ...identityGaps].sort(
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

/** A class's identity: where it is declared. Names repeat across namespaces. */
function classKey(cls: EfClass): string {
  return `${cls.file}:${cls.line}`;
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
function scanIdentityContexts(source: CSharpSource): readonly IdentityContext[] {
  const found: IdentityContext[] = [];
  for (const decl of source.types) {
    if (decl.keyword !== 'class') continue;
    const index = decl.bases.findIndex((base) => base === 'IdentityDbContext' || base === 'ApiAuthorizationDbContext');
    if (index === -1) continue;
    const generic = /<([\s\S]+)>\s*$/.exec(decl.baseTexts[index] ?? '')?.[1];
    const userType = generic === undefined ? undefined : simpleName(generic.split(',')[0] ?? '');
    found.push({
      file: source.file,
      line: decl.line,
      contextName: decl.name,
      ...(userType === undefined || userType === '' ? {} : { userType }),
    });
  }
  return found;
}

function simpleName(text: string): string {
  return (text.trim().split('.').pop() ?? '').replace(/[<?].*$/, '');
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

interface NamespaceIndex {
  /** The namespace a file declares, when it declares exactly one that can be read. */
  of(file: string): string | undefined;
  /** Namespaces whose types can be named unqualified from this file. */
  visibleFrom(file: string): ReadonlySet<string>;
}

const NAMESPACE = /^[ \t]*namespace\s+([\w.]+)/m;
const USING = /^[ \t]*(global\s+)?using\s+(?!static\b)([\w.]+)\s*;/gm;

function indexNamespaces(files: ReadonlyMap<string, string>): NamespaceIndex {
  const directoryOf = (file: string): string => file.split('/').slice(0, -1).join('/');
  // A `global using` applies to its whole project. The project is not known
  // here, so it is taken to cover the directory it sits in and everything below.
  const globals: { directory: string; namespace: string }[] = [];
  for (const [file, text] of files) {
    if (!text.includes('global using')) continue;
    for (const match of text.matchAll(USING)) {
      if (match[1] !== undefined) globals.push({ directory: directoryOf(file), namespace: match[2] as string });
    }
  }

  const of = (file: string): string | undefined => NAMESPACE.exec(files.get(file) ?? '')?.[1];
  return {
    of,
    visibleFrom(file) {
      const visible = new Set<string>();
      const own = of(file);
      if (own !== undefined) {
        const parts = own.split('.');
        for (let length = parts.length; length > 0; length -= 1) visible.add(parts.slice(0, length).join('.'));
      }
      for (const match of (files.get(file) ?? '').matchAll(USING)) visible.add(match[2] as string);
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

interface Entity {
  readonly name: string;
  readonly cls: EfClass;
  readonly dbSet?: EfDbSet;
  readonly config: FluentConfig;
  /** Properties after inheriting from non-entity base classes. */
  readonly properties: readonly EfProperty[];
  readonly entityBase?: string;
  readonly unresolvedBase?: string;
}

class EfModel {
  private readonly gaps: Gap[] = [];
  private readonly entities = new Map<string, Entity>();
  private readonly entityNames: ReadonlySet<string>;

  constructor(
    private readonly dbSets: readonly EfDbSet[],
    private readonly scopes: readonly EfConfigScope[],
    private readonly classesNamed: (name: string) => readonly EfClass[],
    private readonly enums: ReadonlySet<string>,
    private readonly snakeCaseNames: boolean,
    private readonly constantsOf: (file: string) => ReturnType<typeof readCSharpConstants>,
    private readonly namespaces: NamespaceIndex,
  ) {
    this.entityNames = new Set([...dbSets.map((set) => set.entity), ...scopes.map((scope) => scope.entity)]);
  }

  build(): SchemaProviderResult {
    for (const name of [...this.entityNames].sort(compareStrings)) this.resolveEntity(name);

    const entries: SchemaEntry[] = [];
    const derived: string[] = [];
    for (const entity of [...this.entities.values()]) {
      const entry = this.describe(entity, derived);
      if (entry !== undefined) entries.push(entry);
    }

    if (derived.length > 0) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-table-name-derived',
        message:
          `${derived.length} EF Core entit${derived.length === 1 ? 'y declares' : 'ies declare'} no table name, so it ` +
          `was taken from EF's convention (the DbSet property name, or the class name without one): ` +
          `${[...derived].sort(compareStrings).join(', ')}. A naming convention configured at runtime can change it.`,
      });
    }
    if (this.snakeCaseNames && entries.length > 0) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-naming-convention-applied',
        message:
          'UseSnakeCaseNamingConvention() is configured, so table and column names that are not declared ' +
          "explicitly were converted to snake_case. The plugin's exact rules for acronyms and digits are approximated.",
      });
    }
    if (entries.length > 0) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'csharp-parsed-heuristically',
        message:
          `${entries.length} EF Core entit${entries.length === 1 ? 'y was' : 'ies were'} read with pattern matching ` +
          'rather than a C# parser. Shadow properties, value conversions and provider-specific column types are not ' +
          'modelled; verify types and constraints before relying on them.',
      });
    }

    const sortedEntries = entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.id, b.id));
    const sortedGaps = this.gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    );
    return sortedEntries.length === 0 && sortedGaps.length === 0 ? EMPTY_RESULT : { entries: sortedEntries, gaps: sortedGaps };
  }

  private resolveEntity(name: string): void {
    const dbSet = this.dbSets.find((set) => set.entity === name);
    const scopes = this.scopes.filter((scope) => scope.entity === name);
    const anchor = dbSet?.file ?? scopes[0]?.file ?? '';
    const cls = this.pickClass(name, anchor);
    if (cls === undefined) {
      const candidates = this.classesNamed(name).length;
      this.gaps.push({
        extractor: 'schema',
        kind: candidates === 0 ? 'efcore-entity-class-not-found' : 'efcore-entity-class-ambiguous',
        message:
          candidates === 0
            ? `'${name}' is mapped as an entity, but no class of that name is defined in this repository, so its table is not documented.`
            : `'${name}' is mapped as an entity and ${candidates} classes of that name exist; which one is the entity is not established, so its table is not documented.`,
        ...(dbSet === undefined ? {} : { source: { file: dbSet.file, line: dbSet.line } }),
      });
      return;
    }

    const inherited = this.inheritedProperties(cls, new Set([classKey(cls)]));
    const own = new Map(inherited.properties.map((property) => [property.name, property]));
    for (const property of cls.properties) own.set(property.name, property);

    this.entities.set(name, {
      name,
      cls,
      ...(dbSet === undefined ? {} : { dbSet }),
      config: readFluentConfig(scopes),
      properties: [...own.values()],
      ...(inherited.entityBase === undefined ? {} : { entityBase: inherited.entityBase }),
      ...(inherited.unresolvedBase === undefined ? {} : { unresolvedBase: inherited.unresolvedBase }),
    });
  }

  /** The one class of this name, or the one closest to where it is mapped. */
  private pickClass(name: string, anchorFile: string): EfClass | undefined {
    return this.closestClass(this.classesNamed(name), anchorFile);
  }

  /** The class EF maps for this entity name, chosen as resolveEntity chooses it. */
  private entityClass(name: string): EfClass | undefined {
    const anchor =
      this.dbSets.find((set) => set.entity === name)?.file ?? this.scopes.find((scope) => scope.entity === name)?.file ?? '';
    return this.pickClass(name, anchor);
  }

  private closestClass(candidates: readonly EfClass[], anchorFile: string): EfClass | undefined {
    if (candidates.length < 2) return candidates[0];

    // The compiler picks by namespace: the candidate whose namespace the
    // mapping file can see (its own, its `using`s, the project's global usings).
    const visible = this.namespaces.visibleFrom(anchorFile);
    const inScope = candidates.filter((candidate) => {
      const declared = this.namespaces.of(candidate.file);
      return declared !== undefined && visible.has(declared);
    });
    if (inScope.length === 1) return inScope[0];

    const anchor = anchorFile.split('/').slice(0, -1);
    const shared = (file: string): number => {
      const parts = file.split('/').slice(0, -1);
      let count = 0;
      while (count < anchor.length && count < parts.length && anchor[count] === parts[count]) count += 1;
      return count;
    };
    const best = Math.max(...candidates.map((candidate) => shared(candidate.file)));
    const closest = candidates.filter((candidate) => shared(candidate.file) === best);
    return closest.length === 1 ? closest[0] : undefined;
  }

  /**
   * The class `cls` derives from. A base may share the class's simple name:
   * bitwarden's EF models are `class Cipher : Core.Vault.Entities.Cipher`, the
   * persistence class inheriting the domain entity. The class is never its own
   * base, and a written qualifier must match the end of the base's namespace
   * (`Core.Vault.Entities` matches `Bit.Core.Vault.Entities`).
   */
  private resolveBase(cls: EfClass, baseName: string, baseText: string): EfClass | undefined {
    const self = classKey(cls);
    let candidates = this.classesNamed(baseName).filter((candidate) => classKey(candidate) !== self);
    const qualifier = baseText
      .replace(/<[\s\S]*$/, '')
      .replace(/^global::/, '')
      .split('.')
      .slice(0, -1)
      .join('.')
      .replace(/\s+/g, '');
    if (qualifier.length > 0) {
      const qualified = candidates.filter((candidate) => {
        const namespace = candidate.namespace ?? this.namespaces.of(candidate.file) ?? '';
        return namespace === qualifier || namespace.endsWith(`.${qualifier}`);
      });
      if (qualified.length > 0) candidates = qualified;
    }
    // `Foo` and `Foo<T>` are distinct classes. bitwarden declares both
    // `OrganizationConnection` and `OrganizationConnection<T>` in one namespace.
    const generic = baseText.includes('<');
    const arity = candidates.filter((candidate) => candidate.isGeneric === generic);
    if (arity.length > 0) candidates = arity;
    return this.closestClass(candidates, cls.file);
  }

  private inheritedProperties(
    cls: EfClass,
    visiting: ReadonlySet<string>,
  ): { properties: readonly EfProperty[]; entityBase?: string; unresolvedBase?: string } {
    const baseName = cls.bases[0];
    // A leading `I` + capital is an interface by convention; it contributes no columns.
    if (baseName === undefined || /^I[A-Z]/.test(baseName)) return { properties: [] };
    const base = this.resolveBase(cls, baseName, cls.baseTexts[0] ?? baseName);
    // Cycles are tracked by class identity, not name: a base that merely
    // shares the derived class's name is a different class, not a cycle.
    if (base !== undefined && visiting.has(classKey(base))) return { properties: [] };
    if (this.entityNames.has(baseName)) {
      // Only the class EF actually maps under that name makes this a derived
      // entity (table-per-hierarchy). A same-named class elsewhere, such as the
      // domain entity a bitwarden EF model inherits, is an ordinary base.
      const mapped = this.entityClass(baseName);
      if (base === undefined || mapped === undefined || classKey(mapped) === classKey(base)) {
        return { properties: [], entityBase: baseName };
      }
    }
    if (base === undefined) return { properties: [], unresolvedBase: baseName };
    const above = this.inheritedProperties(base, new Set([...visiting, classKey(base)]));
    const merged = new Map(above.properties.map((property) => [property.name, property]));
    for (const property of base.properties) merged.set(property.name, property);
    return {
      properties: [...merged.values()],
      ...(above.entityBase === undefined ? {} : { entityBase: above.entityBase }),
      ...(above.unresolvedBase === undefined ? {} : { unresolvedBase: above.unresolvedBase }),
    };
  }

  private describe(entity: Entity, derived: string[]): SchemaEntry | undefined {
    const { cls, config } = entity;
    const where = { file: cls.file, line: cls.line };
    const attribute = (name: string) => cls.attributes.find((candidate) => candidate.name === name);

    if (attribute('Owned') !== undefined) return undefined;

    const tableName = this.tableName(entity, derived);
    if (entity.entityBase !== undefined) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-inheritance-not-expanded',
        message:
          `'${cls.name}' derives from the entity '${entity.entityBase}'. By default EF stores both in the base ` +
          "entity's table with a discriminator column; the columns this class adds are not listed there, and no " +
          'separate table is documented for it.',
        source: where,
      });
      return undefined;
    }
    if (entity.unresolvedBase !== undefined) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-base-class-unresolved',
        message:
          `'${cls.name}' derives from '${entity.unresolvedBase}', which is not defined in this repository. ` +
          'Columns inherited from it are not listed.',
        source: where,
      });
    }

    const keyNames = this.keyNames(entity);
    const fields: SchemaField[] = [];
    const relations: SchemaRelation[] = [];
    const columnOf = new Map<string, string>();

    for (const property of entity.properties) {
      if (property.isStatic || !property.hasSetter || config.ignored.has(property.name)) continue;
      if (property.attributes.some((candidate) => candidate.name === 'NotMapped')) continue;

      const navigation = this.navigationTarget(property.type);
      if (navigation !== undefined) {
        relations.push({
          field: property.name,
          targetModel: navigation.target,
          cardinality: this.cardinality(entity, property, navigation),
        });
        continue;
      }

      const bare = simpleTypeName(elementType(property.type) ?? property.type);
      const ownedType = this.classesNamed(bare).length > 0 && !this.enums.has(bare);
      if (config.owned.has(property.name) || ownedType) {
        this.gaps.push({
          extractor: 'schema',
          kind: 'efcore-owned-type-not-expanded',
          message:
            `'${cls.name}.${property.name}' is of type '${property.type}', a class that is not mapped as an entity ` +
            '(an owned or complex type, or an entity EF discovers by convention). The columns it contributes are not listed.',
          source: { file: cls.file, line: property.line },
        });
        continue;
      }

      const column = this.columnName(entity, property);
      columnOf.set(property.name, column);
      const isPrimaryKey = keyNames.has(property.name);
      const nullable = this.nullable(property, config, isPrimaryKey);
      fields.push({
        name: column,
        type: property.type,
        ...(nullable === undefined ? {} : { nullable }),
        ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
      });
    }
    // Columns the fluent API maps by name alone: shadow properties and the
    // private fields of a domain-driven model. They are real columns with no
    // public property to read a type from.
    const known = new Set(entity.properties.map((property) => property.name));
    for (const declared of config.declaredByName) {
      if (known.has(declared.name) || config.ignored.has(declared.name)) continue;
      const column = config.columnNames.get(declared.name) ?? (this.snakeCaseNames ? snakeCase(declared.name) : declared.name);
      const requiredness = config.required.get(declared.name);
      const isPrimaryKey = keyNames.has(declared.name);
      columnOf.set(declared.name, column);
      fields.push({
        name: column,
        type: declared.type ?? 'unknown',
        ...(isPrimaryKey ? { nullable: false } : requiredness === undefined ? {} : { nullable: !requiredness }),
        ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
      });
    }

    if (fields.length === 0 && relations.length === 0) {
      // Nothing is documented for it, so it must not be listed as a derived name either.
      const listed = derived.lastIndexOf(tableName);
      if (listed !== -1) derived.splice(listed, 1);
      // A table EF maps is still a table. Dropping it without a word hid 12 of
      // bitwarden's tables when their inherited columns were not found.
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-entity-no-columns',
        message:
          `'${cls.name}' is mapped as an entity (table '${tableName}'), but no columns could be read from it or its ` +
          'base classes, so its table is not documented.',
        source: entity.dbSet === undefined ? where : { file: entity.dbSet.file, line: entity.dbSet.line },
      });
      return undefined;
    }

    return {
      id: `schema:table:${tableName}`,
      source: where,
      extractionMethod: 'regex',
      certainty: 'low',
      name: tableName,
      kind: config.isView ? 'view' : 'table',
      ...(tableName === cls.name ? {} : { modelName: cls.name }),
      fields: fields.sort((a, b) => compareStrings(a.name, b.name)),
      indexes: this.indexes(entity, columnOf),
      relations: relations.sort((a, b) => compareStrings(a.field, b.field)),
    };
  }

  private tableName(entity: Entity, derived: string[]): string {
    const { cls, config } = entity;
    const fallback = entity.dbSet?.property ?? cls.name;
    const conventional = this.snakeCaseNames ? snakeCase(fallback) : fallback;
    if (config.tableName !== undefined) return config.tableName;

    const constants = mergeCSharpConstants([this.constantsOf(cls.file)]);
    const unresolved = [...config.unresolvedNames];
    for (const pending of config.unresolvedNames) {
      const value = evaluateCSharpString(pending.expression, mergeCSharpConstants([constants, this.constantsOf(pending.file)]));
      if (value !== undefined) return value;
    }

    const tableAttribute = cls.attributes.find((candidate) => candidate.name === 'Table');
    const expression = attributeArguments(tableAttribute?.args).positional[0];
    if (expression !== undefined) {
      const value = evaluateCSharpString(expression, constants, cls.name);
      if (value !== undefined) return value;
      unresolved.push({ expression, file: cls.file, line: tableAttribute?.line ?? cls.line });
    }

    if (unresolved.length === 0) {
      if (entity.entityBase === undefined) derived.push(conventional);
      return conventional;
    }
    for (const pending of unresolved) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-name-unresolved',
        message:
          `The table name of '${cls.name}' is given as ${pending.expression}, which could not be resolved to a ` +
          `literal. It is listed as '${conventional}', the name EF would use by convention, which is not verified.`,
        source: { file: pending.file, line: pending.line },
      });
    }
    return conventional;
  }

  private keyNames(entity: Entity): ReadonlySet<string> {
    const { cls, config } = entity;
    if (config.hasNoKey || cls.attributes.some((candidate) => candidate.name === 'Keyless')) return new Set();
    if (config.key !== undefined) return new Set(config.key);

    const composite = cls.attributes.find((candidate) => candidate.name === 'PrimaryKey');
    if (composite !== undefined) {
      return new Set([...(composite.args ?? '').matchAll(/nameof\s*\(\s*(?:\w+\s*\.\s*)*(\w+)\s*\)|"(\w+)"/g)].map((m) => (m[1] ?? m[2]) as string));
    }
    const annotated = entity.properties.filter((property) => property.attributes.some((candidate) => candidate.name === 'Key'));
    if (annotated.length > 0) return new Set(annotated.map((property) => property.name));

    // Convention: `Id`, or `<TypeName>Id`, matched without regard to case.
    const wanted = new Set(['id', `${cls.name.toLowerCase()}id`]);
    const conventional = entity.properties.find((property) => wanted.has(property.name.toLowerCase()));
    return new Set(conventional === undefined ? [] : [conventional.name]);
  }

  private columnName(entity: Entity, property: EfProperty): string {
    const fluent = entity.config.columnNames.get(property.name);
    if (fluent !== undefined) return fluent;
    const column = property.attributes.find((candidate) => candidate.name === 'Column');
    const expression = attributeArguments(column?.args).positional[0];
    const literal = expression === undefined ? undefined : /^"([^"]+)"$/.exec(expression)?.[1];
    if (literal !== undefined) return literal;
    return this.snakeCaseNames ? snakeCase(property.name) : property.name;
  }

  /** Stated only when the source proves it; a bare `string` depends on project settings. */
  private nullable(property: EfProperty, config: FluentConfig, isPrimaryKey: boolean): boolean | undefined {
    const fluent = config.required.get(property.name);
    if (fluent !== undefined) return !fluent;
    if (isPrimaryKey || property.attributes.some((candidate) => candidate.name === 'Required')) return false;
    if (property.type.endsWith('?')) return true;
    const bare = simpleTypeName(property.type);
    return VALUE_TYPES.has(bare) || this.enums.has(bare) ? false : undefined;
  }

  private navigationTarget(type: string): { target: string; collection: boolean } | undefined {
    const element = elementType(type);
    const target = simpleTypeName(element ?? type);
    if (!this.entityNames.has(target)) return undefined;
    return { target, collection: element !== undefined };
  }

  private cardinality(
    entity: Entity,
    property: EfProperty,
    navigation: { target: string; collection: boolean },
  ): Cardinality {
    const configured = entity.config.relations.find((relation) => relation.property === property.name);
    if (configured !== undefined) return configured.cardinality;

    // The same relationship is often configured from the other entity's side.
    const other = this.entities.get(navigation.target);
    const fromOther = other?.config.relations.find(
      (relation) =>
        relation.inverseProperty === property.name &&
        relation.property !== undefined &&
        this.navigationTarget(other.properties.find((candidate) => candidate.name === relation.property)?.type ?? '')?.target ===
          entity.name,
    );
    if (fromOther !== undefined) return fromOther.inverseCardinality;

    // Convention: the shape of the navigation at each end decides.
    const back = (other?.properties ?? [])
      .map((candidate) => this.navigationTarget(candidate.type))
      .filter((candidate): candidate is { target: string; collection: boolean } => candidate?.target === entity.name);
    if (navigation.collection) return back.some((candidate) => candidate.collection) ? 'many-to-many' : 'one-to-many';
    if (back.some((candidate) => candidate.collection)) return 'many-to-one';
    return back.length > 0 ? 'one-to-one' : 'many-to-one';
  }

  private indexes(entity: Entity, columnOf: ReadonlyMap<string, string>): readonly SchemaIndex[] {
    const declared: { properties: readonly string[]; unique: boolean }[] = [...entity.config.indexes];
    for (const attribute of entity.cls.attributes.filter((candidate) => candidate.name === 'Index')) {
      const parsed = attributeArguments(attribute.args);
      const properties = parsed.positional
        .map((item) => /^nameof\s*\(\s*(?:\w+\s*\.\s*)*(\w+)\s*\)$/.exec(item)?.[1] ?? /^"(\w+)"$/.exec(item)?.[1])
        .filter((name): name is string => name !== undefined);
      if (properties.length > 0) declared.push({ properties, unique: parsed.named.get('IsUnique') === 'true' });
    }
    return declared
      .map((index) => ({
        fields: index.properties.map((name) => columnOf.get(name) ?? name),
        ...(index.unique ? { unique: true } : {}),
      }))
      .sort((a, b) => compareStrings(a.fields.join(','), b.fields.join(',')));
  }
}

/** `ICollection<Order>` → `Order`, `Order[]` → `Order`; undefined for anything that is not a collection. */
function elementType(type: string): string | undefined {
  const bare = type.replace(/\?$/, '');
  const generic = COLLECTION.exec(bare)?.[1];
  if (generic !== undefined) return generic.replace(/\?$/, '');
  const array = /^(.+)\[\]$/.exec(bare)?.[1];
  return array === undefined || array === 'byte' ? undefined : array;
}
