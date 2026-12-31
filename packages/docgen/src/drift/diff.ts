import { compareStrings } from '../util/sort.js';
import { compareShapes } from './shape-diff.js';
import type { EvidenceComparison, LogicEdit } from '../logic/record.js';
import type {
  AccessFacts,
  ColumnFacts,
  ConfigFacts,
  DependencyFacts,
  EndpointFacts,
  JobFacts,
  RouteFacts,
  Snapshot,
  TableFacts,
} from './snapshot.js';

/**
 * How a change affects someone who depends on the code.
 *
 *   breaking  an existing caller or deployment can stop working
 *             (endpoint or column removed, parameter or type changed)
 *   security  access control became weaker (a guard was removed)
 *   behaviour the logic behind an endpoint or job changed; whether that matters is
 *             for a reviewer, because the tool only knows that the code differs
 *   additive  something new exists; nothing existing changed
 *   info      worth knowing, not a contract change (file moved, default changed,
 *             extraction coverage changed)
 *
 * These are rules about the extracted facts, not judgements about intent:
 * a guard renamed from `auth` to `requireAuth` is reported as one removed and
 * one added, because the extractor cannot prove the two are equivalent.
 */
export type ChangeImpact = 'breaking' | 'security' | 'behaviour' | 'additive' | 'info';
export const CHANGE_IMPACTS: readonly ChangeImpact[] = ['breaking', 'security', 'behaviour', 'additive', 'info'];

export type ChangeCategory = 'endpoint' | 'shape' | 'route' | 'table' | 'column' | 'config' | 'job' | 'package' | 'coverage' | 'behaviour';

export interface SemanticChange {
  readonly category: ChangeCategory;
  readonly change: 'added' | 'removed' | 'changed';
  /** Stable identity of what changed, e.g. `DELETE /orders/:orderId` or `users.email`. */
  readonly subject: string;
  readonly field?: string;
  readonly before?: string;
  readonly after?: string;
  readonly impact: ChangeImpact;
  /** One sentence a reviewer can read without the JSON. */
  readonly message: string;
  /** Shape changes only: the shape's key in the snapshot's `shapes` section. */
  readonly shape?: string;
  /**
   * Shape changes only: every endpoint that uses the shape, directly or through
   * another shape, sorted. A change is reported once per shape, not per endpoint.
   */
  readonly endpoints?: readonly string[];
  /** Behaviour changes only: the file the changed code is in, and what differs in its text. */
  readonly evidence?: string;
  readonly edits?: readonly LogicEdit[];
}

export interface SnapshotComparison {
  readonly changes: readonly SemanticChange[];
  /**
   * Sections present on one side only (an extractor enabled or disabled). They
   * are not compared: absence of a whole section means "not run", not "removed".
   */
  readonly incomparable: readonly string[];
  readonly counts: Readonly<Record<ChangeImpact, number>>;
}

