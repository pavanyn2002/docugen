import type { ExtractResult, ExtractorId } from '../types/core.js';
import type {
  ConfigResult,
  DepsResult,
  EndpointsResult,
  JobsResult,
  RoutesResult,
  SchemaResult,
} from '../types/entries.js';
import { compareStrings } from '../util/sort.js';
import { catalogShapes } from './shape-catalog.js';
import type { ShapeCatalog } from './shape-catalog.js';

/**
 * A normalised, location-free model of what the code exposes.
 *
 * `check` used to know only that a Markdown page would change, and every page
 * carries the evidence fingerprint, so any change marked every page stale and
 * nobody could tell what had actually changed. This model is what the pages
 * are rendered from, reduced to the facts a reviewer cares about, keyed by a
 * stable identity, and committed next to them. Two snapshots can then be
 * compared field by field: an endpoint removed, a guard dropped, a column made
 * non-nullable.
 *
 * Line numbers are left out on purpose. Adding a comment above a route moves
 * every line below it; that is not a change to the API and must not read as one.
 * Values from configuration are never recorded, and a code default is recorded
 * only when the name does not look like a secret.
 */
export const SNAPSHOT_FILE = 'snapshot.json';
export const SNAPSHOT_FORMAT = 'docugen-snapshot/1';
/** First key of the file. Marks it as generated, as the Markdown marker does for pages. */
export const SNAPSHOT_MARKER = 'docgen:generated — do not edit by hand; regenerate with `docgen sync`';

export interface EndpointFacts {
  readonly method: string;
  readonly path: string;
  /**
   * Wire protocol for endpoints that are not plain HTTP (`grpc`, `websocket`,
   * `socket.io`, ...). Absent for HTTP, so snapshots of HTTP-only repositories
   * are unchanged.
   */
  readonly protocol?: string;
  /** gRPC streaming direction (`client`, `server`, `bidi`); absent for a unary call. */
  readonly streaming?: string;
  readonly application?: string;
  readonly params: readonly string[];
  /** Middleware in run order; auth guards appear here. */
  readonly guards: readonly string[];
  /**
   * What the code shows about who may call the endpoint, where a reader
   * classifies dependencies (FastAPI). Absent for other frameworks and in
   * snapshots written before it was recorded.
   */
  readonly access?: AccessFacts;
  readonly request?: string;
  readonly response?: string;
  /** Key of the request shape in the `shapes` section. */
  readonly requestKey?: string;
  /** Key of the response shape in the `shapes` section. */
  readonly responseKey?: string;
  /** False when a mounted prefix could not be established statically. */
  readonly resolved: boolean;
  /** True when the code deliberately hides the endpoint from its generated API spec. */
  readonly specExcluded?: boolean;
  readonly certainty: string;
  readonly file: string;
}

export interface AccessFacts {
  /** `guarded`, `optional`, `unresolved` or `none-found`; see `AccessStatus`. */
  readonly status: string;
  /** Sorted by name. Absent when there are none. */
  readonly dependencies?: readonly DependencyFacts[];
}

export interface DependencyFacts {
  readonly name: string;
  /** `authentication`, `authorization`, `ordinary` or `unresolved`. */
  readonly kind: string;
  /** Where it is declared, when that is not a handler parameter: `dependencies` or `class`. */
  readonly via?: string;
  /** Authentication that lets a request without credentials through. */
  readonly optional?: true;
  /** What an authorization check looks at. */
  readonly checks?: readonly string[];
  readonly scopes?: readonly string[];
}

export interface RouteFacts {
  readonly path: string;
  readonly kind: string;
  readonly params: readonly string[];
  readonly guards: readonly string[];
  readonly file: string;
}

export interface ColumnFacts {
  readonly type: string;
  readonly nullable?: boolean;
  readonly primaryKey?: boolean;
  readonly unique?: boolean;
  readonly default?: string;
}

export interface TableFacts {
  readonly name: string;
  readonly kind: string;
  readonly model?: string;
  readonly columns: Readonly<Record<string, ColumnFacts>>;
  readonly indexes: readonly string[];
  readonly relations: readonly string[];
  readonly file: string;
}

export interface ConfigFacts {
  readonly name: string;
  readonly kind: string;
  /** Workspace that reads it, in a monorepo. */
  readonly workspace?: string;
  readonly secretLike: boolean;
  /** Declared in a .env file, schema, or manifest. */
  readonly declared: boolean;
  /** Code fallback; never recorded for secret-like names. */
  readonly default?: string;
}

export interface JobFacts {
  readonly name: string;
  readonly kind: string;
  readonly schedule?: string;
  readonly channel?: string;
  readonly runtime?: string;
  readonly file: string;
}

