/**
 * Per-extractor entry shapes.
 *
 * Every field that a parser might fail to determine is optional. SPEC rule 5:
 * omit and record a Gap rather than guess. Nothing here has a default value
 * that could be mistaken for an observation.
 */
import type { Certainty, EntryBase, ExtractResult, SourceRef } from './core.js';

// ── routes ───────────────────────────────────────────────────────────────────

/**
 * `loading` is listed separately rather than folded into `template` because
 * "what does the user see while this is loading" is a question QA actually
 * asks, and collapsing it would lose that.
 */
export type RouteKind = 'page' | 'layout' | 'template' | 'loading' | 'error' | 'redirect';

export interface RouteEntry extends EntryBase {
  /** Normalised URL path, e.g. '/orders/[id]'. Framework syntax preserved. */
  readonly path: string;
  readonly kind: RouteKind;
  /** Dynamic segment names, e.g. ['id']. Empty for static routes. */
  readonly params: readonly string[];
  /** True for catch-all / splat segments. */
  readonly isCatchAll: boolean;
  /** The component or handler file backing this route, when resolvable. */
  readonly component?: SourceRef;
  /** Layout files wrapping this route, outermost first. */
  readonly layoutChain: readonly SourceRef[];
  /** Auth guards observed in code (middleware matchers, HOCs, decorators). */
  readonly guards: readonly RouteGuard[];
  /** Route group / segment name where the framework has one. */
  readonly group?: string;
}

export interface RouteGuard {
  /** e.g. 'middleware', 'withAuth', 'requireRole'. */
  readonly name: string;
  readonly source: SourceRef;
}

export type RoutesResult = ExtractResult<RouteEntry>;

// ── endpoints ────────────────────────────────────────────────────────────────

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  /** Express's `router.search()`, the WebDAV SEARCH verb. */
  | 'SEARCH'
  /** Registered via app.all() or equivalent. */
  | 'ALL'
  /**
   * An RPC-style operation rather than an HTTP route: a GraphQL field of
   * Query, Mutation or Subscription, or a tRPC procedure. Its `path` is the
   * operation's name (`users`, `viewer.bookings.get`), not a URL.
   */
  | 'QUERY'
  | 'MUTATION'
  | 'SUBSCRIPTION'
  /**
   * A gRPC method. Its `path` is the HTTP/2 path gRPC itself uses,
   * `/<package>.<Service>/<Method>` (`/helloworld.Greeter/SayHello`).
   */
  | 'RPC'
  /**
   * An endpoint that upgrades to a persistent connection: a WebSocket route,
   * a SignalR hub, a socket.io server or namespace, an ActionCable mount.
   */
  | 'WS'
  /**
   * A message handled on a persistent connection: a socket.io or NestJS
   * gateway event, a SignalR hub method, a STOMP `@MessageMapping`, an
   * ActionCable channel action. Its `path` is `<connection path>#<event>`
   * (`/chat#sendMessage`); the connection path is empty when unknown.
   */
  | 'EVENT';

/**
 * The wire protocol an endpoint is served over. Absent means plain HTTP, or
 * GraphQL / tRPC as implied by a QUERY / MUTATION / SUBSCRIPTION method.
 */
export type EndpointProtocol =
  | 'http'
  | 'graphql'
  | 'trpc'
  | 'grpc'
  | 'websocket'
  | 'socket.io'
  | 'signalr'
  | 'stomp'
  | 'actioncable';

/** Direction of a gRPC stream. Absent for a unary call. */
export type StreamingMode = 'client' | 'server' | 'bidi';