/** Compare two snapshots. Pure and deterministic. */
export function diffSnapshots(before: Snapshot, after: Snapshot, behaviour?: EvidenceComparison): SnapshotComparison {
  const changes: SemanticChange[] = [];
  const incomparable: string[] = [];

  const section = <T>(name: keyof Snapshot, compare: (a: Readonly<Record<string, T>>, b: Readonly<Record<string, T>>) => void): void => {
    const a = before[name] as Readonly<Record<string, T>> | undefined;
    const b = after[name] as Readonly<Record<string, T>> | undefined;
    if (a === undefined && b === undefined) return;
    if (a === undefined || b === undefined) {
      incomparable.push(name);
      return;
    }
    compare(a, b);
  };

  section<EndpointFacts>('endpoints', (a, b) => keyedDiff(a, b, {
    added: (key, value) => push(changes, 'endpoint', 'added', key, 'additive', `${endpointNoun(value)} ${key} was added.`),
    removed: (key, value) => push(changes, 'endpoint', 'removed', key, 'breaking', `${endpointNoun(value)} ${key} was removed.`),
    changed: (key, x, y) => compareEndpoint(changes, key, x, y),
  }));
  // Field-level shape rules (shape-diff.ts). A baseline without a `shapes`
  // section was written before shapes were recorded: nothing to compare.
  for (const change of compareShapes(before, after)) changes.push({ category: 'shape', ...change });
  section<RouteFacts>('routes', (a, b) => keyedDiff(a, b, {
    added: (key) => push(changes, 'route', 'added', key, 'additive', `Route ${key} was added.`),
    removed: (key) => push(changes, 'route', 'removed', key, 'breaking', `Route ${key} was removed.`),
    changed: (key, x, y) => compareRoute(changes, key, x, y),
  }));
  section<TableFacts>('tables', (a, b) => keyedDiff(a, b, {
    added: (key) => push(changes, 'table', 'added', key, 'additive', `Table ${key} was added.`),
    removed: (key) => push(changes, 'table', 'removed', key, 'breaking', `Table ${key} was removed.`),
    changed: (key, x, y) => compareTable(changes, key, x, y),
  }));
  section<ConfigFacts>('config', (a, b) => keyedDiff(a, b, {
    added: (key, value) => push(changes, 'config', 'added', key, 'additive',
      `Configuration ${key} is now read${value.default === undefined && !value.secretLike ? ' with no default in code' : ''}.`),
    removed: (key) => push(changes, 'config', 'removed', key, 'info', `Configuration ${key} is no longer read.`),
    changed: (key, x, y) => compareConfig(changes, key, x, y),
  }));
  section<JobFacts>('jobs', (a, b) => keyedDiff(a, b, {
    added: (key) => push(changes, 'job', 'added', key, 'additive', `Job ${key} was added.`),
    removed: (key) => push(changes, 'job', 'removed', key, 'breaking', `Job ${key} was removed.`),
    changed: (key, x, y) => compareJob(changes, key, x, y),
  }));

  if (before.packages !== undefined && after.packages !== undefined) {
    const was = new Set(before.packages);
    const now = new Set(after.packages);
    for (const name of after.packages) {
      if (!was.has(name)) push(changes, 'package', 'added', name, 'info', `Package ${name} is now imported.`);
    }
    for (const name of before.packages) {
      if (!now.has(name)) push(changes, 'package', 'removed', name, 'info', `Package ${name} is no longer imported.`);
    }
  } else if (before.packages !== undefined || after.packages !== undefined) {
    incomparable.push('packages');
  }

  const gapKeys = new Set([...Object.keys(before.gaps ?? {}), ...Object.keys(after.gaps ?? {})]);
  for (const key of gapKeys) {
    const was = before.gaps?.[key] ?? 0;
    const now = after.gaps?.[key] ?? 0;
    if (was === now) continue;
    push(changes, 'coverage', 'changed', key, 'info',
      `${now > was ? `${now - was} more` : `${was - now} fewer`} gap(s) of kind ${key} reported (${was} → ${now}); see the Gaps section of README.md.`,
      { field: 'unresolved', before: String(was), after: String(now) });
  }

  // A guard edited on a route's own registration line is already reported as a
  // guard change; the same line as behaviour would say it twice.
  const guarded = new Set(changes.filter((change) => change.category === 'endpoint' && change.field === 'guards').map((change) => change.subject));
  for (const change of behaviour?.changes ?? []) {
    if (change.registration && change.entries.every((entry) => guarded.has(entry))) continue;
    changes.push(behaviourChange(change));
  }

  const sorted = changes.sort((x, y) =>
    CHANGE_IMPACTS.indexOf(x.impact) - CHANGE_IMPACTS.indexOf(y.impact) ||
    compareStrings(x.category, y.category) ||
    compareStrings(x.subject, y.subject) ||
    compareStrings(x.field ?? '', y.field ?? '') ||
    compareStrings(x.change, y.change));
  const counts: Record<ChangeImpact, number> = { breaking: 0, security: 0, behaviour: 0, additive: 0, info: 0 };
  for (const change of sorted) counts[change.impact] += 1;
  return { changes: sorted, incomparable: incomparable.sort(compareStrings), counts };
}