/** One field of a shape, as declared. Flags are recorded only when true. */
export interface ShapeFieldFacts {
  readonly name: string;
  /** Type as written in the source. */
  readonly type: string;
  readonly optional?: true;
  readonly nullable?: true;
  readonly list?: true;
  /** Key in the `shapes` section of the shape the type refers to; its bare name when that shape is not recorded. */
  readonly shape?: string;
}

/**
 * A request or response shape. `fields` (declaration order) is present only
 * when the declaration was read; `complete` is then false when some fields
 * could not be read and the list is a subset.
 */
export interface ShapeFacts {
  readonly name: string;
  readonly kind: string;
  readonly file?: string;
  readonly fields?: readonly ShapeFieldFacts[];
  readonly complete?: boolean;
}

export interface Snapshot {
  readonly $generated: string;
  readonly format: string;
  /** Present only for extractors that ran, so "not run" never reads as "everything removed". */
  readonly endpoints?: Readonly<Record<string, EndpointFacts>>;
  readonly routes?: Readonly<Record<string, RouteFacts>>;
  readonly tables?: Readonly<Record<string, TableFacts>>;
  readonly config?: Readonly<Record<string, ConfigFacts>>;
  readonly jobs?: Readonly<Record<string, JobFacts>>;
  /**
   * Request and response shapes of the endpoints, keyed `kind:name` (plus
   * ` @ <file>` when two share that). Absent when no endpoint names a shape,
   * and in snapshots written before shapes were recorded.
   */
  readonly shapes?: Readonly<Record<string, ShapeFacts>>;
  /** External packages imported by source files. */
  readonly packages?: readonly string[];
  /** What could not be determined, counted per `extractor/kind`. */
  readonly gaps: Readonly<Record<string, number>>;
}

export const SNAPSHOT_SECTIONS = ['endpoints', 'routes', 'tables', 'config', 'jobs', 'shapes'] as const;
export type SnapshotSection = (typeof SNAPSHOT_SECTIONS)[number];

/** Build the snapshot from extraction results (the same projection the pages use). */
export function buildSnapshot(results: ReadonlyMap<ExtractorId, ExtractResult>): Snapshot {
  const get = <T>(id: ExtractorId): T | undefined => results.get(id) as T | undefined;
  const endpoints = get<EndpointsResult>('endpoints');
  const routes = get<RoutesResult>('routes');
  const schema = get<SchemaResult>('schema');
  const config = get<ConfigResult>('config');
  const jobs = get<JobsResult>('jobs');
  const deps = get<DepsResult>('deps');

  const gaps: Record<string, number> = {};
  for (const result of results.values()) {
    for (const gap of result.gaps) {
      const key = `${gap.extractor}/${gap.kind}`;
      gaps[key] = (gaps[key] ?? 0) + 1;
    }
  }

  const catalog = endpoints === undefined ? undefined : catalogShapes(endpoints.entries, endpoints.shapes ?? []);

  return {
    $generated: SNAPSHOT_MARKER,
    format: SNAPSHOT_FORMAT,
    ...(endpoints === undefined || catalog === undefined ? {} : {
      endpoints: keyed(endpoints.entries.map((entry) => {
        const facts: EndpointFacts = {
          method: entry.method,
          path: entry.path,
          ...protocolFacts(entry),
          ...(entry.application === undefined ? {} : { application: entry.application }),
          params: [...entry.params],
          guards: [...entry.middleware],
          ...accessFacts(entry),
          ...(entry.requestShape === undefined ? {} : { request: entry.requestShape.name }),
          ...(entry.responseShape === undefined ? {} : { response: entry.responseShape.name }),
          ...shapeKeys(catalog, entry),
          resolved: entry.finalPathResolved !== false,
          ...(entry.specExcluded === true ? { specExcluded: true } : {}),
          certainty: entry.certainty,
          file: entry.source.file,
        };
        return { key: `${entry.method} ${entry.path}`, qualifier: entry.application, value: facts };
      })),
    }),
    // Left out when no endpoint names a shape, so such snapshots are unchanged.
    ...(catalog === undefined || catalog.shapes.length === 0 ? {} : { shapes: shapeFacts(catalog) }),
    ...(routes === undefined ? {} : {
      routes: keyed(routes.entries.map((entry) => ({
        key: entry.kind === 'page' ? entry.path : `${entry.path} (${entry.kind})`,
        value: {
          path: entry.path,
          kind: entry.kind,
          params: [...entry.params],
          guards: uniqueSorted(entry.guards.map((guard) => guard.name)),
          file: entry.source.file,
        },
      }))),
    }),
    ...(schema === undefined ? {} : {
      tables: keyed(schema.entries.map((entry) => {
        const columns: Record<string, ColumnFacts> = {};
        for (const field of [...entry.fields].sort((a, b) => compareStrings(a.name, b.name))) {
          columns[field.name] = {
            type: field.type,
            ...(field.nullable === undefined ? {} : { nullable: field.nullable }),
            ...(field.isPrimaryKey === true ? { primaryKey: true } : {}),
            ...(field.isUnique === true ? { unique: true } : {}),
            ...(field.defaultValue === undefined ? {} : { default: field.defaultValue }),
          };
        }
        return { key: entry.name, qualifier: entry.workspace, value: {
          name: entry.name,
          kind: entry.kind,
          ...(entry.modelName === undefined || entry.modelName === entry.name ? {} : { model: entry.modelName }),
          columns,
          indexes: uniqueSorted(entry.indexes.map((index) =>
            `${index.unique === true ? 'unique ' : ''}(${index.fields.join(', ')})`)),
          relations: uniqueSorted(entry.relations.map((relation) =>
            `${relation.field} -> ${relation.targetModel}${relation.cardinality === undefined ? '' : ` (${relation.cardinality})`}`)),
          file: entry.source.file,
        } };
      })),
    }),
    ...(config === undefined ? {} : {
      config: keyed(config.entries.map((entry) => {
        return { key: entry.name, qualifier: entry.workspace, value: {
          name: entry.name,
          kind: entry.kind,
          ...(entry.workspace === undefined || entry.workspace === '' ? {} : { workspace: entry.workspace }),
          secretLike: entry.isSecretLike,
          declared: entry.declarations.length > 0,
          ...(entry.defaultValue === undefined || entry.isSecretLike ? {} : { default: entry.defaultValue }),
        } };
      })),
    }),
    ...(jobs === undefined ? {} : {
      jobs: keyed(jobs.entries.map((entry) => ({ key: `${entry.kind} ${entry.name}`, value: {
        name: entry.name,
        kind: entry.kind,
        ...(entry.schedule === undefined ? {} : { schedule: entry.schedule }),
        ...(entry.channel === undefined ? {} : { channel: entry.channel }),
        ...(entry.runtime === undefined ? {} : { runtime: entry.runtime }),
        file: entry.source.file,
      } }))),
    }),
    ...(deps === undefined ? {} : {
      packages: uniqueSorted(deps.entries.flatMap((entry) => entry.externals)),
    }),
    gaps: Object.fromEntries(Object.entries(gaps).sort(([a], [b]) => compareStrings(a, b))),
  };
}