export interface EndpointEntry extends EntryBase {
  /** Nearest manifest directory; empty string denotes the repository root. */
  readonly workspace?: string;
  /** Runtime application root. Endpoints conflict only inside this scope. */
  readonly application?: string;
  /** False when a router's final mounted URL could not be established. */
  readonly finalPathResolved?: boolean;
  /**
   * True when a request condition gates the route: a Rails `constraints:`, or a
   * NestJS API `version`. Such routes do not compete with others on the same path.
   */
  readonly requestConstrained?: boolean;
  /**
   * The if/else branches the registration sits in, each as `<chain>#<branch>`.
   * Two registrations in different branches of one chain never both run, so
   * they do not compete (bitwarden's util/Server/Startup.cs maps `GET /alive`
   * in the first and last branch of one chain).
   */
  readonly exclusiveBranches?: readonly string[];
  readonly method: HttpMethod;
  /** Full mounted path, with router prefixes resolved where statically knowable. */
  readonly path: string;
  readonly params: readonly string[];
  /** The handler function's location. */
  readonly handler?: SourceRef;
  /** Middleware in the order it runs. Auth guards usually appear here. */
  readonly middleware: readonly string[];
  /** Statically knowable request shape (zod/joi schema name, DTO type). */
  readonly requestShape?: ShapeRef;
  readonly responseShape?: ShapeRef;
  /**
   * Cross-check against a declared OpenAPI/swagger spec. Absent when no spec
   * was found. `mismatch` is reported as a Gap, never silently reconciled —
   * code is authoritative, the annotation is not.
   */
  readonly specStatus?: 'match' | 'mismatch' | 'undeclared';
  /** Spec/annotation documents that were compared with this runtime endpoint. */
  readonly openApiSources?: readonly SourceRef[];
  /**
   * True when the code deliberately hides this endpoint from its generated API
   * spec: NestJS `@ApiExcludeEndpoint()` / `@ApiExcludeController()`, FastAPI
   * `include_in_schema=False`, springdoc `@Hidden` / `@Operation(hidden = true)`,
   * ASP.NET `[ApiExplorerSettings(IgnoreApi = true)]`. The route is still served.
   */
  readonly specExcluded?: boolean;
  /** Absent for HTTP. See {@link EndpointProtocol}. */
  readonly protocol?: EndpointProtocol;
  /** gRPC only: the direction of a streaming method. Absent for a unary call. */
  readonly streaming?: StreamingMode;
  /**
   * What the code shows about who may call this endpoint. Set by readers that
   * classify each dependency from its source (FastAPI); absent elsewhere, where
   * `middleware` is all that is known.
   */
  readonly access?: EndpointAccess;
}

/**
 * `guarded`     a dependency is shown to reject callers that are not allowed
 * `optional`    credentials are read, but a request without them is let through
 * `unresolved`  something runs whose purpose could not be established, so the
 *               endpoint may or may not need authentication
 * `none-found`  no guard was found; not a claim that the endpoint is public
 */
export type AccessStatus = 'guarded' | 'optional' | 'unresolved' | 'none-found';

export interface EndpointAccess {
  readonly status: AccessStatus;
  /** Why the status is `unresolved`, when no single dependency explains it. */
  readonly reason?: string;
  /**
   * Dependencies with a bearing on access, plus every one run only for its
   * effect. An ordinary parameter dependency (a database session) is left out.
   */
  readonly dependencies: readonly EndpointDependency[];
}

/** A dependency of an endpoint and what its code shows it does. */
export interface EndpointDependency {
  /** As written in the code: `get_admin_user`, `auth.get_user`, `require_role("admin")`. A label, never evidence. */
  readonly name: string;
  readonly kind: 'authentication' | 'authorization' | 'ordinary' | 'unresolved';
  /** Declared in a handler parameter, in a `dependencies=[...]` list, or on the handler's class. */
  readonly via: 'parameter' | 'dependencies' | 'class';
  /** True for authentication that lets a request without credentials through. */
  readonly optional?: true;
  /** What an authorization check looks at: `role`, `permission`, `scope`, `user attribute`. */
  readonly checks?: readonly string[];
  /** Scopes given to `Security(..., scopes=[...])`. */
  readonly scopes?: readonly string[];
  readonly evidence?: readonly { readonly text: string; readonly source: SourceRef }[];
  /** Why the purpose could not be established. */
  readonly reason?: string;
  readonly definition?: SourceRef;
  /** Where the dependency is declared. */
  readonly source: SourceRef;
}

/**
 * A reference to a type/validator. `fields` is filled where the declaration
 * was found and read, so a change inside the shape can be compared; it is
 * absent, never empty-by-guess, when the declaration was not read.
 */
