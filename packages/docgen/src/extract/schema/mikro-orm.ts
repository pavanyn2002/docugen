import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { SchemaEntry, SchemaField, SchemaIndex, SchemaRelation } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { literalString, parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { JS_SOURCE_GLOB, JS_TEST_GLOBS, literalText, propertyKey, stripWrappers } from './js-schema-sources.js';
import { EMPTY_RESULT, relationsOf } from './types.js';
import type { KeyedRelation, SchemaProvider, SchemaProviderContext, SchemaProviderResult } from './types.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * MikroORM entities declared with decorators.
 *
 * A decorator only counts when it is imported from a `@mikro-orm/*` package:
 * TypeORM uses the same `@Entity()` name, and reading one ORM's classes with
 * the other's rules documents columns that do not exist.
 *
 * MikroORM derives most database names by convention. Names it derives are
 * reproduced with its default (underscore) naming strategy and reported as
 * derived; a join column whose name depends on the target's primary key is
 * left out rather than guessed.
 */
export const mikroOrmProvider: SchemaProvider = {
  id: 'mikro-orm',
  name: 'MikroORM',

  async run(context: SchemaProviderContext): Promise<SchemaProviderResult> {
    const files = (
      await fg([JS_SOURCE_GLOB], {
        cwd: context.root,
        ignore: [...context.exclude, ...JS_TEST_GLOBS],
        onlyFiles: true,
      })
    )
      .map(toPosix)
      .sort(compareStrings);

    const classes: RawClass[] = [];
    const gaps: Gap[] = [];
    for (const relative of files) {
      let contents: string;
      try {
        contents = await readRepoText(path.join(context.root, relative));
      } catch {
        continue;
      }
      if (!contents.includes('@mikro-orm/')) continue;
      const scan = scanMikroOrmFile(relative, contents);
      classes.push(...scan.classes);
      gaps.push(...scan.gaps);
    }

    const built = buildMikroOrmSchema(classes);
    const allGaps = [...gaps, ...built.gaps];
    return built.entries.length === 0 && allGaps.length === 0 ? EMPTY_RESULT : { entries: built.entries, gaps: allGaps };
  },
};

const RELATIONS: Readonly<Record<string, NonNullable<SchemaRelation['cardinality']>>> = Object.freeze({
  ManyToOne: 'many-to-one',
  OneToOne: 'one-to-one',
  OneToMany: 'one-to-many',
  ManyToMany: 'many-to-many',
});

interface RawProperty {
  readonly name: string;
  readonly field?: SchemaField;
  readonly index?: SchemaIndex;
  readonly relation?: {
    readonly cardinality: NonNullable<SchemaRelation['cardinality']>;
    readonly target?: string;
    readonly key: NonNullable<KeyedRelation['key']>;
  };
  /** A to-one relation whose join column name MikroORM derives at runtime. */
  readonly joinColumnDerived: boolean;
}

interface RawClass {
  readonly file: string;
  readonly className: string;
  readonly source: SourceRef;
  /** Decorated `@Entity()` and not marked abstract. */
  readonly isEntity: boolean;
  readonly tableName?: string;
  readonly baseClass?: string;
  /** True when the base is imported from a `@mikro-orm/*` package, which adds no columns. */
  readonly baseIsLibrary: boolean;
  readonly properties: readonly RawProperty[];
  /** Why an `@Entity` has no table of its own: it shares a parent table, or is a query. */
  readonly noTable?: 'inheritance' | 'virtual';
  /** Declares a discriminator, so its subclasses are stored in its table. */
  readonly inheritanceRoot: boolean;
}

export function scanMikroOrmFile(file: string, contents: string): { classes: readonly RawClass[]; gaps: readonly Gap[] } {
  const source = parseSourceFile(file, contents);
  const gaps: Gap[] = [];

  // Local name -> MikroORM export, so an aliased or unrelated decorator is not misread.
  const mikro = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = literalString(statement.moduleSpecifier);
    const bindings = statement.importClause?.namedBindings;
    if (specifier === undefined || !specifier.startsWith('@mikro-orm/')) continue;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) mikro.set(element.name.text, (element.propertyName ?? element.name).text);
  }
  if (mikro.size === 0) return { classes: [], gaps };

  const decorator = (node: ts.Node, name: string): ts.CallExpression | undefined => {
    const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : undefined;
    for (const candidate of decorators ?? []) {
      const expression = candidate.expression;
      if (!ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) continue;
      if (mikro.get(expression.expression.text) === name) return expression;
    }
    return undefined;
  };

  const classes: RawClass[] = [];
  walk(source, (node) => {
    // `new EntitySchema({...})` and `defineEntity({...})` declare entities without
    // decorators. They are not read, and saying nothing would hide real tables.
    const schemaCall =
      (ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression)
        ? mikro.get(node.expression.text)
        : undefined;
    if ((ts.isNewExpression(node) && schemaCall === 'EntitySchema') || (ts.isCallExpression(node) && schemaCall === 'defineEntity')) {
      gaps.push({
        extractor: 'schema',
        kind: 'mikro-orm-entity-schema-not-extracted',
        message:
          `An entity is declared with ${schemaCall} rather than decorators. docgen does not read that form, so ` +
          'its table is not listed.',
        source: positionOf(source, node, file),
      });
      return;
    }
    if (!ts.isClassDeclaration(node) || node.name === undefined) return;
    const entity = decorator(node, 'Entity');
    const options = optionsOf(entity);
    const isAbstract =
      (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.AbstractKeyword) ||
      option(options, 'abstract')?.kind === ts.SyntaxKind.TrueKeyword;

    const properties: RawProperty[] = [];
    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member) || !ts.isIdentifier(member.name)) continue;
      const property = readProperty(member, source, decorator);
      if (property !== undefined) properties.push(property);
      if (decorator(member, 'Embedded') !== undefined) {
        gaps.push({
          extractor: 'schema',
          kind: 'mikro-orm-embedded-not-expanded',
          message: `'${node.name.text}.${member.name.text}' is an embedded object; its columns are not listed.`,
          source: positionOf(source, member, file),
        });
      }
    }
    // A class with no MikroORM decorators at all is not part of the schema.
    if (entity === undefined && properties.length === 0) return;

    const heritage = node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword);
    const base = heritage?.types[0]?.expression;
    const baseClass = base !== undefined && ts.isIdentifier(base) ? base.text : undefined;
    const tableName = literalString(option(options, 'tableName')) ?? literalString(option(options, 'collection'));

    classes.push({
      file,
      className: node.name.text,
      source: positionOf(source, node, file),
      isEntity: entity !== undefined && !isAbstract,
      ...(tableName === undefined ? {} : { tableName }),
      ...(baseClass === undefined ? {} : { baseClass }),
      baseIsLibrary: baseClass !== undefined && mikro.has(baseClass),
      properties,
      ...(option(options, 'expression') !== undefined
        ? { noTable: 'virtual' as const }
        : option(options, 'discriminatorValue') !== undefined
          ? { noTable: 'inheritance' as const }
          : {}),
      inheritanceRoot: option(options, 'discriminatorColumn') !== undefined || option(options, 'discriminatorMap') !== undefined,
    });
  });

  return { classes, gaps };
}