function behaviourChange(change: EvidenceComparison['changes'][number]): SemanticChange {
  const { entries } = change;
  const reach = entries.length === 0 ? '' : ` Used by ${entries.slice(0, 3).join(', ')}${entries.length > 3 ? ` and ${entries.length - 3} more` : ''}.`;
  const { edits } = change;
  const what = edits.slice(0, 3).map((edit) => edit.message).join('; ') + (edits.length > 3 ? `; and ${edits.length - 3} more difference(s)` : '');
  return {
    category: 'behaviour',
    change: 'changed',
    subject: change.symbol,
    impact: 'behaviour',
    message: `Behavioural evidence changed in ${change.symbol} (${change.file}). ${what}.${reach} Review required.`,
    evidence: change.file,
    endpoints: entries,
    edits,
    ...(edits.length === 1 && edits[0]?.before !== undefined ? { before: edits[0].before } : {}),
    ...(edits.length === 1 && edits[0]?.after !== undefined ? { after: edits[0].after } : {}),
  };
}

function keyedDiff<T>(
  before: Readonly<Record<string, T>>,
  after: Readonly<Record<string, T>>,
  on: {
    added: (key: string, value: T) => void;
    removed: (key: string, value: T) => void;
    changed: (key: string, before: T, after: T) => void;
  },
): void {
  for (const [key, value] of Object.entries(after)) {
    const was = Object.hasOwn(before, key) ? before[key] : undefined;
    if (was === undefined) on.added(key, value);
    else if (JSON.stringify(was) !== JSON.stringify(value)) on.changed(key, was, value);
  }
  for (const [key, value] of Object.entries(before)) {
    if (!Object.hasOwn(after, key)) on.removed(key, value);
  }
}

function push(
  out: SemanticChange[],
  category: ChangeCategory,
  change: SemanticChange['change'],
  subject: string,
  impact: ChangeImpact,
  message: string,
  detail: { field?: string; before?: string; after?: string } = {},
): void {
  out.push({ category, change, subject, ...detail, impact, message });
}

const list = (values: readonly string[] | undefined): string => (values ?? []).join(', ') || '(none)';

