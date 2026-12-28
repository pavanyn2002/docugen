import type { SchemaField, SchemaIndex } from '../../types/entries.js';
import { pluralize, underscore } from '../inflect.js';
import { evaluate, stringListOf, stringOf } from '../php-tree.js';
import type { PhpArgument, PhpEvalContext } from '../php-tree.js';
import { renameRelationColumn } from './types.js';
import type { KeyedRelation } from './types.js';

/**
 * One `$table->...` statement of a Laravel migration, applied to a table.
 *
 * Laravel's Blueprint has a fixed vocabulary: column types, helpers that expand
 * to known columns (`timestamps()`, `morphs()`), and operations on existing
 * columns. Each is applied here exactly as the framework documents it. A method
 * outside that vocabulary — a macro, a package helper — returns `false`, and
 * the caller reports the statement instead of guessing what it creates.
 *
 * Statements come from the PHP syntax tree (`laravel-migrations.ts`); their
 * arguments are nodes, valid only while that tree is alive.
 */

/** One link of a `$table->a(...)->b(...)` chain. */
export interface BlueprintCall {
  readonly name: string;
  readonly args: readonly PhpArgument[];
}

export interface TableState {
  name: string;
  file: string;
  line: number;
  readonly fields: Map<string, SchemaField>;
  indexes: SchemaIndex[];
  relations: KeyedRelation[];
}

const COLUMN_TYPES: ReadonlySet<string> = new Set([
  'bigIncrements',
  'bigInteger',
  'binary',
  'boolean',
  'char',
  'date',
  'dateTime',
  'dateTimeTz',
  'decimal',
  'double',
  'enum',
  'float',
  'foreignId',
  'foreignUlid',
  'foreignUuid',
  'geography',
  'geometry',
  'increments',
  'integer',
  'ipAddress',
  'json',
  'jsonb',
  'longText',
  'macAddress',
  'mediumIncrements',
  'mediumInteger',
  'mediumText',
  'set',
  'smallIncrements',
  'smallInteger',
  'string',
  'text',
  'time',
  'timeTz',
  'timestamp',
  'timestampTz',
  'tinyIncrements',
  'tinyInteger',
  'tinyText',
  'unsignedBigInteger',
  'unsignedDecimal',
  'unsignedInteger',
  'unsignedMediumInteger',
  'unsignedSmallInteger',
  'unsignedTinyInteger',
  'ulid',
  'uuid',
  'vector',
  'year',
]);

/** Table-level calls that change nothing this reader records. */
const IGNORED: ReadonlySet<string> = new Set([
  'comment',
  'engine',
  'charset',
  'collation',
  'temporary',
  'fullText',
  'spatialIndex',
  'rawIndex',
  'dropFullText',
  'dropSpatialIndex',
  'renameIndex',
  'innoDb',
]);

const MORPHS: Readonly<Record<string, { idType: string; nullable: boolean }>> = Object.freeze({
  morphs: { idType: 'unsignedBigInteger', nullable: false },
  nullableMorphs: { idType: 'unsignedBigInteger', nullable: true },
  numericMorphs: { idType: 'unsignedBigInteger', nullable: false },
  nullableNumericMorphs: { idType: 'unsignedBigInteger', nullable: true },
  uuidMorphs: { idType: 'uuid', nullable: false },
  nullableUuidMorphs: { idType: 'uuid', nullable: true },
  ulidMorphs: { idType: 'ulid', nullable: false },
  nullableUlidMorphs: { idType: 'ulid', nullable: true },
});

/**
 * Apply one statement. Returns false when it is not something this reader can
 * fold; `report` receives what was understood but could not be applied.
 */