function optionsOf(call: ts.CallExpression | undefined): ts.ObjectLiteralExpression | undefined {
  const found = call?.arguments.find((argument) => ts.isObjectLiteralExpression(argument));
  return found !== undefined && ts.isObjectLiteralExpression(found) ? found : undefined;
}

function option(options: ts.ObjectLiteralExpression | undefined, name: string): ts.Expression | undefined {
  for (const property of options?.properties ?? []) {
    if (ts.isPropertyAssignment(property) && propertyKey(property.name) === name) return property.initializer;
  }
  return undefined;
}

function readProperty(
  member: ts.PropertyDeclaration,
  source: ts.SourceFile,
  decorator: (node: ts.Node, name: string) => ts.CallExpression | undefined,
): RawProperty | undefined {
  const name = (member.name as ts.Identifier).text;
  const primary = decorator(member, 'PrimaryKey');
  const column = primary ?? decorator(member, 'Property') ?? decorator(member, 'Enum');
  const isUnique = (call: ts.CallExpression | undefined): boolean =>
    decorator(member, 'Unique') !== undefined || option(optionsOf(call), 'unique')?.kind === ts.SyntaxKind.TrueKeyword;

  if (column !== undefined) {
    const options = optionsOf(column);
    // `persist: false` is a computed property: it exists on the object, not in the table.
    if (option(options, 'persist')?.kind === ts.SyntaxKind.FalseKeyword) return undefined;
    const columnName = literalString(option(options, 'fieldName')) ?? literalString(option(options, 'name')) ?? underscore(name);
    const type =
      literalString(option(options, 'columnType')) ??
      literalString(option(options, 'type')) ??
      member.type?.getText(source) ??
      'unknown';
    const defaultValue = literalText(option(options, 'default'), source);
    return {
      name,
      joinColumnDerived: false,
      field: {
        name: columnName,
        type,
        // Only `nullable: true` makes a column nullable; `?` on the property does not.
        nullable: primary === undefined && option(options, 'nullable')?.kind === ts.SyntaxKind.TrueKeyword,
        ...(primary === undefined ? {} : { isPrimaryKey: true }),
        ...(isUnique(column) ? { isUnique: true } : {}),
        ...(defaultValue === undefined ? {} : { defaultValue }),
      },
      ...(decorator(member, 'Index') === undefined ? {} : { index: { fields: [columnName] } }),
    };
  }

  for (const [decoratorName, cardinality] of Object.entries(RELATIONS)) {
    const call = decorator(member, decoratorName);
    if (call === undefined) continue;
    const options = optionsOf(call);
    const target = entityName(call.arguments[0]) ?? entityName(option(options, 'entity'));
    // The inverse side names the owning property, as a string, `mappedBy`, or `(x) => x.prop`.
    const second = call.arguments[1] === undefined ? undefined : stripWrappers(call.arguments[1]);
    const inverse =
      option(options, 'mappedBy') !== undefined ||
      (second !== undefined && (literalString(second) !== undefined || ts.isArrowFunction(second) || ts.isFunctionExpression(second)));
    const inverseName =
      propertyNamed(option(options, 'mappedBy')) ?? propertyNamed(option(options, 'inversedBy')) ?? propertyNamed(second);
    const holdsKey = cardinality === 'many-to-one' || (cardinality === 'one-to-one' && !inverse);
    const joinColumn = literalString(option(options, 'fieldName')) ?? literalString(option(options, 'joinColumn'));

    return {
      name,
      relation: {
        cardinality,
        ...(target === undefined ? {} : { target }),
        key: {
          kind: 'navigation',
          collection: cardinality.endsWith('to-many'),
          ...(inverseName === undefined ? {} : { inverse: inverseName }),
          ...(cardinality === 'many-to-many'
            ? { keySide: 'join-table' }
            : !holdsKey
              ? { keySide: 'target' }
              : {
                  keySide: 'source',
                  ...(joinColumn === undefined ? { ownsUnnamedKey: true } : { columns: [joinColumn] }),
                  // MikroORM creates the column NOT NULL unless told otherwise.
                  optional: option(options, 'nullable')?.kind === ts.SyntaxKind.TrueKeyword,
                  ...(cardinality === 'one-to-one' || isUnique(call) ? { unique: true } : {}),
                }),
        },
      },
      joinColumnDerived: holdsKey && joinColumn === undefined,
      ...(holdsKey && joinColumn !== undefined
        ? {
            field: {
              name: joinColumn,
              type: target ?? 'unknown',
              nullable: option(options, 'nullable')?.kind === ts.SyntaxKind.TrueKeyword,
              ...(isUnique(call) ? { isUnique: true } : {}),
            },
          }
        : {}),
    };
  }
  return undefined;
}

