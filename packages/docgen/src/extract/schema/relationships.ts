import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type {
  SchemaEntry,
  SchemaReference,
  SchemaRelation,
  SchemaRelationship,
  SchemaRelationshipDeclaration,
  SchemaRelationshipEnd,
  SchemaResult,
} from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { isMigrationEntry } from './reconcile.js';

/**
 * One relationship per association, from every declaration that describes it.
 *
 * An ORM usually states a parent/child association three times: the foreign key
 * column, the navigation beside it and the inverse navigation on the parent.
 * Listing the declarations is right for a table's own entry; drawing each as a
 * line of its own shows three associations where the database has one.
 *
 * Declarations are merged on what the source says links them: the key columns
 * a navigation names, the inverse it names, a shared relation name, the
 * association table. Failing that, a navigation belongs to the only key that
 * can carry it. When several could and nothing says which, it is kept as
 * ambiguous with its candidates. Two different keys between the same two
 * tables are never merged.
 */

export interface RelationshipBuild {
  readonly relationships: readonly SchemaRelationship[];
  readonly gaps: readonly Gap[];
}

/** A table by name, over every entry that declares it (a model, its migration). */
interface Table {
  readonly id: string;
  readonly name: string;
  readonly workspace?: string;
  readonly entries: SchemaEntry[];
}

interface Declaration {
  readonly table: Table;
  readonly entry: SchemaEntry;
  readonly ref: SchemaReference;
  readonly target: Table | undefined;
}

/** A foreign key: the thing navigations are attached to. */
interface Key {
  readonly table: Table;
  /** Empty when the ORM names the column at runtime and docgen could not. */
  readonly columns: readonly string[];
  readonly target: Table | undefined;
  readonly targetName: string;
  readonly declarations: Declaration[];
}

/** Navigations that are one association: a navigation and its inverses. */
interface Group {
  readonly navigations: readonly Declaration[];
}

type Draft = Omit<SchemaRelationship, 'id' | 'declarations'> & {
  readonly baseId: string;
  readonly declarations: readonly Declaration[];
  readonly implied: readonly SchemaRelationshipDeclaration[];
};

export function buildRelationships(entries: readonly SchemaEntry[]): RelationshipBuild {
  const tables = indexTables(entries);
  const declarations: Declaration[] = [];
  for (const table of tables.all) {
    for (const entry of table.entries) {
      for (const ref of referencesOf(entry)) {
        declarations.push({ table, entry, ref, target: tables.resolve(entry, ref) });
      }
    }
  }

  const report = new Report();
  const { keys, bound } = collectKeys(declarations);
  const drafts: Draft[] = [];
  const keysByPair = new Map<string, Key[]>();
  for (const key of keys) {
    if (key.target !== undefined) push(keysByPair, `${key.table.id}\u0001${key.target.id}`, key);
  }
  const keysBetween = (from: Table, to: Table): readonly Key[] => keysByPair.get(`${from.id}\u0001${to.id}`) ?? [];

  const joins = new Map<string, Declaration[]>();
  const ambiguous: { group: Group; candidates: readonly Key[] }[] = [];

  for (const group of groupNavigations(declarations.filter(({ ref }) => ref.kind === 'navigation'))) {
    if (isManyToMany(group)) {
      push(joins, joinIdentity(group, tables, keysBetween, joins.size), ...group.navigations);
      continue;
    }

    const own = unique(group.navigations.flatMap((navigation) => bound.get(navigation) ?? []));
    if (own.length === 1) {
      const key = own[0] as Key;
      for (const navigation of group.navigations) if (!key.declarations.includes(navigation)) key.declarations.push(navigation);
      continue;
    }
    if (own.length > 1) {
      // Two navigations name each other but different keys. Each stays with
      // the key it names; one that names none could be either's inverse.
      report.inverseConflict(group, own);
      const unbound = group.navigations.filter((navigation) => bound.get(navigation) === undefined);
      if (unbound.length > 0) ambiguous.push({ group: { navigations: unbound }, candidates: own });
      continue;
    }

    const candidates = candidateKeys(group, keysBetween);
    if (candidates.length === 1) (candidates[0] as Key).declarations.push(...group.navigations);
    else if (candidates.length > 1) ambiguous.push({ group, candidates });
    else drafts.push(navigationOnly(group));
  }

  const draftOf = new Map<Key, Draft>();
  for (const key of keys) {
    const draft = keyRelationship(key, report);
    draftOf.set(key, draft);
    drafts.push(draft);
  }
  for (const { group, candidates } of ambiguous) {
    const options = candidates.map((key) => draftOf.get(key) as Draft);
    report.ambiguous(group, candidates);
    drafts.push({
      ...navigationOnly(group),
      ...sharedBy(options),
      certainty: 'low',
      ambiguous: options.map(({ baseId }) => baseId).sort(compareStrings),
    });
  }
  for (const navigations of joins.values()) drafts.push(manyToMany(navigations, tables));
  report.targetConflicts(keys);

  return { relationships: finish(drafts), gaps: report.gaps() };
}

