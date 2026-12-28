import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaReference, SchemaRelation } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { evaluateString, literalOf, mergeConstants, simpleTypeName, snakeCase } from '../csharp-tree.js';
import type { CSharpConstants, CsArgument } from '../csharp-tree.js';
import { readFluentConfig } from './efcore-fluent.js';
import type { FluentConfig } from './efcore-fluent.js';
import type { EfClass, EfConfigScope, EfDbSet, EfProperty } from './efcore-scan.js';
import { navigationKey } from './efcore-keys.js';
import type { KeyedEntity } from './efcore-keys.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProviderResult } from './types.js';

/**
 * The second pass over an EF Core model: what the classes, sets and fluent
 * chains read by efcore-scan.ts mean together.
 *
 * EF finishes the model at runtime with conventions (shadow foreign keys, join
 * tables, discriminators, naming plugins). Wherever a convention decides
 * something this reader does not model, the entry omits it and a gap names it.
 */

type Cardinality = NonNullable<SchemaRelation['cardinality']>;

const COLLECTION =
  /^(?:[\w.]*\.)?(?:ICollection|IList|List|IEnumerable|HashSet|ISet|IReadOnlyCollection|IReadOnlyList|Collection|ObservableCollection)<(.+)>$/;
/** Types that are never null in the database unless written with `?`. */
const VALUE_TYPES: ReadonlySet<string> = new Set([
  'int', 'long', 'short', 'byte', 'sbyte', 'uint', 'ulong', 'ushort', 'bool', 'char', 'decimal', 'double', 'float',
  'Guid', 'DateTime', 'DateTimeOffset', 'DateOnly', 'TimeOnly', 'TimeSpan', 'Int32', 'Int64', 'Boolean', 'Decimal',
]);

/** Reference types whose `?` (or its absence) decides nullability: strings and arrays. */
const REFERENCE_TYPE = /^(?:(?:System\.)?String|string|.+\[\])$/;

/** A class's identity: where it is declared. Names repeat across namespaces. */
export function classKey(cls: EfClass): string {
  return `${cls.file}:${cls.line}`;
}

export interface NamespaceIndex {
  /** The namespace a file declares, when it declares one that can be read. */
  of(file: string): string | undefined;
  /** Namespaces whose types can be named unqualified from this file. */
  visibleFrom(file: string): ReadonlySet<string>;
}

export interface EfModelInput {
  readonly dbSets: readonly EfDbSet[];
  readonly scopes: readonly EfConfigScope[];
  readonly classesNamed: (name: string) => readonly EfClass[];
  readonly enums: ReadonlySet<string>;
  readonly snakeCaseNames: boolean;
  readonly constantsOf: (file: string) => CSharpConstants;
  readonly namespaces: NamespaceIndex;
  /** Whether the project a file belongs to enables nullable reference types (`<Nullable>enable</Nullable>`). */
  readonly projectNullable: (file: string) => boolean;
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

/** `nameof(X.Name)` or `"Name"` as a property name. */
function propertyArgument(arg: CsArgument): string | undefined {
  const value = arg.expr.kind === 'nameof' || arg.expr.kind === 'literal' ? literalOf(arg.expr) : undefined;
  return value !== undefined && /^\w+$/.test(value) ? value : undefined;
}

export class EfModel {
  private readonly gaps: Gap[] = [];
  private readonly entities = new Map<string, Entity>();
  private readonly entityNames: ReadonlySet<string>;