/** `protocol` and `streaming`, only when the endpoint has them. */
function protocolFacts(entry: EndpointsResult['entries'][number]): Pick<EndpointFacts, 'protocol' | 'streaming'> {
  return {
    ...(entry.protocol === undefined ? {} : { protocol: entry.protocol }),
    ...(entry.streaming === undefined ? {} : { streaming: entry.streaming }),
  };
}

/** `access`, only where the reader established it. Evidence stays in the pages: it has line numbers. */
function accessFacts(entry: EndpointsResult['entries'][number]): Pick<EndpointFacts, 'access'> {
  if (entry.access === undefined) return {};
  const dependencies = entry.access.dependencies.map((item): DependencyFacts => ({
    name: item.name,
    kind: item.kind,
    ...(item.via === 'parameter' ? {} : { via: item.via }),
    ...(item.optional === true ? { optional: true as const } : {}),
    ...(item.checks === undefined ? {} : { checks: [...item.checks] }),
    ...(item.scopes === undefined ? {} : { scopes: [...item.scopes] }),
  }));
  return { access: { status: entry.access.status, ...(dependencies.length === 0 ? {} : { dependencies }) } };
}

/** `requestKey` / `responseKey`: which entry of the `shapes` section the endpoint uses. */
function shapeKeys(catalog: ShapeCatalog, entry: EndpointsResult['entries'][number]): Pick<EndpointFacts, 'requestKey' | 'responseKey'> {
  const request = entry.requestShape === undefined ? undefined : catalog.keyOf(entry.requestShape);
  const response = entry.responseShape === undefined ? undefined : catalog.keyOf(entry.responseShape);
  return {
    ...(request === undefined ? {} : { requestKey: request }),
    ...(response === undefined ? {} : { responseKey: response }),
  };
}

/** The `shapes` section: every catalogued shape, its fields when they were read. */
function shapeFacts(catalog: ShapeCatalog): Record<string, ShapeFacts> {
  const out: Record<string, ShapeFacts> = {};
  for (const { key, shape } of catalog.shapes) {
    out[key] = {
      name: shape.name,
      kind: shape.kind,
      ...(shape.source === undefined ? {} : { file: shape.source.file }),
      ...(shape.fields === undefined ? {} : {
        fields: shape.fields.map((field): ShapeFieldFacts => {
          const target = field.shape === undefined ? undefined : catalog.fieldShapeKey(shape, field.shape) ?? field.shape;
          return {
            name: field.name,
            type: field.type,
            ...(field.optional === true ? { optional: true as const } : {}),
            ...(field.nullable === true ? { nullable: true as const } : {}),
            ...(field.list === true ? { list: true as const } : {}),
            ...(target === undefined ? {} : { shape: target }),
          };
        }),
        complete: shape.fieldsComplete !== false,
      }),
    };
  }
  return out;
}