function compareGuards(
  out: SemanticChange[],
  category: ChangeCategory,
  subject: string,
  before: readonly string[],
  after: readonly string[],
  access: { readonly before?: AccessFacts | undefined; readonly after?: AccessFacts | undefined } = {},
): void {
  const now = new Set(after);
  const was = new Set(before);
  let removed = before.filter((guard) => !now.has(guard));
  let added = after.filter((guard) => !was.has(guard));
  if (access.before === undefined && access.after !== undefined) {
    // The baseline is from a docgen that listed every `dependencies=[...]` entry
    // as a guard and did not read handler parameters. What it could not tell
    // apart is a difference in reading, not a change in the code.
    const read = access.after.dependencies ?? [];
    const notGuards = removed.filter((guard) => read.some((item) => item.name === guard && (item.kind === 'ordinary' || item.optional === true)));
    // `require_role` is now `require_role("admin")`: the same guard, told apart by its arguments.
    const renamed = removed.filter((guard) => added.some((name) => name.startsWith(`${guard}(`)));
    const newlyRead = added.filter((guard) => !renamed.some((name) => guard.startsWith(`${name}(`)) && read.some((item) => item.name === guard && item.via === undefined));
    const relabelled = added.filter((name) => renamed.some((guard) => name.startsWith(`${guard}(`)));
    removed = removed.filter((guard) => !notGuards.includes(guard) && !renamed.includes(guard));
    added = added.filter((guard) => !newlyRead.includes(guard) && !relabelled.includes(guard));
    if (renamed.length > 0) {
      push(out, category, 'changed', subject, 'info',
        `${subject} lists ${quoted(renamed)} with its arguments: ${quoted(relabelled)}.`,
        { field: 'guards', before: list(before), after: list(after) });
    }
    if (notGuards.length > 0) {
      push(out, category, 'changed', subject, 'info',
        `${subject} still runs ${quoted(notGuards)}, no longer listed as a guard because its code does not turn callers away.`,
        { field: 'guards', before: list(before), after: list(after) });
    }
    if (newlyRead.length > 0) {
      push(out, category, 'changed', subject, 'info',
        `${subject} runs ${quoted(newlyRead)}. The baseline was written by a docgen version that did not read handler parameters, so this may not be new.`,
        { field: 'guards', before: list(before), after: list(after) });
    }
  }
  if (removed.length > 0) {
    const still = removed.filter((guard) => access.after?.dependencies?.some((item) => item.name === guard));
    const left = after.length > 0 ? ''
      : access.after?.status === 'unresolved' ? ' and its authentication status is now unresolved'
      : ' and now has no guard or middleware';
    push(out, category, 'changed', subject, 'security',
      still.length === removed.length
        ? `${subject} still runs ${quoted(removed)}, but the code no longer shows that it turns callers away${left}.`
        : `${subject} lost ${quoted(removed)}${left}.`,
      { field: 'guards', before: list(before), after: list(after) });
  }
  if (added.length > 0) {
    // New middleware can reject requests that used to succeed.
    push(out, category, 'changed', subject, 'breaking',
      `${subject} now also runs ${added.map((guard) => `\`${guard}\``).join(', ')}.`,
      { field: 'guards', before: list(before), after: list(after) });
  }
  if (before.length === after.length && before.every((guard) => now.has(guard)) && before.join('\0') !== after.join('\0')) {
    push(out, category, 'changed', subject, 'info', `${subject} runs its middleware in a different order.`,
      { field: 'guards', before: list(before), after: list(after) });
  }
}

const quoted = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');

/** How much a dependency is shown to protect: a role check more than a login, a login more than nothing. */
function strength(item: DependencyFacts): number {
  return item.kind === 'authorization' ? 2 : item.kind === 'authentication' && item.optional !== true ? 1 : 0;
}

/**
 * What stands behind the guard names. A guard that keeps its name but no longer
 * checks the role protects less, and so does one whose required scopes shrank.
 */
function compareAccess(out: SemanticChange[], subject: string, before: EndpointFacts, after: EndpointFacts): void {
  if (before.access === undefined || after.access === undefined) return;
  const find = (facts: AccessFacts, name: string): DependencyFacts | undefined => facts.dependencies?.find((item) => item.name === name);
  const describe = (item: DependencyFacts): string =>
    `${item.optional === true ? 'optional ' : ''}${item.kind}${item.checks === undefined ? '' : ` (${item.checks.join(', ')})`}${item.scopes === undefined ? '' : ` with scopes ${item.scopes.join(', ')}`}`;
  const listed = new Set([...before.guards, ...after.guards]);
  const names = [...new Set([...(before.access.dependencies ?? []), ...(after.access.dependencies ?? [])].map((item) => item.name))].sort(compareStrings);
  for (const name of names) {
    const was = find(before.access, name);
    const now = find(after.access, name);
    if (was !== undefined && now !== undefined) {
      const detail = { field: 'access', before: describe(was), after: describe(now) };
      if (detail.before === detail.after) continue;
      // Losing or gaining the guard itself is already reported from the guard lists.
      if (before.guards.includes(name) !== after.guards.includes(name)) continue;
      const lost = [...(was.checks ?? []).filter((item) => !(now.checks ?? []).includes(item)), ...(was.scopes ?? []).filter((item) => !(now.scopes ?? []).includes(item))];
      const weaker = strength(now) < strength(was) || (strength(now) === strength(was) && lost.length > 0);
      push(out, 'endpoint', 'changed', subject, weaker ? 'security' : strength(now) > 0 ? 'breaking' : 'info',
        `\`${name}\` on ${subject} changed from ${detail.before} to ${detail.after}.`, detail);
      continue;
    }
    if (listed.has(name)) continue;
    // Not listed as a guard on either side: unresolved, optional, or declared on the handler's class.
    const item = (was ?? now) as DependencyFacts;
    if (item.kind === 'ordinary') continue;
    const guarding = strength(item) > 0;
    push(out, 'endpoint', 'changed', subject, was === undefined ? (guarding ? 'breaking' : 'info') : item.optional === true ? 'info' : 'security',
      `${subject} ${was === undefined ? 'now declares' : 'no longer declares'} the dependency \`${name}\` (${describe(item)}).`,
      { field: 'access', before: was === undefined ? '(none)' : describe(was), after: now === undefined ? '(none)' : describe(now) });
  }
}

