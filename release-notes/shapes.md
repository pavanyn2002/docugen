# Request and response shapes: fields, drift and rendering (wave 2, shapes core)

Branch `v2/shapes-core`, based on `release/2.0.0` at `97c5f91`. Owner of the
shared core (snapshot, diff rules, render) and of the TypeScript and Python
resolvers. The Java, Kotlin, Go, C#, PHP and Ruby readers belong to the other
shapes agent and were not touched.

Before: `docgen diff` compared a request or response shape by name only.
Removing a required field from `CreateOrderDto` without renaming it was no
change at all. After: the snapshot records each shape's fields, `docgen diff`
(and `docgen check`, `--fail-on`) compares them field by field and judges each
change by how the shape is used, and `api.md` lists every read shape with its
fields.

## Commits

| Commit | Subject |
|---|---|
| 4ca42fb | feat(drift): record shape fields in the snapshot and compare them field by field |
| 401e59a | feat(render): list request and response shapes with their fields in api.md |
| 781a2fb | feat(shapes): read the fields of TypeScript, zod, Joi and JSON-schema request shapes |
| 48a46ce | feat(shapes): name and read FastAPI pydantic and DRF serializer shapes |
| ee489a2 | fix(shapes): follow Python star re-exports and name Python shapes by class |
| 7d022da | fix(shapes): read the schema inside z.preprocess and mark unions and unknown zod constructors incomplete |
| 0d19723 | fix(drift): judge a nullable-only type text change once and name a direction only when it decides the outcome |
| 65f92e3 | fix(shapes): mark a JSON-schema property without a type incomplete and space the first shape heading |
| (this file) | docs(release-notes): shapes |

## Diff rules

Table-driven in `packages/docgen/src/drift/shape-diff.ts` (`fieldVerdicts`).

| Change | In a request | In a response |
|---|---|---|
| Field added, required | breaking | additive |
| Field added, optional | additive | additive |
| Field removed | info (1) | breaking |
| Optional → required | breaking | additive |
| Required → optional | additive | breaking |
| Nullable → non-null | breaking | additive |
| Non-null → nullable | additive | breaking |
| List ↔ single value | breaking | breaking |
| Type changed | breaking | breaking |

- **Used in both directions**: the stricter outcome is reported. When the two
  directions disagree, the message says "`X` is used in both requests and
  responses; the stricter outcome is reported". When they agree, the message
  says "Field X…" and names no direction.
- **Partial knowledge**: when either side's fields were not all read
  (`complete: false`), a breaking outcome becomes `info`. The message adds "Not
  reported as breaking: the fields of this shape were not fully read."
- **Fields not read on either side** (no `fields`): nothing is compared field by
  field.
- **Nested shapes**: a shape is used by an endpoint directly, or through the
  `shape` reference of a field of a shape it uses (cycle-guarded). A change in a
  nested shape is reported once. `endpoints` lists every endpoint it reaches;
  the message names five, then "and N more".
- **Shapes no endpoint reaches** are not compared.
- **Usage** is the union of the before and after snapshots, so a shape that
  stops being used still has its last change judged.
- **A list change hides the type change.** `string` → `string[]` is one `list`
  change, not two.
- **Nullable-only type text.** A type text that differs only by `| None`,
  `Optional[...]`, `| null` or `| undefined` is judged by the nullable and
  optional rules only. It is not reported again as a type change.
- **Other changes, all info**: the shape moved to another file, or its
  completeness changed (fields become readable, or stop being readable).
- (1) **Removing a request field is info.** A lenient server ignores a field
  that clients still send. A server that rejects unknown fields (NestJS
  `forbidNonWhitelisted`, zod `.strict()`, Pydantic `extra="forbid"`) refuses
  it, and the message says so. Docugen does not read those settings.
- **Where they appear**: changes have category `shape`, an optional `shape`
  (the snapshot key) and an optional `endpoints` list on `SemanticChange`.
  `docgen check` reaches them through `semanticDrift` → `diffSnapshots`, and
  `--fail-on breaking` matches them like any other change.

## Snapshot format and back-compat