/** `() => Author`, `'Author'`, or `Author`. */
function entityName(argument: ts.Expression | undefined): string | undefined {
  if (argument === undefined) return undefined;
  const literal = literalString(argument);
  if (literal !== undefined) return literal;
  const node = stripWrappers(argument);
  if (ts.isArrowFunction(node) && ts.isIdentifier(node.body)) return node.body.text;
  return undefined;
}

/** `(tag) => tag.books` or `'books'`: the property on the other entity. */
function propertyNamed(argument: ts.Expression | undefined): string | undefined {
  if (argument === undefined) return undefined;
  const node = stripWrappers(argument);
  const literal = literalString(node);
  if (literal !== undefined) return literal;
  return ts.isArrowFunction(node) && ts.isPropertyAccessExpression(node.body) ? node.body.name.text : undefined;
}

/** MikroORM's default UnderscoreNamingStrategy: `BookTag` -> `book_tag`. */
function underscore(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

export function buildMikroOrmSchema(classes: readonly RawClass[]): { entries: readonly SchemaEntry[]; gaps: readonly Gap[] } {
  const byName = new Map<string, RawClass>();
  for (const raw of classes) if (!byName.has(raw.className)) byName.set(raw.className, raw);
  const tableNameOf = (raw: RawClass): string => raw.tableName ?? underscore(raw.className);

  const gaps: Gap[] = [];
  const entries: SchemaEntry[] = [];
  const derivedNames: string[] = [];

  /** Does an entity sit under a parent that keeps its subclasses in one table? */
  const sharesParentTable = (raw: RawClass): boolean => {
    const seen = new Set<RawClass>([raw]);
    for (let parent = raw.baseClass === undefined ? undefined : byName.get(raw.baseClass); parent !== undefined && !seen.has(parent); ) {
      if (parent.isEntity && parent.inheritanceRoot) return true;
      seen.add(parent);
      parent = parent.baseClass === undefined ? undefined : byName.get(parent.baseClass);
    }
    return false;
  };

  for (const raw of classes) {
    if (!raw.isEntity) continue;

    if (raw.noTable === 'virtual') {
      gaps.push({
        extractor: 'schema',
        kind: 'mikro-orm-virtual-entity-not-listed',
        message: `'${raw.className}' is a virtual entity defined by an expression, so it has no table and is not listed.`,
        source: raw.source,
      });
      continue;
    }
    if (raw.noTable === 'inheritance' || sharesParentTable(raw)) {
      gaps.push({
        extractor: 'schema',
        kind: 'mikro-orm-inheritance-not-expanded',
        message:
          `'${raw.className}' is stored in its parent entity's table (single-table inheritance), so it has no ` +
          'table of its own. The columns it adds are not listed on the parent table.',
        source: raw.source,
      });
      continue;
    }

    // Own properties override inherited ones of the same name.
    const properties = new Map<string, RawProperty>();
    const chain: RawClass[] = [];
    for (let current: RawClass | undefined = raw; current !== undefined && !chain.includes(current); ) {
      chain.unshift(current);
      const parentName: string | undefined = current.baseClass;
      const parent: RawClass | undefined = parentName === undefined ? undefined : byName.get(parentName);
      if (parentName !== undefined && parent === undefined && !current.baseIsLibrary) {
        gaps.push({
          extractor: 'schema',
          kind: 'mikro-orm-base-class-unresolved',
          message:
            `'${raw.className}' extends '${parentName}', which is not a MikroORM class in this repository. ` +
            'Any columns inherited from it are not listed.',
          source: raw.source,
        });
      }
      current = parent;
    }
    for (const link of chain) for (const property of link.properties) properties.set(property.name, property);

    const fields: SchemaField[] = [];
    const indexes: SchemaIndex[] = [];
    const relations: KeyedRelation[] = [];
    const unnamedJoins: string[] = [];
    for (const property of properties.values()) {
      if (property.field !== undefined) fields.push(property.field);
      if (property.index !== undefined) indexes.push(property.index);
      if (property.joinColumnDerived) unnamedJoins.push(property.name);
      if (property.relation === undefined) continue;

      const target = property.relation.target === undefined ? undefined : byName.get(property.relation.target);
      relations.push({
        field: property.name,
        targetModel: target !== undefined && target.isEntity ? tableNameOf(target) : (property.relation.target ?? 'unknown'),
        cardinality: property.relation.cardinality,
        key: property.relation.key,
      });
      if (property.relation.target === undefined) {
        gaps.push({
          extractor: 'schema',
          kind: 'relation-target-unresolved',
          message: `Relation '${raw.className}.${property.name}' targets an entity docgen could not resolve statically.`,
          source: raw.source,
        });
      }
    }

    if (unnamedJoins.length > 0) {
      gaps.push({
        extractor: 'schema',
        kind: 'mikro-orm-join-column-not-listed',
        message:
          `'${raw.className}' holds the foreign key for ${unnamedJoins.map((name) => `'${name}'`).join(', ')} without ` +
          "naming the column. MikroORM derives it from the target's primary key, so the column is not listed.",
        source: raw.source,
      });
    }

    const name = tableNameOf(raw);
    if (raw.tableName === undefined) derivedNames.push(name);
    entries.push({
      id: `schema:table:${name}`,
      source: raw.source,
      extractionMethod: 'ast',
      certainty: 'high',
      name,
      kind: 'table',
      ...(name === raw.className ? {} : { modelName: raw.className }),
      fields: fields.sort((a, b) => compareStrings(a.name, b.name)),
      indexes: indexes.sort((a, b) => compareStrings(a.fields.join(','), b.fields.join(','))),
      ...relationsOf(relations),
    });
  }

  if (derivedNames.length > 0) {
    gaps.push({
      extractor: 'schema',
      kind: 'mikro-orm-table-name-derived',
      message:
        `${derivedNames.length} MikroORM entit${derivedNames.length === 1 ? 'y declares' : 'ies declare'} no tableName, so ` +
        'the name was derived with the default underscore naming strategy: ' +
        `${[...derivedNames].sort(compareStrings).join(', ')}. A custom namingStrategy in the ORM config changes these, ` +
        'as it does column names taken from property names.',
    });
  }

  return { entries: entries.sort((a, b) => compareStrings(a.name, b.name)), gaps };
}