/**
 * What kind of endpoint a snapshot entry is, for messages: removing a gRPC
 * method or a realtime event breaks callers just as removing a route does,
 * but a reviewer should see which it was.
 */
const NON_HTTP_METHODS: ReadonlySet<string> = new Set(['RPC', 'WS', 'EVENT']);

function endpointNoun(facts: EndpointFacts): string {
  if (facts.method === 'RPC') return 'gRPC method';
  if (facts.method === 'WS') return 'Realtime connection';
  if (facts.method === 'EVENT') return 'Realtime event';
  return 'Endpoint';
}

/**
 * Protocol and streaming mode. A client generated for a unary call cannot call
 * a streaming one (and the reverse), and a socket.io client cannot talk to a
 * plain WebSocket server, so either change is breaking.
 */
function compareProtocol(out: SemanticChange[], key: string, before: EndpointFacts, after: EndpointFacts): void {
  // An RPC, WS or EVENT entry is never plain HTTP. With no protocol recorded the
  // baseline was written by a docgen that did not record protocol or streaming
  // yet, so there is nothing to compare against.
  if (before.protocol === undefined && NON_HTTP_METHODS.has(before.method)) return;
  if (before.protocol !== after.protocol) {
    push(out, 'endpoint', 'changed', key, 'breaking',
      `${key} is now served over ${after.protocol ?? 'HTTP'} instead of ${before.protocol ?? 'HTTP'}.`,
      { field: 'protocol', before: before.protocol ?? 'http', after: after.protocol ?? 'http' });
  }
  if (before.streaming !== after.streaming) {
    push(out, 'endpoint', 'changed', key, 'breaking',
      `${key} streaming changed from ${before.streaming ?? 'unary'} to ${after.streaming ?? 'unary'}; clients built for the old mode cannot call it.`,
      { field: 'streaming', before: before.streaming ?? 'unary', after: after.streaming ?? 'unary' });
  }
}

/**
 * True when one shape name is the other with a package qualifier added or
 * dropped (`HelloRequest` and `greet.HelloRequest`): the same message, named
 * from the .proto contract instead of the generated class. Not a contract change.
 */
function protobufRequalified(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined || after === undefined) return false;
  return after.endsWith(`.${before}`) || before.endsWith(`.${after}`);
}

function compareEndpoint(out: SemanticChange[], key: string, before: EndpointFacts, after: EndpointFacts): void {
  compareGuards(out, 'endpoint', key, before.guards, after.guards, { before: before.access, after: after.access });
  compareAccess(out, key, before, after);
  compareProtocol(out, key, before, after);
  if (before.params.join('\0') !== after.params.join('\0')) {
    push(out, 'endpoint', 'changed', key, 'breaking', `${key} path parameters changed from ${list(before.params)} to ${list(after.params)}.`,
      { field: 'params', before: list(before.params), after: list(after.params) });
  }
  for (const field of ['request', 'response'] as const) {
    if (before[field] === after[field]) continue;
    // A shape that becomes visible, or stops being visible, says what docgen can
    // read, not that the contract changed: a newer reader names the DTO it could
    // not see before. Only one named shape replacing another is a contract change.
    const visibilityOnly = before[field] === undefined || after[field] === undefined;
    const requalified = protobufRequalified(before[field], after[field]);
    push(out, 'endpoint', 'changed', key, visibilityOnly || requalified ? 'info' : 'breaking',
      before[field] === undefined
        ? `${key} ${field} shape is now known: ${after[field]}.`
        : after[field] === undefined
          ? `${key} ${field} shape ${before[field]} can no longer be read statically.`
          : requalified
            ? `${key} ${field} shape ${before[field]} is now named by its full name ${after[field]}.`
            : `${key} ${field} shape changed from ${before[field]} to ${after[field]}.`,
      { field, before: before[field] ?? '', after: after[field] ?? '' });
  }
  if (before.resolved !== after.resolved) {
    push(out, 'endpoint', 'changed', key, 'info',
      after.resolved ? `${key} now has a statically resolved mount path.` : `${key} mount path can no longer be resolved statically.`,
      { field: 'resolved', before: String(before.resolved), after: String(after.resolved) });
  }
  if ((before.specExcluded === true) !== (after.specExcluded === true)) {
    push(out, 'endpoint', 'changed', key, 'info',
      after.specExcluded === true ? `${key} is now hidden from the generated API spec.` : `${key} is now included in the generated API spec.`,
      { field: 'specExcluded', before: String(before.specExcluded === true), after: String(after.specExcluded === true) });
  }
  if (before.file !== after.file) {
    push(out, 'endpoint', 'changed', key, 'info', `${key} handler moved from ${before.file} to ${after.file}.`,
      { field: 'file', before: before.file, after: after.file });
  }
}