export interface ShapeRef {
  /** e.g. 'CreateOrderSchema', 'OrderDto'. */
  readonly name: string;
  /** 'zod' | 'joi' | 'yup' | 'typescript' | 'openapi' | 'pydantic' | 'java' | 'go' | 'csharp' | 'protobuf' | ... */
  readonly kind: string;
  readonly source?: SourceRef;
  /** The shape's fields in declaration order, when its declaration was read. */
  readonly fields?: readonly ShapeField[];
  /**
   * False when some fields could not be read: a base class outside the
   * repository, a spread of a computed value, an embedded type not found.
   * The listed fields are then a subset. Absent when `fields` is absent.
   */
  readonly fieldsComplete?: boolean;
}

/** One field of a request or response shape, as declared. */
export interface ShapeField {
  /**
   * Name on the wire where the code says so (`json:"user_id"`, `alias=`,
   * `@JsonProperty`, `[JsonPropertyName]`), otherwise the declared name.
   */
  readonly name: string;
  /** Type as written in the source, not normalised across languages. */
  readonly type: string;
  /** True when the field may be absent from the payload. */
  readonly optional?: boolean;
  /** True when the field may be null. */
  readonly nullable?: boolean;
  /** True for an array / list / repeated field. */
  readonly list?: boolean;
  /** Name of another shape this field's type refers to, when it is one. */
  readonly shape?: string;
}

export interface OpenApiCrossCheckSummary {
  readonly operationsCompared: number;
  readonly codeEndpointsAbsent: number;
  readonly specOperationsWithoutHandlers: number;
  readonly operationsSkippedAmbiguous: number;
  readonly ambiguousDocuments: number;
  readonly documentsParsed: number;
}

/**
 * One API gateway or reverse proxy configuration file the endpoints extractor
 * read, and what it applied. Guards themselves are on each endpoint's
 * `middleware`, labelled `<guard> (gateway: <kind>)`.
 */
export interface GatewayPolicySummary {
  readonly file: string;
  /** `kong`, `nginx`, `traefik`, `ingress-nginx`, `gateway-api`, `envoy`, `istio`, `aws-apigateway`, `azure-apim`, `config`, ... */
  readonly kind: string;
  /** Routes (locations, rules, events) read from the file. */
  readonly routes: number;
  /** Distinct guard labels from this file attached to endpoints, sorted. */
  readonly guards: readonly string[];
  /** Endpoints that received at least one guard from this file. */
  readonly endpoints: number;
}

export interface EndpointsResult extends ExtractResult<EndpointEntry> {
  readonly openapi?: OpenApiCrossCheckSummary;
  /** Gateway and proxy configuration read; absent when the repository has none. */
  readonly gateways?: readonly GatewayPolicySummary[];
  /**
   * Shapes that no endpoint names directly but a field of a request or
   * response shape refers to (`ShapeField.shape`), read so that a change
   * inside a nested shape can be compared too. Absent when there are none.
   */
  readonly shapes?: readonly ShapeRef[];
}

// ── schema ───────────────────────────────────────────────────────────────────

export interface SchemaEntry extends EntryBase {
  readonly workspace?: string;
  /** Table or collection name as it exists in the datastore. */
  readonly name: string;
  readonly kind: 'table' | 'collection' | 'view';
  /** The model/entity name in code, when it differs from `name`. */
  readonly modelName?: string;
  readonly fields: readonly SchemaField[];
  readonly indexes: readonly SchemaIndex[];
  readonly relations: readonly SchemaRelation[];
  /**
   * What the reader knows about each relation beyond its field and target: key
   * columns, the inverse navigation, the join table. Input to
   * `SchemaResult.relationships`; a relation with no reference here is read
   * from `relations` alone.
   */
  readonly references?: readonly SchemaReference[];
  /** Column sets declared unique (or a key) that `fields` and `indexes` do not show. */
  readonly uniqueKeys?: readonly (readonly string[])[];
}

export interface SchemaField {
  readonly name: string;
  /** Type as the ORM declares it. Not normalised across ORMs — that would lose information. */
  readonly type: string;
  readonly nullable?: boolean;
  readonly isPrimaryKey?: boolean;
  readonly isUnique?: boolean;
  /** Literal default as written in the schema, when there is one. */
  readonly defaultValue?: string;
}

export interface SchemaIndex {
  readonly name?: string;
  readonly fields: readonly string[];
  readonly unique?: boolean;
  /** Covers only the rows matching a condition, so `unique` does not hold for the whole table. */
  readonly partial?: boolean;
}

/** One declaration of a relation, exactly as one table states it. */
export interface SchemaRelation {
  readonly field: string;
  readonly targetModel: string;
  readonly cardinality?: 'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many';
}

