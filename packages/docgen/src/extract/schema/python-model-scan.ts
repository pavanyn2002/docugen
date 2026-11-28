import type { SchemaField, SchemaRelation } from '../../types/entries.js';
import { readPythonImports, stripPythonComments } from '../endpoints/python.js';

/**
 * The first of two passes over Python model files.
 *
 * Whether a class is a model, and of which ORM, often cannot be decided from
 * the class alone: `class Article(TimestampedModel)` is a Django model only
 * because of a class in another file. So this pass records every class and its
 * attributes without judging them, and the second pass (python-models.ts)
 * classifies them once all files have been read.
 */

export interface RawAttribute {
  readonly name: string;
  /** Text after the colon: `so.Mapped[int]`, `str | None`. */
  readonly annotation?: string;
  /** Text after the equals sign, joined across lines. */
  readonly expression?: string;
}

export interface RawClass {
  readonly file: string;
  readonly className: string;
  readonly startLine: number;
  /** Positional bases as written: `models.Model`, `db.Model`, `UserBase`. */
  readonly bases: readonly string[];
  /** True for SQLModel's `class User(UserBase, table=True)`. */
  readonly declaresTable: boolean;
  readonly attributes: readonly RawAttribute[];
  /** `__tablename__` or Django's `db_table`. */
  readonly tableName?: string;
  readonly appLabel?: string;
  /** Django `abstract = True` / `proxy = True`, or SQLAlchemy `__abstract__ = True`. */
  readonly createsNoTable: boolean;
  /** The file's imports, name to module: which `OwnerMixin` a base means. */
  readonly imports?: ReadonlyMap<string, string>;
}

const CLASS_HEADER = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?\s*:/;
/** `class Order(` with its bases continuing on the following lines. */
const OPEN_CLASS_HEADER = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const ATTRIBUTE_START = /^\s*[A-Za-z_][A-Za-z0-9_]*\s*[:=]/;
const ATTRIBUTE =
  /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([^=]+?))?\s*(?:=(?!=)\s*([\s\S]+))?$/;
const TABLE_NAME = /^\s*__tablename__\s*=\s*["']([^"']+)["']/;
const DB_TABLE = /^\s*db_table\s*=\s*["']([^"']+)["']/;
const APP_LABEL = /^\s*app_label\s*=\s*["']([^"']+)["']/;
const NO_TABLE_META = /^\s*(?:abstract|proxy)\s*=\s*True\b/;
const SQLALCHEMY_ABSTRACT = /^\s*__abstract__\s*=\s*True\b/;

