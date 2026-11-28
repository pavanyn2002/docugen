import type { SchemaRelation } from '../../types/entries.js';
import type { EfConfigScope } from './efcore-scan.js';

/**
 * What the fluent API says about one entity.
 *
 * Each statement is read on its own, with patterns for the handful of calls
 * that change a table's shape. A call whose argument is not a literal or a
 * simple member lambda is recorded as unresolved rather than interpreted.
 */

type Cardinality = NonNullable<SchemaRelation['cardinality']>;

export interface FluentRelation {
  readonly property?: string;
  readonly cardinality: Cardinality;
  /** The navigation on the other entity, and the cardinality seen from there. */
  readonly inverseProperty?: string;
  readonly inverseCardinality: Cardinality;
}

export interface FluentConfig {
  readonly tableName?: string;
  readonly isView: boolean;
  /** Table-name expressions that were not string literals, as written. */
  readonly unresolvedNames: readonly { readonly expression: string; readonly file: string; readonly line: number }[];
  readonly key?: readonly string[];
  readonly hasNoKey: boolean;
  readonly ignored: ReadonlySet<string>;
  readonly owned: ReadonlySet<string>;
  readonly columnNames: ReadonlyMap<string, string>;
  /** Property → required (true) or optional (false), from `IsRequired(...)`. */
  readonly required: ReadonlyMap<string, boolean>;
  readonly indexes: readonly { readonly properties: readonly string[]; readonly unique: boolean }[];
  readonly relations: readonly FluentRelation[];
  /** Columns mapped by string name only, with the type when the call states it. */
  readonly declaredByName: readonly { readonly name: string; readonly type?: string }[];
}

const MEMBER = String.raw`\w+\s*=>\s*\w+\s*\.\s*(\w+)`;
const MEMBERS = String.raw`\w+\s*=>\s*new\s*\{([^}]*)\}`;
const GENERIC = String.raw`(?:<[^<>()]*>)?`;

// The name may be a call with its own parentheses: bitwarden writes
// `ToTable(nameof(Organization))`. Stopping at the first `)` captured
// `nameof(Organization`, which never evaluates, so every such table fell back
// to the pluralised DbSet name.
const TABLE = new RegExp(String.raw`\.\s*To(Table|View)\s*\(\s*((?:\w+\s*\([^()]*\)|[^,)])*)`);
const KEY = new RegExp(String.raw`\.\s*HasKey\s*\(\s*(?:${MEMBERS}|${MEMBER}|((?:"\w+"\s*,?\s*)+))\s*\)`);
const NO_KEY = /\.\s*HasNoKey\s*\(/;
const IGNORE = new RegExp(String.raw`\.\s*Ignore\s*\(\s*(?:${MEMBER}|"(\w+)")\s*\)`, 'g');
const OWNS = new RegExp(String.raw`\.\s*(?:OwnsOne|OwnsMany|ComplexProperty)\s*${GENERIC}\s*\(\s*${MEMBER}`, 'g');
const PROPERTY = new RegExp(
  String.raw`\.\s*Property\s*(?:<\s*([^<>()]+?)\s*>)?\s*\(\s*(?:${MEMBER}|"(\w+)")\s*\)([\s\S]*)$`,
);
const COLUMN_NAME = /\.\s*HasColumnName\s*\(\s*"([^"]+)"\s*\)/;
const REQUIRED = /\.\s*IsRequired\s*\(\s*(false|true)?\s*\)/;
const INDEX = new RegExp(String.raw`\.\s*HasIndex\s*\(\s*(?:${MEMBERS}|${MEMBER})\s*\)([\s\S]*)$`);
const RELATION = new RegExp(
  String.raw`\.\s*Has(One|Many)\s*${GENERIC}\s*\(\s*(?:${MEMBER})?\s*\)\s*\.\s*With(One|Many)\s*${GENERIC}\s*\(\s*(?:${MEMBER})?`,
);

const CARDINALITY: Readonly<Record<string, readonly [Cardinality, Cardinality]>> = Object.freeze({
  OneMany: ['many-to-one', 'one-to-many'],
  OneOne: ['one-to-one', 'one-to-one'],
  ManyOne: ['one-to-many', 'many-to-one'],
  ManyMany: ['many-to-many', 'many-to-many'],
});