export function applyBlueprintStatement(
  table: TableState,
  context: PhpEvalContext,
  calls: readonly BlueprintCall[],
  report: (kind: string, message: string) => void = () => undefined,
): boolean {
  const head = calls[0];
  if (head === undefined) return false;
  const modifiers = calls.slice(1);
  // A spread hides which value is which. Named arguments (`length: 100`) never
  // carry a column or table name in Blueprint's signatures that are read here.
  if (head.args.some((arg) => arg.spread)) return false;
  const args = head.args.filter((arg) => arg.name === undefined).map((arg) => arg.value);
  const stringAt = (index: number): string | undefined => {
    const node = args[index];
    return node === undefined ? undefined : stringOf(evaluate(node, context));
  };
  const firstName = stringAt(0);
  const listOf = (index: number): readonly string[] | undefined => {
    const node = args[index];
    return node === undefined ? undefined : stringListOf(evaluate(node, context));
  };
  const isArrayAt = (index: number): boolean => args[index]?.type === 'array_creation_expression';
  const modifier = (name: string): BlueprintCall | undefined => modifiers.find((call) => call.name === name);
  /** The first argument of a modifier, as written. */
  const modifierArg = (call: BlueprintCall | undefined): string | undefined => call?.args[0]?.value.text;
  const modifierString = (call: BlueprintCall | undefined): string | undefined => {
    const node = call?.args[0]?.value;
    return node === undefined ? undefined : stringOf(evaluate(node, context));
  };

  const setField = (field: SchemaField): void => {
    table.fields.set(field.name, field);
  };

  // ── helpers that expand to known columns ───────────────────────────────────
  if (head.name === 'id') {
    setField({ name: firstName ?? 'id', type: 'id', nullable: false, isPrimaryKey: true });
    return true;
  }
  if (head.name === 'timestamps' || head.name === 'nullableTimestamps' || head.name === 'timestampsTz') {
    const type = head.name === 'timestampsTz' ? 'timestampTz' : 'timestamp';
    setField({ name: 'created_at', type, nullable: true });
    setField({ name: 'updated_at', type, nullable: true });
    return true;
  }
  if (head.name === 'softDeletes' || head.name === 'softDeletesTz') {
    setField({
      name: firstName ?? 'deleted_at',
      type: head.name === 'softDeletesTz' ? 'timestampTz' : 'timestamp',
      nullable: true,
    });
    return true;
  }
  if (head.name === 'rememberToken') {
    setField({ name: 'remember_token', type: 'string', nullable: true });
    return true;
  }
  const morph = MORPHS[head.name];
  if (morph !== undefined) {
    if (firstName === undefined) return false;
    setField({ name: `${firstName}_type`, type: 'string', nullable: morph.nullable });
    setField({ name: `${firstName}_id`, type: morph.idType, nullable: morph.nullable });
    return true;
  }

  // ── operations on existing columns ─────────────────────────────────────────
  if (head.name === 'dropColumn') {
    const lists = args.map((_, index) => listOf(index));
    if (lists.length === 0 || lists.some((list) => list === undefined)) return false;
    for (const name of lists.flatMap((list) => list ?? [])) dropColumn(table, name);
    return true;
  }
  if (head.name === 'renameColumn') {
    const to = stringAt(1);
    if (firstName === undefined || to === undefined) return false;
    // Renaming a column the folded schema lacks means an earlier change was
    // missed or misapplied; carrying on silently hides that the table is wrong.
    if (!table.fields.has(firstName)) {
      report(
        'laravel-migration-column-unknown',
        `renameColumn('${firstName}', '${to}') on '${table.name}' renames a column the folded schema does not have, so '${to}' may be missing.`,
      );
      return true;
    }
    renameColumn(table, firstName, to);
    return true;
  }
  if (head.name === 'dropTimestamps' || head.name === 'dropTimestampsTz') {
    dropColumn(table, 'created_at');
    dropColumn(table, 'updated_at');
    return true;
  }
  if (head.name === 'dropSoftDeletes' || head.name === 'dropSoftDeletesTz') {
    dropColumn(table, firstName ?? 'deleted_at');
    return true;
  }
  if (head.name === 'dropRememberToken') {
    dropColumn(table, 'remember_token');
    return true;
  }
  if (head.name === 'dropMorphs') {
    if (firstName === undefined) return false;
    dropColumn(table, `${firstName}_type`);
    dropColumn(table, `${firstName}_id`);
    return true;
  }
  if (head.name === 'dropConstrainedForeignId') {
    if (firstName === undefined) return false;
    dropColumn(table, firstName);
    return true;
  }

  // ── keys, indexes and constraints ──────────────────────────────────────────
  if (head.name === 'unique' || head.name === 'index' || head.name === 'primary') {
    const columns = listOf(0);
    if (columns === undefined || columns.length === 0) return false;
    if (head.name === 'primary') {
      for (const column of columns) patchField(table, column, { isPrimaryKey: true, nullable: false });
      return true;
    }
    table.indexes.push({ fields: columns, ...(head.name === 'unique' ? { unique: true } : {}) });
    if (head.name === 'unique' && columns.length === 1) patchField(table, columns[0] as string, { isUnique: true });
    return true;
  }
  if (head.name === 'foreign') {
    const columns = listOf(0);
    const targetTable = modifierString(modifier('on'));
    // The column exists either way; only a readable target becomes a relation.
    if (columns !== undefined && targetTable !== undefined) {
      for (const column of columns) setRelation(table, column, targetTable, columns);
    }
    return columns !== undefined;
  }
  if (head.name === 'dropForeign') {
    const columns = listOf(0);
    if (columns === undefined) return false;
    const isArray = isArrayAt(0);
    const names = isArray
      ? columns
      : // A string is the constraint's name, `<table>_<column>_foreign` by convention.
        columns.map((name) => new RegExp(`^${table.name}_(.+)_foreign$`).exec(name)?.[1]);
    table.relations = table.relations.filter((relation) => !names.includes(relation.field));
    return true;
  }
  if (head.name === 'dropUnique' || head.name === 'dropIndex' || head.name === 'dropPrimary') {
    const written = listOf(0);
    if (head.name === 'dropPrimary') {
      for (const [name, field] of table.fields) {
        if (field.isPrimaryKey === true) table.fields.set(name, withoutKey(field, 'isPrimaryKey'));
      }
      return true;
    }
    if (written === undefined) return false;
    const isArray = isArrayAt(0);
    const suffix = head.name === 'dropUnique' ? 'unique' : 'index';
    const matches = (index: SchemaIndex): boolean =>
      isArray
        ? index.fields.join(',') === written.join(',')
        : written.includes(`${table.name}_${index.fields.join('_')}_${suffix}`);
    const dropped = table.indexes.filter(matches);
    table.indexes = table.indexes.filter((index) => !matches(index));
    for (const index of dropped) {
      if (index.unique === true && index.fields.length === 1) {
        const field = table.fields.get(index.fields[0] as string);
        if (field !== undefined) table.fields.set(field.name, withoutKey(field, 'isUnique'));
      }
    }
    // A column-level `->unique()` has no index entry; clear it by the conventional name.
    if (head.name === 'dropUnique') {
      for (const [name, field] of table.fields) {
        const named = isArray ? written.length === 1 && written[0] === name : written.includes(`${table.name}_${name}_unique`);
        if (named && field.isUnique === true) table.fields.set(name, withoutKey(field, 'isUnique'));
      }
    }
    return true;
  }
  if (IGNORED.has(head.name)) return true;

  // ── column types ───────────────────────────────────────────────────────────
  let name: string | undefined;
  let type = head.name;
  let conventionalTarget: string | undefined;

  if (head.name === 'foreignIdFor') {
    const modelValue = args[0] === undefined ? undefined : evaluate(args[0], context);
    const model = modelValue?.kind === 'class' ? modelValue.name.split('\\').pop() : undefined;
    if (model === undefined) return false;
    const explicit = stringAt(1);
    name = explicit ?? `${underscore(model)}_id`;
    type = 'foreignId';
    conventionalTarget = pluralize(underscore(model));
  } else if (COLUMN_TYPES.has(head.name)) {
    // `uuid()` and `ulid()` name their column after the type when none is given.
    name = firstName ?? (args.length === 0 && (head.name === 'uuid' || head.name === 'ulid') ? head.name : undefined);
    if (name === undefined) return false;
  } else {
    return false;
  }

  const nullableCall = modifier('nullable');
  const nullable = nullableCall !== undefined && modifierArg(nullableCall)?.trim() !== 'false';
  const isPrimaryKey = /[iI]ncrements$/.test(type) || modifier('primary') !== undefined;
  const defaultValue = modifierArg(modifier('default'));

  const next: SchemaField = {
    name,
    type,
    nullable: isPrimaryKey ? false : nullable,
    ...(isPrimaryKey ? { isPrimaryKey: true } : {}),
    ...(modifier('unique') === undefined ? {} : { isUnique: true }),
    ...(defaultValue === undefined ? {} : { defaultValue: defaultValue.trim() }),
  };
  // `->change()` redefines a column that already exists; keys it had are kept.
  const previous = modifier('change') === undefined ? undefined : table.fields.get(name);
  setField(
    previous === undefined
      ? next
      : {
          ...next,
          ...(previous.isPrimaryKey === true ? { isPrimaryKey: true } : {}),
          ...(previous.isUnique === true ? { isUnique: true } : {}),
        },
  );

  const constrained = modifier('constrained');
  if (constrained !== undefined) {
    const written = modifierArg(constrained);
    const explicit = modifierString(constrained);
    // `constrained()` with no table means the plural of the column minus `_id`.
    const target =
      written === undefined ? (conventionalTarget ?? pluralize(name.replace(/_id$/, ''))) : explicit;
    if (target !== undefined) setRelation(table, name, target);
  }
  const onTable = modifierString(modifier('on'));
  if (modifier('references') !== undefined && onTable !== undefined) setRelation(table, name, onTable);

  return true;
}