function compareRoute(out: SemanticChange[], key: string, before: RouteFacts, after: RouteFacts): void {
  compareGuards(out, 'route', key, before.guards, after.guards);
  if (before.file !== after.file) {
    push(out, 'route', 'changed', key, 'info', `${key} moved from ${before.file} to ${after.file}.`,
      { field: 'file', before: before.file, after: after.file });
  }
}

function compareTable(out: SemanticChange[], key: string, before: TableFacts, after: TableFacts): void {
  keyedDiff<ColumnFacts>(before.columns, after.columns, {
    added: (column, value) => {
      const required = value.nullable === false && value.default === undefined && value.primaryKey !== true;
      push(out, 'column', 'added', `${key}.${column}`, required ? 'breaking' : 'additive',
        required
          ? `Column ${key}.${column} was added as NOT NULL without a default; existing rows and inserts need a value.`
          : `Column ${key}.${column} was added.`);
    },
    removed: (column) => push(out, 'column', 'removed', `${key}.${column}`, 'breaking', `Column ${key}.${column} was removed.`),
    changed: (column, x, y) => compareColumn(out, `${key}.${column}`, x, y),
  });
  const index = (values: readonly string[], other: readonly string[], change: 'added' | 'removed'): void => {
    for (const value of values) {
      if (other.includes(value)) continue;
      const unique = change === 'added' && value.startsWith('unique ');
      push(out, 'table', 'changed', key, unique ? 'breaking' : 'info',
        `${key} index ${value} was ${change}${unique ? '; existing duplicate rows would violate it' : ''}.`,
        { field: 'indexes', ...(change === 'added' ? { after: value } : { before: value }) });
    }
  };
  index(after.indexes, before.indexes, 'added');
  index(before.indexes, after.indexes, 'removed');
  for (const relation of after.relations) {
    if (!before.relations.includes(relation)) push(out, 'table', 'changed', key, 'additive', `${key} gained relation ${relation}.`, { field: 'relations', after: relation });
  }
  for (const relation of before.relations) {
    if (!after.relations.includes(relation)) push(out, 'table', 'changed', key, 'breaking', `${key} lost relation ${relation}.`, { field: 'relations', before: relation });
  }
  if (before.kind !== after.kind) {
    push(out, 'table', 'changed', key, 'breaking', `${key} changed from a ${before.kind} to a ${after.kind}.`, { field: 'kind', before: before.kind, after: after.kind });
  }
  if (before.file !== after.file) {
    push(out, 'table', 'changed', key, 'info', `${key} is now declared in ${after.file} (was ${before.file}).`, { field: 'file', before: before.file, after: after.file });
  }
}