Format stays `docugen-snapshot/1`. A new optional `shapes` section is written
right after `endpoints`, and only when at least one shape is named. The writer
keeps one entity per line, has no line numbers, and is sorted with
`compareStrings`.

```json
  "endpoints": {
    "GET /api/organizers/tags": {"method":"GET","path":"/api/organizers/tags",...,"response":"TagPagination","responseKey":"pydantic:TagPagination",...}
  },
  "shapes": {
    "pydantic:TagPagination": {"name":"TagPagination","kind":"pydantic","file":"mealie/schema/recipe/recipe_organizers.py","fields":[{"name":"page","type":"int","optional":true},...,{"name":"items","type":"list[TagOut]","list":true,"shape":"pydantic:TagOut"},{"name":"next","type":"str | None","optional":true,"nullable":true}],"complete":true}
  }
```

- **Key** is `kind:name`. When two shapes share it, it gains ` @ <file>`. The key
  is built from the catalogue of all named shapes in `drift/shape-catalog.ts`.
  When a name is read several times, the fullest reading wins.
- **Field facts**: `name`, `type`, and `optional`, `nullable`, `list` (written
  only when true), plus `shape`, which holds the key of a catalogued nested
  shape (or the bare name when it is not catalogued).
- **Shape facts**: `name`, `kind`, `file?`, `fields?` (absent = not read) and
  `complete?`.
- **Endpoints** keep `request` and `response` (the name, unchanged, so
  name-level rules behave as before) and gain `requestKey` and `responseKey`.
- **Pairing across snapshots**: by key first. A key that exists on one side
  only is paired by kind + name + file, so a key that gains ` @ file` when a
  second shape of that name appears is still the same shape.
- **Old snapshots**: a snapshot without `shapes` (from 1.x, or from an early
  2.0 build) is compared with no shape changes and no `incomparable` section.
  `diffSnapshots(old, new)` and `diffSnapshots(new, old)` both report nothing
  for shapes, and the tests check both directions. The added endpoint keys
  (`requestKey`/`responseKey`) are not compared field by field by the endpoint
  rules. The visible-shape rule is unchanged: a shape going from undeclared to
  declared is `info`.
- **`parseSnapshot`** rejects a `shapes` value that is not an object.

## Rendering (api.md)

- The Request column links each read shape to its anchor.
- A Response column is added only when some HTTP endpoint has a response shape.
- gRPC service tables link their request and response messages the same way.
- A "Request and response shapes (N)" section comes after the realtime section
  and before the gaps. The gRPC, realtime and gateway sections are unchanged.
- Each shape is listed once, sorted by key. A file is added to the heading when
  the key needed it. Each shape has a source link, a note when its fields are
  incomplete, and a field table. A nested type links to its shape.
- Shapes named by endpoints whose declarations were not read are counted, not
  listed.

Sample (from the built `renderApiPage`; the source links are relative to
`docs/generated`):

```md
| Method | Path | Middleware | Request | Response | Source |
| --- | --- | --- | --- | --- | --- |
| `POST` | `/orders` | — | [`CreateOrderDto`](#shape-typescript-createorderdto) | [`OrderDto`](#shape-typescript-orderdto) | [src/orders.controller.ts:4](../../src/orders.controller.ts#L4) |

## Request and response shapes (3)

Each shape an endpoint accepts or returns whose declaration was read, listed once. Required means the field must be
present; nullable means it may be `null`; list means an array. Types are as written in the source.

### `CreateOrderDto`

<a id="shape-typescript-createorderdto"></a>

Kind `typescript` · [src/dto.ts:3](../../src/dto.ts#L3)

| Field | Type | Required | Nullable | List |
| --- | --- | --- | --- | --- |
| `customerId` | `string` | required | — | — |
| `note` | `string \| null` | optional | yes | — |
| `lines` | `LineDto[]` → [`LineDto`](#shape-typescript-linedto) | required | — | yes |

### `OrderDto`

<a id="shape-typescript-orderdto"></a>

Kind `typescript` · [src/dto.ts:20](../../src/dto.ts#L20)

_Not every field could be read (an inherited, spread or computed part); the list below may be incomplete._

| Field | Type | Required | Nullable | List |
| --- | --- | --- | --- | --- |
| `id` | `string` | required | — | — |
```

