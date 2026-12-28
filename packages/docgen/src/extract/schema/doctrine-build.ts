import type { Gap } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { resolveClassName } from '../php-tree.js';
import { annotationArgument, annotationString } from '../endpoints/symfony-annotations.js';
import type { AnnotationArgument, AnnotationValue } from '../endpoints/symfony-annotations.js';
import type { DoctrineNaming } from './doctrine-naming.js';
import { UNPARSED } from './doctrine-scan.js';
import type { DoctrineClass, DoctrineMapping, DoctrineMember } from './doctrine-scan.js';
import { relationsOf } from './types.js';
import type { KeyedRelation } from './types.js';

/**
 * Doctrine entities, resolved into tables.
 *
 * Doctrine reads a class's mapping together with everything it inherits:
 * the properties of the traits it uses, of each `#[MappedSuperclass]` above
 * it, and, under inheritance mapping, of its parent entity. Defaults come from
 * the naming strategy (doctrine-naming.ts) and from Doctrine's own rules,
 * which are applied as Doctrine applies them:
 *
 * - a column's type is the `type:` given, else the one Doctrine's
 *   `DefaultTypedFieldMapper` derives from the PHP property type, else
 *   `string`; `nullable` and `unique` default to false;
 * - a to-one association owns a join column `<property>_id` unless
 *   `JoinColumn(name:)` says otherwise; it is nullable unless
 *   `nullable: false`; a one-to-one join column is unique;
 * - the owning side of a many-to-many association has a join table, named by
 *   `JoinTable(name:)` or by the naming strategy, with one key column per side;
 * - `SINGLE_TABLE` inheritance stores every subclass's columns in the root's
 *   table, nullable, with a discriminator column (`dtype` by default);
 *   `JOINED` gives each subclass its own table keyed by the root's id.
 */

export interface DoctrineBuild {
  readonly entries: readonly SchemaEntry[];
  readonly gaps: readonly Gap[];
}

interface Owned {
  readonly member: DoctrineMember;
  /** The class or trait that declares the member: its imports resolve the names in it. */
  readonly owner: DoctrineClass;
}

interface TableParts {
  readonly fields: SchemaField[];
  readonly relations: KeyedRelation[];
  readonly indexes: SchemaIndex[];
}

/** `Types::DATETIME_MUTABLE` → `datetime`, as Doctrine DBAL defines its type constants. */
function dbalType(constant: string): string | undefined {
  const match = /^\\?(?:Doctrine\\DBAL\\Types\\)?Types?::([A-Z_]+)$/.exec(constant);
  if (match === null) return undefined;
  const name = match[1] as string;
  if (name === 'TARRAY') return 'array';
  return name.replace(/_MUTABLE$/, '').toLowerCase();
}

/** `DefaultTypedFieldMapper`: the type Doctrine derives from a typed property. */
const TYPED_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  DateInterval: 'dateinterval',
  DateTime: 'datetime',
  DateTimeImmutable: 'datetime_immutable',
  array: 'json',
  bool: 'boolean',
  float: 'float',
  int: 'integer',
  string: 'string',
});

function strip(name: string): string {
  // Doctrine quotes an identifier written in backticks; the backticks are not part of the name.
  return name.replace(/^`|`$/g, '');
}