/** The relationships of a result, built from its entries when it carries none. */
export function relationshipsOf(result: Pick<SchemaResult, 'entries' | 'relationships'>): readonly SchemaRelationship[] {
  return result.relationships ?? buildRelationships(result.entries).relationships;
}

// ── tables ───────────────────────────────────────────────────────────────────

interface Tables {
  readonly all: readonly Table[];
  resolve(from: SchemaEntry, ref: Pick<SchemaReference, 'target' | 'kind'>): Table | undefined;
}

function indexTables(entries: readonly SchemaEntry[]): Tables {
  const all = new Map<string, Table>();
  const byName = new Map<string, SchemaEntry[]>();
  const byFoldedName = new Map<string, SchemaEntry[]>();
  const tableOf = new Map<SchemaEntry, Table>();
  const ordered = [...entries].sort(
    (a, b) =>
      compareStrings(a.workspace ?? '', b.workspace ?? '') ||
      compareStrings(a.name, b.name) ||
      compareStrings(a.source.file, b.source.file) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      compareStrings(a.id, b.id),
  );
  for (const entry of ordered) {
    const id = `${entry.workspace ?? ''}\u0000${entry.name.toLowerCase()}`;
    const table = all.get(id) ?? {
      id,
      name: entry.name,
      ...(entry.workspace === undefined ? {} : { workspace: entry.workspace }),
      entries: [],
    };
    table.entries.push(entry);
    all.set(id, table);
    tableOf.set(entry, table);
    for (const name of new Set([entry.name, entry.modelName])) if (name !== undefined) push(byName, name, entry);
    push(byFoldedName, entry.name.toLowerCase(), entry);
  }

  const single = (candidates: readonly SchemaEntry[]): Table | undefined => {
    const found = new Set(candidates.map((entry) => tableOf.get(entry) as Table));
    return found.size === 1 ? [...found][0] : undefined;
  };

  /**
   * The table a name means, seen from one entry. A name can be a table in one
   * place and a model in another, so the match is narrowed by workspace, then
   * by file and language. A name still shared by several tables is not
   * resolved: picking the first would draw a line to a table by accident.
   */
  const resolve = (from: SchemaEntry, ref: Pick<SchemaReference, 'target' | 'kind'>): Table | undefined => {
    const named = byName.get(ref.target) ?? byFoldedName.get(ref.target.toLowerCase()) ?? [];
    const near = named.filter((entry) => entry.workspace === from.workspace);
    let candidates = near.length > 0 ? near : named;
    const filters: ((entry: SchemaEntry) => boolean)[] = [
      (entry) => (ref.kind === 'foreign-key' ? entry.name : (entry.modelName ?? entry.name)) === ref.target,
      (entry) => entry.source.file === from.source.file,
      (entry) => path.posix.extname(entry.source.file) === path.posix.extname(from.source.file),
    ];
    for (const keep of filters) {
      const found = single(candidates);
      if (found !== undefined) return found;
      const kept = candidates.filter(keep);
      if (kept.length > 0) candidates = kept;
    }
    return single(candidates);
  };
  return { all: [...all.values()], resolve };
}

/** The declarations of an entry: what its reader stated, else what `relations` shows. */
function referencesOf(entry: SchemaEntry): readonly SchemaReference[] {
  const stated = new Set((entry.references ?? []).map((ref) => ref.field));
  return [
    ...(entry.references ?? []),
    ...entry.relations.filter((relation) => !stated.has(relation.field)).flatMap((relation) => fromRelation(entry, relation)),
  ];
}

function fromRelation(entry: SchemaEntry, relation: SchemaRelation): readonly SchemaReference[] {
  const base = { field: relation.field, target: relation.targetModel };
  const stored = hasColumn(entry, relation.field);
  const { cardinality } = relation;
  if (stored && cardinality !== 'one-to-many' && cardinality !== 'many-to-many') {
    return [{ ...base, kind: 'foreign-key', columns: [relation.field] }];
  }
  // SQL has no navigations: a key over a column that is gone was dropped with it.
  if (isMigrationEntry(entry) && !stored) return [];
  if (cardinality === undefined) return [{ ...base, kind: 'navigation' }];
  const keySide = ({ 'many-to-one': 'source', 'one-to-many': 'target', 'many-to-many': 'join-table' } as const)[
    cardinality as 'many-to-one' | 'one-to-many' | 'many-to-many'
  ] as 'source' | 'target' | 'join-table' | undefined;
  return [{
    ...base,
    kind: 'navigation',
    collection: cardinality === 'one-to-many' || cardinality === 'many-to-many',
    ...(keySide === undefined ? {} : { keySide }),
  }];
}

