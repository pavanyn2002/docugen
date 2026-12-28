import type { SchemaIndex, SchemaRelation } from '../../types/entries.js';
import {
  booleanOf,
  compact,
  elementsOf,
  evaluateName,
  literalOf,
  nestedAnnotations,
  readJvmFile,
  simpleName,
} from '../jvm-tree.js';
import type { JvmAnnotation, JvmClass, JvmField, JvmFile, JvmValue } from '../jvm-tree.js';
import type { KeyedRelation } from './types.js';

/**
 * Reads the JPA-relevant declarations out of one Java or Kotlin file, from
 * its syntax tree.
 *
 * This half only records what a single class says about itself. What a table
 * finally contains depends on its superclasses, embeddables and the entities
 * its relations point at, which usually live in other files, so that is
 * resolved separately (jpa.ts) once every class is known.
 */

/**
 * `room-entity` is Android Room's `@Entity`: the same annotation name from a
 * different library with different attributes. It is recorded so its absence
 * can be explained, and never read as a JPA table.
 */
export type JpaRole = 'entity' | 'mapped-superclass' | 'embeddable' | 'room-entity';

/** A name written as an expression this reader could not turn into a string. */
export interface JpaUnresolvedName {
  /** What the name belongs to: `table`, `column 'emailAddress'`. */
  readonly subject: string;
  readonly expression: string;
}

/** A column as the class declares it, before inheritance and embedding are resolved. */
export interface JpaColumn {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  readonly isPrimaryKey?: boolean;
  readonly isUnique?: boolean;
  readonly defaultValue?: string;
  /** True when the name was derived by the naming convention, not written. */
  readonly derived?: boolean;
}

/** An `@Embedded` / `@EmbeddedId` value whose columns belong to the owning table. */
export interface JpaEmbedded {
  readonly field: string;
  /** Simple name of the embeddable class. */
  readonly type: string;
  readonly isId: boolean;
  /** `@AttributeOverride(name = "street", column = @Column(name = "addr_street"))`: attribute -> column. */
  readonly overrides: ReadonlyMap<string, string>;
}

/** A join table a relation implies: `@ManyToMany`, or `@OneToMany` without `mappedBy` / `@JoinColumn`. */
export interface JpaJoinTable {
  readonly field: string;
  readonly target: string;
  readonly line: number;
  /** `@JoinTable(name = ...)`; absent when the convention names it. */
  readonly name?: string;
  readonly joinColumns: readonly string[];
  readonly inverseJoinColumns: readonly string[];
}

/** A to-one relation that owns a foreign key without naming it: the column is `<field>_<target key>`. */
export interface JpaImplicitJoin {
  readonly field: string;
  readonly target: string;
  readonly type: string;
  readonly required: boolean;
  readonly isPrimaryKey: boolean;
  readonly isUnique: boolean;
}

export interface JpaType {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly role: JpaRole;
  readonly superclass?: string;
  /** `@Table(name = ...)`, when declared. */
  readonly tableName?: string;
  /** True when a table name is declared but could not be resolved to a string. */
  readonly tableNameUnresolved?: boolean;
  /** Names given as constants or expressions that could not be resolved. */
  readonly unresolvedNames: readonly JpaUnresolvedName[];
  /** `@Entity(name = ...)`, which also renames the default table. */
  readonly entityName?: string;
  /** `@Inheritance(strategy = ...)`: SINGLE_TABLE, JOINED or TABLE_PER_CLASS. */
  readonly inheritance?: string;
  /** `@DiscriminatorColumn(name = ...)`. */
  readonly discriminatorColumn?: string;
  /** `@PrimaryKeyJoinColumn(name = ...)` on a joined subclass. */
  readonly primaryKeyJoinColumn?: string;
  readonly indexes: readonly SchemaIndex[];
  readonly fields: readonly JpaColumn[];
  readonly relations: readonly KeyedRelation[];
  readonly embedded: readonly JpaEmbedded[];
  /** `@ElementCollection` fields: stored in a separate table that is not listed. */
  readonly elementCollections: readonly string[];
  readonly joinTables: readonly JpaJoinTable[];
  readonly implicitJoins: readonly JpaImplicitJoin[];
  /** Which Java attribute each plain column came from, for `@AttributeOverride(name = ...)`. */
  readonly attributes?: readonly { readonly attribute: string; readonly column: string }[];
  /** Relations declared with `mappedBy`: the other side owns the column or join table. */
  readonly inverseSides: readonly { readonly field: string; readonly target: string; readonly mappedBy: string }[];
  /**
   * Columns this class puts in *another* entity's table: a unidirectional
   * `@OneToMany` with `@JoinColumn(name = "owner_id")` stores `owner_id` on
   * the many side, which declares no field for it.
   */
  readonly foreignColumns: readonly { readonly targetModel: string; readonly column: string }[];
}