/**
 * One declaration that two tables are related, with what the reader could
 * read about it. Several declarations can describe one association (a foreign
 * key, the navigation over it, and the inverse navigation); the schema
 * extractor merges them into `SchemaRelationship`.
 */
export interface SchemaReference {
  /** The column, attribute or navigation that declares it. */
  readonly field: string;
  /** Table or model it points at. */
  readonly target: string;
  /** `foreign-key`: a stored key. `navigation`: an ORM property over a key declared somewhere. */
  readonly kind: 'foreign-key' | 'navigation';
  /** The key's columns, named as the entry that stores them lists them. */
  readonly columns?: readonly string[];
  readonly targetColumns?: readonly string[];
  /** Which table stores the key; unset when the declaration does not say. */
  readonly keySide?: 'source' | 'target' | 'join-table';
  /** The navigation implies a key column of its own whose name was not read. */
  readonly ownsUnnamedKey?: boolean;
  /** The navigation holds many rows (`true`) or at most one (`false`). */
  readonly collection?: boolean;
  /** The property on the target that is the other end of this navigation. */
  readonly inverse?: string;
  /** An inverse the ORM adds to the target without the target declaring it (`related_name`, `backref`). */
  readonly impliedInverse?: string;
  /** Name shared by the two ends of one relation (Prisma `@relation("name")`). */
  readonly pair?: string;
  /** Table or model of the association table. */
  readonly through?: string;
  /** Whether the ORM says the related row may be absent. */
  readonly optional?: boolean;
  /** Nullability of the key where it differs from, or is missing in, `fields`; `unknown` when it could not be read. */
  readonly nullable?: boolean | 'unknown';
  /**
   * The ORM itself makes the key unique (`OneToOneField`, an owning
   * `@OneToOne`), or allows a target only once in the association table.
   */
  readonly unique?: boolean;
  /** Foreign-key constraint name. */
  readonly constraint?: string;
  readonly source?: SourceRef;
}

/** One end of an association. */
export interface SchemaRelationshipEnd {
  readonly workspace?: string;
  readonly table: string;
  /** Key columns on this end; empty when no key was read. */
  readonly columns: readonly string[];
  /** False when no extracted table matches the name the source gives. */
  readonly resolved: boolean;
}

/** A declaration that contributed to a relationship. */
export interface SchemaRelationshipDeclaration {
  readonly workspace?: string;
  readonly table: string;
  readonly field: string;
  readonly kind: 'foreign-key' | 'navigation';
  readonly source: SourceRef;
}

/**
 * One association between two tables, whatever number of declarations describe
 * it. `from` stores the foreign key and `to` is the table it references, so a
 * parent/child pair always reads many-to-one or one-to-one from `from`.
 */
export interface SchemaRelationship {
  readonly id: string;
  readonly from: SchemaRelationshipEnd;
  readonly to: SchemaRelationshipEnd;
  /** Read from `from` to `to`; unset when the declarations do not settle it. */
  readonly cardinality?: 'one-to-one' | 'many-to-one' | 'many-to-many';
  /**
   * Whether a `from` row may have no `to` row. Unset when it could not be read
   * or the declarations disagree. Nothing is ever claimed in the other
   * direction: a NOT NULL key does not mean that every parent has a child.
   */
  readonly nullable?: boolean;
  /** Whether the key columns are unique in `from`. Unset when no key was read. */
  readonly unique?: boolean;
  /** Foreign-key constraint name, when one is declared. */
  readonly constraint?: string;
  /** Association table of a many-to-many. */
  readonly through?: string;
  readonly declarations: readonly SchemaRelationshipDeclaration[];
  readonly certainty: Certainty;
  /**
   * Keys this navigation could belong to when nothing in the source says which.
   * The relationship is then kept apart rather than merged into a guess.
   */
  readonly ambiguous?: readonly string[];
  /** Disagreements between the declarations, each also reported as a gap. */
  readonly conflicts?: readonly string[];
}

export interface SchemaResult extends ExtractResult<SchemaEntry> {
  /** Every association once, sorted. Absent only in results built before it existed. */
  readonly relationships?: readonly SchemaRelationship[];
}

// ── deps ─────────────────────────────────────────────────────────────────────

