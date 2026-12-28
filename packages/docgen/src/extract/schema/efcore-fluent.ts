import type { SchemaRelation } from '../../types/entries.js';
import { literalOf } from '../csharp-tree.js';
import type { StringExpr } from '../csharp-tree.js';
import type { EfConfigScope, FluentArg, FluentLink } from './efcore-scan.js';

/**
 * What the fluent API says about one entity.
 *
 * Each call chain is read link by link, for the handful of calls that change a
 * table's shape. A call whose argument is not a literal or a simple member
 * lambda is recorded as unresolved rather than interpreted.
 */

type Cardinality = NonNullable<SchemaRelation['cardinality']>;

export interface FluentRelation {
  readonly property?: string;
  readonly cardinality: Cardinality;
  /** The navigation on the other entity, and the cardinality seen from there. */
  readonly inverseProperty?: string;
  readonly inverseCardinality: Cardinality;
  /** `HasOne<Buyer>()`: the other entity, when no navigation names it. */
  readonly targetType?: string;
  /** Key properties from `HasForeignKey(...)`, and the entity `HasForeignKey<T>` says they are on. */
  readonly foreignKey?: readonly string[];
  readonly dependent?: string;
  /** `IsRequired(...)` on the relationship. */
  readonly required?: boolean;
  /** Entity or table from `UsingEntity<T>()` / `UsingEntity("name")`. */
  readonly through?: string;
}

export interface UnresolvedName {
  /** As written, whitespace collapsed. */
  readonly expression: string;
  /** The same expression, to evaluate once the repository's constants are known. */
  readonly expr: StringExpr;
  readonly file: string;
  readonly line: number;
}

export interface FluentConfig {
  readonly tableName?: string;
  readonly isView: boolean;
  /** Table-name expressions that were not string literals. */
  readonly unresolvedNames: readonly UnresolvedName[];
  readonly key?: readonly string[];
  readonly hasNoKey: boolean;
  readonly ignored: ReadonlySet<string>;
  readonly owned: ReadonlySet<string>;
  readonly columnNames: ReadonlyMap<string, string>;
  /** Property → required (true) or optional (false), from `IsRequired(...)`. */
  readonly required: ReadonlyMap<string, boolean>;
  readonly indexes: readonly { readonly properties: readonly string[]; readonly unique: boolean; readonly partial?: boolean }[];
  readonly relations: readonly FluentRelation[];
  /** Columns mapped by string name only, with the type when the call states it. */
  readonly declaredByName: readonly { readonly name: string; readonly type?: string }[];
}

const CARDINALITY: Readonly<Record<string, readonly [Cardinality, Cardinality]>> = Object.freeze({
  OneMany: ['many-to-one', 'one-to-many'],
  OneOne: ['one-to-one', 'one-to-one'],
  ManyOne: ['one-to-many', 'many-to-one'],
  ManyMany: ['many-to-many', 'many-to-many'],
});

/** A property named by `x => x.Name` or, where EF accepts it, `"Name"`. */
function propertyName(arg: FluentArg | undefined, allowString: boolean): string | undefined {
  if (arg === undefined) return undefined;
  if (arg.kind === 'member') return arg.member;
  if (allowString && arg.kind === 'string') {
    const value = literalOf(arg.expr);
    return value !== undefined && /^\w+$/.test(value) ? value : undefined;
  }
  return undefined;
}

/** `true` unless the call says `(false)`: `IsRequired()`, `IsUnique(true)`. */
function flag(link: FluentLink): boolean | undefined {
  const [arg] = link.args;
  if (arg === undefined) return true;
  if (arg.kind !== 'bool') return undefined;
  return arg.text === 'true';
}

/** The calls after `HasOne(...).WithMany(...)` that describe the key. */
function relationKey(links: readonly FluentLink[]): Partial<FluentRelation> {
  const key = links.find((link) => link.name === 'HasForeignKey');
  const [first] = key?.args ?? [];
  const single = key?.args.length === 1 ? propertyName(first, true) : undefined;
  const foreignKey = first?.kind === 'members' ? first.members : single === undefined ? undefined : [single];
  const requiredCall = links.find((link) => link.name === 'IsRequired');
  const required = requiredCall === undefined ? undefined : flag(requiredCall);
  const using = links.find((link) => link.name === 'UsingEntity');
  const usingName = using?.args[0]?.kind === 'string' ? literalOf(using.args[0].expr) : undefined;
  const usingType = /^[\w.]+$/.test(using?.typeArgs ?? '') ? using?.typeArgs?.split('.').pop() : undefined;
  const through = usingName ?? usingType;
  return {
    ...(foreignKey === undefined || foreignKey.length === 0 ? {} : { foreignKey }),
    ...(key?.typeArgs === undefined ? {} : { dependent: key.typeArgs }),
    ...(required === undefined ? {} : { required }),
    ...(through === undefined ? {} : { through }),
  };
}