const ROLE_ANNOTATIONS: ReadonlyMap<string, JpaRole> = new Map([
  ['Entity', 'entity'],
  ['MappedSuperclass', 'mapped-superclass'],
  ['Embeddable', 'embeddable'],
]);

const RELATION_CARDINALITY: ReadonlyMap<string, NonNullable<SchemaRelation['cardinality']>> = new Map([
  ['ManyToOne', 'many-to-one'],
  ['OneToMany', 'one-to-many'],
  ['OneToOne', 'one-to-one'],
  ['ManyToMany', 'many-to-many'],
]);

const NOT_NULL_ANNOTATIONS: ReadonlySet<string> = new Set(['NotNull', 'NotBlank', 'NotEmpty', 'NonNull', 'Id']);
const JAVA_PRIMITIVES: ReadonlySet<string> = new Set(['boolean', 'byte', 'char', 'double', 'float', 'int', 'long', 'short']);
/** Kotlin types that compile to a Java primitive field when not nullable, which Hibernate maps NOT NULL. */
const KOTLIN_PRIMITIVES: ReadonlySet<string> = new Set(['Boolean', 'Byte', 'Char', 'Double', 'Float', 'Int', 'Long', 'Short']);
/** Not a column: computed (`@Formula`) or not persistent. */
const NOT_A_COLUMN: ReadonlySet<string> = new Set(['Transient', 'Formula']);

/** Read one file as a model, once; `jpaTypesOf` then applies constants without parsing again. */
export function readJpaFile(file: string, contents: string): JvmFile {
  return readJvmFile(file, contents, { extractor: 'schema', what: 'Entities' });
}

/**
 * `sharedConstants` holds `Class.NAME` constants declared in other files, so
 * `@Table(name = Tables.USERS)` resolves to the name the database really uses.
 */
export function scanJpaTypes(
  file: string,
  contents: string,
  sharedConstants: ReadonlyMap<string, string> = new Map(),
): readonly JpaType[] {
  return jpaTypesOf(readJpaFile(file, contents), sharedConstants);
}

export function jpaTypesOf(source: JvmFile, sharedConstants: ReadonlyMap<string, string> = new Map()): readonly JpaType[] {
  const constants = new Map([...sharedConstants, ...source.constants]);
  const isRoom =
    source.imports.some((name) => name.startsWith('androidx.room')) &&
    !source.imports.some((name) => /^(?:jakarta|javax)\.persistence\b/.test(name));
  const types: JpaType[] = [];

  for (const type of source.classes) {
    const roleAnnotation = type.annotations.find((annotation) => ROLE_ANNOTATIONS.has(annotation.name));
    if (roleAnnotation === undefined) continue;
    const base = { file: source.file, name: type.name, line: type.line };

    if (isRoom && roleAnnotation.name === 'Entity') {
      types.push({
        ...base,
        role: 'room-entity',
        unresolvedNames: [],
        indexes: [],
        fields: [],
        relations: [],
        embedded: [],
        elementCollections: [],
        joinTables: [],
        implicitJoins: [],
        inverseSides: [],
        foreignColumns: [],
      });
      continue;
    }

    const unresolvedNames: JpaUnresolvedName[] = [];
    const named: NameReader = (value, subject) => {
      if (value === undefined) return undefined;
      const resolved = evaluateName(value, constants);
      if (resolved === undefined) unresolvedNames.push({ subject, expression: compact(value.text) });
      return resolved;
    };

    const table = annotationOf(type.annotations, 'Table');
    const tableExpression = table?.args.get('name');
    const tableName = named(tableExpression, 'table');
    const entityName = named(roleAnnotation.args.get('name'), 'entity');
    const inheritance = /\b(SINGLE_TABLE|JOINED|TABLE_PER_CLASS)\b/.exec(
      annotationOf(type.annotations, 'Inheritance')?.args.get('strategy')?.text ?? '',
    )?.[1];
    const discriminatorColumn = named(annotationOf(type.annotations, 'DiscriminatorColumn')?.args.get('name'), 'discriminator column');
    const primaryKeyJoinColumn = named(annotationOf(type.annotations, 'PrimaryKeyJoinColumn')?.args.get('name'), 'primary key join column');

    types.push({
      ...base,
      role: ROLE_ANNOTATIONS.get(roleAnnotation.name) as JpaRole,
      ...(type.superclass === undefined ? {} : { superclass: type.superclass }),
      ...(tableName === undefined ? {} : { tableName }),
      ...(tableExpression !== undefined && tableName === undefined ? { tableNameUnresolved: true } : {}),
      ...(entityName === undefined ? {} : { entityName }),
      ...(inheritance === undefined ? {} : { inheritance }),
      ...(discriminatorColumn === undefined ? {} : { discriminatorColumn }),
      ...(primaryKeyJoinColumn === undefined ? {} : { primaryKeyJoinColumn }),
      unresolvedNames,
      indexes: readIndexes(table),
      ...readMembers(type, source.language, named, source.file),
    });
  }

  return types;
}

