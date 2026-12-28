import { literalOf, simpleTypeName } from '../csharp-tree.js';
import type { FluentConfig, FluentRelation } from './efcore-fluent.js';
import type { EfClass, EfProperty } from './efcore-scan.js';
import type { KeyedRelation } from './types.js';

/**
 * Which foreign key an EF Core navigation stands for.
 *
 * EF looks at the fluent configuration, then the `[ForeignKey]` and
 * `[InverseProperty]` attributes, then property names. The same order is
 * followed here; where none of them settles it, the key is left unnamed.
 */

export interface KeyedEntity {
  readonly name: string;
  readonly cls: EfClass;
  readonly config: FluentConfig;
  readonly properties: readonly EfProperty[];
}

interface Navigation {
  readonly target: string;
  readonly collection: boolean;
}

export interface NavigationKeyInput {
  readonly entity: KeyedEntity;
  readonly property: EfProperty;
  readonly navigation: Navigation;
  readonly other: KeyedEntity | undefined;
  readonly cardinality: NonNullable<KeyedRelation['cardinality']>;
  readonly navigationTarget: (type: string) => Navigation | undefined;
  /** Database column of a property, declared or shadow. */
  readonly columnOf: (entity: KeyedEntity, property: string) => string;
  readonly keyNames: (entity: KeyedEntity) => ReadonlySet<string>;
  /** Whether a reference type written without `?` is required at this property. */
  readonly nullableContext: (property: EfProperty) => boolean;
}

export function navigationKey(input: NavigationKeyInput): NonNullable<KeyedRelation['key']> {
  const { entity, property, navigation, other, cardinality, navigationTarget, columnOf } = input;
  const own = entity.config.relations.find((relation) => relation.property === property.name);
  const theirs = own === undefined
    ? other?.config.relations.find(
        (relation) =>
          relation.inverseProperty === property.name &&
          navigationTarget(other.properties.find((item) => item.name === relation.property)?.type ?? relation.targetType ?? '')?.target === entity.name,
      )
    : undefined;
  const fluent = own ?? theirs;
  const inverse =
    fluent === undefined ? conventionalInverse(input) : own === undefined ? theirs?.property : own.inverseProperty;
  const base = {
    kind: 'navigation' as const,
    collection: navigation.collection,
    source: { file: property.file, line: property.line },
    ...(inverse === undefined ? {} : { inverse }),
  };
  if (cardinality === 'many-to-many') {
    return { ...base, keySide: 'join-table', ...(fluent?.through === undefined ? {} : { through: fluent.through }) };
  }

  const onThis = keyProperties(input, entity, other, property.name, inverse, fluent);
  const onOther = other === undefined ? undefined : keyProperties(input, other, entity, inverse, property.name, fluent);
  const side =
    cardinality === 'many-to-one'
      ? 'source'
      : cardinality === 'one-to-many'
        ? 'target'
        : dependentOf(fluent, entity, other) ??
          (onThis !== undefined && onOther === undefined ? 'source' : onThis === undefined && onOther !== undefined ? 'target' : undefined);
  if (side === undefined) return base;
  const holder = side === 'source' ? entity : other;
  const names = side === 'source' ? onThis : onOther;
  const required = fluent?.required;
  return {
    ...base,
    keySide: side,
    ...(holder === undefined || names === undefined
      ? side === 'source' ? { ownsUnnamedKey: true } : {}
      : { columns: names.map((name) => columnOf(holder, name)) }),
    ...(side === 'source' && cardinality === 'one-to-one' ? { unique: true } : {}),
    ...(side === 'source' ? stateOptional(required === undefined ? isOptional(input, names !== undefined) : !required) : {}),
    // `IsRequired()` on the relationship decides the column, whatever its type says.
    ...(required === undefined ? {} : { nullable: !required }),
  };
}

/** `HasForeignKey<Order>(...)` names the dependent end of a one-to-one. */
function dependentOf(fluent: FluentRelation | undefined, entity: KeyedEntity, other: KeyedEntity | undefined): 'source' | 'target' | undefined {
  const dependent = fluent?.dependent === undefined ? undefined : simpleTypeName(fluent.dependent);
  if (dependent === undefined || entity === other) return undefined;
  return dependent === entity.name ? 'source' : dependent === other?.name ? 'target' : undefined;
}