## Resolver coverage per stack

All reading is static. The TypeScript side uses the TypeScript compiler API
(`parseSourceFile`, no type checker and no program). The Python side uses the
tree-sitter Python WASM grammar. Nothing is imported or executed.

### TypeScript / JavaScript (`src/extract/shapes/ts-*.ts`)

**Finding the declaration**
- Starts from the endpoint's file.
- Follows named imports, default imports and namespace imports.
- Follows `export { X } from`, `export *` barrels and tsconfig `paths` aliases.
- Follows workspace packages by their `package.json` name, falling back to
  `src/`.
- Stops after 12 hops.

**NestJS DTO classes**
- Reads properties, with base classes first.
- `?`, `| undefined`, `@IsOptional`, `@ApiPropertyOptional` and
  `@ApiProperty({ required: false })` make a field optional.
- `| null` and `nullable: true` make a field nullable.
- `[]`, `Array<>`, `@IsArray`, `isArray` and `type: [X]` make a field a list.
- `@Type(() => X)` gives the nested shape.
- `@Expose({ name })` renames a field.
- `@Exclude` and static, private and protected members are skipped.
- `PartialType`, `PickType`, `OmitType` and `IntersectionType` (Swagger and
  mapped-types) are applied.
- nestjs-zod and `@immich/nestjs-standard-schema` `createZodDto(Schema)` and
  `createZodDto({ ... })` are read.
- **New response names**: the handler's return type is now named as the
  response shape. `Promise<X>` and `Observable<X>` are unwrapped, and `X[]` is
  accepted. Primitives, `void`, `any`, `Buffer` and `StreamableFile` are not
  named. Handlers that use `@Res()` without `passthrough: true` are skipped.

**Interfaces and type aliases**
- `extends`, declaration merging, intersections, and type literals written
  inline at the endpoint.
- `Partial`, `Required`, `Readonly`, `Pick`, `Omit` and `DeepPartial`.
- `z.infer`, `z.input`, `z.output` and `z.TypeOf`.
- An index signature makes the shape incomplete.
- A union alias is a gap.

**zod (3 and 4)**
- `z.object`, including `z.coerce.*`, `z.iso.*`, `z.string_format` and named
  zod imports.
- `.extend` and `.merge` with object literals or `X.shape`, and spreads of
  `...X.shape`.
- `.pick`, `.omit`, `.partial`, `.deepPartial` and `.required`.
- Neutral refinements (`.strict()`, `.describe()`, `.meta()`, `.refine()` and
  similar) change nothing.
- Field modifiers: `.optional()`, `.default()`, `.catch()`, `.prefault()`,
  `.nullable()`, `.nullish()` and `.array()`.
- `z.preprocess(fn, schema)` reads `schema`.
- A field built from `.or()`, `.and()`, an unknown constructor or a function
  call is read with its written type but makes the shape incomplete.
- A non-object schema (an array or a union at the top level) is not read.

**tRPC `.input(X)`**
- Covers whatever `X` resolves to: a zod object, a property of an object of
  schemas (`schemas.create`), or an imported schema.

**Joi**
- `Joi.object({...})`. Object-level constraints (`.with()`, `.xor()`,
  `.rename()`) change no field.
- Fields are optional unless marked `.required()`.
- `.allow(null)` makes a field nullable, and `Joi.array()` makes it a list.

**Fastify / JSON schema object literals**
- `properties`, plus `required`.
- `type: [..., 'null']` and `nullable: true` make a field nullable.
- `type: 'array'` makes a field a list, typed by its `items`.
- A property's `$ref` is written as its type.
- A property with neither `type` nor `$ref` (`allOf`, `oneOf`, `anyOf`, or a
  computed schema) makes the shape incomplete. So does a non-literal
  `required`.

**Gaps**
- `shape-fields-unread` is reported once per declaration that was found but
  could not be read (a class, interface, type alias, or zod/Joi variable).

### Python (`src/extract/shapes/python-*.ts`)