/** Resolve a name expression, recording it as unresolved when that fails. */
type NameReader = (value: JvmValue | undefined, subject: string) => string | undefined;

function annotationOf(annotations: readonly JvmAnnotation[], name: string): JvmAnnotation | undefined {
  return annotations.find((annotation) => annotation.name === name);
}

/** `@Index(columnList = "a, b DESC")` and `@UniqueConstraint(columnNames = {"a", "b"})`. */
function readIndexes(table: JvmAnnotation | undefined): readonly SchemaIndex[] {
  if (table === undefined) return [];
  const indexes: SchemaIndex[] = [];
  for (const key of ['indexes', 'uniqueConstraints'] as const) {
    for (const item of elementsOf(table.args.get(key))) {
      if (item.kind !== 'annotation') continue;
      const annotation = item.annotation;
      if (annotation.name !== 'Index' && annotation.name !== 'UniqueConstraint') continue;
      const name = literalOf(annotation.args.get('name'));
      const fields = annotation.name === 'Index'
        ? (literalOf(annotation.args.get('columnList')) ?? '').split(',').map((column) => column.trim().split(/\s+/)[0] ?? '')
        : elementsOf(annotation.args.get('columnNames')).map((column) => literalOf(column) ?? '');
      const present = fields.filter((column) => column !== '');
      if (present.length === 0) continue;
      indexes.push({
        ...(name === undefined || name === '' ? {} : { name }),
        fields: present,
        ...(annotation.name === 'UniqueConstraint' || booleanOf(annotation.args.get('unique')) === true ? { unique: true } : {}),
      });
    }
  }
  return indexes;
}

/** `List<Pet>` -> `Pet`, `Map<String, Pet>` -> `Pet`, `Pet` -> `Pet`. */
function relationTarget(type: string): string {
  const generic = /<([\s\S]*)>\s*\??$/.exec(type);
  if (generic === null) return simpleName(type);
  const parts = (generic[1] as string).split(',');
  return simpleName((parts[parts.length - 1] as string).replace(/\b(?:out|in)\s+|\?\s*(?:extends|super)\s+|\?|\*/g, '').trim());
}

/** Annotations that apply to the persistent field (Kotlin `@param:` ones do not). */
function fieldAnnotations(member: JvmField): readonly JvmAnnotation[] {
  return member.annotations.filter((annotation) => annotation.target !== 'param' && annotation.target !== 'setparam');
}