// ── foreign keys ─────────────────────────────────────────────────────────────

function collectKeys(declarations: readonly Declaration[]): {
  keys: readonly Key[];
  bound: ReadonlyMap<Declaration, readonly Key[]>;
} {
  const byIdentity = new Map<string, Key>();
  const byColumns = new Map<string, Key[]>();
  const unnamed: Key[] = [];
  const bound = new Map<Declaration, Key[]>();
  const columnsId = (table: Table, columns: readonly string[]): string =>
    `${table.id}\u0001${columns.map((column) => column.toLowerCase()).sort(compareStrings).join('\u0002')}`;

  const ensure = (table: Table, columns: readonly string[], target: Table | undefined, targetName: string): Key => {
    const scope = columnsId(table, columns);
    // A navigation whose target could not be found is still the key its columns name.
    if (target === undefined) {
      const known = byColumns.get(scope)?.filter((key) => key.target === undefined ? key.targetName === targetName : true) ?? [];
      if (known.length === 1) return known[0] as Key;
    }
    const identity = `${scope}\u0001${target?.id ?? `?${targetName}`}`;
    const existing = byIdentity.get(identity);
    if (existing !== undefined) return existing;
    const key: Key = { table, columns, target, targetName: target?.name ?? targetName, declarations: [] };
    byIdentity.set(identity, key);
    push(byColumns, scope, key);
    return key;
  };

  // Foreign keys first, so a navigation finds the key it names already there.
  for (const kind of ['foreign-key', 'navigation'] as const) {
    for (const declaration of declarations) {
      const { ref, table, target } = declaration;
      if (ref.kind !== kind) continue;
      const columns = ref.columns ?? [];
      if (kind === 'foreign-key') {
        ensure(table, columns.length === 0 ? [ref.field] : columns, target, ref.target).declarations.push(declaration);
      } else if (columns.length > 0 && ref.keySide === 'target') {
        if (target === undefined) continue;
        const key = ensure(target, columns, table, table.name);
        key.declarations.push(declaration);
        bound.set(declaration, [key]);
      } else if (columns.length > 0 && ref.keySide === 'source') {
        const key = ensure(table, columns, target, ref.target);
        key.declarations.push(declaration);
        bound.set(declaration, [key]);
      } else if (ref.ownsUnnamedKey === true) {
        const key: Key = { table, columns: [], target, targetName: target?.name ?? ref.target, declarations: [declaration] };
        unnamed.push(key);
        bound.set(declaration, [key]);
      }
    }
  }

  // An ORM that names the column at runtime still has exactly one column for
  // it. When one such navigation and one key no navigation names link the same
  // two tables, they are that column.
  const kept: Key[] = [];
  for (const key of unnamed) {
    const samePair = (other: Key): boolean => other.table === key.table && other.target === key.target;
    const free = [...byIdentity.values()].filter(
      (other) => samePair(other) && other.declarations.every((declaration) => declaration.ref.kind === 'foreign-key'),
    );
    if (key.target === undefined || free.length !== 1 || unnamed.filter(samePair).length !== 1) {
      kept.push(key);
      continue;
    }
    const match = free[0] as Key;
    match.declarations.push(...key.declarations);
    for (const declaration of key.declarations) bound.set(declaration, [match]);
  }
  return { keys: [...byIdentity.values(), ...kept], bound };
}

// ── navigations ──────────────────────────────────────────────────────────────

/** Join each navigation to the inverse it names, or that names it. */
function groupNavigations(navigations: readonly Declaration[]): readonly Group[] {
  const parent = new Map<Declaration, Declaration>(navigations.map((navigation) => [navigation, navigation]));
  const root = (navigation: Declaration): Declaration => {
    let current = navigation;
    while (parent.get(current) !== current) current = parent.get(current) as Declaration;
    parent.set(navigation, current);
    return current;
  };
  const join = (a: Declaration, b: Declaration): void => {
    const [first, second] = [root(a), root(b)];
    if (first !== second) parent.set(second, first);
  };

  const byField = new Map<string, Declaration[]>();
  const byPair = new Map<string, Declaration[]>();
  for (const navigation of navigations) {
    push(byField, `${navigation.table.id}\u0001${navigation.ref.field}`, navigation);
    const { pair } = navigation.ref;
    if (pair === undefined || navigation.target === undefined) continue;
    const ends = [navigation.table.id, navigation.target.id].sort(compareStrings).join('\u0001');
    push(byPair, `${pair}\u0001${ends}`, navigation);
  }

  for (const navigation of navigations) {
    const { inverse, field } = navigation.ref;
    // The same property read twice, from two declarations of one table.
    for (const twin of byField.get(`${navigation.table.id}\u0001${field}`) ?? []) {
      if (twin.target === navigation.target) join(navigation, twin);
    }
    if (inverse === undefined || navigation.target === undefined) continue;
    for (const other of byField.get(`${navigation.target.id}\u0001${inverse}`) ?? []) {
      // A named inverse that names something else back is not this one's inverse.
      if (other.target === navigation.table && (other.ref.inverse === undefined || other.ref.inverse === field)) join(navigation, other);
    }
  }
  for (const pair of byPair.values()) {
    const [first, second] = pair;
    // Two on the same side share a name by mistake; that says nothing about which pairs with which.
    if (pair.length !== 2 || first === undefined || second === undefined) continue;
    if (first.table !== second.table || first.table === first.target) join(first, second);
  }

  const groups = new Map<Declaration, Declaration[]>();
  for (const navigation of navigations) push(groups, root(navigation), navigation);
  return [...groups.values()].map((members) => ({ navigations: members }));
}