**FastAPI + Pydantic (v2 semantics)**
- **Request body**: the one handler parameter annotated with a repository model
  that is not marked `Depends`, `Security`, `Query`, `Path`, `Header`, `Cookie`,
  `Form` or `File` (directly or inside `Annotated[...]`), or that is marked
  `Body(...)`. Several body parameters (embedded bodies) are not named.
- **Response**: `response_model=` (not when it is `None`). Otherwise the return
  annotation, when it names a model.
- **Fields**: annotated class attributes, with bases first.
  - A default (including `Field(default=...)` and `default_factory`) makes a
    field optional. `Field(...)` keeps it required.
  - `Optional[X]` and `X | None` make a field nullable.
  - `list[...]`, `List[...]` and `Sequence[...]` make a field a list.
  - `Annotated[...]` is unwrapped.
  - Fields starting with `_` and `ClassVar` fields are skipped.
- **Aliases**: `Field(alias=...)`, and `alias_generator` set to `to_camel`,
  `to_pascal` or mealie's `camelize` via `model_config` or `class Config`. An
  unknown generator makes the shape incomplete.
- **Incomplete**: a base outside the repository (other than pydantic's own)
  makes the shape incomplete.
- **Not objects**: `RootModel` is not read as an object.
- **Finding the class**: imports are followed through `from x import Y`,
  `from . import mod`, package `__init__` re-exports, `from x import *` and
  dotted names.

**Django REST framework**
- **Which routes**: the router-registered ViewSet's `serializer_class` (also
  inherited) is the response of every route except DELETE, and the request of
  POST, PUT and PATCH.
  - An `@action` uses its own `serializer_class=`. Otherwise it is not named.
  - A ViewSet with `get_serializer_class` is not named, because it decides at
    runtime.
- **Declared fields**: `required=False`, `read_only` and `default` make a field
  optional. `allow_null` makes it nullable. `many=True` makes it a list. A
  nested serializer is the field's shape.
- **ModelSerializer**: lists `Meta.fields` in order. Model-derived fields have
  an empty type and make the shape incomplete. `read_only_fields` makes a field
  optional. `'__all__'`, `exclude`, and a missing `Meta.fields` make the shape
  incomplete.

### Not changed

- Proto messages still have fields from the protocols reader.
- The JVM, Go, C#, PHP and Ruby readers still name shapes their own way. Their
  `fields` flow through the new snapshot, diff and render unchanged.

## Real-repository results

Each run used `NODE_OPTIONS=--max-old-space-size=3072`, one repository at a
time. "Old" is the `release/2.0.0` baseline build at `97c5f91`; "new" is this
branch. calcom figures were rerun after 7d022da.

| Repo | Endpoints | With request / response shape | Distinct shapes | With fields | Complete | Nested (catalogued) | Shape gaps | Wall time old → new |
|---|---|---|---|---|---|---|---|---|
| calcom/cal.com (Nest, tRPC, zod) | 439 | 207 / 140 | 452 | 440 | 439 | 154 | 9 | 83.9 → 81.8 s |
| immich-app/immich (Nest, zod DTOs) | 325 | 134 / 226 | 295 | 256 | 242 | 72 | 0 | 24.0 → 23.3 s |
| mealie-recipes/mealie (FastAPI, pydantic) | 292 | 103 / 240 | 234 | 198 | 198 | 70 | 0 | 10.4 → 10.4 s |
| netbox-community/netbox (DRF) | 1205 | 402 / 695 | 168 | 168 | 5 | 97 | 0 | 10.4 → 10.9 s |

By kind:

- **calcom**
  - zod: 162 of 162 read, 161 complete.
  - typescript: 278 of 286 read and complete.
  - trpc-input: 4 not read (discriminated unions and other non-object inputs),
    with 9 `shape-fields-unread` gaps.
- **immich**
  - zod: 72 of 72 complete.
  - typescript: 184 of 223 read, 170 complete.
  - The 39 not read are all array responses (`AssetResponseDto[]`), named
    without fields by design.