export function scanPythonClasses(file: string, rawContents: string): readonly RawClass[] {
  const stripped = stripPythonComments(rawContents.replace(/\r\n/g, '\n'));
  const lines = stripped.split('\n');
  const imports = readPythonImports(stripped);
  const classes: RawClass[] = [];

  let index = 0;
  while (index < lines.length) {
    // A header whose bases wrap (formatters do this once the list is long):
    //   class Order(
    //       MetadataMixin, RecordModel
    //   ):
    // Polar declares `orders`, `products` and `checkouts` this way. Join the
    // lines until the brackets balance so the header reads as one line; the
    // class still starts at the `class` line and its body after the `):`.
    let headerText = lines[index] as string;
    let headerEnd = index;
    if (OPEN_CLASS_HEADER.test(headerText)) {
      while (unbalanced(headerText) && headerEnd + 1 < lines.length) {
        headerEnd += 1;
        headerText += ` ${(lines[headerEnd] as string).trim()}`;
      }
    }
    const header = matchClassHeader(headerText);
    if (header === null) {
      index += 1;
      continue;
    }

    const classIndent = header.indent;
    const headerArgs = splitTopLevelCommas(header.args);
    const startLine = index + 1;
    index = headerEnd;

    const attributes: RawAttribute[] = [];
    let tableName: string | undefined;
    let appLabel: string | undefined;
    let createsNoTable = false;
    let bodyIndent: number | undefined;

    index += 1;
    while (index < lines.length) {
      const line = lines[index] as string;
      if (line.trim().length === 0) {
        index += 1;
        continue;
      }
      const lineIndent = line.length - line.trimStart().length;
      // Dedent to or past the class header ends the body.
      if (lineIndent <= classIndent) break;
      bodyIndent ??= lineIndent;

      const explicitTable = TABLE_NAME.exec(line) ?? DB_TABLE.exec(line);
      if (explicitTable?.[1] !== undefined) {
        tableName = explicitTable[1];
        index += 1;
        continue;
      }
      const declaredLabel = APP_LABEL.exec(line);
      if (declaredLabel?.[1] !== undefined) {
        appLabel = declaredLabel[1];
        index += 1;
        continue;
      }
      if (NO_TABLE_META.test(line) || SQLALCHEMY_ABSTRACT.test(line)) {
        createsNoTable = true;
        index += 1;
        continue;
      }

      // Anything deeper than the class body is a method or a nested class.
      // Reading `self.x = ...` or `ordering = [...]` as a column would invent
      // columns the table does not have.
      if (lineIndent > bodyIndent || !ATTRIBUTE_START.test(line)) {
        index += 1;
        continue;
      }

      // A declaration can span lines; gather until brackets balance.
      let statement = line;
      let cursor = index;
      while (unbalanced(statement) && cursor + 1 < lines.length) {
        cursor += 1;
        statement += ` ${(lines[cursor] as string).trim()}`;
      }
      index = cursor + 1;

      const match = ATTRIBUTE.exec(statement);
      if (match === null) continue;
      const name = match[1] as string;
      const annotation = match[2]?.trim();
      const expression = match[3]?.trim();
      if (name.startsWith('__')) continue;
      if (annotation === undefined && expression === undefined) continue;

      attributes.push({
        name,
        ...(annotation === undefined || annotation === '' ? {} : { annotation }),
        ...(expression === undefined ? {} : { expression }),
      });
    }

    classes.push({
      file,
      className: header.name,
      startLine,
      bases: headerArgs
        .filter((arg) => !/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(arg))
        // A type parameter on a base (`Base[T]`) is for the type checker only.
        .map((arg) => arg.replace(/\s*\[[\s\S]*\]\s*$/, '')),
      declaresTable: headerArgs.some((arg) => /^table\s*=\s*True$/.test(arg)),
      attributes,
      ...(tableName === undefined ? {} : { tableName }),
      ...(appLabel === undefined ? {} : { appLabel }),
      createsNoTable,
      ...(imports.size === 0 ? {} : { imports }),
    });
  }

  return classes;
}

/**
 * Matches a class header, reading its bases up to the bracket that closes
 * them: a joined header can hold calls (`declarative_base()`) that the
 * single-line pattern's `[^)]*` would stop inside.
 */
function matchClassHeader(text: string): { indent: number; name: string; args: string } | null {
  const simple = CLASS_HEADER.exec(text);
  if (simple !== null) {
    return {
      indent: (simple[1] as string).length,
      name: simple[2] as string,
      args: simple[3] ?? '',
    };
  }
  const open = OPEN_CLASS_HEADER.exec(text);
  if (open === null) return null;
  let depth = 1;
  let cursor = open[0].length;
  for (; cursor < text.length && depth > 0; cursor += 1) {
    const char = text[cursor];
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
  }
  if (depth !== 0 || !/^\s*:/.test(text.slice(cursor))) return null;
  return {
    indent: (open[1] as string).length,
    name: open[2] as string,
    args: text.slice(open[0].length, cursor - 1),
  };
}

function splitTopLevelCommas(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '[' || char === '(') depth += 1;
    else if (char === ']' || char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current.trim());
  return parts.filter((part) => part.length > 0);
}

function unbalanced(expression: string): boolean {
  let depth = 0;
  for (const char of expression) {
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
  }
  return depth > 0;
}

// ── field readers ────────────────────────────────────────────────────────────

/** What reading one attribute contributes to a model. */
export interface FieldReading {
  readonly field?: SchemaField;
  readonly relation?: SchemaRelation;
  /** Table or class name this attribute holds a foreign key to. */
  readonly foreignKeyTarget?: string;
  /** A `relationship()` whose direction needs the other class to decide. */
  readonly pendingTargetClass?: string;
}