  constructor(private readonly input: EfModelInput) {
    this.entityNames = new Set([...input.dbSets.map((set) => set.entity), ...input.scopes.map((scope) => scope.entity)]);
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
    if (this.input.snakeCaseNames && entries.length > 0) {
      this.gaps.push({
        extractor: 'schema',
        kind: 'efcore-naming-convention-applied',
        message:
          'UseSnakeCaseNamingConvention() is configured, so table and column names that are not declared ' +
          "explicitly were converted to snake_case. The plugin's exact rules for acronyms and digits are approximated.",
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
    const dbSet = this.input.dbSets.find((set) => set.entity === name);
    const scopes = this.input.scopes.filter((scope) => scope.entity === name);
    const anchor = dbSet?.file ?? scopes[0]?.file ?? '';
    const cls = this.pickClass(name, anchor);
    if (cls === undefined) {
      const candidates = this.input.classesNamed(name).length;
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
    return this.closestClass(this.input.classesNamed(name), anchorFile);
  }

  /** The class EF maps for this entity name, chosen as resolveEntity chooses it. */
  private entityClass(name: string): EfClass | undefined {
    const anchor =
      this.input.dbSets.find((set) => set.entity === name)?.file ??
      this.input.scopes.find((scope) => scope.entity === name)?.file ??
      '';
    return this.pickClass(name, anchor);
  }

  private closestClass(candidates: readonly EfClass[], anchorFile: string): EfClass | undefined {
    if (candidates.length < 2) return candidates[0];

    // The compiler picks by namespace: the candidate whose namespace the
    // mapping file can see (its own, its `using`s, the project's global usings).
    const visible = this.input.namespaces.visibleFrom(anchorFile);
    const inScope = candidates.filter((candidate) => {
      const declared = this.input.namespaces.of(candidate.file);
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
    let candidates = this.input.classesNamed(baseName).filter((candidate) => classKey(candidate) !== self);
    const qualifier = baseText
      .replace(/<[\s\S]*$/, '')
      .replace(/^global::/, '')
      .split('.')
      .slice(0, -1)
      .join('.')
      .replace(/\s+/g, '');
    if (qualifier.length > 0) {
      const qualified = candidates.filter((candidate) => {
        const namespace = candidate.namespace ?? this.input.namespaces.of(candidate.file) ?? '';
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
    const relations: KeyedRelation[] = [];
    const columnOf = new Map<string, string>();

    for (const property of entity.properties) {
      if (property.isStatic || !property.hasSetter || config.ignored.has(property.name)) continue;
      if (property.attributes.some((candidate) => candidate.name === 'NotMapped')) continue;

      const navigation = this.navigationTarget(property.type);
      if (navigation !== undefined) {
        const cardinality = this.cardinality(entity, property, navigation);
        relations.push({
          field: property.name,
          targetModel: navigation.target,
          cardinality,
          key: navigationKey({
            entity,
            property,
            navigation,
            other: this.entities.get(navigation.target),
            cardinality,
            navigationTarget: (type) => this.navigationTarget(type),
            columnOf: (holder, name) => this.columnNamed(holder, name),
            keyNames: (holder) => this.keyNames(holder),
            nullableContext: (item) => this.nullableContext(item),
          }),
        });
        continue;
      }

      const bare = simpleTypeName(elementType(property.type) ?? property.type);
      const ownedType = this.input.classesNamed(bare).length > 0 && !this.input.enums.has(bare);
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
      const column =
        config.columnNames.get(declared.name) ?? (this.input.snakeCaseNames ? snakeCase(declared.name) : declared.name);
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

    const linked = relationsOf(relations);
    const references = [...(linked.references ?? []), ...this.navigationlessKeys(entity, where)];
    return {
      id: `schema:table:${tableName}`,
      source: where,
      extractionMethod: 'ast',
      certainty: 'high',
      name: tableName,
      kind: config.isView ? 'view' : 'table',
      ...(tableName === cls.name ? {} : { modelName: cls.name }),
      fields: fields.sort((a, b) => compareStrings(a.name, b.name)),
      indexes: this.indexes(entity, columnOf),
      relations: linked.relations,
      ...(references.length === 0 ? {} : { references }),
    };
  }

  /** `HasOne<Buyer>().WithMany().HasForeignKey(o => o.BuyerId)`: a key neither entity has a navigation for. */
  private navigationlessKeys(entity: Entity, source: SchemaReference['source']): readonly SchemaReference[] {
    return entity.config.relations.flatMap((relation): SchemaReference[] => {
      const target = relation.targetType === undefined ? undefined : simpleTypeName(relation.targetType);
      if (relation.property !== undefined || relation.inverseProperty !== undefined || target === undefined) return [];
      if (relation.foreignKey === undefined || (relation.cardinality !== 'many-to-one' && relation.dependent !== entity.name)) return [];
      const columns = relation.foreignKey.map((name) => this.columnNamed(entity, name));
      return [{
        field: columns[0] as string,
        target,
        kind: 'foreign-key',
        columns,
        ...(relation.cardinality === 'one-to-one' ? { unique: true } : {}),
        ...(relation.required === undefined ? {} : { nullable: !relation.required }),
        ...(source === undefined ? {} : { source }),
      }];
    });
  }

  /** The column of a property by name; a shadow property has no declaration to read. */
  private columnNamed(entity: KeyedEntity, name: string): string {
    const property = entity.properties.find((candidate) => candidate.name === name);
    if (property !== undefined) return this.columnName(entity, property);
    return entity.config.columnNames.get(name) ?? (this.input.snakeCaseNames ? snakeCase(name) : name);
  }

  private tableName(entity: Entity, derived: string[]): string {
    const { cls, config } = entity;
    const fallback = entity.dbSet?.property ?? cls.name;
    const conventional = this.input.snakeCaseNames ? snakeCase(fallback) : fallback;
    if (config.tableName !== undefined) return config.tableName;

    const constants = mergeConstants([this.input.constantsOf(cls.file)]);
    const unresolved: { expression: string; file: string; line: number }[] = [...config.unresolvedNames];
    for (const pending of config.unresolvedNames) {
      const value = evaluateString(pending.expr, mergeConstants([constants, this.input.constantsOf(pending.file)]));
      if (value !== undefined) return value;
    }

    const tableAttribute = cls.attributes.find((candidate) => candidate.name === 'Table');
    const argument = tableAttribute?.args.find((arg) => arg.name === undefined);
    if (argument !== undefined) {
      const value = evaluateString(argument.expr, constants, cls.name);
      if (value !== undefined) return value;
      unresolved.push({ expression: argument.text, file: cls.file, line: tableAttribute?.line ?? cls.line });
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

  private keyNames(entity: KeyedEntity): ReadonlySet<string> {
    const { cls, config } = entity;
    if (config.hasNoKey || cls.attributes.some((candidate) => candidate.name === 'Keyless')) return new Set();
    if (config.key !== undefined) return new Set(config.key);

    const composite = cls.attributes.find((candidate) => candidate.name === 'PrimaryKey');
    if (composite !== undefined) {
      return new Set(
        composite.args
          .filter((arg) => arg.name === undefined)
          .map(propertyArgument)
          .filter((name): name is string => name !== undefined),
      );
    }
    const annotated = entity.properties.filter((property) => property.attributes.some((candidate) => candidate.name === 'Key'));
    if (annotated.length > 0) return new Set(annotated.map((property) => property.name));

    // Convention: `Id`, or `<TypeName>Id`, matched without regard to case.
    const wanted = new Set(['id', `${cls.name.toLowerCase()}id`]);
    const conventional = entity.properties.find((property) => wanted.has(property.name.toLowerCase()));
    return new Set(conventional === undefined ? [] : [conventional.name]);
  }

  private columnName(entity: KeyedEntity, property: EfProperty): string {
    const fluent = entity.config.columnNames.get(property.name);
    if (fluent !== undefined) return fluent;
    const column = property.attributes.find((candidate) => candidate.name === 'Column');
    const argument = column?.args.find((arg) => arg.name === undefined || arg.name === 'name');
    const literal = argument?.expr.kind === 'literal' ? argument.expr.value : undefined;
    if (literal !== undefined && literal !== '') return literal;
    return this.input.snakeCaseNames ? snakeCase(property.name) : property.name;
  }

  /** Stated only when the source proves it; a bare `string` depends on project settings. */
  private nullable(property: EfProperty, config: FluentConfig, isPrimaryKey: boolean): boolean | undefined {
    const fluent = config.required.get(property.name);
    if (fluent !== undefined) return !fluent;
    if (isPrimaryKey || property.attributes.some((candidate) => candidate.name === 'Required')) return false;
    if (property.type.endsWith('?')) return true;
    const bare = simpleTypeName(property.type);
    if (VALUE_TYPES.has(bare) || this.input.enums.has(bare)) return false;
    // With nullable reference types enabled, EF maps a reference type written
    // without `?` as required. Without them, its nullability is not stated.
    if (REFERENCE_TYPE.test(property.type) && this.nullableContext(property)) return false;
    return undefined;
  }

  private nullableContext(property: EfProperty): boolean {
    if (property.nullableDirective !== undefined) return property.nullableDirective === 'enable';
    return this.input.projectNullable(property.file);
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
    const declared: { properties: readonly string[]; unique: boolean; partial?: boolean }[] = [...entity.config.indexes];
    for (const attribute of entity.cls.attributes.filter((candidate) => candidate.name === 'Index')) {
      const properties = attribute.args
        .filter((arg) => arg.name === undefined)
        .map(propertyArgument)
        .filter((name): name is string => name !== undefined);
      const unique = attribute.args.find((arg) => arg.name === 'IsUnique')?.text === 'true';
      if (properties.length > 0) declared.push({ properties, unique });
    }
    return declared
      .map((index) => ({
        fields: index.properties.map((name) => columnOf.get(name) ?? name),
        ...(index.unique ? { unique: true } : {}),
        ...(index.partial === true ? { partial: true } : {}),
      }))
      .sort((a, b) => compareStrings(a.fields.join(','), b.fields.join(',')));
  }
}

/** `ICollection<Order>` → `Order`, `Order[]` → `Order`; undefined for anything that is not a collection. */
export function elementType(type: string): string | undefined {
  const bare = type.replace(/\?$/, '');
  const generic = COLLECTION.exec(bare)?.[1];
  if (generic !== undefined) return generic.replace(/\?$/, '');
  const array = /^(.+)\[\]$/.exec(bare)?.[1];
  return array === undefined || array === 'byte' ? undefined : array;
}