function isManyToMany(group: Group): boolean {
  if (group.navigations.some(({ ref }) => ref.through !== undefined || ref.keySide === 'join-table')) return true;
  const ends = new Set(group.navigations.map(({ table, ref }) => `${table.id}\u0001${ref.field}`));
  return ends.size > 1 && group.navigations.every(({ ref }) => ref.collection === true);
}

/** The keys that could carry a group, given which side each navigation needs the key on. */
function candidateKeys(group: Group, keysBetween: (from: Table, to: Table) => readonly Key[]): readonly Key[] {
  let candidates: readonly Key[] | undefined;
  for (const { table, target, ref } of group.navigations) {
    if (target === undefined) return [];
    const side = ref.keySide ?? (ref.collection === true ? 'target' : undefined);
    const allowed = unique([
      ...(side === 'target' ? [] : keysBetween(table, target)),
      ...(side === 'source' ? [] : keysBetween(target, table)),
    ]);
    candidates = candidates === undefined ? allowed : candidates.filter((key) => allowed.includes(key));
  }
  return candidates ?? [];
}

// ── many-to-many ─────────────────────────────────────────────────────────────

/**
 * Two navigations over the same association table are one association when that
 * table has exactly one key to each end. Otherwise (a self-referencing table,
 * or several keys to one end) only a named inverse links them.
 */
function joinIdentity(
  group: Group,
  tables: Tables,
  keysBetween: (from: Table, to: Table) => readonly Key[],
  sequence: number,
): string {
  const separate = `group\u0001${sequence}`;
  const [first] = group.navigations;
  const through = group.navigations.find(({ ref }) => ref.through !== undefined);
  if (first?.target === undefined || through === undefined || first.table === first.target) return separate;
  const ends = [first.table, first.target];
  const throughName = through.ref.through as string;
  const table = tables.resolve(through.entry, { target: throughName, kind: 'navigation' });
  if (table !== undefined && ends.some((end) => keysBetween(table, end).length !== 1)) return separate;
  return ['through', table?.id ?? `?${throughName}`, ...ends.map((end) => end.id).sort(compareStrings)].join('\u0001');
}

function manyToMany(navigations: readonly Declaration[], tables: Tables): Draft {
  // Listed from the side that owns the association table, else by name.
  const ordered = [...navigations].sort(
    (a, b) =>
      Number(b.ref.keySide === 'join-table') - Number(a.ref.keySide === 'join-table') ||
      compareStrings(a.table.name, b.table.name) ||
      compareStrings(a.ref.field, b.ref.field),
  );
  const first = ordered[0] as Declaration;
  const through = ordered.find(({ ref }) => ref.through !== undefined);
  const throughTable =
    through === undefined ? undefined : tables.resolve(through.entry, { target: through.ref.through as string, kind: 'navigation' });
  const throughName = throughTable?.name ?? through?.ref.through;
  // An association table that holds each target once stores a one-to-many.
  const single = ordered.length === 1 && first.ref.unique === true;
  if (single) {
    return {
      baseId: `${endId(first.table)}.${first.ref.field}<-${first.target === undefined ? first.ref.target : endId(first.target)}`,
      from: endOf(first.target, first.ref.target, []),
      to: endOf(first.table, first.table.name, []),
      cardinality: 'many-to-one',
      ...(throughName === undefined ? {} : { through: throughName }),
      declarations: ordered,
      implied: impliedBy(ordered),
      certainty: certaintyOf(ordered),
    };
  }
  return {
    baseId: `${endId(first.table)}.${first.ref.field}<->${first.target === undefined ? first.ref.target : endId(first.target)}`,
    from: endOf(first.table, first.table.name, []),
    to: endOf(first.target, first.ref.target, []),
    cardinality: 'many-to-many',
    ...(throughName === undefined ? {} : { through: throughName }),
    declarations: ordered,
    implied: impliedBy(ordered),
    certainty: certaintyOf(ordered),
  };
}