const NOTHING: FieldReading = Object.freeze({});

/**
 * `models.CharField(...)`, `models.ForeignKey(...)`. Restricted to field classes:
 * `objects = models.Manager()` and `Status = models.TextChoices(...)` are
 * assignments in a model body too, and neither is a column.
 */
const DJANGO_FIELD = /^models\.([A-Za-z]*Field|ForeignKey)\s*\(([\s\S]*)$/;

export function isDjangoFieldExpression(expression: string | undefined): boolean {
  return expression !== undefined && DJANGO_FIELD.test(expression);
}

export function readDjangoField(attribute: RawAttribute): FieldReading {
  const django = DJANGO_FIELD.exec(attribute.expression ?? '');
  if (django === null) return NOTHING;
  const type = django[1] as string;
  const args = django[2] as string;

  const field: SchemaField = {
    name: attribute.name,
    type,
    nullable: /\bnull\s*=\s*True\b/.test(args),
    ...(/\bprimary_key\s*=\s*True\b/.test(args) ? { isPrimaryKey: true } : {}),
    ...(/\bunique\s*=\s*True\b/.test(args) ? { isUnique: true } : {}),
  };

  if (type !== 'ForeignKey' && type !== 'OneToOneField' && type !== 'ManyToManyField') {
    return { field };
  }
  const target = /^\s*["']?([A-Za-z_][A-Za-z0-9_.]*)["']?/.exec(args)?.[1];
  return {
    // A many-to-many lives in a join table; the model's own table has no such column.
    ...(type === 'ManyToManyField' ? {} : { field }),
    relation: {
      field: attribute.name,
      targetModel: target ?? 'unknown',
      cardinality:
        type === 'ManyToManyField'
          ? 'many-to-many'
          : type === 'OneToOneField'
            ? 'one-to-one'
            : 'many-to-one',
    },
  };
}

/** `Column(...)`, `db.Column(...)`, `so.mapped_column(...)`. */
const SQLALCHEMY_COLUMN = /^(?:[A-Za-z_]\w*\.)*(?:mapped_column|Column)\s*\(([\s\S]*)$/;
/**
 * `relationship("Item", ...)`, `relationship(Item, ...)`, `so.relationship(...)`.
 *
 * The unquoted alternative excludes an identifier followed by `=`, or
 * `relationship(back_populates="owner")` would be read as a relation to a class
 * named `back_populates`. The lookahead also forbids a further word character,
 * without which the match simply gives one back and lands on `back_populate`.
 */
const SQLALCHEMY_RELATIONSHIP =
  /^(?:[A-Za-z_]\w*\.)*relationship\s*\(\s*(?:["']([A-Za-z_][A-Za-z0-9_]*)["']|(?!lambda\b)([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_]|\s*=))?([\s\S]*)$/;
const MAPPED = /^(?:[A-Za-z_]\w*\.)*(Mapped|WriteOnlyMapped|DynamicMapped)\[([\s\S]*)\]$/;
const FOREIGN_KEY = /ForeignKey\s*\(\s*(?:["']([^"'.]+)|([A-Za-z_]\w*)\.)/;

export function readSqlAlchemyField(attribute: RawAttribute): FieldReading {
  const expression = attribute.expression ?? '';
  const mapped = MAPPED.exec(attribute.annotation ?? '');
  const annotated = mapped === null ? undefined : describeAnnotation(mapped[2] as string);

  const column = SQLALCHEMY_COLUMN.exec(expression);
  if (column !== null) {
    const args = column[1] as string;
    const foreignKey = FOREIGN_KEY.exec(args);
    const target = foreignKey?.[1] ?? foreignKey?.[2];
    const isPrimaryKey = /\bprimary_key\s*=\s*True\b/.test(args);

    const nullable = /\bnullable\s*=\s*False\b/.test(args) || isPrimaryKey
      ? false
      : /\bnullable\s*=\s*True\b/.test(args)
        ? true
        : // SQLAlchemy 2.0: `Mapped[str]` is NOT NULL, `Mapped[Optional[str]]` is not.
          (annotated?.optional ?? true);

    // `full = Column('full_name', String)`: the string is the column's real name.
    const explicitName = /^\s*["']([A-Za-z_]\w*)["']/.exec(args)?.[1];

    return {
      field: {
        name: explicitName ?? attribute.name,
        type: positionalColumnType(args) ?? annotated?.type ?? 'unknown',
        nullable,
        ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
        ...(/\bunique\s*=\s*True\b/.test(args) ? { isUnique: true } : {}),
      },
      ...(target === undefined
        ? {}
        : {
            relation: { field: attribute.name, targetModel: target, cardinality: 'many-to-one' as const },
            foreignKeyTarget: target,
          }),
    };
  }

  const relationship = SQLALCHEMY_RELATIONSHIP.exec(expression);
  if (relationship === null) return NOTHING;

  const targetClass = relationship[1] ?? relationship[2] ?? annotated?.identifier;
  if (targetClass === undefined) return NOTHING;
  const args = relationship[3] ?? '';

  // An association table and an explicit scalar are stated outright.
  if (/\bsecondary\s*=/.test(args)) {
    return { relation: { field: attribute.name, targetModel: targetClass, cardinality: 'many-to-many' } };
  }
  if (/\buselist\s*=\s*False\b/.test(args)) {
    return { relation: { field: attribute.name, targetModel: targetClass, cardinality: 'one-to-one' } };
  }
  // A typed annotation states the direction: a collection is the one side.
  if (mapped !== null && annotated !== undefined) {
    const many = mapped[1] !== 'Mapped' || annotated.collection;
    return {
      relation: {
        field: attribute.name,
        targetModel: targetClass,
        cardinality: many ? 'one-to-many' : 'many-to-one',
      },
    };
  }
  // Anything else needs the other class, so it is left for the cross-file pass.
  return {
    relation: { field: attribute.name, targetModel: targetClass },
    pendingTargetClass: targetClass,
  };
}

/** The column type when it is passed positionally: `Column("name", sa.String(64))`. */
function positionalColumnType(args: string): string | undefined {
  const withoutName = args.replace(/^\s*["'][^"']*["']\s*,?/, '');
  const first = /^\s*((?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*)\s*(=(?!=))?/.exec(withoutName);
  if (first === null || first[2] !== undefined) return undefined;
  const name = (first[1] as string).split('.').pop() as string;
  return name === 'ForeignKey' ? undefined : name;
}

const SQLMODEL_RELATIONSHIP = /^(?:[A-Za-z_]\w*\.)*Relationship\s*\(/;
const SQLMODEL_FIELD = /^(?:[A-Za-z_]\w*\.)*Field\s*\(([\s\S]*)$/;

/**
 * SQLModel: every annotated attribute of a `table=True` class is a column,
 * with or without `Field(...)`, unless it is a `Relationship(...)`.
 */
export function readSqlModelField(attribute: RawAttribute): FieldReading {
  if (attribute.annotation === undefined || attribute.name === 'model_config') return NOTHING;
  if (/^(?:typing\.)?ClassVar\b/.test(attribute.annotation)) return NOTHING;

  const annotated = describeAnnotation(attribute.annotation);
  const expression = attribute.expression ?? '';

  if (SQLMODEL_RELATIONSHIP.test(expression)) {
    if (annotated.identifier === undefined) return NOTHING;
    return {
      relation: {
        field: attribute.name,
        targetModel: annotated.identifier,
        cardinality: annotated.collection ? 'one-to-many' : 'many-to-one',
      },
    };
  }

  const args = SQLMODEL_FIELD.exec(expression)?.[1] ?? '';
  const isPrimaryKey = /\bprimary_key\s*=\s*True\b/.test(args);
  const foreignKey = /\bforeign_key\s*=\s*["']([^"'.]+)/.exec(args)?.[1];
  const nullable = /\bnullable\s*=\s*False\b/.test(args) || isPrimaryKey
    ? false
    : /\bnullable\s*=\s*True\b/.test(args) || annotated.optional;

  return {
    field: {
      name: attribute.name,
      type: annotated.type,
      nullable,
      ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
      ...(/\bunique\s*=\s*True\b/.test(args) ? { isUnique: true } : {}),
    },
    ...(foreignKey === undefined
      ? {}
      : {
          relation: { field: attribute.name, targetModel: foreignKey, cardinality: 'many-to-one' as const },
          foreignKeyTarget: foreignKey,
        }),
  };
}

interface AnnotationShape {
  /** The annotation with its Optional wrapper removed: `str`, `uuid.UUID`. */
  readonly type: string;
  readonly optional: boolean;
  readonly collection: boolean;
  /** The class the annotation names, for a relationship target. */
  readonly identifier?: string;
}

function describeAnnotation(raw: string): AnnotationShape {
  let text = raw.trim();
  let optional = false;
  let collection = false;

  for (;;) {
    const union = /^(.*?)\s*\|\s*None$/.exec(text) ?? /^None\s*\|\s*(.*)$/.exec(text);
    if (union !== null) {
      optional = true;
      text = (union[1] as string).trim();
      continue;
    }
    const wrapped = /^(?:typing\.)?(Optional|List|list|Sequence|Set|set)\[([\s\S]*)\]$/.exec(text);
    if (wrapped === null) break;
    if (wrapped[1] === 'Optional') optional = true;
    else collection = true;
    text = (wrapped[2] as string).trim();
  }

  const unquoted = text.replace(/^["']|["']$/g, '');
  const identifier = /^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)$/.exec(unquoted)?.[1];
  return {
    type: unquoted === '' ? 'unknown' : unquoted,
    optional,
    collection,
    ...(identifier === undefined ? {} : { identifier }),
  };
}

// ── SQLAlchemy Core tables ───────────────────────────────────────────────────

export interface RawCoreTable {
  readonly file: string;
  readonly tableName: string;
  readonly startLine: number;
  /** One attribute per `Column('name', ...)`, shaped so the ORM column reader applies. */
  readonly columns: readonly RawAttribute[];
}

const CORE_TABLE = /^[ \t]*[A-Za-z_]\w*[ \t]*=[ \t]*(?:[A-Za-z_]\w*\.)*Table[ \t]*\(\s*["']([A-Za-z_]\w*)["']/gm;
const CORE_COLUMN = /(?:[A-Za-z_]\w*\.)*Column\s*\(\s*["']([A-Za-z_]\w*)["']\s*,?/g;

/**
 * `followers = sa.Table('followers', metadata, sa.Column('follower_id', ...))`.
 *
 * Association tables are usually declared this way rather than as a class, so a
 * reader that only sees classes documents a many-to-many relation whose join
 * table is missing from the schema.
 */
export function scanCoreTables(file: string, rawContents: string): readonly RawCoreTable[] {
  const contents = stripPythonComments(rawContents.replace(/\r\n/g, '\n'));
  const tables: RawCoreTable[] = [];

  CORE_TABLE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CORE_TABLE.exec(contents)) !== null) {
    const open = contents.indexOf('(', match.index);
    const body = balancedBody(contents, open);
    if (body === undefined) continue;

    const columns: RawAttribute[] = [];
    CORE_COLUMN.lastIndex = 0;
    let column: RegExpExecArray | null;
    while ((column = CORE_COLUMN.exec(body)) !== null) {
      const argsStart = column.index + column[0].length;
      const callOpen = body.indexOf('(', column.index);
      const call = balancedBody(body, callOpen);
      if (call === undefined) continue;
      const rest = body.slice(argsStart, callOpen + 1 + call.length);
      columns.push({ name: column[1] as string, expression: `Column(${rest})` });
    }

    tables.push({
      file,
      tableName: match[1] as string,
      startLine: contents.slice(0, match.index).split('\n').length,
      columns,
    });
  }
  return tables;
}

/** Text between the parenthesis at `open` and its match, or undefined when unbalanced. */
function balancedBody(text: string, open: number): string | undefined {
  if (open < 0) return undefined;
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return undefined;
}
