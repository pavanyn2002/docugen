import type { SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import {
  annotationArguments,
  arrayElements,
  matchingBracket,
  readJavaSource,
  snakeCase,
  stringLiteral,
} from '../java-source.js';
import type { JavaAnnotation, JavaSource, JavaTypeDecl } from '../java-source.js';
import { evaluateSpringPath, readSpringConstants } from '../endpoints/spring-constants.js';
import type { SpringConstants } from '../endpoints/spring-constants.js';

/**
 * Reads the JPA-relevant declarations out of one Java or Kotlin file.
 *
 * This half only records what a single class says about itself. What a table
 * finally contains depends on its superclasses, which usually live in other
 * files, so that is resolved separately (jpa.ts) once every class is known.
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
  readonly indexes: readonly SchemaIndex[];
  readonly fields: readonly SchemaField[];
  readonly relations: readonly SchemaRelation[];
  /** Field names whose columns live in an `@Embeddable` this reader does not expand. */
  readonly embedded: readonly string[];
  /** `@ElementCollection` fields: stored in a separate table that is not listed. */
  readonly elementCollections: readonly string[];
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
const JAVA_PRIMITIVES: ReadonlySet<string> = new Set([
  'boolean',
  'byte',
  'char',
  'double',
  'float',
  'int',
  'long',
  'short',
]);

const ROOM_IMPORT = /\bandroidx\.room\b/;
const JPA_IMPORT = /\b(?:jakarta|javax)\.persistence\b/;

/**
 * `sharedConstants` holds `Class.NAME` constants declared in other files, so
 * `@Table(name = Tables.USERS)` resolves to the name the database really uses.
 */
export function scanJpaTypes(
  file: string,
  contents: string,
  sharedConstants: SpringConstants = new Map(),
): readonly JpaType[] {
  const source = readJavaSource(file, contents);
  const constants = new Map([...sharedConstants, ...readSpringConstants(source)]);
  const isRoom = ROOM_IMPORT.test(source.masked) && !JPA_IMPORT.test(source.masked);
  const types: JpaType[] = [];

  for (const type of source.types) {
    const roleAnnotation = type.annotations.find((annotation) => ROLE_ANNOTATIONS.has(annotation.name));
    if (roleAnnotation === undefined) continue;

    if (isRoom && roleAnnotation.name === 'Entity') {
      types.push({
        file,
        name: type.name,
        line: type.line,
        role: 'room-entity',
        unresolvedNames: [],
        indexes: [],
        fields: [],
        relations: [],
        embedded: [],
        elementCollections: [],
        foreignColumns: [],
      });
      continue;
    }

    const unresolvedNames: JpaUnresolvedName[] = [];
    const named = (expression: string | undefined, subject: string): string | undefined => {
      if (expression === undefined) return undefined;
      const value = evaluateSpringPath(expression, constants);
      if (value === undefined) unresolvedNames.push({ subject, expression: compact(expression) });
      return value;
    };

    const tableExpression = annotationArguments(annotationOf(type, 'Table')?.args).get('name');
    const tableName = named(tableExpression, 'table');
    const entityName = named(annotationArguments(roleAnnotation.args).get('name'), 'entity');
    const inheritance = /\b(SINGLE_TABLE|JOINED|TABLE_PER_CLASS)\b/.exec(
      annotationOf(type, 'Inheritance')?.args ?? '',
    )?.[1];

    const members = readMembers(source, type, named);

    types.push({
      file,
      name: type.name,
      line: type.line,
      role: ROLE_ANNOTATIONS.get(roleAnnotation.name) as JpaRole,
      ...(type.superclass === undefined ? {} : { superclass: type.superclass }),
      ...(tableName === undefined ? {} : { tableName }),
      ...(tableExpression !== undefined && tableName === undefined ? { tableNameUnresolved: true } : {}),
      ...(entityName === undefined ? {} : { entityName }),
      ...(inheritance === undefined ? {} : { inheritance }),
      unresolvedNames,
      indexes: readIndexes(annotationOf(type, 'Table')?.args),
      ...members,
    });
  }

  return types;
}

/** Resolve a name expression, recording it as unresolved when that fails. */
type NameReader = (expression: string | undefined, subject: string) => string | undefined;

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function annotationOf(type: JavaTypeDecl, name: string): JavaAnnotation | undefined {
  return type.annotations.find((annotation) => annotation.name === name);
}

function literal(expression: string | undefined): string | undefined {
  return expression === undefined ? undefined : stringLiteral(expression);
}

/** `@Index(columnList = "a, b DESC")` and `@UniqueConstraint(columnNames = {"a", "b"})`. */
function readIndexes(tableArgs: string | undefined): readonly SchemaIndex[] {
  if (tableArgs === undefined) return [];
  const indexes: SchemaIndex[] = [];

  for (const match of tableArgs.matchAll(/@(Index|UniqueConstraint)\s*\(((?:[^()"]|"(?:[^"\\]|\\.)*")*)\)/g)) {
    const args = annotationArguments(match[2] as string);
    const name = literal(args.get('name'));
    const fields =
      match[1] === 'Index'
        ? (literal(args.get('columnList')) ?? '')
            .split(',')
            .map((column) => column.trim().split(/\s+/)[0] ?? '')
        : arrayElements(args.get('columnNames') ?? '').map((column) => literal(column) ?? '');
    const present = fields.filter((column) => column !== '');
    if (present.length === 0) continue;

    indexes.push({
      ...(name === undefined || name === '' ? {} : { name }),
      fields: present,
      ...(match[1] === 'UniqueConstraint' || args.get('unique') === 'true' ? { unique: true } : {}),
    });
  }
  return indexes;
}

interface Member {
  /** Declaration text with annotations and any initialiser block removed. */
  readonly text: string;
  readonly annotations: readonly JavaAnnotation[];
}

/**
 * Split a class body into its direct members.
 *
 * Java ends a field with `;` and opens a method or nested type with `{`, whose
 * whole block is skipped so a local variable is never mistaken for a field.
 * Kotlin has no terminator, so a newline ends a property once the line holds
 * something other than annotations.
 */
function splitMembers(source: JavaSource, type: JavaTypeDecl): readonly Member[] {
  if (type.bodyStart === undefined || type.bodyEnd === undefined) return [];
  const { flat } = source;
  const members: Member[] = [];
  let start = type.bodyStart + 1;
  let parens = 0;

  const emit = (end: number): void => {
    const annotations = source.annotations.filter(
      (annotation) => annotation.start >= start && annotation.end <= end,
    );
    let text = flat.slice(start, end);
    for (const annotation of annotations) {
      text =
        text.slice(0, annotation.start - start) +
        ' '.repeat(annotation.end - annotation.start) +
        text.slice(annotation.end - start);
    }
    if (text.trim() !== '') members.push({ text: text.replace(/\s+/g, ' ').trim(), annotations });
    start = end + 1;
  };

  const hasDeclaration = (end: number): boolean => {
    let text = flat.slice(start, end);
    for (const annotation of source.annotations) {
      if (annotation.start < start || annotation.end > end) continue;
      text =
        text.slice(0, annotation.start - start) +
        ' '.repeat(annotation.end - annotation.start) +
        text.slice(annotation.end - start);
    }
    return text.trim() !== '';
  };

  for (let i = start; i < type.bodyEnd; i += 1) {
    const char = flat[i];
    if (char === '(') parens += 1;
    else if (char === ')') parens = Math.max(0, parens - 1);
    else if (parens > 0) continue;
    else if (char === ';') emit(i);
    else if (char === '\n' && source.isKotlin && hasDeclaration(i)) emit(i);
    else if (char === '{') {
      const close = matchingBracket(flat, i);
      if (close === -1) break;
      // `= new ArrayList<>() {{ ... }}` or `= { 1, 2 }` is still one field: the
      // block is its initialiser, so keep reading to the terminator.
      const isInitialiser = flat.slice(start, i).includes('=');
      if (isInitialiser) {
        i = close;
        continue;
      }
      // A method, nested type or initialiser block: nothing in it is a member.
      i = close;
      start = close + 1;
    }
  }
  return members;
}

/** Modifiers, a type, then one or more declarators: `private int age, height = 0`. */
const JAVA_FIELD =
  /^((?:(?:public|protected|private|static|final|transient|volatile)\s+)*)([\w.]+(?:\s*<[^=]*>)?(?:\s*\[\s*\])*)\s+([A-Za-z_]\w*\s*(?:[=,][\s\S]*)?)$/;
const JAVA_DECLARATOR = /^([A-Za-z_]\w*)\s*(?:\[\s*\]\s*)*(?:=[\s\S]*)?$/;
const KOTLIN_PROPERTY =
  /^((?:(?:public|protected|private|internal|open|override|lateinit|final|const)\s+)*)(?:var|val)\s+([A-Za-z_]\w*)\s*:\s*([^=]+?)\s*(?:=[\s\S]*)?$/;

interface Declared {
  readonly modifiers: string;
  readonly type: string;
  readonly name: string;
}

/**
 * The variables one member declares. Java allows several per statement
 * (`private int age, height;`), each of which is its own column.
 */
function readDeclarations(text: string, isKotlin: boolean): readonly Declared[] {
  if (isKotlin) {
    const match = KOTLIN_PROPERTY.exec(text);
    if (match === null) return [];
    return [{ modifiers: match[1] as string, name: match[2] as string, type: (match[3] as string).trim() }];
  }
  // A parenthesis before any `=` is a method declared without a body.
  const head = text.split('=')[0] as string;
  if (head.includes('(')) return [];
  const match = JAVA_FIELD.exec(text);
  if (match === null) return [];
  const type = (match[2] as string)
    .replace(/\s+/g, ' ')
    .replace(/\s*([<>,])\s*/g, (_, mark: string) => (mark === ',' ? ', ' : mark));

  const declared: Declared[] = [];
  for (const declarator of splitDeclarators(match[3] as string)) {
    const name = JAVA_DECLARATOR.exec(declarator)?.[1];
    if (name !== undefined) declared.push({ modifiers: match[1] as string, type, name });
  }
  return declared;
}

/** Split `a = new HashMap<K, V>(), b` on the commas that separate variables. */
function splitDeclarators(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(' || char === '{' || char === '[' || char === '<') depth += 1;
    else if (char === ')' || char === '}' || char === ']' || char === '>') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts.filter((part) => part !== '');
}

function readMembers(
  source: JavaSource,
  type: JavaTypeDecl,
  named: NameReader,
): Pick<JpaType, 'fields' | 'relations' | 'embedded' | 'elementCollections' | 'foreignColumns'> {
  const foreignColumns: { targetModel: string; column: string }[] = [];
  const fields: SchemaField[] = [];
  const relations: SchemaRelation[] = [];
  const embedded: string[] = [];
  const elementCollections: string[] = [];

  const declarations = splitMembers(source, type).flatMap((member) =>
    readDeclarations(member.text, source.isKotlin).map((declared) => ({ member, declared })),
  );

  for (const { member, declared } of declarations) {
    if (/\b(?:static|transient|const)\b/.test(declared.modifiers)) continue;

    const annotated = new Map(member.annotations.map((annotation) => [annotation.name, annotation]));
    if (annotated.has('Transient')) continue;
    if (annotated.has('Embedded') || annotated.has('EmbeddedId')) {
      embedded.push(declared.name);
      continue;
    }
    if (annotated.has('ElementCollection')) {
      elementCollections.push(declared.name);
      continue;
    }

    const declaredType = declared.type.replace(/\?$/, '');
    const hasNotNull = member.annotations.some((annotation) => NOT_NULL_ANNOTATIONS.has(annotation.name));

    const relationAnnotation = member.annotations.find((annotation) => RELATION_CARDINALITY.has(annotation.name));
    if (relationAnnotation !== undefined) {
      const relationArgs = annotationArguments(relationAnnotation.args);
      const target = (
        /^([\w.]+)(?:\.class|::class)/.exec(relationArgs.get('targetEntity') ?? '')?.[1] ??
        relationTarget(declaredType)
      )
        .split('.')
        .pop() as string;
      relations.push({
        field: declared.name,
        targetModel: target,
        cardinality: RELATION_CARDINALITY.get(relationAnnotation.name) as NonNullable<SchemaRelation['cardinality']>,
      });

      // Only the owning side of a to-one relation has a column in this table,
      // and only an explicit @JoinColumn states what it is called.
      const join = annotationArguments(annotated.get('JoinColumn')?.args);
      const joinName = named(join.get('name'), `join column of '${declared.name}'`);
      const ownsColumn = relationAnnotation.name === 'ManyToOne' || relationAnnotation.name === 'OneToOne';
      if (ownsColumn && joinName !== undefined && !relationArgs.has('mappedBy')) {
        const required =
          join.get('nullable') === 'false' || relationArgs.get('optional') === 'false' || hasNotNull;
        fields.push({
          name: joinName,
          type: declaredType,
          nullable: !required,
          ...(annotated.has('Id') ? { isPrimaryKey: true } : {}),
          ...(join.get('unique') === 'true' ? { isUnique: true } : {}),
        });
      }
      if (relationAnnotation.name === 'OneToMany' && joinName !== undefined && !relationArgs.has('mappedBy')) {
        foreignColumns.push({ targetModel: target, column: joinName });
      }
      continue;
    }

    const column = annotationArguments(annotated.get('Column')?.args);
    fields.push({
      name: named(column.get('name'), `column of '${declared.name}'`) ?? snakeCase(declared.name),
      type: declaredType,
      nullable: !(hasNotNull || column.get('nullable') === 'false' || JAVA_PRIMITIVES.has(declaredType)),
      ...(annotated.has('Id') ? { isPrimaryKey: true } : {}),
      ...(column.get('unique') === 'true' ? { isUnique: true } : {}),
    });
  }

  return { fields, relations, embedded, elementCollections, foreignColumns };
}

/** `List<Pet>` → `Pet`, `Map<String, Pet>` → `Pet`, `Pet` → `Pet`. */
function relationTarget(type: string): string {
  const generic = /<([\s\S]*)>\s*$/.exec(type);
  if (generic === null) return type;
  const parts = (generic[1] as string).split(',');
  return (parts[parts.length - 1] as string).replace(/\b(?:out|in)\s+|\?\s*(?:extends|super)\s+|\?/g, '').trim();
}