- **mealie**: pydantic 198 of 234 read and complete. Not read: generic
  `PaginationBase[X]` used directly, `list[X]` and `X | None` bodies, and
  scalar bodies.
- **netbox**: every serializer is read, but only 5 are complete. Almost all are
  ModelSerializers, whose model-derived fields are listed by name only (from
  `Meta.fields`).

### Spot check: 21 shapes against the source

Method: a deterministic random sample (`show.mjs <shapes.json> 5 <seed>`) per
repo. I read each shape's declaration in the source and compared every field:
name, required, nullable and list.

| Repo | Shapes | Result |
|---|---|---|
| calcom | ZChangePasswordInputSchema, ZSubmitClientInputSchema, ZGetAllByUserIdInputSchema, VerifyEmailCodeData, hostGroupSchema, ZUpdateClientInputSchema | 5 correct. ZUpdateClientInputSchema was wrong before 7d022da: `logo` and `websiteUrl` use `z.preprocess(fn, z.string().nullable().optional())` and were read as type `preprocess`, required, complete. They are now optional and nullable. |
| immich | AssetStatsResponseDto, AssetBulkUploadCheckDto, DownloadInfoDto, PasskeyAuthenticationFinishDto, AlbumsResponseSchema | All correct (`createZodDto({...})` literals, `z.array(Item)` list with nested shape, `.optional()`, `z.looseObject` as one `object` field). |
| mealie | IngredientUnitOut, TagPagination, ToolPagination, AIProviderCreate, CategoryCreate | All correct: camelCase aliases from `MealieModel`'s `camelize`, the override of `aliases` to `list[IngredientUnitAlias]`, `PaginationBase` fields in snake_case (no generator), defaults → optional. |
| netbox | SiteSerializer, DeviceSerializer, ASNRangeSerializer, RIRSerializer, ContactSerializer | Field lists match `Meta.fields` in order. Nested serializers, `required=False` and `allow_null` are right. Two limitations show up: `RelatedObjectCountField` (read-only in netbox) is shown as required, and model fields have no type. All five are marked incomplete, so nothing breaking is claimed from them. |

### Upgrade is quiet

Run as `docgen diff --from <old snapshot> --to <new snapshot> --json`, with the
old snapshot from the `release/2.0.0` build and the new one from this branch,
same commit of each repository.

| Repo | breaking | security | additive | info | incomparable |
|---|---|---|---|---|---|
| calcom | 0 | 0 | 0 | 141 (140 "response shape now known", 1 coverage: 9 new `shape-fields-unread` gaps) | none |
| immich | 0 | 0 | 0 | 226 (response shapes now known) | none |
| mealie | 0 | 0 | 0 | 343 (240 responses, 103 requests now known) | none |
| netbox | 0 | 0 | 0 | 1097 (695 responses, 402 requests now known) | none |

The old snapshots have no `shapes` section, so there are no field-level
changes, as designed.

### Deliberate edits are classified correctly

The edits were made in a scratch copy of mealie, never in the clone. Both
snapshots were taken with this branch.

| Edit | Reported |
|---|---|
| `AIPromptsOut`: removed the required response field `prompts` | **breaking**: "Response field AIPromptsOut.prompts was removed from the response…" (6 endpoints) |
| `CategoryCreate`: added the required request field `color: str` | **breaking**: "Request field CategoryCreate.color was added as a required request field (str)…" |
| `CategoryCreate`: added `icon: str \| None = None` | **additive** |
| `AIProviderCreate.timeout: int = 300` → `timeout: int` (optional → required) | **breaking** for `AIProviderCreate` and its subclass `AIProviderUpdate` (requests). **Additive** for the response subclass `AIProviderOut` ("now always present"). |
| `IngredientUnitOut`: removed its own `id: UUID4` | The inherited `id: UUID4 \| None = None` from `UnitFoodBase` shows through. Reported as **breaking**: "may now be absent" and "may now be null" in the response, with the "used in both requests and responses" note. Before 0d19723, a third, redundant "type changed UUID4 → UUID4 \| None" was also reported. |

`docgen diff --fail-on breaking` exits 1 with "6 change(s) match --fail-on
breaking".

## Tests