/** `x.A, x.B` → `['A', 'B']`. */
function memberNames(list: string): readonly string[] {
  return [...list.matchAll(/\.\s*(\w+)/g)].map((match) => match[1] as string);
}

export function readFluentConfig(scopes: readonly EfConfigScope[]): FluentConfig {
  let tableName: string | undefined;
  let isView = false;
  let key: readonly string[] | undefined;
  let hasNoKey = false;
  const unresolvedNames: { expression: string; file: string; line: number }[] = [];
  const ignored = new Set<string>();
  const owned = new Set<string>();
  const columnNames = new Map<string, string>();
  const required = new Map<string, boolean>();
  const indexes: { properties: readonly string[]; unique: boolean }[] = [];
  const relations: FluentRelation[] = [];
  const byName: { name: string; type?: string }[] = [];

  for (const scope of scopes) {
    for (const statement of scope.statements) {
      const { code } = statement;

      const table = TABLE.exec(code);
      if (table !== null) {
        const expression = (table[2] as string).trim();
        const literal = /^(?:name\s*:\s*)?"([^"]+)"$/.exec(expression)?.[1];
        // `ToTable(t => t.HasCheckConstraint(...))` configures the table without naming it.
        if (literal !== undefined) {
          tableName = literal;
          isView = table[1] === 'View';
        } else if (expression !== '' && !/=>/.test(expression)) {
          unresolvedNames.push({ expression, file: scope.file, line: statement.line });
        }
      }

      const keyMatch = KEY.exec(code);
      if (keyMatch !== null) {
        key =
          keyMatch[1] !== undefined
            ? memberNames(keyMatch[1])
            : keyMatch[2] !== undefined
              ? [keyMatch[2]]
              : [...(keyMatch[3] ?? '').matchAll(/"(\w+)"/g)].map((match) => match[1] as string);
      }
      if (NO_KEY.test(code)) hasNoKey = true;

      for (const match of code.matchAll(IGNORE)) ignored.add((match[1] ?? match[2]) as string);
      for (const match of code.matchAll(OWNS)) owned.add(match[1] as string);

      const property = PROPERTY.exec(code);
      if (property !== null) {
        const name = (property[2] ?? property[3]) as string;
        const chain = property[4] as string;
        // `Property<int>("BuyerId")` maps a column that has no public property:
        // a shadow property, or a private field in a domain-driven model.
        if (property[3] !== undefined && !byName.some((item) => item.name === name)) {
          byName.push({ name, ...(property[1] === undefined ? {} : { type: property[1].replace(/\s+/g, '') }) });
        }
        const columnName = COLUMN_NAME.exec(chain)?.[1];
        if (columnName !== undefined) columnNames.set(name, columnName);
        const requiredCall = REQUIRED.exec(chain);
        if (requiredCall !== null) required.set(name, requiredCall[1] !== 'false');
      }

      const index = INDEX.exec(code);
      if (index !== null) {
        indexes.push({
          properties: index[1] !== undefined ? memberNames(index[1]) : [index[2] as string],
          unique: /\.\s*IsUnique\s*\(\s*(?:true)?\s*\)/.test(index[3] as string),
        });
      }

      const relation = RELATION.exec(code);
      if (relation !== null) {
        const [cardinality, inverseCardinality] = CARDINALITY[`${relation[1] as string}${relation[3] as string}`] as readonly [
          Cardinality,
          Cardinality,
        ];
        relations.push({
          ...(relation[2] === undefined ? {} : { property: relation[2] }),
          cardinality,
          ...(relation[4] === undefined ? {} : { inverseProperty: relation[4] }),
          inverseCardinality,
        });
      }
    }
  }

  return {
    ...(tableName === undefined ? {} : { tableName }),
    isView,
    unresolvedNames,
    ...(key === undefined ? {} : { key }),
    hasNoKey,
    ignored,
    owned,
    columnNames,
    required,
    indexes,
    relations,
    declaredByName: byName,
  };
}