interface KeyedItem<T> {
  /** Identity a reader recognises: `GET /orders`, `users`, `PORT`. */
  readonly key: string;
  /** Application or workspace scope; used only to tell apart entries that share a key. */
  readonly qualifier?: string | undefined;
  readonly value: T;
}

/**
 * Key entries by identity, sorted.
 *
 * The plain key is used whenever it is unique. A scope is added only when two
 * entries share a key, because scope identifiers contain file paths. If they
 * were always part of the key, moving the file that creates the app would turn
 * every endpoint into one removed and one added. Two entries that still collide
 * (the same route registered twice, which extraction reports as a gap) are kept
 * apart by their file, then by order, so neither is silently dropped.
 */
function keyed<T extends object>(items: readonly KeyedItem<T>[]): Record<string, T> {
  const byKey = new Map<string, KeyedItem<T>[]>();
  for (const item of items) {
    const list = byKey.get(item.key);
    if (list === undefined) byKey.set(item.key, [item]);
    else list.push(item);
  }
  const out: [string, T][] = [];
  for (const [key, group] of byKey) {
    if (group.length === 1) {
      out.push([key, (group[0] as KeyedItem<T>).value]);
      continue;
    }
    const byScope = new Map<string, T[]>();
    for (const item of group) {
      const scope = item.qualifier === undefined || item.qualifier === '' ? '' : ` [${item.qualifier}]`;
      const list = byScope.get(scope);
      if (list === undefined) byScope.set(scope, [item.value]);
      else list.push(item.value);
    }
    for (const [scope, values] of byScope) {
      if (values.length === 1 && byScope.size > 1) {
        out.push([`${key}${scope}`, values[0] as T]);
        continue;
      }
      const sorted = [...values].sort((a, b) => compareStrings(stableJson(a), stableJson(b)));
      const seen = new Map<string, number>();
      for (const value of sorted) {
        const file = (value as { readonly file?: unknown }).file;
        const base = `${key}${scope} @ ${typeof file === 'string' ? file : '?'}`;
        const count = (seen.get(base) ?? 0) + 1;
        seen.set(base, count);
        out.push([count === 1 ? base : `${base} #${count}`, value]);
      }
    }
  }
  return Object.fromEntries(out.sort(([a], [b]) => compareStrings(a, b)));
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * One entity per line, so a pull request diff of the file reads as a list of
 * what changed rather than a wall of re-indented JSON.
 */
export function serialiseSnapshot(snapshot: Snapshot): string {
  const lines: string[] = ['{'];
  const entries = Object.entries(snapshot).filter(([, value]) => value !== undefined);
  entries.forEach(([key, value], index) => {
    const comma = index === entries.length - 1 ? '' : ',';
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const inner = Object.entries(value as Record<string, unknown>);
      if (inner.length === 0) {
        lines.push(`  ${JSON.stringify(key)}: {}${comma}`);
        return;
      }
      lines.push(`  ${JSON.stringify(key)}: {`);
      inner.forEach(([innerKey, innerValue], innerIndex) => {
        lines.push(`    ${JSON.stringify(innerKey)}: ${JSON.stringify(innerValue)}${innerIndex === inner.length - 1 ? '' : ','}`);
      });
      lines.push(`  }${comma}`);
      return;
    }
    lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}${comma}`);
  });
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

export class SnapshotFormatError extends Error {}

/** Parse a committed snapshot. Throws SnapshotFormatError on anything else. */
export function parseSnapshot(text: string): Snapshot {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new SnapshotFormatError(`not valid JSON: ${(error as Error).message}`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SnapshotFormatError('not a JSON object');
  }
  const record = value as Record<string, unknown>;
  if (record['format'] !== SNAPSHOT_FORMAT) {
    throw new SnapshotFormatError(`unsupported format ${JSON.stringify(record['format'])}; expected ${SNAPSHOT_FORMAT}`);
  }
  for (const section of [...SNAPSHOT_SECTIONS, 'gaps']) {
    const part = record[section];
    if (part !== undefined && (part === null || typeof part !== 'object' || Array.isArray(part))) {
      throw new SnapshotFormatError(`section '${section}' is not an object`);
    }
  }
  if (record['packages'] !== undefined && !Array.isArray(record['packages'])) {
    throw new SnapshotFormatError("section 'packages' is not an array");
  }
  return record as unknown as Snapshot;
}