New files only. No existing test was changed or removed.

| File | Tests | Covers |
|---|---|---|
| `tests/shape-drift.test.ts` | 30 | Every rule in the table, each in a request, in a response and used both ways. Equal and reordered fields; nullable-only type text; direction labels; partial-knowledge downgrade; completeness change; unread fields; unused shapes; nested propagation reported once with the endpoint list; cycles; the five-endpoint message limit; key gaining a file; moved declaration. Back-compat: an old snapshot without `shapes` in both directions, and a bad `shapes` value. Snapshot writer: keys, collisions, one line per entity, determinism, `requestKey`/`responseKey`. api.md: section, links, partial note, Response column only when needed, escaping, unread count, gRPC links, determinism. |
| `tests/shapes-typescript.test.ts` | 18 | Nest DTO decorators and mapped types; outside bases; Nest `@Body()` and return type end to end; interfaces, merging, utility types, index signatures, union alias gap, inline types, self reference; zod modifiers, extend, spreads, pick, omit, partial and merge; `z.preprocess`; `.or()` and unknown constructors as incomplete; `createZodDto`; `z.iso`; `schemas.create`; Joi; JSON schema; barrels, tsconfig aliases, workspace packages; determinism. |
| `tests/shapes-python.test.ts` | 7 | Annotation facts; FastAPI body, response_model and return annotation; aliases and generators; defaults; nested models; list responses; `response_model=None`; several bodies; unknown generator and outside base as incomplete; DRF inherited `serializer_class`, actions, `get_serializer_class`, DELETE, ModelSerializer `Meta.fields`, star re-exports and `from . import serializers`. |

Full suite: see the hand-back report (`npx vitest run --maxWorkers=2`), then
`npx tsc -p tsconfig.json --noEmit`.

## Files outside the shapes area

- `src/types/entries.ts`: one **added optional property**,
  `EndpointsResult.shapes?: readonly ShapeRef[]`. It holds the nested shapes
  that no endpoint names directly but a field refers to.
  - Needed so the snapshot and render can resolve `ShapeField.shape` names to
    their fields.
  - `ShapeRef` and `ShapeField` are unchanged.
  - Caching or projection work must keep this envelope field. It already
    passes through `projectRenderResults`.
- `src/extract/endpoints/index.ts`: about 8 dispatcher lines that call
  `resolveEndpointShapes` after the cross-check, merging its entries, gaps and
  `shapes`.
- `src/extract/endpoints/nest.ts`: `returnShape()` names the handler return
  type as the response shape.
- `src/render/pages/api-protocols.ts`: `renderGrpcServices` takes an optional
  4th parameter, `shapeCell`, which defaults to the old rendering.
- `src/drift/diff.ts`, `src/drift/report.ts`: the `shape` category, optional
  `shape` and `endpoints` on `SemanticChange`, and the "no change to
  endpoints, shapes, …" wording.

`release/2.0.0` has moved since `97c5f91` (Go wrappers, the C# split). Those
commits touch none of the files above, so a rebase should be clean.

## Known limitations

- **Generic models are not substituted.** `PaginationBase[X]` used directly,
  and TypeScript generics, are not specialised. A subclass that fixes the type
  argument (`class TagPagination(PaginationBase[TagOut])` with its own `items`)
  is read.
- **Top-level list or nullable bodies** (`X[]`, `list[X]`, `X | None`) are named
  without fields.
- **DRF**: an `APIView` or a function view not registered on a router is not
  named.
  - PATCH uses the full serializer; partial updates are not modelled.
  - Model field types are not taken from the schema extractor.
  - An unknown custom field that is read-only in its own class
    (`RelatedObjectCountField`) is shown as required.
- **Pydantic v1 semantics** (where `Optional[X]` without a default is optional)
  are not detected. The v2 rule is used.
- **A TS shape named two ways.** A shape referenced as `schemas.create` and
  also by its own name gets two keys.
- **Proto nested messages** are not catalogued. Proto shapes keep their fields,
  but their nested message types have no catalogue entry.
- **Unknown-field strictness is not read.** Request field removal is `info`.
- **Graph changes.** Shape nodes in the evidence graph now have a `defined-in`
  source. A shape's kind can change (`trpc-input` → `zod`, `typescript` for a
  `createZodDto` class). Endpoint facts are unaffected, because names are kept.