// ── relationships ────────────────────────────────────────────────────────────

/** What holds for an association whichever of these keys it uses. */
function sharedBy(options: readonly Draft[]): Partial<Draft> {
  const [first] = options as readonly [Draft];
  const same = (read: (draft: Draft) => unknown): boolean => options.every((option) => read(option) === read(first));
  if (!same(({ from }) => from.table) || !same(({ to }) => to.table)) return {};
  return {
    from: { ...first.from, columns: [] },
    to: { ...first.to, columns: [] },
    ...(same(({ cardinality }) => cardinality) ? { cardinality: first.cardinality } : {}),
    ...(first.nullable !== undefined && same(({ nullable }) => nullable) ? { nullable: first.nullable } : {}),
  };
}

/** An association no key was read for: only what its navigations say. */
function navigationOnly(group: Group): Draft {
  const { navigations } = group;
  // The end that stores the key, or holds the single row, is `from`.
  const holder =
    navigations.find(({ ref }) => ref.keySide === 'source') ??
    navigations.find(({ ref }) => ref.collection === false && ref.keySide !== 'target');
  const list = navigations.find(({ ref }) => ref.collection === true);
  const anchor = holder ?? list ?? (navigations[0] as Declaration);
  const flipped = holder === undefined && (list !== undefined || anchor.ref.keySide === 'target');
  const [from, to, fromName, toName] = flipped
    ? [anchor.target, anchor.table, anchor.ref.target, anchor.table.name]
    : [anchor.table, anchor.target, anchor.table.name, anchor.ref.target];

  const optional = holder?.ref.keySide === 'source' ? holder.ref.optional : undefined;
  const scalarEnds = new Set(
    navigations.filter(({ ref }) => ref.collection === false).map(({ table, ref }) => `${table.id}\u0001${ref.field}`),
  );
  // One row on this end; without a unique key read, any number on the other.
  const cardinality =
    isOneToOne(anchor) || (list === undefined && scalarEnds.size > 1)
      ? ('one-to-one' as const)
      : holder !== undefined || list !== undefined
        ? ('many-to-one' as const)
        : undefined;
  return {
    baseId: `${endId(anchor.table)}.${anchor.ref.field}->${anchor.target === undefined ? anchor.ref.target : endId(anchor.target)}`,
    from: endOf(from, fromName, []),
    to: endOf(to, toName, []),
    ...(cardinality === undefined ? {} : { cardinality }),
    ...(optional === undefined ? {} : { nullable: optional }),
    declarations: navigations,
    implied: impliedBy(navigations),
    certainty: certaintyOf(navigations),
  };
}

/** Whether a declaration's own entry lists it as one-to-one. */
function isOneToOne({ entry, ref }: Declaration): boolean {
  return ref.unique === true || entry.relations.some((relation) => relation.field === ref.field && relation.cardinality === 'one-to-one');
}