function compareColumn(out: SemanticChange[], subject: string, before: ColumnFacts, after: ColumnFacts): void {
  if (before.type !== after.type) {
    push(out, 'column', 'changed', subject, 'breaking', `${subject} type changed from ${before.type} to ${after.type}.`,
      { field: 'type', before: before.type, after: after.type });
  }
  if (before.nullable !== after.nullable) {
    const tightened = after.nullable === false;
    push(out, 'column', 'changed', subject, tightened ? 'breaking' : 'info',
      tightened ? `${subject} is now NOT NULL.` : `${subject} nullability changed (${String(before.nullable ?? 'unknown')} → ${String(after.nullable ?? 'unknown')}).`,
      { field: 'nullable', before: String(before.nullable ?? 'unknown'), after: String(after.nullable ?? 'unknown') });
  }
  if ((before.unique === true) !== (after.unique === true)) {
    push(out, 'column', 'changed', subject, after.unique === true ? 'breaking' : 'info',
      after.unique === true ? `${subject} is now unique.` : `${subject} is no longer unique.`,
      { field: 'unique', before: String(before.unique === true), after: String(after.unique === true) });
  }
  if ((before.primaryKey === true) !== (after.primaryKey === true)) {
    push(out, 'column', 'changed', subject, 'breaking', `${subject} ${after.primaryKey === true ? 'became' : 'is no longer'} part of the primary key.`,
      { field: 'primaryKey', before: String(before.primaryKey === true), after: String(after.primaryKey === true) });
  }
  if (before.default !== after.default) {
    push(out, 'column', 'changed', subject, 'info', `${subject} default changed from ${before.default ?? '(none)'} to ${after.default ?? '(none)'}.`,
      { field: 'default', before: before.default ?? '', after: after.default ?? '' });
  }
}

function compareConfig(out: SemanticChange[], key: string, before: ConfigFacts, after: ConfigFacts): void {
  if (before.default !== after.default) {
    const lost = before.default !== undefined && after.default === undefined && !after.secretLike;
    push(out, 'config', 'changed', key, lost ? 'breaking' : 'info',
      lost
        ? `${key} no longer has a default in code; deployments that relied on it must now set it.`
        : `${key} default changed from ${before.default ?? '(none)'} to ${after.default ?? '(none)'}.`,
      { field: 'default', before: before.default ?? '', after: after.default ?? '' });
  }
  if (before.declared !== after.declared) {
    push(out, 'config', 'changed', key, 'info',
      after.declared ? `${key} is now declared (in a .env file, schema, or manifest).` : `${key} is no longer declared anywhere.`,
      { field: 'declared', before: String(before.declared), after: String(after.declared) });
  }
  if (before.secretLike !== after.secretLike || before.kind !== after.kind) {
    push(out, 'config', 'changed', key, 'info', `${key} classification changed.`, { field: 'kind' });
  }
}

function compareJob(out: SemanticChange[], key: string, before: JobFacts, after: JobFacts): void {
  if (before.schedule !== after.schedule) {
    push(out, 'job', 'changed', key, 'info', `${key} schedule changed from ${before.schedule ?? '(none)'} to ${after.schedule ?? '(none)'}.`,
      { field: 'schedule', before: before.schedule ?? '', after: after.schedule ?? '' });
  }
  if (before.channel !== after.channel) {
    push(out, 'job', 'changed', key, 'breaking', `${key} now consumes ${after.channel ?? '(none)'} instead of ${before.channel ?? '(none)'}; producers of the old channel are no longer served.`,
      { field: 'channel', before: before.channel ?? '', after: after.channel ?? '' });
  }
  if (before.runtime !== after.runtime) {
    push(out, 'job', 'changed', key, 'info', `${key} runtime changed from ${before.runtime ?? '(none)'} to ${after.runtime ?? '(none)'}.`,
      { field: 'runtime', before: before.runtime ?? '', after: after.runtime ?? '' });
  }
  if (before.file !== after.file) {
    push(out, 'job', 'changed', key, 'info', `${key} moved from ${before.file} to ${after.file}.`, { field: 'file', before: before.file, after: after.file });
  }
}

/** Parse `--fail-on`: a comma list of impacts, or `any`/`none`. */
export function parseFailOn(value: string | undefined): readonly ChangeImpact[] {
  if (value === undefined || value.trim() === '' || value.trim() === 'none') return [];
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.includes('any')) return CHANGE_IMPACTS;
  const invalid = parts.filter((part) => !(CHANGE_IMPACTS as readonly string[]).includes(part));
  if (invalid.length > 0) throw new RangeError(invalid.join(', '));
  return parts as ChangeImpact[];
}