## Proposed text for the integrator markers

### CHANGELOG.md, at `<!-- TODO(integrator): shapes -->` (Added)

```md
- **Request and response shapes with their fields.** `snapshot.json` gains a
  `shapes` section: one line per shape, keyed `kind:name` (with ` @ <file>`
  when two share it). Each shape records its fields (name, type, optional,
  nullable, list, nested shape) and whether every field was read. Endpoints
  refer to shapes by key. `docgen diff`, `docgen check` and `--fail-on`
  compare fields:
  - A new required request field, an optional request field becoming
    required, or a nullable request field becoming non-null is `breaking`.
  - A removed response field, a required response field becoming optional,
    or a response field becoming nullable is `breaking`.
  - A changed type, or a change between a list and a single value, is
    `breaking` either way.
  - A removed request field is `info`.
  - A shape used both ways takes the stricter outcome. A change in a nested
    shape is reported once, with the endpoints it reaches.
  - Nothing is claimed `breaking` when either side's fields were not all
    read.
  - A snapshot written before this has no `shapes` section, and upgrading
    reports only `info`. On calcom, immich, mealie and netbox: 0 breaking,
    0 additive.
- **`api.md` lists shapes.** A "Request and response shapes" section lists
  each read shape once, with a field table and a source link. Endpoint rows,
  and gRPC rows, link to their shapes. A Response column appears when any
  response shape is known.
- **Shape readers.**
  - TypeScript, through the compiler API following imports, barrels, tsconfig
    aliases and workspace packages: NestJS DTOs (class-validator, Swagger,
    class-transformer, mapped types, `createZodDto`), interfaces and type
    aliases, zod 3 and 4, tRPC `.input`, Joi, and Fastify JSON schemas. NestJS
    handler return types are named as response shapes.
  - Python, through the tree-sitter grammar: FastAPI pydantic bodies and
    `response_model`, and Django REST framework ViewSet serializers.
  - Nothing is executed.
  - Fields read on real repositories: calcom 440 of 452 shapes, immich 256 of
    295, mealie 198 of 234, netbox 168 of 168. Most netbox serializers are
    ModelSerializers whose model fields are listed by name only.
```

### docs/engineering/KNOWN-LIMITATIONS.md, line 21 (replace the row)

```md
| **Request and response shapes are read statically, and only partly for some stacks.** `api.md` lists the fields of TypeScript (NestJS DTOs, interfaces, zod, tRPC, Joi, JSON schema), FastAPI pydantic and DRF serializer shapes. Generic models are not specialised. Top-level lists and nullable bodies are named without fields. DRF model fields are listed by name without a type, and PATCH uses the full serializer. A field built by a function, a union, an inherited class outside the repository or a spread is not guessed. | Yes: the shape is marked incomplete in `api.md` and `snapshot.json`, and a declaration that cannot be read at all is a `shape-fields-unread` gap. |
```

### docs/engineering/KNOWN-LIMITATIONS.md, line 45 (replace the row)

```md
| Shape fields are compared only when both snapshots read them. A snapshot from before 2.0 has none, so the first diff after upgrading shows no field changes. When either side's fields were not all read, a change that would be `breaking` is reported as `info`. A removed request field is `info`: docgen does not read whether the server rejects unknown fields. | Yes: the message says why it is not `breaking`. |
```

### docs/supported-stacks.md

The file has no shapes row and no marker. A row for the 2.0 benchmark table
near line 374 could be:

```md
| calcom/cal.com, immich-app/immich, mealie-recipes/mealie, netbox-community/netbox | NestJS/tRPC/zod, FastAPI, DRF | unchanged | request and response shape fields: 440/452, 256/295, 198/234, 168/168 shapes read |
```

A per-stack column "Shape fields" could also mark: NestJS, tRPC, Fastify,
Express with zod or Joi, FastAPI and DRF: yes. Other stacks: from their own
readers.