function keyRelationship(key: Key, report: Report): Draft {
  const conflicts: string[] = [];
  const conflict = (kind: ConflictKind, text: string, at: Declaration): void => {
    conflicts.push(text);
    report.conflict(kind, text, at);
  };
  const label = `${key.table.name}.${key.columns.join('+') || (key.declarations[0] as Declaration).ref.field}`;
  const keyRefs = key.declarations.filter((declaration) => declaration.table === key.table && !isParentSide(key, declaration));
  const anchor = keyRefs[0] ?? (key.declarations[0] as Declaration);

  // An array of references (Mongoose `[{ ref }]`) holds many targets, and
  // nothing stops two documents from holding the same one.
  if (keyRefs.some(({ ref }) => ref.kind === 'foreign-key' && ref.collection === true)) {
    return {
      ...endsOf(key),
      cardinality: 'many-to-many',
      declarations: key.declarations,
      implied: impliedBy(key.declarations),
      certainty: certaintyOf(key.declarations),
      baseId: keyId(key),
    };
  }

  // Each entry that has the columns states them on its own: the model and,
  // when there is one, the table the migrations build.
  const verdicts = key.table.entries
    .map((entry) => ({
      entry,
      nullable: nullabilityIn(entry, key),
      unique: isUniqueIn(entry, key.columns) || keyRefs.some((declaration) => declaration.entry === entry && declaration.ref.unique === true),
      complete: key.columns.length > 0 && key.columns.every((column) => hasColumn(entry, column)),
      declares: keyRefs.some((declaration) => declaration.entry === entry),
    }))
    .filter((verdict) => verdict.complete || verdict.declares);
  const models = verdicts.filter(({ entry }) => !isMigrationEntry(entry));
  const databases = verdicts.filter(({ entry }) => isMigrationEntry(entry));

  let nullable: boolean | undefined;
  const stated = new Set(verdicts.map((verdict) => verdict.nullable).filter((value) => value !== undefined));
  if (stated.size === 1) nullable = [...stated][0];
  else if (stated.size > 1) {
    const say = (value: boolean): string =>
      unique(verdicts.filter((verdict) => verdict.nullable === value).map(({ entry }) => entry.source.file)).sort(compareStrings).join(', ');
    conflict('migration', `${label} is nullable in ${say(true)} and NOT NULL in ${say(false)}`, anchor);
  }

  let isUnique = verdicts.some((verdict) => verdict.unique);
  const readInDatabase = databases.filter((verdict) => verdict.complete);
  if (readInDatabase.length > 0 && isUnique && !readInDatabase.some((verdict) => verdict.unique)) {
    // The constraint is what limits the rows; without it the parent can have several.
    isUnique = false;
    conflict(
      'migration',
      `${label} is one-to-one in code, but no unique constraint on it was read from ${readInDatabase.map(({ entry }) => entry.source.file).join(', ')}`,
      anchor,
    );
  }
  if (models.some((verdict) => verdict.declares) && readInDatabase.length > 0 && !databases.some((verdict) => verdict.declares)) {
    conflict(
      'migration',
      `${label} references ${key.targetName} in code, but no such foreign key was read from ${readInDatabase.map(({ entry }) => entry.source.file).join(', ')}`,
      anchor,
    );
  }

  for (const declaration of key.declarations) {
    const { ref, table } = declaration;
    if (ref.kind !== 'navigation') continue;
    if (isParentSide(key, declaration)) {
      if (ref.collection === false && !isUnique && key.columns.length > 0) {
        conflict('cardinality', `${table.name}.${ref.field} holds one row, but no unique constraint on ${label} was read`, declaration);
      } else if (ref.collection === true && isUnique) {
        conflict('cardinality', `${table.name}.${ref.field} is a collection, but ${label} is unique`, declaration);
      }
    } else if (ref.optional !== undefined) {
      // The column decides; the navigation speaks for it only when it was not read.
      if (nullable === undefined && !verdicts.some((verdict) => verdict.complete)) nullable = ref.optional;
      else if (nullable !== undefined && nullable !== ref.optional) {
        conflict(
          'nullability',
          `${table.name}.${ref.field} is declared ${ref.optional ? 'optional' : 'required'}, but ${label} is ${nullable ? 'nullable' : 'NOT NULL'}`,
          declaration,
        );
      }
    }
  }

  const constraint = key.declarations.map(({ ref }) => ref.constraint).find((name) => name !== undefined);
  return {
    baseId: keyId(key),
    ...endsOf(key),
    cardinality: isUnique ? 'one-to-one' : 'many-to-one',
    ...(nullable === undefined ? {} : { nullable }),
    ...(key.columns.length === 0 ? {} : { unique: isUnique }),
    ...(constraint === undefined ? {} : { constraint }),
    declarations: key.declarations,
    implied: impliedBy(key.declarations),
    certainty: certaintyOf(keyRefs.length === 0 ? key.declarations : keyRefs),
    ...(conflicts.length === 0 ? {} : { conflicts: conflicts.sort(compareStrings) }),
  };
}

/** Whether a declaration sits on the referenced table rather than on the one holding the key. */
function isParentSide(key: Key, { table, ref }: Declaration): boolean {
  if (ref.kind === 'foreign-key') return false;
  if (key.table !== key.target) return table === key.target;
  return ref.keySide === undefined ? ref.collection === true : ref.keySide === 'target';
}

function endsOf(key: Key): Pick<SchemaRelationship, 'from' | 'to'> {
  const stated = key.declarations.map(({ ref }) => ref.targetColumns).find((columns) => columns !== undefined && columns.length > 0);
  // A reference that names no column means the target's primary key.
  const primary = (key.target?.entries ?? [])
    .map((entry) => entry.fields.filter((field) => field.isPrimaryKey === true).map((field) => field.name))
    .find((columns) => columns.length > 0 && columns.length === key.columns.length);
  return { from: endOf(key.table, key.table.name, key.columns), to: endOf(key.target, key.targetName, stated ?? primary ?? []) };
}

function endOf(table: Table | undefined, name: string, columns: readonly string[]): SchemaRelationshipEnd {
  return {
    ...(table?.workspace === undefined ? {} : { workspace: table.workspace }),
    table: table?.name ?? name,
    columns: [...columns],
    resolved: table !== undefined,
  };
}

function endId(table: Table): string {
  return table.workspace === undefined ? table.name : `${table.workspace === '' ? '.' : table.workspace}:${table.name}`;
}

function keyId(key: Key): string {
  const columns = key.columns.length > 0 ? key.columns.join(',') : `${(key.declarations[0] as Declaration).ref.field}?`;
  return `${endId(key.table)}(${columns})->${key.target === undefined ? key.targetName : endId(key.target)}`;
}