/** Languages whose imports are read besides JavaScript and TypeScript. */
export type ModuleLanguage = 'python' | 'java' | 'kotlin' | 'go' | 'csharp';

/**
 * One node of the module graph.
 *
 * A node is what the language's import statement names: a file for JavaScript,
 * TypeScript, Python, Java and Kotlin; a package directory for Go; a project
 * file for .NET, whose `ProjectReference` is the declared dependency.
 */
export interface ModuleEntry extends EntryBase {
  /** Repo-relative module path; doubles as the node id in modules.mmd. The repository root's Go package is `.`. */
  readonly module: string;
  /** Repo-relative paths of internal modules this one imports. */
  readonly imports: readonly string[];
  /**
   * Bare specifiers of external packages, e.g. 'axios'. Filled for JavaScript
   * and TypeScript only: other languages name packages differently from the
   * distribution that provides them, so their count is kept in `coverage`.
   */
  readonly externals: readonly string[];
  /** Absent for JavaScript and TypeScript. */
  readonly language?: ModuleLanguage;
  /** Absent when the module is one file. */
  readonly unit?: 'package' | 'project';
  /** The source files a package or project is made of, when it is not one file. */
  readonly files?: readonly SourceRef[];
  /** Where each of `imports` is written, in the same order. Absent for JavaScript and TypeScript. */
  readonly importSources?: readonly SourceRef[];
  /** Those of `imports` resolved through a convention and not a declaration (a Nuxt alias, a Java `.*` import). */
  readonly inferredImports?: readonly string[];
}

/** What the module graph covers for one language present in the repository. */
export interface ModuleCoverage {
  /** Display name, e.g. `Python`. */
  readonly language: string;
  /** `unsupported`: files of this language exist and their imports were not read. */
  readonly status: 'read' | 'unsupported';
  readonly files: number;
  readonly modules: number;
  /** Dependencies between modules of this repository. */
  readonly internal: number;
  /** Import statements that name something outside the repository. */
  readonly external: number;
  /** Import statements that point inside the repository and match nothing in it. */
  readonly unresolved: number;
  /** What the reader leaves out, when a reader of the graph needs to know. */
  readonly note?: string;
}

export interface DepsResult extends ExtractResult<ModuleEntry> {
  /** Each cycle as an ordered list of module paths. Empty when acyclic. */
  readonly cycles: readonly (readonly string[])[];
  /** One row per language found, most files first. */
  readonly coverage?: readonly ModuleCoverage[];
}

// ── jobs ─────────────────────────────────────────────────────────────────────

export type JobKind = 'cron' | 'queue-consumer' | 'worker' | 'scheduled-task';

export interface JobEntry extends EntryBase {
  readonly name: string;
  readonly kind: JobKind;
  /** Cron expression or interval, verbatim, when statically knowable. */
  readonly schedule?: string;
  /** Queue, topic, or exchange name for consumers. */
  readonly channel?: string;
  readonly handler?: SourceRef;
  /** Library that registers the job, e.g. 'amqplib', 'node-cron', 'bullmq'. */
  readonly runtime?: string;
}

export type JobsResult = ExtractResult<JobEntry>;

// ── config ───────────────────────────────────────────────────────────────────

export interface ConfigEntry extends EntryBase {
  readonly workspace?: string;
  /** Env var name or feature flag key. */
  readonly name: string;
  readonly kind: 'env' | 'flag';
  /** Every site that reads this value. */
  readonly reads: readonly SourceRef[];
  /** Every site that declares it (.env files, schema validators, CI manifests). */
  readonly declarations: readonly SourceRef[];
  /**
   * Default written in code, when there is a literal fallback. Values from
   * .env files are never captured — they are frequently secrets.
   */
  readonly defaultValue?: string;
  /** True when the name matched a secret-shaped pattern; value never recorded. */
  readonly isSecretLike: boolean;
}

export type ConfigResult = ExtractResult<ConfigEntry>;

// ── aggregate ────────────────────────────────────────────────────────────────

/** The complete static lane for one repo. Input to every renderer. */
export interface ExtractionBundle {
  readonly routes: RoutesResult;
  readonly endpoints: EndpointsResult;
  readonly schema: SchemaResult;
  readonly deps: DepsResult;
  readonly jobs: JobsResult;
  readonly config: ConfigResult;
}