export function readFluentConfig(scopes: readonly EfConfigScope[]): FluentConfig {
  let tableName: string | undefined;
  let isView = false;
  let key: readonly string[] | undefined;
  let hasNoKey = false;
  const unresolvedNames: UnresolvedName[] = [];
  const ignored = new Set<string>();
  const owned = new Set<string>();
  const columnNames = new Map<string, string>();
  const required = new Map<string, boolean>();
  const indexes: { properties: readonly string[]; unique: boolean; partial?: boolean }[] = [];
  const relations: FluentRelation[] = [];
  const byName: { name: string; type?: string }[] = [];

  for (const scope of scopes) {
    for (const chain of scope.chains) {
      const { links } = chain;
      links.forEach((link, at) => {
        const rest = links.slice(at + 1);
        switch (link.name) {
          case 'ToTable':
          case 'ToView': {
            const [arg] = link.args;
            if (arg === undefined || (arg.name !== undefined && arg.name !== 'name')) break;
            // `ToTable(t => t.HasCheckConstraint(...))` configures the table without naming it.
            if (arg.kind === 'lambda' || arg.kind === 'member' || arg.kind === 'members') break;
            const literal = arg.kind === 'string' ? literalOf(arg.expr) : undefined;
            if (literal !== undefined) {
              tableName = literal;
              isView = link.name === 'ToView';
            } else if (arg.text !== '' && arg.text !== 'null') {
              unresolvedNames.push({ expression: arg.text, expr: arg.expr, file: scope.file, line: chain.line });
            }
            break;
          }
          case 'HasKey': {
            const [first] = link.args;
            if (first?.kind === 'members') key = first.members ?? [];
            else if (first?.kind === 'member') key = [first.member as string];
            else if (link.args.length > 0 && link.args.every((arg) => propertyName(arg, true) !== undefined)) {
              key = link.args.map((arg) => propertyName(arg, true) as string);
            }
            break;
          }
          case 'HasNoKey':
            hasNoKey = true;
            break;
          case 'Ignore': {
            const name = link.args.length === 1 ? propertyName(link.args[0], true) : undefined;
            if (name !== undefined) ignored.add(name);
            break;
          }
          case 'OwnsOne':
          case 'OwnsMany':
          case 'ComplexProperty': {
            const name = propertyName(link.args[0], false);
            if (name !== undefined) owned.add(name);
            break;
          }
          case 'Property': {
            const [arg] = link.args;
            const name = link.args.length === 1 ? propertyName(arg, true) : undefined;
            if (name === undefined) break;
            // `Property<int>("BuyerId")` maps a column that has no public property:
            // a shadow property, or a private field in a domain-driven model.
            if (arg?.kind === 'string' && !byName.some((item) => item.name === name)) {
              byName.push({ name, ...(link.typeArgs === undefined ? {} : { type: link.typeArgs }) });
            }
            for (const next of rest) {
              if (next.name === 'HasColumnName') {
                const column = next.args[0]?.kind === 'string' ? literalOf(next.args[0].expr) : undefined;
                if (column !== undefined && column !== '') columnNames.set(name, column);
              } else if (next.name === 'IsRequired') {
                const value = flag(next);
                if (value !== undefined) required.set(name, value);
              }
            }
            break;
          }
          case 'HasIndex': {
            const [first] = link.args;
            const properties =
              first?.kind === 'members'
                ? (first.members ?? [])
                : first?.kind === 'member'
                  ? [first.member as string]
                  : link.args.length > 0 && link.args.every((arg) => propertyName(arg, true) !== undefined)
                    ? link.args.map((arg) => propertyName(arg, true) as string)
                    : [];
            if (properties.length === 0) break;
            const uniqueCall = rest.find((next) => next.name === 'IsUnique');
            indexes.push({ properties, unique: uniqueCall !== undefined && flag(uniqueCall) === true, ...(rest.some((item) => item.name === 'HasFilter') ? { partial: true } : {}) });
            break;
          }
          case 'HasOne':
          case 'HasMany': {
            const next = links[at + 1];
            if (next === undefined || (next.name !== 'WithOne' && next.name !== 'WithMany')) break;
            // Only a member lambda, or nothing, identifies the navigations.
            if (link.args.length > 1 || next.args.length > 1) break;
            if (link.args.length === 1 && link.args[0]?.kind !== 'member') break;
            if (next.args.length === 1 && next.args[0]?.kind !== 'member') break;
            const [cardinality, inverseCardinality] = CARDINALITY[
              `${link.name.slice(3)}${next.name.slice(4)}`
            ] as readonly [Cardinality, Cardinality];
            const property = link.args[0]?.member;
            const inverseProperty = next.args[0]?.member;
            relations.push({
              ...(property === undefined ? {} : { property }),
              cardinality,
              ...(inverseProperty === undefined ? {} : { inverseProperty }),
              inverseCardinality,
              ...(link.typeArgs === undefined ? {} : { targetType: link.typeArgs }),
              ...relationKey(rest),
            });
            break;
          }
          default:
            break;
        }
      });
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