/** Inverses the ORM adds to the target (`related_name`), which the target itself does not declare. */
function impliedBy(declarations: readonly Declaration[]): readonly SchemaRelationshipDeclaration[] {
  return declarations.flatMap(({ ref, target, entry }) =>
    ref.impliedInverse === undefined || target === undefined || declarations.some((other) => other.table === target && other.ref.field === ref.impliedInverse)
      ? []
      : [{
          ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
          table: target.name,
          field: ref.impliedInverse,
          kind: 'navigation' as const,
          source: ref.source ?? entry.source,
        }],
  );
}

function certaintyOf(declarations: readonly Declaration[]): 'high' | 'low' {
  return declarations.some(({ entry }) => entry.certainty === 'high') ? 'high' : 'low';
}

// ── column facts ─────────────────────────────────────────────────────────────

function fieldOf(entry: SchemaEntry, column: string): SchemaEntry['fields'][number] | undefined {
  const wanted = column.toLowerCase();
  return entry.fields.find((field) => field.name === column) ?? entry.fields.find((field) => field.name.toLowerCase() === wanted);
}

function hasColumn(entry: SchemaEntry, column: string): boolean {
  return fieldOf(entry, column) !== undefined;
}

/** A composite key with one NULL column references nothing, so one nullable column makes it optional. */
function nullabilityIn(entry: SchemaEntry, key: Key): boolean | undefined {
  const stated = key.declarations
    .filter((declaration) => declaration.entry === entry && !isParentSide(key, declaration))
    .map(({ ref }) => ref.nullable)
    .find((value) => value !== undefined);
  if (stated !== undefined) return stated === 'unknown' ? undefined : stated;
  if (key.columns.length === 0) return undefined;
  const values = key.columns.map((column) => {
    const field = fieldOf(entry, column);
    return field?.isPrimaryKey === true ? false : field?.nullable;
  });
  if (values.includes(true)) return true;
  return values.every((value) => value === false) ? false : undefined;
}

/** Whether a constraint over these columns, or some of them, allows each value once. */
function isUniqueIn(entry: SchemaEntry, columns: readonly string[]): boolean {
  if (columns.length === 0) return false;
  const wanted = new Set(columns.map((column) => column.toLowerCase()));
  const covers = (set: readonly string[]): boolean => set.length > 0 && set.every((column) => wanted.has(column.toLowerCase()));
  const full = entry.indexes.filter((index) => index.unique === true && index.partial !== true);
  // Some readers mark a column unique because of its index, conditional or not.
  const onlyPartial = (column: string): boolean =>
    entry.indexes.some((index) => index.unique === true && index.partial === true && index.fields.length === 1 && index.fields[0] === column) &&
    !full.some((index) => index.fields.length === 1 && index.fields[0] === column);
  return (
    covers(entry.fields.filter((field) => field.isPrimaryKey === true).map((field) => field.name)) ||
    entry.fields.some((field) => field.isUnique === true && covers([field.name]) && !onlyPartial(field.name)) ||
    full.some((index) => covers(index.fields)) ||
    (entry.uniqueKeys ?? []).some(covers)
  );
}

// ── output ───────────────────────────────────────────────────────────────────

function finish(drafts: readonly Draft[]): readonly SchemaRelationship[] {
  const built = drafts.map(({ baseId, declarations, implied, ...rest }) => {
    const seen = new Set<string>();
    const listed: SchemaRelationshipDeclaration[] = [
      ...declarations.map(({ table, entry, ref }) => ({
        ...(table.workspace === undefined ? {} : { workspace: table.workspace }),
        table: table.name,
        field: ref.field,
        kind: ref.kind,
        source: ref.source ?? entry.source,
      })),
      ...implied,
    ].filter((item) => {
      const identity = JSON.stringify([item.workspace, item.table, item.field, item.kind, item.source.file, item.source.line]);
      return seen.has(identity) ? false : (seen.add(identity), true);
    });
    listed.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.table, b.table) ||
        compareStrings(a.field, b.field) ||
        compareSources(a.source, b.source),
    );
    return { id: baseId, ...rest, declarations: listed };
  });
  built.sort((a, b) => compareStrings(a.id, b.id) || compareStrings(JSON.stringify(a.declarations), JSON.stringify(b.declarations)));
  const counts = new Map<string, number>();
  return built.map((relationship) => {
    const count = (counts.get(relationship.id) ?? 0) + 1;
    counts.set(relationship.id, count);
    return count === 1 ? relationship : { ...relationship, id: `${relationship.id}#${count}` };
  });
}

function compareSources(a: SourceRef, b: SourceRef): number {
  return compareStrings(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0);
}