function setRelation(
  table: TableState,
  field: string,
  targetModel: string,
  /** Every column of the constraint, when it has more than this one. */
  columns: readonly string[] = [field],
): void {
  table.relations = [
    ...table.relations.filter((relation) => relation.field !== field),
    { field, targetModel, cardinality: 'many-to-one', key: { kind: 'foreign-key', columns } },
  ];
}

function patchField(table: TableState, name: string, patch: Partial<SchemaField>): void {
  const field = table.fields.get(name);
  if (field !== undefined) table.fields.set(name, { ...field, ...patch });
}

function withoutKey(field: SchemaField, key: 'isUnique' | 'isPrimaryKey'): SchemaField {
  const { [key]: _removed, ...rest } = field;
  return rest;
}

function dropColumn(table: TableState, name: string): void {
  table.fields.delete(name);
  table.relations = table.relations.filter((relation) => relation.field !== name);
  table.indexes = table.indexes.filter((index) => !index.fields.includes(name));
}

function renameColumn(table: TableState, from: string, to: string): void {
  const field = table.fields.get(from);
  if (field === undefined) return;
  table.fields.delete(from);
  table.fields.set(to, { ...field, name: to });
  table.relations = table.relations.map((relation) => renameRelationColumn(relation, from, to));
  table.indexes = table.indexes.map((index) => ({
    ...index,
    fields: index.fields.map((column) => (column === from ? to : column)),
  }));
}