/** `[InverseProperty]` on either end, or the only navigation each way. */
function conventionalInverse({ entity, property, navigation, other, navigationTarget }: NavigationKeyInput): string | undefined {
  if (other === undefined) return undefined;
  const written = attributeNames(property, 'InverseProperty')[0];
  if (written !== undefined) return written;
  const back = other.properties.filter((item) => navigationTarget(item.type)?.target === entity.name);
  const named = back.find((item) => attributeNames(item, 'InverseProperty')[0] === property.name);
  if (named !== undefined) return named.name;
  if (entity === other) return undefined;
  const forth = entity.properties.filter((item) => navigationTarget(item.type)?.target === navigation.target);
  const [only] = back;
  if (forth.length !== 1 || back.length !== 1 || only === undefined) return undefined;
  // The other end may already be configured as something else.
  const taken = other.config.relations.some((relation) => relation.property === only.name) || attributeNames(only, 'InverseProperty').length > 0;
  return taken ? undefined : only.name;
}

/** The properties of `dependent` that hold the key to `principal`, when the source or a convention names them. */
function keyProperties(
  { navigationTarget, keyNames }: NavigationKeyInput,
  dependent: KeyedEntity,
  principal: KeyedEntity | undefined,
  /** The navigation on the dependent and the one on the principal. */
  navigation: string | undefined,
  inverse: string | undefined,
  fluent: FluentRelation | undefined,
): readonly string[] | undefined {
  if (fluent?.foreignKey !== undefined) {
    const onDependent = fluent.dependent === undefined || simpleTypeName(fluent.dependent) === dependent.name;
    return onDependent ? fluent.foreignKey : undefined;
  }
  const property = (name: string | undefined): EfProperty | undefined => dependent.properties.find((item) => item.name === name);
  const isColumn = (name: string): boolean => {
    const found = property(name);
    return found !== undefined && navigationTarget(found.type) === undefined;
  };
  // On a navigation the attribute names the key; on a key it names the navigation.
  const reference = property(navigation);
  for (const holder of [reference, principal?.properties.find((item) => item.name === inverse)]) {
    const names = holder === undefined ? [] : attributeNames(holder, 'ForeignKey');
    if (names.length > 0 && names.every(isColumn)) return names;
  }
  if (navigation !== undefined) {
    const marked = dependent.properties.filter((item) => isColumn(item.name) && attributeNames(item, 'ForeignKey').includes(navigation));
    if (marked.length > 0) return marked.map((item) => item.name);
  }
  if (principal === undefined) return undefined;

  const keys = [...keyNames(principal)];
  if (keys.length > 1) return undefined;
  const find = (prefix: string): string | undefined => {
    const wanted = [`${prefix}${keys[0] ?? 'Id'}`, `${prefix}Id`].map((name) => name.toLowerCase());
    return wanted.map((name) => dependent.properties.find((item) => item.name.toLowerCase() === name && isColumn(item.name))?.name).find((name) => name !== undefined);
  };
  const byNavigation = navigation === undefined ? undefined : find(navigation);
  if (byNavigation !== undefined) return [byNavigation];
  // `CustomerId` belongs to whichever navigation points at Customer, when only one does.
  const pointing = dependent.properties.filter((item) => navigationTarget(item.type)?.target === principal.name);
  const incoming = principal.properties.filter((item) => navigationTarget(item.type)?.target === dependent.name);
  const byType = pointing.length <= 1 && incoming.length <= 1 && dependent !== principal ? find(principal.name) : undefined;
  return byType === undefined ? undefined : [byType];
}

/** The string arguments of an attribute: `[ForeignKey("OrderId, LineNo")]`, `[ForeignKey(nameof(OrderId))]`. */
function attributeNames(property: EfProperty, name: string): readonly string[] {
  const argument = property.attributes.find((item) => item.name === name)?.args.find((item) => item.name === undefined);
  if (argument === undefined || (argument.expr.kind !== 'nameof' && argument.expr.kind !== 'literal')) return [];
  return (literalOf(argument.expr) ?? '').split(',').map((part) => part.trim()).filter((part) => /^\w+$/.test(part));
}

/**
 * What the navigation says about the related row being absent. With a key
 * property to read, `Buyer?` says nothing: it is how code marks a navigation
 * that may not have been loaded. Without one, EF makes its column nullable
 * unless the navigation is required.
 */
function isOptional({ property, nullableContext }: NavigationKeyInput, keyRead: boolean): boolean | undefined {
  if (property.attributes.some((item) => item.name === 'Required')) return false;
  if (!property.type.endsWith('?') && nullableContext(property)) return false;
  return keyRead ? undefined : true;
}

function stateOptional(optional: boolean | undefined): { optional?: boolean } {
  return optional === undefined ? {} : { optional };
}