type ConflictKind = 'nullability' | 'cardinality' | 'migration' | 'target' | 'inverse';

const CONFLICTS: Readonly<Record<ConflictKind, { readonly kind: string; readonly lead: string; readonly outcome: string }>> = Object.freeze({
  nullability: {
    kind: 'schema-relation-nullability-conflict',
    lead: 'navigation(s) disagree with their foreign key about whether the related row can be absent',
    outcome: 'The relationship shows what the column allows.',
  },
  cardinality: {
    kind: 'schema-relation-cardinality-conflict',
    lead: 'navigation(s) disagree with the constraints on their foreign key about how many rows can be related',
    outcome: 'The relationship shows what the constraints that were read allow.',
  },
  migration: {
    kind: 'schema-relation-migration-conflict',
    lead: 'foreign key(s) are declared differently in the models and in the SQL migrations',
    outcome: 'Nullability is shown as unknown where the two disagree, and one-to-one only where a unique constraint was read.',
  },
  target: {
    kind: 'schema-relation-target-conflict',
    lead: 'foreign key column(s) reference more than one table',
    outcome: 'Each reference is listed. Whether these are separate constraints or one declaration is out of date cannot be told from the source.',
  },
  inverse: {
    kind: 'schema-relation-inverse-conflict',
    lead: 'pair(s) of navigations name each other as inverses but use different foreign keys',
    outcome: 'Each is shown with the key it names.',
  },
});

/** Collects disagreements so that each kind is one finding naming what it affects, not one per relation. */
class Report {
  private readonly conflicts = new Map<ConflictKind, { text: string; at: Declaration }[]>();
  private readonly unassigned: Gap[] = [];

  conflict(kind: ConflictKind, text: string, at: Declaration): void {
    push(this.conflicts, kind, { text, at });
  }

  inverseConflict(group: Group, keys: readonly Key[]): void {
    const names = group.navigations.map(({ table, ref }) => `${table.name}.${ref.field}`).sort(compareStrings);
    this.conflict('inverse', `${names.join(' and ')} use ${keys.map(keyId).sort(compareStrings).join(' and ')}`, group.navigations[0] as Declaration);
  }

  targetConflicts(keys: readonly Key[]): void {
    const byColumns = new Map<string, Key[]>();
    for (const key of keys) {
      if (key.columns.length === 0 || key.target === undefined) continue;
      push(byColumns, `${key.table.id}\u0001${key.columns.map((column) => column.toLowerCase()).sort(compareStrings).join('\u0002')}`, key);
    }
    for (const same of byColumns.values()) {
      if (same.length < 2) continue;
      const [first] = same as [Key];
      const targets = same.map((key) => key.targetName).sort(compareStrings).join(' and ');
      this.conflict('target', `${first.table.name}.${first.columns.join('+')} references ${targets}`, first.declarations[0] as Declaration);
    }
  }

  ambiguous(group: Group, candidates: readonly Key[]): void {
    const names = group.navigations.map(({ table, ref }) => `${table.name}.${ref.field}`).sort(compareStrings);
    const first = group.navigations[0] as Declaration;
    this.unassigned.push({
      extractor: 'schema',
      kind: 'schema-relation-ambiguous',
      message:
        `${names.map((name) => `'${name}'`).join(' and ')} could follow any of ${candidates.length} foreign keys: ` +
        `${candidates.map(keyId).sort(compareStrings).join(', ')}. Nothing in the source says which, so it is listed as ` +
        'ambiguous rather than merged into one of them.',
      source: first.ref.source ?? first.entry.source,
      certainty: 'low',
      affects: unique(names),
    });
  }

  gaps(): readonly Gap[] {
    const conflicts = [...this.conflicts].map(([kind, items]): Gap => {
      const { kind: code, lead, outcome } = CONFLICTS[kind];
      const sorted = [...items].sort(
        (a, b) => compareStrings(a.text, b.text) || compareStrings(a.at.entry.source.file, b.at.entry.source.file),
      );
      const texts = unique(sorted.map(({ text }) => text));
      const first = (sorted[0] as { at: Declaration }).at;
      return {
        extractor: 'schema',
        kind: code,
        message:
          `${texts.length} ${lead}: ${texts.slice(0, 20).join('; ')}` +
          `${texts.length > 20 ? `; and ${texts.length - 20} more` : ''}. ${outcome}`,
        source: first.ref.source ?? first.entry.source,
        certainty: 'low',
        affects: unique(sorted.map(({ at }) => `${at.table.name}.${at.ref.field}`)).sort(compareStrings),
      };
    });
    return [...conflicts, ...this.unassigned];
  }
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function push<K, V>(map: Map<K, V[]>, key: K, ...values: readonly V[]): void {
  const bucket = map.get(key);
  if (bucket === undefined) map.set(key, [...values]);
  else bucket.push(...values);
}