export function buildDoctrineSchema(
  classes: readonly DoctrineClass[],
  naming: DoctrineNaming,
  enums: ReadonlyMap<string, string> = new Map(),
): DoctrineBuild {
  const byName = new Map<string, DoctrineClass>();
  for (const item of [...classes].sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line)) {
    if (!byName.has(item.name)) byName.set(item.name, item);
  }
  const gaps: Gap[] = [];
  const entries: SchemaEntry[] = [];
  const reported = new Set<string>();
  const gap = (kind: string, message: string, file: string, line: number): void => {
    const key = `${kind}\u0000${file}\u0000${line}\u0000${message}`;
    if (reported.has(key)) return;
    reported.add(key);
    gaps.push({ extractor: 'schema', kind, message, source: { file, line } });
  };

  const mappingOf = (mappings: readonly DoctrineMapping[], name: string): DoctrineMapping | undefined =>
    mappings.find((mapping) => mapping.name === name);
  const argOf = (mapping: DoctrineMapping | undefined, key: string, position?: number): AnnotationValue | undefined =>
    mapping === undefined ? undefined : annotationArgument(mapping.args, key, position);
  const boolOf = (value: AnnotationValue | undefined): boolean | undefined =>
    value?.kind === 'bool' ? value.value : value?.kind === 'constant' && /^(true|false)$/i.test(value.value) ? value.value.toLowerCase() === 'true' : undefined;

  /** A class named by `targetEntity` / `class`: `X::class`, `'X'` (relative to the namespace) or `'App\X'`. */
  const classRef = (value: AnnotationValue | undefined, owner: DoctrineClass): string | undefined => {
    if (value === undefined) return undefined;
    const context = { namespace: owner.namespace, imports: owner.imports };
    if (value.kind === 'constant' && value.value.endsWith('::class')) return resolveClassName(value.value.slice(0, -'::class'.length), context);
    const text = annotationString(value);
    if (text === undefined) return undefined;
    return text.includes('\\') ? text.replace(/^\\/, '') : resolveClassName(text, context);
  };

  /** A member's own members plus those of the traits it uses, transitively. */
  const ownMembers = (item: DoctrineClass, seen: ReadonlySet<string> = new Set()): Owned[] => {
    const result: Owned[] = [];
    for (const trait of item.traits) {
      const declared = byName.get(trait);
      if (declared === undefined || seen.has(trait)) {
        // A trait outside this repository may map columns of its own.
        if (declared === undefined && !trait.startsWith('Doctrine\\')) {
          gap(
            'doctrine-trait-unresolved',
            `'${shortOf(item.name)}' uses the trait '${trait}', which is not a trait with Doctrine mappings in this repository. Any columns it maps are not listed.`,
            item.file,
            item.line,
          );
        }
        continue;
      }
      result.push(...ownMembers(declared, new Set([...seen, trait])));
    }
    result.push(...item.members.map((member) => ({ member, owner: item })));
    return result;
  };

  /** Members a class has from its mapped superclasses, up to (not including) the nearest entity ancestor. */
  const inherited = (item: DoctrineClass): { members: Owned[]; parentEntity?: DoctrineClass } => {
    const members: Owned[] = [];
    const seen = new Set<string>([item.name]);
    let current = item.parent;
    while (current !== undefined && !seen.has(current)) {
      seen.add(current);
      const ancestor = byName.get(current);
      if (ancestor === undefined) {
        gap(
          'doctrine-superclass-unresolved',
          `'${shortOf(item.name)}' extends '${current}', which is not declared in a file with Doctrine mappings in this repository. ` +
            'If it is a mapped superclass (from a bundle, for example), the columns it maps are not listed.',
          item.file,
          item.line,
        );
        break;
      }
      if (ancestor.role === 'entity') return { members, parentEntity: ancestor };
      // A class that is not mapped contributes nothing, but a mapped superclass above it still does.
      if (ancestor.role === 'mapped-superclass') members.unshift(...ownMembers(ancestor));
      current = ancestor.parent;
    }
    return { members };
  };

  const allMembers = (item: DoctrineClass): Owned[] => [...inherited(item).members, ...ownMembers(item)];

  const rootOf = (item: DoctrineClass): DoctrineClass => {
    let current = item;
    for (let guard = 0; guard < 32; guard += 1) {
      const parent = inherited(current).parentEntity;
      if (parent === undefined) return current;
      current = parent;
    }
    return current;
  };

  const tableNameOf = (item: DoctrineClass): string => {
    const table = mappingOf(item.mappings, 'Table');
    const written = argOf(table, 'name', 0);
    const name = annotationString(written);
    if (written !== undefined && name === undefined) {
      gap(
        'doctrine-name-unresolved',
        `'${shortOf(item.name)}' names its table with an expression docgen could not resolve (${describe(written)}). ` +
          'The name shown is derived from the class name by the naming strategy and is unverified.',
        item.file,
        item.line,
      );
    }
    const schema = annotationString(argOf(table, 'schema'));
    const base = name === undefined ? naming.classToTableName(item.name) : strip(name);
    return schema === undefined ? base : `${schema}.${base}`;
  };

  /** Id columns of an entity (through its hierarchy), for typing join columns and keying joined subclasses. */
  const idColumns = (entityName: string, seen: ReadonlySet<string> = new Set()): readonly SchemaField[] => {
    const entity = byName.get(entityName);
    if (entity === undefined || seen.has(entityName)) return [];
    const root = rootOf(entity);
    const parts = columnsOf(allMembers(root), root, new Set([...seen, entityName]), false);
    return parts.fields.filter((field) => field.isPrimaryKey === true);
  };

  const fieldType = (member: DoctrineMember, column: DoctrineMapping): string => {
    const written = argOf(column, 'type', 0);
    if (written !== undefined) {
      const text = annotationString(written);
      if (text !== undefined) return text;
      if (written.kind === 'constant') return dbalType(written.value) ?? written.value;
    }
    const phpType = member.phpType;
    if (phpType !== undefined) {
      const typed = TYPED_FIELDS[phpType];
      if (typed !== undefined) return typed;
      const backing = enums.get(phpType);
      if (backing !== undefined) return backing === 'int' ? 'integer' : 'string';
    }
    return 'string';
  };

  /** Columns, relations and indexes from members, and the join tables they own. */
  function columnsOf(members: readonly Owned[], entity: DoctrineClass, seen: ReadonlySet<string>, withJoinTables: boolean): TableParts {
    const fields: SchemaField[] = [];
    const relations: KeyedRelation[] = [];
    const indexes: SchemaIndex[] = [];
    const add = (field: SchemaField): void => {
      const index = fields.findIndex((existing) => existing.name === field.name);
      if (index === -1) fields.push(field);
      else fields[index] = field;
    };

    for (const { member, owner } of members) {
      const mappings = member.mappings;
      const unparsed = mappings.find((mapping) => mapping.args.includes(UNPARSED));
      if (unparsed !== undefined) {
        gap(
          'doctrine-annotation-unparsed',
          `The @ORM\\${unparsed.name} annotation on '${shortOf(owner.name)}::$${member.property}' could not be parsed, so what it maps is not listed.`,
          owner.file,
          member.line,
        );
        continue;
      }
      const isId = mappingOf(mappings, 'Id') !== undefined;
      const column = mappingOf(mappings, 'Column');
      const embedded = mappingOf(mappings, 'Embedded');
      const association = ['ManyToOne', 'OneToOne', 'OneToMany', 'ManyToMany'].map((name) => mappingOf(mappings, name)).find((found) => found !== undefined);

      if (column !== undefined) {
        const name = annotationString(argOf(column, 'name'));
        const defaultValue = defaultOf(argOf(column, 'options'));
        add({
          name: name === undefined ? naming.propertyToColumnName(member.property) : strip(name),
          type: fieldType(member, column),
          nullable: isId ? false : (boolOf(argOf(column, 'nullable')) ?? false),
          ...(isId ? { isPrimaryKey: true } : {}),
          ...(boolOf(argOf(column, 'unique')) === true ? { isUnique: true } : {}),
          ...(defaultValue === undefined ? {} : { defaultValue }),
        });
        continue;
      }

      if (embedded !== undefined) {
        const target = classRef(argOf(embedded, 'class', 0), owner) ?? member.phpType;
        const embeddable = target === undefined ? undefined : byName.get(target);
        if (embeddable === undefined || embeddable.role !== 'embeddable' || seen.has(embeddable.name)) {
          gap(
            'doctrine-embeddable-unresolved',
            `'${shortOf(owner.name)}::$${member.property}' embeds ${target === undefined ? 'a class docgen could not name' : `'${target}'`}, ` +
              'which is not an #[Embeddable] in this repository, so its columns are not listed.',
            owner.file,
            member.line,
          );
          continue;
        }
        const prefix = argOf(embedded, 'columnPrefix');
        const inner = columnsOf(allMembers(embeddable), embeddable, new Set([...seen, embeddable.name]), false);
        for (const field of inner.fields) {
          const name =
            boolOf(prefix) === false
              ? field.name
              : annotationString(prefix) !== undefined
                ? `${annotationString(prefix) as string}${field.name}`
                : naming.embeddedFieldToColumnName(member.property, field.name);
          add({ ...field, name });
        }
        continue;
      }

      if (association === undefined) continue;
      const target = classRef(argOf(association, 'targetEntity', 0), owner) ?? (association.name.endsWith('ToOne') ? member.phpType : undefined);
      if (target === undefined) {
        gap(
          'doctrine-relation-target-unresolved',
          `The ${association.name} association '${shortOf(owner.name)}::$${member.property}' names its target entity with a value docgen could not resolve, so it is not listed.`,
          owner.file,
          member.line,
        );
        continue;
      }
      const cardinality = ({ ManyToOne: 'many-to-one', OneToOne: 'one-to-one', OneToMany: 'one-to-many', ManyToMany: 'many-to-many' } as const)[
        association.name as 'ManyToOne' | 'OneToOne' | 'OneToMany' | 'ManyToMany'
      ];
      const mappedBy = argOf(association, 'mappedBy');
      const inverse = mappedBy !== undefined;
      const inverseName = annotationString(mappedBy) ?? annotationString(argOf(association, 'inversedBy'));
      const relate = (key: Partial<NonNullable<KeyedRelation['key']>>): void => {
        relations.push({
          field: member.property,
          targetModel: shortOf(target),
          cardinality,
          key: {
            kind: 'navigation',
            collection: cardinality.endsWith('to-many'),
            source: { file: owner.file, line: member.line },
            ...(inverseName === undefined ? {} : { inverse: inverseName }),
            ...key,
          },
        });
      };
      if (association.name === 'ManyToMany') {
        const through = inverse || !withJoinTables ? undefined : joinTable(member, owner, entity, target, mappings);
        relate({ keySide: 'join-table', ...(through === undefined ? {} : { through }) });
        continue;
      }
      if (inverse || association.name === 'OneToMany') {
        relate({ keySide: 'target' });
        continue;
      }

      // The owning side of a to-one association: its join column(s) live in this table.
      const joinColumns = joinColumnsOf(mappings, 'JoinColumn', 'JoinColumns');
      const targetKey = idColumns(target, seen)[0];
      const columns: string[] = [];
      for (const joinColumn of joinColumns.length === 0 ? [undefined] : joinColumns) {
        const written = joinColumn === undefined ? undefined : annotationString(annotationArgument(joinColumn, 'name'));
        const nullable = joinColumn === undefined ? undefined : boolOf(annotationArgument(joinColumn, 'nullable'));
        const unique = joinColumn === undefined ? undefined : boolOf(annotationArgument(joinColumn, 'unique'));
        const name = written === undefined ? naming.joinColumnName(member.property) : strip(written);
        columns.push(name);
        add({
          name,
          type: targetKey?.type ?? shortOf(target),
          nullable: isId ? false : (nullable ?? true),
          ...(isId ? { isPrimaryKey: true } : {}),
          ...((association.name === 'OneToOne' && !isId) || unique === true ? { isUnique: true } : {}),
        });
      }
      relate({ keySide: 'source', columns, ...(association.name === 'OneToOne' ? { unique: true } : {}) });
    }
    return { fields, relations, indexes };
  }

  /** `JoinColumn` mappings (attributes may repeat; annotations wrap them in `JoinColumns({...})`). */
  function joinColumnsOf(mappings: readonly DoctrineMapping[], single: string, plural?: string): readonly (readonly AnnotationArgument[])[] {
    const found = mappings.filter((mapping) => mapping.name === single).map((mapping) => mapping.args);
    const wrapped = plural === undefined ? undefined : mappingOf(mappings, plural);
    const list = wrapped === undefined ? undefined : annotationArgument(wrapped.args, 'value', 0);
    if (list?.kind === 'list') {
      for (const item of list.items) if (item.value.kind === 'annotation') found.push(item.value.annotation.args);
    }
    return found;
  }

  /** The join table of the owning side of a many-to-many association. Returns its name. */
  function joinTable(member: DoctrineMember, owner: DoctrineClass, entity: DoctrineClass, target: string, mappings: readonly DoctrineMapping[]): string {
    const table = mappingOf(mappings, 'JoinTable');
    const nested = (key: string): readonly (readonly AnnotationArgument[])[] => {
      const value = table === undefined ? undefined : annotationArgument(table.args, key);
      if (value?.kind !== 'list') return [];
      return value.items.flatMap((item) => (item.value.kind === 'annotation' ? [item.value.annotation.args] : []));
    };
    const own = [...nested('joinColumns'), ...joinColumnsOf(mappings, 'JoinColumn')];
    const inverse = [...nested('inverseJoinColumns'), ...joinColumnsOf(mappings, 'InverseJoinColumn')];
    const writtenName = annotationString(argOf(table, 'name', 0));
    const name = writtenName === undefined ? naming.joinTableName(entity.name, target) : strip(writtenName);
    const selfReferencing = entity.name === target && own.length === 0 && inverse.length === 0;
    const sourceKey = idColumns(entity.name)[0];
    const targetKey = idColumns(target)[0];
    const column = (written: readonly AnnotationArgument[] | undefined, className: string, side: 'source' | 'target', key: SchemaField | undefined): SchemaField => {
      const explicit = written === undefined ? undefined : annotationString(annotationArgument(written, 'name'));
      return {
        name: explicit === undefined ? naming.joinKeyColumnName(className, selfReferencing ? side : undefined) : strip(explicit),
        type: key?.type ?? shortOf(className),
        nullable: false,
        isPrimaryKey: true,
      };
    };
    // Several columns to one side are one composite key.
    const joinKey = (columns: readonly SchemaField[], className: string): KeyedRelation[] =>
      columns.map((field) => ({
        field: field.name,
        targetModel: shortOf(className),
        cardinality: 'many-to-one',
        key: { kind: 'foreign-key', columns: columns.map((item) => item.name), source: { file: owner.file, line: member.line } },
      }));
    const sourceColumns = (own.length === 0 ? [undefined] : own).map((written) => column(written, entity.name, 'source', sourceKey));
    const targetColumns = (inverse.length === 0 ? [undefined] : inverse).map((written) => column(written, target, 'target', targetKey));
    entries.push({
      id: `schema:table:${name}`,
      source: { file: owner.file, line: member.line },
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: 'table',
      fields: [...sourceColumns, ...targetColumns].sort((a, b) => compareStrings(a.name, b.name)),
      indexes: [],
      ...relationsOf([...joinKey(sourceColumns, entity.name), ...joinKey(targetColumns, target)]),
    });
    if (writtenName === undefined) {
      gap(
        'doctrine-join-table-name-derived',
        `The many-to-many association '${shortOf(owner.name)}::$${member.property}' declares no JoinTable name, so its join table '${name}' ` +
          `is named by the ${naming.id} naming strategy.`,
        owner.file,
        member.line,
      );
    }
    return name;
  }

  /** `Table(indexes: [...], uniqueConstraints: [...])` and class-level `Index` / `UniqueConstraint`. */
  const indexesOf = (item: DoctrineClass, columnFor: (property: string) => string | undefined): SchemaIndex[] => {
    const table = mappingOf(item.mappings, 'Table');
    const found: { args: readonly AnnotationArgument[]; unique: boolean }[] = [];
    for (const [key, unique] of [['indexes', false], ['uniqueConstraints', true]] as const) {
      const list = argOf(table, key);
      if (list?.kind !== 'list') continue;
      for (const element of list.items) if (element.value.kind === 'annotation') found.push({ args: element.value.annotation.args, unique });
    }
    for (const mapping of item.mappings) {
      if (mapping.name === 'Index') found.push({ args: mapping.args, unique: false });
      if (mapping.name === 'UniqueConstraint') found.push({ args: mapping.args, unique: true });
    }
    const indexes: SchemaIndex[] = [];
    for (const { args, unique } of found) {
      const name = annotationString(annotationArgument(args, 'name', 0));
      const columns = stringsOf(annotationArgument(args, 'columns'));
      const fields = stringsOf(annotationArgument(args, 'fields'))?.map((property) => columnFor(property) ?? property);
      const list = (columns ?? fields ?? []).map(strip);
      if (list.length === 0) continue;
      indexes.push({ ...(name === undefined ? {} : { name }), fields: list, ...(unique ? { unique: true } : {}) });
    }
    return indexes;
  };

  const entities = [...byName.values()].filter((item) => item.role === 'entity');
  const singleTableChildren = new Map<string, DoctrineClass[]>();

  for (const entity of entities.sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line)) {
    const root = rootOf(entity);
    if (root === entity) continue;
    const strategy = inheritanceOf(root);
    if (strategy === 'SINGLE_TABLE') {
      singleTableChildren.set(root.name, [...(singleTableChildren.get(root.name) ?? []), entity]);
    } else if (strategy === undefined) {
      gap(
        'doctrine-inheritance-unresolved',
        `'${shortOf(entity.name)}' is an entity extending the entity '${shortOf(root.name)}', which declares no #[InheritanceType]. ` +
          'Doctrine does not support that hierarchy without inheritance mapping, so it is not listed.',
        entity.file,
        entity.line,
      );
    } else if (strategy === 'TABLE_PER_CLASS') {
      gap(
        'doctrine-inheritance-unsupported',
        `'${shortOf(entity.name)}' extends '${shortOf(root.name)}' under TABLE_PER_CLASS inheritance, which Doctrine ORM does not implement, so it is not listed.`,
        entity.file,
        entity.line,
      );
    }
  }

  function inheritanceOf(root: DoctrineClass): string | undefined {
    const value = argOf(mappingOf(root.mappings, 'InheritanceType'), 'value', 0);
    const text = annotationString(value) ?? (value?.kind === 'constant' ? value.value.split('::').pop() : undefined);
    return text?.replace(/^INHERITANCE_TYPE_/, '').toUpperCase();
  }

  for (const entity of entities) {
    const root = rootOf(entity);
    const strategy = root === entity ? undefined : inheritanceOf(root);
    if (root !== entity && strategy !== 'JOINED') continue;

    const parts = columnsOf(root === entity ? allMembers(entity) : ownMembersAndSuperclasses(entity), entity, new Set([entity.name]), true);
    let fields = parts.fields;
    let relations = parts.relations;

    if (root !== entity) {
      // A joined subclass's table is keyed by the root's id, which references the root's table.
      const keys = idColumns(root.name).map((field) => ({ ...field }));
      fields = [...keys.filter((key) => !fields.some((field) => field.name === key.name)), ...fields];
      relations = [...relations, ...keys.map((key) => ({
        field: key.name,
        targetModel: shortOf(root.name),
        cardinality: 'one-to-one' as const,
        key: { kind: 'foreign-key' as const, columns: keys.map((item) => item.name) },
      }))];
    } else if (inheritanceOf(entity) !== undefined) {
      const discriminator = mappingOf(entity.mappings, 'DiscriminatorColumn');
      const name = annotationString(argOf(discriminator, 'name', 0)) ?? 'dtype';
      fields = [...fields, { name, type: annotationString(argOf(discriminator, 'type')) ?? 'string', nullable: false }];
      for (const child of singleTableChildren.get(entity.name) ?? []) {
        const childParts = columnsOf(ownMembersAndSuperclasses(child), child, new Set([child.name]), true);
        // Doctrine's SchemaTool makes every subclass column nullable: other rows of the table do not have it.
        for (const field of childParts.fields) if (!fields.some((existing) => existing.name === field.name)) fields.push({ ...field, nullable: true });
        relations = [...relations, ...childParts.relations];
      }
    }

    if (fields.length === 0 && relations.length === 0) {
      gap(
        'doctrine-entity-fields-not-read',
        `'${shortOf(entity.name)}' is an #[Entity], but no mapped property could be read from it, so its table is not listed.`,
        entity.file,
        entity.line,
      );
      continue;
    }

    const name = tableNameOf(entity);
    const columnFor = (property: string): string | undefined => naming.propertyToColumnName(property);
    entries.push({
      id: `schema:table:${name}`,
      source: { file: entity.file, line: entity.line },
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: 'table',
      ...(name === shortOf(entity.name) ? {} : { modelName: shortOf(entity.name) }),
      fields: [...fields].sort((a, b) => compareStrings(a.name, b.name)),
      indexes: indexesOf(entity, columnFor).sort((a, b) => compareStrings(a.fields.join(','), b.fields.join(',')) || compareStrings(a.name ?? '', b.name ?? '')),
      ...relationsOf(relations),
    });
  }

  /** A subclass's own members and those of mapped superclasses between it and its parent entity. */
  function ownMembersAndSuperclasses(item: DoctrineClass): Owned[] {
    return [...inherited(item).members, ...ownMembers(item)];
  }

  return {
    entries: entries.sort((a, b) => compareStrings(a.name, b.name) || compareStrings(a.source.file, b.source.file)),
    gaps,
  };
}

function shortOf(name: string): string {
  return name.split('\\').pop() as string;
}

function stringsOf(value: AnnotationValue | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const single = annotationString(value);
  if (single !== undefined) return [single];
  if (value.kind !== 'list') return undefined;
  const result: string[] = [];
  for (const item of value.items) {
    const text = annotationString(item.value);
    if (text === undefined) return undefined;
    result.push(text);
  }
  return result;
}

/** `options: ['default' => 0]`, as a literal. */
function defaultOf(options: AnnotationValue | undefined): string | undefined {
  if (options?.kind !== 'list') return undefined;
  const value = options.items.find((item) => item.key === 'default')?.value;
  if (value === undefined) return undefined;
  if (value.kind === 'string') return `'${value.value}'`;
  if (value.kind === 'number' || value.kind === 'constant') return value.value;
  if (value.kind === 'bool') return value.value ? 'true' : 'false';
  return undefined;
}

function describe(value: AnnotationValue): string {
  return value.kind === 'constant' ? value.value : value.kind;
}