function readOverrides(annotations: readonly JvmAnnotation[], named: NameReader, owner: string): ReadonlyMap<string, string> {
  const overrides = new Map<string, string>();
  const all = [
    ...annotations.filter((annotation) => annotation.name === 'AttributeOverride'),
    ...annotations.flatMap((annotation) =>
      annotation.name === 'AttributeOverrides' ? nestedAnnotations(annotation.args.get('value'), 'AttributeOverride') : [],
    ),
  ];
  for (const override of all) {
    const attribute = literalOf(override.args.get('name'));
    const column = override.args.get('column');
    const columnName = column?.kind === 'annotation' ? named(column.annotation.args.get('name'), `column override of '${owner}.${attribute ?? '?'}'`) : undefined;
    if (attribute !== undefined && columnName !== undefined) overrides.set(attribute, columnName);
  }
  return overrides;
}

function joinColumnNames(value: JvmValue | undefined, named: NameReader, subject: string): readonly string[] {
  return nestedAnnotations(value, 'JoinColumn').flatMap((join) => {
    const name = named(join.args.get('name'), subject);
    return name === undefined ? [] : [name];
  });
}

function readMembers(
  type: JvmClass,
  language: JvmFile['language'],
  named: NameReader,
  file: string,
): Pick<JpaType, 'fields' | 'relations' | 'embedded' | 'elementCollections' | 'joinTables' | 'implicitJoins' | 'inverseSides' | 'foreignColumns' | 'attributes'> {
  const foreignColumns: { targetModel: string; column: string }[] = [];
  const fields: JpaColumn[] = [];
  const relations: KeyedRelation[] = [];
  const embedded: JpaEmbedded[] = [];
  const elementCollections: string[] = [];
  const joinTables: JpaJoinTable[] = [];
  const implicitJoins: JpaImplicitJoin[] = [];
  const inverseSides: { field: string; target: string; mappedBy: string }[] = [];
  const attributes: { attribute: string; column: string }[] = [];

  for (const member of type.fields) {
    if (member.modifiers.some((modifier) => modifier === 'static' || modifier === 'transient' || modifier === 'const')) continue;
    const annotations = fieldAnnotations(member);
    const annotated = new Map(annotations.map((annotation) => [annotation.name, annotation]));
    if ([...NOT_A_COLUMN].some((name) => annotated.has(name))) continue;

    const declaredType = member.type.replace(/\?$/, '');
    if (annotated.has('Embedded') || annotated.has('EmbeddedId')) {
      embedded.push({
        field: member.name,
        type: simpleName(declaredType),
        isId: annotated.has('EmbeddedId'),
        overrides: readOverrides(annotations, named, member.name),
      });
      continue;
    }
    if (annotated.has('ElementCollection')) {
      elementCollections.push(member.name);
      continue;
    }

    const hasNotNull = annotations.some((annotation) => NOT_NULL_ANNOTATIONS.has(annotation.name));
    const relationAnnotation = annotations.find((annotation) => RELATION_CARDINALITY.has(annotation.name));
    if (relationAnnotation !== undefined) {
      const target = (() => {
        const explicit = relationAnnotation.args.get('targetEntity');
        return explicit?.kind === 'class' ? explicit.name : relationTarget(declaredType);
      })();
      const cardinality = RELATION_CARDINALITY.get(relationAnnotation.name) as NonNullable<SchemaRelation['cardinality']>;
      const join = annotated.get('JoinColumn');
      const joinName = named(join?.args.get('name'), `join column of '${member.name}'`);
      const mappedBy = relationAnnotation.args.has('mappedBy');
      const mappedByName = literalOf(relationAnnotation.args.get('mappedBy'));
      if (mappedByName !== undefined) inverseSides.push({ field: member.name, target, mappedBy: mappedByName });
      const ownsColumn = relationAnnotation.name === 'ManyToOne' || relationAnnotation.name === 'OneToOne';
      const required =
        booleanOf(join?.args.get('nullable')) === false ||
        booleanOf(relationAnnotation.args.get('optional')) === false ||
        hasNotNull;
      // Only the owning side of a to-one relation has a column in this table.
      if (ownsColumn && !mappedBy && joinName !== undefined) {
        fields.push({
          name: joinName,
          type: declaredType,
          nullable: !required,
          ...(annotated.has('Id') ? { isPrimaryKey: true } : {}),
          ...(booleanOf(join?.args.get('unique')) === true ? { isUnique: true } : {}),
        });
      } else if (ownsColumn && !mappedBy && join?.args.has('name') !== true && !annotated.has('JoinTable') && !annotated.has('MapsId')) {
        // No name written: JPA names it `<field>_<referenced key column>`, which
        // needs the target's key, known only once every class is read.
        implicitJoins.push({
          field: member.name,
          target,
          type: declaredType,
          required,
          isPrimaryKey: annotated.has('Id'),
          isUnique: booleanOf(join?.args.get('unique')) === true || relationAnnotation.name === 'OneToOne',
        });
      }
      if (relationAnnotation.name === 'OneToMany' && joinName !== undefined && !mappedBy) {
        foreignColumns.push({ targetModel: target, column: joinName });
      }
      const usesJoinTable =
        !mappedBy &&
        (relationAnnotation.name === 'ManyToMany' ||
          annotated.has('JoinTable') ||
          (relationAnnotation.name === 'OneToMany' && join === undefined));
      relations.push({
        field: member.name,
        targetModel: target,
        cardinality,
        key: {
          kind: 'navigation',
          collection: cardinality.endsWith('to-many'),
          source: { file, line: member.line },
          ...(mappedByName === undefined ? {} : { inverse: mappedByName }),
          ...keyPlace(),
        },
      });
      /** Which table stores this association, and in which columns when they are written. */
      function keyPlace(): Partial<NonNullable<KeyedRelation['key']>> {
        if (cardinality === 'many-to-many') return { keySide: 'join-table' };
        // The join table of a one-to-many holds each target once: still one-to-many.
        if (usesJoinTable) return cardinality === 'one-to-many' ? { keySide: 'join-table', unique: true } : {};
        if (mappedBy) return { keySide: 'target' };
        if (!ownsColumn) return joinName === undefined ? { keySide: 'target' } : { keySide: 'target', columns: [joinName] };
        const several = annotations.filter((annotation) => annotation.name === 'JoinColumn');
        const composite = several.length > 1
          ? several.flatMap((item) => named(item.args.get('name'), `join column of '${member.name}'`) ?? [])
          : joinColumnNames(annotated.get('JoinColumns')?.args.get('value'), named, `join column of '${member.name}'`);
        const columns = composite.length > 1 ? composite : joinName === undefined ? undefined : [joinName];
        return {
          keySide: 'source',
          ...(columns === undefined ? { ownsUnnamedKey: true } : { columns }),
          optional: !required,
          ...(cardinality === 'one-to-one' ? { unique: true } : {}),
        };
      }
      if (usesJoinTable) {
        const joinTable = annotated.get('JoinTable');
        const name = named(joinTable?.args.get('name'), `join table of '${member.name}'`);
        joinTables.push({
          field: member.name,
          target,
          line: member.line,
          ...(name === undefined ? {} : { name }),
          joinColumns: joinColumnNames(joinTable?.args.get('joinColumns'), named, `join table column of '${member.name}'`),
          inverseJoinColumns: joinColumnNames(joinTable?.args.get('inverseJoinColumns'), named, `join table column of '${member.name}'`),
        });
      }
      continue;
    }

    const column = annotated.get('Column');
    const columnName = named(column?.args.get('name'), `column of '${member.name}'`);
    const isKotlinPrimitive = language === 'kotlin' && !member.type.endsWith('?') && KOTLIN_PRIMITIVES.has(declaredType);
    const defaultValue = literalOf(annotated.get('ColumnDefault')?.args.get('value'));
    attributes.push({ attribute: member.name, column: columnName ?? snakeCase(member.name) });
    fields.push({
      name: columnName ?? snakeCase(member.name),
      type: declaredType,
      nullable: !(hasNotNull || booleanOf(column?.args.get('nullable')) === false || JAVA_PRIMITIVES.has(declaredType) || isKotlinPrimitive),
      ...(annotated.has('Id') ? { isPrimaryKey: true } : {}),
      ...(booleanOf(column?.args.get('unique')) === true ? { isUnique: true } : {}),
      ...(defaultValue === undefined ? {} : { defaultValue }),
      ...(columnName === undefined ? { derived: true } : {}),
    });
  }

  return { fields, relations, embedded, elementCollections, joinTables, implicitJoins, inverseSides, foreignColumns, attributes };
}

/** Spring Boot's physical naming: `emailAddress` -> `email_address`, `HTTPCode` -> `http_code`. */
export function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}
