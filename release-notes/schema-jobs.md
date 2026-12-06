# Schema and job readers on syntax trees (branch `v2/schema-jobs`)

Notes for the integrator: what changed, proposed CHANGELOG and documentation
text, differential and ground-truth results, and what to check when merging.

The database schema and background-job readers for Java/Kotlin, Go, Ruby, PHP
and C# now read tree-sitter syntax trees instead of the text helpers
(`java-source.ts`, `go-source.ts`, `ruby-source.ts`, `php-source.ts`,
`csharp-source.ts`, `csharp-constants.ts`). Their rows are `ast` with high
certainty. `schema.rb` stays `schema`, and Solid Queue YAML is `config`. A
file that does not parse completely gets one `source-syntax-error` gap, and
whatever did parse is still read. The old helpers are untouched, and so are
the in-flight endpoint files (`spring*.ts`, `rails*.ts`, `aspnet*.ts`).

The work was done in four lanes, all branched from `release/2.0.0` at
`3b241c6`. The JVM lane was committed here directly; the other three were
merged in.

| Lane | Commits |
|---|---|
| JVM (this branch) | `6e0364e` feat(jpa): read JPA entities from Java and Kotlin syntax trees; `4e33684` feat(jobs): read Spring jobs from syntax trees and add Quartz jobs; `c9cb4a1` fix(jpa, jobs): one table per same-named entity, PanacheEntity ids, Quarkus @Scheduled; `a2b2fce` test(bench): measure JPA columns on spring-petclinic-rest against its SQL schema |
| PHP (`v2/schema-jobs-php`, merged in `4adcebf`) | `01f1860` feat(laravel): fold migrations from the PHP syntax tree; `0aab474` feat(doctrine): read Doctrine ORM entities as tables, Laravel jobs from the syntax tree; `a6be813` feat(symfony): Messenger handlers and Scheduler tasks as jobs; `d4f93ec` perf(php): walk only applications that depend on Doctrine or Messenger |
| C# (`v2/schema-jobs-csharp`, merged in `6183281`) | `b1774db` feat(efcore): read EF Core models from the C# syntax tree; `e4b1a61` feat(dotnet-jobs): read .NET jobs from the C# syntax tree and link Quartz triggers; `33dd7ce` feat(efcore): apply the project's nullable reference type setting; `de7c7fa` feat(dotnet-jobs): link Quartz triggers paired with typeof(T); `ad7b7c5` fix(efcore): follow a Directory.Build.props that imports its parent; `2a3e4ef`, `d9571b4` test(bench): EF Core snapshot ground truth for jellyfin and bitwarden-server |
| Go and Ruby (`v2/schema-jobs-goruby`, merged in `552095c`) | `5690d98` feat(gorm): read GORM models from the Go syntax tree; `e90d1bb` feat(jobs): robfig/cron and gocron; `ee4df9b` feat(schema): ent schemas; `5274bfb` feat(rails): schema.rb and Rails jobs from the Ruby syntax tree, Solid Queue; `7f070f4` fix(rails, gorm): follow in-repo job base classes; `5004bf7` test(bench): schema.rb against annotate comments on mastodon and chatwoot |
| Bench docs | `ef34a29` docs(bench): list the sql-ddl-columns and efcore-snapshot-columns checks |

## Proposed CHANGELOG entries

### Changed

- **The Java/Kotlin, Go, Ruby, PHP and C# schema and job readers now work from syntax trees** (tree-sitter), not pattern matching. JPA entities, Spring jobs, Laravel migrations and jobs, EF Core models, .NET jobs, GORM models, Rails jobs and `whenever` schedules are `ast` with high certainty. `db/schema.rb` is read from its Ruby syntax tree. A model, migration or job file that does not parse completely is reported (`source-syntax-error`). The gaps `java-parsed-heuristically`, `php-parsed-heuristically`, `csharp-parsed-heuristically` and `go-parsed-heuristically` are no longer reported.
- **JPA:**
  - `@Embedded` / `@EmbeddedId` values are flattened into the owning table. This covers nested embeddables and `@AttributeOverride(s)`.
  - Join tables are listed for `@ManyToMany`, `@JoinTable` and a unidirectional `@OneToMany`, using Spring Boot's naming when the code gives no name.
  - Unnamed to-one join columns are listed as `<attribute>_<target key>`.
  - `SINGLE_TABLE` subclasses are folded into the root table, with the discriminator column. `JOINED` subclasses get their key column.
  - Kotlin primary-constructor properties are read (`class User(@Id val id: Long)`).
  - `@Formula` fields are skipped and `@ColumnDefault` is read.
  - Quarkus `PanacheEntity` contributes its `id`.
  - Two entities with the same simple name in different modules each keep their table.
  - Every column name the code does not write is listed in one `jpa-column-names-derived` gap. A non-default Hibernate naming strategy in `application*.properties|yml` is reported.
- **Spring jobs:** constants in the same file now resolve. Quarkus `@Scheduled(every = "10s")` is read as `every 10s` with runtime `quarkus-scheduler`.
- **Laravel:** migrations and jobs give the same results as before on koel and firefly-iii. These forms are now understood:
  - arrow-function closures, `else if`, and `if (): endif;`;
  - fully qualified facades and raw SQL through `DB::connection(...)`;
  - named arguments, and `foreignIdFor()` through `use` aliases;
  - every queued class in a file, and typed `$queue` properties.
- **EF Core:**
  - Now read: record positional parameters, `DbSet<T>` fields, string and `nameof` arguments to `HasKey` / `HasIndex` / `Property`, and table names held in constants.
  - Nested owned-type builders no longer leak their properties into the owner.
  - When nullable reference types are enabled, a `string` or array without `?` is reported as not nullable. They can be enabled by the project's `<Nullable>`, by an imported `Directory.Build.props`, or by `#nullable enable`.
- **GORM:** now read: structs in `type ( ... )` groups, generic structs, `AutoMigrate(T{})`, and escaped quotes in tags. A computed `TableName()` is reported instead of silently falling back to the derived name. An `AutoMigrate` argument that cannot be read is reported.

### Added

- **Quartz (Java/Kotlin):** `Job` / `QuartzJobBean` classes are listed with their triggers, which are tied to the job by `JobBuilder` / `TriggerBuilder` chains, `forJob(...)` or `scheduleJob(job, trigger)`. Unbound triggers and jobs with no trigger in the code are reported.
- **Quartz.NET:** `IJob` classes are listed with their cron or simple schedules. The links are read from `ScheduleJob<T>`, `AddJob<T>` + `AddTrigger`, `JobBuilder` identities, `ScheduleJob(job, trigger)` and `(typeof(T), trigger)` pairs.
- **Doctrine ORM entities:** `#[ORM\...]` attributes and `@ORM\...` annotations become tables. This covers:
  - traits and mapped superclasses;
  - single-table and joined inheritance;
  - embeddables;
  - to-one join columns and many-to-many join tables;
  - indexes;
  - column types taken from the PHP property type;
  - the naming strategy set in `config/packages/doctrine.yaml`.
- **Symfony Messenger and Scheduler jobs:** `#[AsMessageHandler]` (the transport comes from `fromTransport:` or the `messenger.yaml` routing), `#[AsCronTask]`, `#[AsPeriodicTask]`, and `RecurringMessage::cron()` / `every()`.
- **ent schemas (Go):** fields, the implied id, mixins defined in the repository, unique indexes, `entsql` table names, and edges as relations.
- **robfig/cron and go-co-op/gocron (v1 and v2) schedules (Go).**
- **Solid Queue** `config/recurring.yml`.
- **Scenic views** in `db/schema.rb`, listed without columns and with a gap.

### Fixed

- **Rails jobs:**
  - Jobs that inherit `perform` from an application base class are now listed (discourse: 2 → 417 jobs; mastodon: +15).
  - Jobs that follow a one-line nested class are no longer lost (chatwoot: +3).
  - Jobs under engine and plugin `jobs/` and `workers/` directories are read.
  - YAML merge keys in `sidekiq.yml` are honoured.
- **JPA (petclinic-rest):** the `vet_specialties` join table is now read from the entity, where before it came only from the SQL schema.
- **EF Core (eshop):** `HasIndex("IdentityGuid").IsUnique()` gives its unique index.

### Bench

- **spring-petclinic-rest:** JPA tables against the project's hand-written DDL (`sql-ddl-columns`).
- **symfony/demo:** entities against its committed Doctrine-built SQLite database (`sqlite-columns`).
- **jellyfin and bitwarden-server:** EF Core models against their model snapshots (`efcore-snapshot-columns`).
- **mastodon and chatwoot:** `schema.rb` against the annotate gem's comments (`rails-annotate-columns`).

## Proposed text for `docs/supported-stacks.md`

1. Database schema row. Replace each language's part with:
   - **Java/Kotlin:** JPA / Hibernate entities (`@Entity`, `@Table`, `@Column`, `@Embedded` / `@EmbeddedId` with `@AttributeOverride`, `@JoinTable` and implicit join tables, `SINGLE_TABLE` / `JOINED` inheritance, Kotlin constructor properties, Quarkus Panache), Room entities.
   - **Go:** GORM structs and ent schemas.
   - **Ruby:** Rails `db/schema.rb` (tables and Scenic views) and `db/structure.sql`.
   - **PHP:** Laravel migrations, and Doctrine ORM entities (attributes and annotations).
   - **C#:** EF Core: `DbSet<T>` properties and fields, `[Table]`, `[Column]`, `[Key]`, `[Required]`, nullable types and nullable reference types (`<Nullable>` / `#nullable`), navigation properties, `OnModelCreating` fluent configuration (chained, `entity => { }` and variable forms), `IEntityTypeConfiguration<T>` classes, `HasKey` / `HasIndex` / `ToTable` / `HasColumnName` / `IsRequired` / `Ignore` / `HasNoKey`, and constants in table names.
2. Background jobs row. Replace each language's part with:
   - **Java/Kotlin:** Spring `@Scheduled` and message listeners (Kafka, Rabbit, JMS, SQS), Quarkus `@Scheduled`, and Quartz jobs with their triggers.
   - **Go:** robfig/cron and go-co-op/gocron schedules.
   - **Ruby:** Active Job and Sidekiq classes (including subclasses of application base jobs), `whenever`, sidekiq-cron / sidekiq-scheduler YAML, and Solid Queue `config/recurring.yml`.
   - **PHP:** Laravel queued jobs and the scheduler; Symfony Messenger handlers and Scheduler tasks (`#[AsCronTask]`, `#[AsPeriodicTask]`, `RecurringMessage`).
   - **C#:** `BackgroundService` / `IHostedService` workers; Hangfire `RecurringJob.AddOrUpdate` and `IRecurringJobManager`; Quartz.NET `IJob` classes with their triggers (`ScheduleJob<T>`, `AddJob<T>` + `AddTrigger`, `JobBuilder` / `TriggerBuilder`, `(typeof(T), trigger)` pairs).
3. How each language is read. Move the Java/Kotlin, Go, Ruby, PHP and C# schema and job readers from the heuristic row to the syntax-tree row:
   > | Java and Kotlin (JPA, Spring and Quarkus jobs, Quartz), Go (GORM, ent, cron), Ruby (schema.rb, jobs, `whenever`), PHP (Laravel migrations and jobs, Doctrine, Symfony jobs), C# (EF Core, .NET jobs) | The language's syntax tree (tree-sitter) | `ast`, high certainty (`schema.rb`: `schema`; YAML schedules: `config`) |
4. Recognised, not read. Remove Symfony (now read for schema and jobs) and Quarkus (now read for JPA and `@Scheduled`) wherever they are listed for schema or jobs.
5. Known limits of the readers. Replace the Spring / JPA bullet with:
   > - **JPA:** `@ElementCollection` collection tables are reported, not listed. Column length and `@GeneratedValue` are not shown. `@MapsId`, `@JoinColumnOrFormula`, `@OrderColumn`, map-key columns and multi-column join columns are not listed (gap where they matter). Names the code does not write follow Spring Boot's naming (snake_case; join table `<owning table>_<attribute>`), and a configured Hibernate naming strategy is reported. Two classes with the same simple name used as an embeddable, superclass or relation target resolve to the first by path.
   > - **Quartz (Java/Kotlin):** Spring `JobDetailFactoryBean` / `CronTriggerFactoryBean`, `quartz.properties`, JDBC job stores and `spring.quartz.*` properties are not read (gap).

   Replace the Laravel bullet's "read by pattern matching" wording (keep its other limits) and add:
   > - **Doctrine:** XML and YAML mapping files are reported, not read, and Doctrine migrations are not read (the entities are). Names Doctrine derives follow the `naming_strategy` in `config/packages/doctrine.yaml`; without that file, the Symfony recipe's `underscore_number_aware` is assumed (gap). A mapped superclass or trait from a bundle is not followed (gap). Column length and precision are not shown. `TABLE_PER_CLASS` is not supported by Doctrine ORM and is reported.
   > - **Symfony jobs:** a Messenger handler's channel is its transport when `fromTransport:` or the `messenger.yaml` routing names it (by exact class or `'*'`). Routing by interface or parent class is not followed, and `when@` overrides are not applied; otherwise the message class is shown. `MessageSubscriberInterface` and custom scheduler triggers are gaps.

   Replace the ASP.NET / EF Core schema and jobs bullet with:
   > - **EF Core:** an entity reached only through another entity's navigation (no `DbSet`, `Entity<T>()` or configuration class) is not listed. Implicit many-to-many join tables are not listed. Owned and complex types are reported, not expanded. `[MaxLength]` / `HasMaxLength` are not shown. `<Nullable Condition="...">` is not evaluated.
   > - **Quartz.NET:** a one-off trigger with no schedule (`StartNow()`, queued at runtime) leaves its job with a `quartz-schedule-not-linked` gap, and triggers from configuration are `quartz-schedule-unresolved`. Conditional job registration is not modelled.

   Replace the Rails schema and jobs bullet with:
   > - **Rails jobs:** a class is a job when it defines or inherits `perform`. A class that only inherits it and is extended by others is taken for an abstract base (gap). mini_scheduler `every` declarations (discourse) are not read as schedules. Solid Queue tasks in the pre-1.0 `config/solid_queue.yml` are not read. Scenic views are listed without columns.

   Add:
   > - **Go:** xorm, sqlx structs and bun models are not read, so gitea documents no tables. A cron schedule passed through a wrapper function or read from configuration is a gap. ent foreign-key columns and join tables derived from edges are not listed.
6. Measured on real repositories. Add these rows (from the ground-truth section below):
   > | spring-petclinic-rest | JPA | 9 of 9 tables, column precision 1, recall 1, against `src/main/resources/db/postgres/schema.sql` | n/a |
   > | symfony/demo | Doctrine | 5 of 5 tables, 22 of 22 columns, against the committed `data/database.sqlite` built by Doctrine | n/a |
   > | jellyfin | EF Core | 30 of 31 tables, column precision 1, recall 0.987, against the model snapshot | n/a |
   > | bitwarden-server | EF Core | 72 of 73 tables, column precision 1, recall 0.990, against the model snapshot | n/a |
   > | mastodon | Rails schema.rb | 118 of 118 tables, column precision 0.999, recall 0.995, against annotate comments | n/a |
   > | chatwoot | Rails schema.rb | 68 of 68 tables, column precision 0.994, recall 1, against annotate comments | n/a |

## Proposed text for `docs/engineering/KNOWN-LIMITATIONS.md`

- Heuristic readers row: remove the schema and job readers for Java/Kotlin, Go, Ruby, PHP and C#. After this branch and the endpoint branches, the only text-helper importers left are the endpoint readers in flight (see "Importers of the old helpers" below).
- Add:
  > | **Derived names follow the framework's default naming.** A JPA table or column without an explicit name follows Spring Boot's naming; a Doctrine one follows the `naming_strategy` in `doctrine.yaml`. | Yes: `jpa-column-names-derived` and `jpa-table-name-derived` list them, and `jpa-naming-strategy-configured` flags a non-default Hibernate strategy. For Doctrine, `doctrine-naming-strategy-assumed` / `-custom` and `doctrine-join-table-name-derived`. |
  > | **EF Core entities reached only through navigations, and implicit many-to-many join tables, are not listed.** | No gap: jellyfin `HomeSection` and bitwarden `ProjectSecret` are the measured misses (see bench `$comment`s). |
  > | **The Kotlin grammar misreads one class shape.** An annotated class whose body starts with a one-line `companion object { ... }` followed by an annotated property is parsed as an expression with no ERROR node. | Yes: `jvm-tree.ts` detects a `class` keyword parsed as an identifier and reports `source-syntax-error`. |

## What changed, by framework

### JPA (`schema/jpa.ts`, `schema/jpa-scan.ts`, new `schema/jpa-resolve.ts`, new `src/extract/jvm-tree.ts`)

`jvm-tree.ts` builds a Java and Kotlin model from the tree. It holds:

- classes;
- annotations with structured arguments: arrays, nested annotations, class literals, and `+` concatenations of literals and constants;
- fields, meaning Kotlin body properties and `val`/`var` primary-constructor parameters;
- methods and imports;
- string constants: Java `static final String`, interface constants, Kotlin `const val`, and companion constants as `Outer.NAME`.

`jpa.ts` no longer imports `endpoints/spring-constants.ts`.

- **Rows and gaps.** Rows are `ast` / high. `java-parsed-heuristically` is replaced by one `source-syntax-error` gap per unparsed file, and by `jpa-column-names-derived` (one per run), which names the convention used for every column, join column and discriminator name the code does not write.
- **Embedded values.** `@Embedded` / `@EmbeddedId` are flattened from the `@Embeddable` class, including nested embeddables and `@AttributeOverride(s)`; `@EmbeddedId` columns are the key. `jpa-embedded-not-expanded` now fires only when the embeddable class is not in the repository.
- **Join tables.** The owning side of `@ManyToMany`, `@JoinTable`, and a unidirectional `@OneToMany` without `mappedBy` / `@JoinColumn` each produce a table.
  - The name and columns come from `@JoinTable`. Otherwise Spring Boot's defaults apply: `<owning table>_<attribute>`, with columns `<inverse attribute or entity>_<key>` and `<attribute>_<target key>`.
  - Derived names are listed in `jpa-table-name-derived`, and columns that cannot be named give `jpa-join-table-columns-unresolved`.
- **To-one join columns.** An unnamed one is listed as `<attribute>_<target key column>` when the target has a single-column key; otherwise `jpa-join-column-unresolved` names the relations.
- **Inheritance.**
  - `SINGLE_TABLE` subclasses are folded into the root table: their columns become nullable, and the discriminator is added (`@DiscriminatorColumn(name)` or `dtype`). `jpa-inheritance-not-expanded` is gone.
  - `JOINED` subclasses get their key column (`@PrimaryKeyJoinColumn(name)` or the parent's key) and a one-to-one relation to the parent.
- **Kotlin.**
  - Constructor properties are columns; plain constructor parameters are not.
  - Non-null `Int` / `Long` / `Boolean` / ... are NOT NULL.
  - `@param:` annotations are not field annotations.
- **Other annotations.** `@Formula` fields are not columns, and `@ColumnDefault` is the default.
- **Naming strategy.** `jpa-naming-strategy-configured` fires when `application*.properties|yml` sets a non-default naming strategy.
- **Quarkus Panache.** `PanacheEntity` (from the library) gives `Long id`; `PanacheEntityBase` gives nothing.
- **Same-named entities.** Entities with the same simple name in different modules are keyed by `file:line`, so each keeps its table.

### Spring and Quartz jobs (`jobs/spring-jobs.ts`, new `jobs/quartz-jobs.ts`)

- **Spring.** The tree reader covers `@Scheduled` / `@Schedules` and the Kafka, Rabbit, JMS and SQS listeners, at method level and at class level with handler methods.
  - Same-file constants resolve.
  - Kotlin `"\${x}"` is the placeholder `${x}`; an interpolated Kotlin template is unresolved.
- **Quarkus `io.quarkus.scheduler.Scheduled`.** `every` is read, and `{config}` placeholders are flagged. The runtime is `quarkus-scheduler` and the id is `job:quarkus:<Class.method>` (it was `job:spring:`).
- **Quartz.**
  - Jobs are non-abstract classes implementing `Job` / `InterruptableJob` or extending `QuartzJobBean`, in files that import Quartz.
  - Schedules are read from `TriggerBuilder` chains: `cronSchedule`, `withCronSchedule`, `SimpleScheduleBuilder.withIntervalIn*`, `repeat*Forever`.
  - A trigger is tied to its job by `forJob(identity | jobKey | variable | bean method | injected JobDetail)` or by `scheduleJob(job, trigger)`, across files.
  - Gaps: `quartz-trigger-unbound`, `quartz-schedule-unresolved`, `quartz-trigger-not-found` and `quartz-factory-bean-not-read`.

### Laravel (`schema/laravel-*.ts`, new `schema/laravel-fold.ts`, `jobs/laravel-jobs.ts`)

- **Migrations.**
  - What is read has not changed:
    - `Schema::create` / `table` / `drop` / `dropIfExists` / `rename` / `dropColumns`, folded in filename order;
    - only `up()` (or the file minus `down()`);
    - the Blueprint vocabulary (every rule unchanged);
    - `if` / `elseif` / `else` branch choice;
    - raw SQL gaps and `laravel-schema-dump-present`.
  - New forms are understood; they are listed in the CHANGELOG above.
  - `php-parsed-heuristically` is gone.
- **Jobs.** Queued classes and scheduler calls are read from the tree.
  - Files are parsed only when they name `ShouldQueue` or a schedule. Then, round by round, files that extend a class already known to be queued are parsed.
  - Every class in a file is read, along with typed `$queue` properties of any visibility.

### Doctrine (new provider `doctrine`, `schema/doctrine*.ts`, new `src/extract/php-composer.ts`)

- **Which applications.** Those whose composer.json requires `doctrine/orm` or `doctrine/doctrine-bundle`.
- **Mapping.** Attributes and annotations are recognised by resolving their names to `Doctrine\ORM\Mapping\*`. This reuses `endpoints/symfony-annotations.ts` `parseAnnotations`, unchanged.
- **Columns and types.** DBAL `Types::X` constants map to their values. Without `type:`, Doctrine's `DefaultTypedFieldMapper` picks the type from the PHP type.
- **What else is read.** The full coverage list is in the CHANGELOG above. Backtick-quoted names are unquoted.
- **Naming strategy.** It is read from `config/packages/doctrine.yaml` or `app/config/config.yml`: `default`, `underscore` or `underscore_number_aware`. If none is found, `underscore_number_aware` is assumed and reported with a gap.
- **Not read.** Doctrine migrations are not read: they are generated from the entities, which are the declaration.

### Symfony jobs (new `jobs/symfony-jobs.ts`)

- **Messenger.** Covers `#[AsMessageHandler]` on a class or method, and `MessageHandlerInterface`.
  - Entries are `queue-consumer` with runtime `symfony-messenger`.
  - The channel is `fromTransport:`, else the `messenger.yaml` routing for the message class, else the message class short name.
- **Scheduler.** `#[AsCronTask]` gives kind `cron`; `#[AsPeriodicTask]` gives `scheduled-task` with schedule `every <frequency>`. `RecurringMessage::cron` / `::every` are read anywhere. The runtime is `symfony-scheduler`.
- **Gaps.** `symfony-message-subscriber-not-read`, `symfony-message-handler-unresolved` and `symfony-schedule-unresolved`.

### EF Core (`schema/efcore*.ts`, new `src/extract/csharp-tree.ts`, `schema/efcore-model.ts`, `schema/efcore-projects.ts`)

- **What is read.** Coverage is the same as before, now from the tree; the new items are listed in the CHANGELOG above.
- **Nullable setting.** It comes from the nearest `.csproj`, else the nearest `Directory.Build.props`, following `<Import Project="...Directory.Build.props">` upward. A `#nullable enable` / `disable` directive above the property also counts.
- **Unresolved table names.** An unresolvable `ToTable(...)` expression is a gap, not a guess.

### .NET jobs (`jobs/dotnet-jobs.ts`, new `jobs/dotnet-quartz.ts`)

- **Workers.** `BackgroundService` / `IHostedService` workers are found through repository base classes across files.
- **Hangfire.** Receivers of `RecurringJob.AddOrUpdate` and `IRecurringJobManager(V2)` are found by parameter, field, property or variable type. The cron comes after the job expression, after a queue argument, or as `cronExpression:`.
- **Quartz.NET.**
  - Jobs are `IJob` classes, directly or through a repository base.
  - Schedules come from the cron, simple, daily and calendar builders.
  - Namesake jobs in different projects are told apart by nearest directory.
  - Each trigger is one entry, `job:quartz:Name[:identity]`.
  - Gaps: `quartz-schedule-not-linked`, `quartz-trigger-job-unresolved` and `quartz-schedule-unresolved`.

### GORM (`schema/gorm.ts`, new `schema/gorm-parse.ts`)

- **What moved.** `parseGormStructs` reads the tree and keeps its `GormFileParse` shape (with an added optional `gaps`). `buildGormSchema` is unchanged.
- **`goSnakeCase`.** It is copied into `gorm-parse.ts` and re-exported from `gorm.ts`.
- **Shared helpers.** It reuses `endpoints/go-syntax.ts` and `endpoints/go-packages.ts` unchanged.
- **New gaps.** `gorm-automigrate-argument-unresolved`, and `source-syntax-error` for a GORM-related file.

### ent (new `schema/ent.ts`)

- **Schemas.** Structs embedding `ent.Schema` are read.
- **Fields.** `Fields()` chains are read: `Optional`, `Unique`, `Default` and `StorageKey`.
- **Ids.** An `id` Int key is implied unless a field `id` is declared.
- **Mixins.** Mixins defined in the repository are expanded; library mixins are a gap.
- **Indexes, annotations and edges.** `Indexes()`, `entsql.Annotation{Table:}`, and `Edges()` as relations. Cardinality is given only when an edge and its inverse prove it.
- **Gaps.**
  - Derived table names: `ent-table-name-derived`.
  - Edge foreign-key columns and join tables: `ent-edge-columns-not-listed`.
  - `ent-schema-element-unresolved` and `ent-schema-method-not-read`.

### Go cron jobs (new `jobs/go-jobs.ts`)

- **robfig/cron.** `AddFunc`, `AddJob`, and `Schedule(cron.Every(d), job)` (shown as `@every <d>`).
- **gocron v2.** `NewJob(gocron.CronJob(...) | DurationJob(...) | ..., NewTask(f), WithName(...))`.
- **gocron v1 and jasonlvhit/gocron.** `Every(...)...Do(f)` chains and `Cron(...)`.
- **Schedules.** They are shown verbatim, and a same-file const is resolved. Anything else is `go-cron-schedule-unresolved`.

### Rails (`schema/rails-schema.ts`, `jobs/rails-jobs.ts`, new `jobs/rails-schedules.ts`, new `src/extract/ruby-literals.ts`)

- **`schema.rb`.**
  - Brace blocks, any block variable and hash-rocket options are read.
  - Scenic `create_view` gives a `kind: 'view'` entry and one `rails-schema-view-columns-not-read` gap.
  - New gaps: `rails-schema-table-unresolved` and `source-syntax-error`.
- **`db/structure.sql`.** It is read by the SQL DDL reader, and skipped when a `schema.rb` in the same directory gave tables. Tests were added; there were none.
- **Jobs.** Job classes and `whenever` are read from the tree. The Sidekiq YAML reader moved unchanged to `rails-schedules.ts`; the only change is that merge keys are honoured.
  - **Superclasses.** They resolve through the enclosing namespaces, then the top level. The old cross-namespace short-name fallback is removed, because it made `ActiveRecord::Base` subclasses resolve to `Jobs::Base`.
  - **Intermediate bases.** They are listed in one `rails-job-base-not-listed` gap.
  - **Conditional queues.** `queue_as :x if cond` gives `rails-job-queue-unresolved`.
- **Solid Queue.** `config/recurring.yml` is read: the `production` group when present, else every group. The runtime is `solid-queue`.

## Changed existing tests (and why)

Each change either loads a grammar, because the reader is now synchronous on the tree, or reverses an expectation that pinned the regex reader's labels.

- **`tests/jpa-schema.test.ts`**
  - Added `beforeAll(loadJvmGrammars)`.
  - "lists one table per @Entity..." now also expects `order_tags`, the fixture's `@JoinTable`; join tables are a requested behaviour.
  - "reports what it could not expand" now asserts `java-parsed-heuristically` is absent.
  - "marks every entry as heuristic" now expects `ast` / `high`.
  - "does not invent a table for a single-table subclass" still expects only `['shapes']`. It now asserts the folded `radius` (nullable) and `dtype` columns instead of the removed `jpa-inheritance-not-expanded` gap.
  - "flags an entity whose fields it could not read" used `class User(@Id val id: Long, ...)`, which is now read (requested). It now uses `class User(id: Long)`, and a new test covers constructor properties.
- **`tests/spring-jobs.test.ts`:** added a top-level `await loadJvmGrammars()`. No expectation changed.
- **`tests/laravel-migration-branches.test.ts`:** added `beforeAll(loadGrammar('php'))`. No expectation changed.
- **`tests/laravel.test.ts`:** "reports statements it could not fold" now asserts `php-parsed-heuristically` is absent, where it used to assert it was present.
- **`tests/efcore-schema.test.ts`**
  - Added `beforeAll(loadGrammar('c_sharp'))`.
  - `csharp-parsed-heuristically` is now asserted absent.
  - "skips test projects and marks every entry heuristic" now expects `ast` / `high` and is renamed to match.
- **`tests/efcore-entities.test.ts`:** added `beforeAll(loadGrammar)` only.
- **`tests/dotnet-jobs.test.ts`:** added `beforeAll(loadGrammar)`; `regex` / `low` became `ast` / `high`.
- **`tests/gorm-schema.test.ts`:** added `beforeAll(loadGrammar('go'))`. "marks every entry as heuristic and says so" became "reads every entry from the syntax tree, with no heuristic gap".
- **`tests/gorm-migration-tag.test.ts`:** added `beforeAll(loadGrammar('go'))` only.
- **`tests/rails.test.ts`:** added `beforeAll(loadGrammar('ruby'))` in the `Rails schema.rb` describe. No expectation changed.

New test files, with test counts:

| Test file | Tests |
|---|---|
| `jpa-tree` | 16 |
| `quartz-jobs` | 7 |
| `doctrine-schema` | 15 |
| `symfony-jobs` | 4 |
| `laravel-tree-schema-jobs` | 5 |
| `efcore-tree` | 12 |
| `dotnet-quartz` | 9 |
| `gorm-tree` | 6 |
| `go-jobs` | 6 |
| `ent-schema` | 4 |
| `rails-tree` | 15 |

`jpa-schema.test.ts` also gained one new case.

## Test results

Full suite on the merged branch (`npx vitest run --maxWorkers=2`): 179 files and 3296 tests passed, in 286 s. Typecheck and build are clean.

## Differential check (old = `release/2.0.0` at `3b241c6`, new = lane branch; `extract --only schema,jobs`)

| Repository | Stack | Tables old → new | Columns old → new | Jobs old → new | Wall old → new |
|---|---|---|---|---|---|
| spring-petclinic-rest | JPA | 9 → 9 | 30 → 30 | 0 → 0 | 2.4 s → 2.2 s |
| macrozheng/mall | MyBatis + SQL dump | 76 → 76 | 669 → 669 | 2 → 2 | 2.9 s → 2.9 s |
| kotlin-spring-realworld | JPA (Kotlin) | 0 → 7 | 0 → 29 | 0 → 0 | 1.5 s → 1.9 s |
| quarkus-quickstarts | JPA (Panache), Quarkus scheduler | 43 → 43 | 147 → 166 | 11 → 11 | 5.9 s → 6.1 s |
| koel | Laravel | 39 → 39 | unchanged | 28 → 28 | 9.2 s → 8.9 s |
| firefly-iii | Laravel | 45 → 45 | unchanged | 42 → 42 | 5.1 s → 5.6 s |
| kimai | Doctrine | 0 → 33 | 0 → 254 | 2 → 2 | 3.1 s → 4.8 s |
| symfony-demo | Doctrine | 0 → 5 | 0 → 22 | 1 → 1 | 1.5 s → 1.9 s |
| bitwarden-server | EF Core, Quartz.NET | 72 → 72 | nullability only | 19 → 47 | 11.1–12.2 s → 12.2–12.4 s |
| jellyfin | EF Core | 30 → 30 | unchanged | 10 → 10 | 6.3 s → 7.5 s |
| eShop | EF Core | 10 → 10 | +1 unique index | 3 → 3 | 2.8 s → 3.2 s |
| photoprism | GORM, gocron | 229 → 229 | 1721 → 1721 | 1 → 1 | 6.7 s → 9.2 s |
| gitea | xorm (not read) | 0 → 0 | 0 → 0 | 5 → 5 | 6.6 s → 10.1 s |
| mastodon | Rails | 123 → 125 (2 views) | 1077 → 1077 | 105 → 120 | 9.1 s → 9.6 s |
| chatwoot | Rails | 113 → 113 | 1277 → 1277 | 165 → 168 | 16.1 s → 16.8 s |
| discourse | Rails | 409 → 409 | 3825 → 3825 | 2 → 417 | 50.8 s → 46.2 s |

mall and petclinic-rest were the brief's JVM repositories. kotlin-spring-realworld and quarkus-quickstarts were added to exercise Kotlin and Quarkus. eShop was added for EF Core fluent configuration.

Every difference:

- **All repositories:** each `*-parsed-heuristically` gap goes 1 → 0, by design.
- **spring-petclinic-rest.**
  - Before, `vet_specialties` was listed from the SQL schema, with types `INT`.
  - It is now read from `Vet.specialties` `@JoinTable`. Its columns match the SQL, so the reconciler lists it from the entity (types `Vet` / `Specialty`, the reader's convention for foreign keys) with `schema-confirmed-by-migrations`.
  - `jpa-column-names-derived` goes 0 → 1.
- **mall:** it has no JPA entities, and its tables and jobs are identical.
- **kotlin-spring-realworld.**
  - All four entities are `data class`es with constructor properties. The old build gave 4 `jpa-entity-fields-not-read` and no tables.
  - Now: article, comment, tag and users, plus the join tables `article_tag_list` (article_id, tag_list_id), `article_favorited` and `users_follows`.
  - `author_id` is derived from `@ManyToOne var author: User`.
  - Checked by hand against `src/main/kotlin/io/realworld/model/*.kt`.
- **quarkus-quickstarts.**
  - 16 Panache entities gain `id` (`jpa-superclass-unresolved` 16 → 0).
  - `Lesson.room_id` / `timeslot_id`, `Book.author_id` and `WebAuthnCredential.user_id` are derived unnamed join columns.
  - `TaskBean.schedule` now has schedule `every 10s` and runtime `quarkus-scheduler`.
  - A first run lost 18 tables (same-named entities overwrote each other). This was fixed in `c9cb4a1` before these numbers were taken.
- **koel, firefly-iii:** the only change is `php-parsed-heuristically` 1 → 0. Every other gap is identical, lines included.
- **kimai, symfony-demo:** 33 and 5 tables are added by the new Doctrine reader, with no gaps (both configure their naming strategy). The kimai wall-time increase is the new reader (1.4 s).
- **bitwarden-server.**
  - **Columns:** 31 `string` and 1 `byte[]` columns gain `nullable: false`. Each is declared under `#nullable enable` (for example `src/Core/Auth/Entities/Grant.cs:1`, `ClientId` at line 36), which is how EF Core maps them.
  - **Jobs:** 28 Quartz entries are added (26 cron, 2 scheduled-task). They come from the `new Tuple<Type, ITrigger>(typeof(X), trigger)` lists in `src/*/Jobs/JobsHostedService.cs` and from `AliveJob.GetTrigger()`.
  - **Gaps:** `quartz-schedule-not-linked` goes 1 → 2. The two jobs are queued at runtime with a `StartNow()` trigger.
- **jellyfin.**
  - No other difference. Its bare `string` columns stay NOT NULL, now for the right reason: `src/Directory.Build.props` imports the root one, which sets `<Nullable>enable</Nullable>`.
  - The old build reached the same values by accident: a comment containing "enum string" made it treat `string` as an enum.
- **eShop:** `buyers` gains `unique (IdentityGuid)` from `HasIndex("IdentityGuid").IsUnique()`.
- **photoprism.**
  - Tables and columns are unchanged.
  - `gorm-automigrate-argument-unresolved` goes 0 → 3: `AutoMigrate(table)` / `AutoMigrate(entity)` over loop variables. The tables are still found by their tags.
  - `go-cron-schedule-unresolved` goes 0 → 1: `internal/workers/scheduler.go:34` passes a config value through a wrapper.
  - The wall-time increase is GORM parsing every non-test `.go` file that contains `struct`.
- **gitea.**
  - xorm is not read, before or after.
  - `go-cron-schedule-unresolved` goes 0 → 1 at `services/cron/tasks.go:231`. gitea's own `RegisterTaskFatal` registry is not read.
- **mastodon.**
  - +15 jobs, all subclasses of in-repo Sidekiq workers that define `perform`. Example: `ActivityPub::UpdateDistributionWorker < ActivityPub::RawDistributionWorker`.
  - +2 Scenic views (`instances`, `user_ips`), which were silently missing before.
- **chatwoot:** +3 jobs that follow a one-line nested `class X < StandardError; end`. Example: `enterprise/app/jobs/whatsapp/decline_call_job.rb`.
- **discourse.**
  - +415 jobs: `Jobs::*` subclasses of `Jobs::Base` / `Scheduled` / `Onceoff`, plugin jobs, and `Jobs::Base` itself.
  - A text scan finds 406 such declarations outside spec/test. 402 have an entry. The other 4 are intermediate bases, named in `rails-job-base-not-listed`.
  - mini_scheduler `every` schedules are not read.

The merged branch was not re-measured against all sixteen repositories. The lanes touch disjoint readers, and the merges conflicted only in `jobs/index.ts` and the bench files.

## Ground truth (bench/manifest.json)

| Repository | Commit | Check | Truth | Tables | Column precision | Column recall |
|---|---|---|---|---|---|---|
| spring-petclinic-rest | `476026ae` | `sql-ddl-columns` (new) | `src/main/resources/db/postgres/schema.sql`, the hand-written DDL; scored only on tables read from `src/main/java/` (`tableFiles`) | 9 / 9 | 1 | 1 |
| symfony/demo | `fe7df84` | `sqlite-columns` (new) | the committed `data/database.sqlite`, built by Doctrine's schema tool | 5 / 5 | 1 | 1 |
| jellyfin | `4acaa56026f3` | `efcore-snapshot-columns` (new) | `JellyfinDbModelSnapshot.cs` (Sqlite) | 30 / 31 | 1 | 0.987 |
| bitwarden-server | `c297c41ca1cc` | `efcore-snapshot-columns` | `DatabaseContextModelSnapshot.cs` (SqliteMigrations) | 72 / 73 | 1 | 0.990 |
| mastodon | `ab88722` | `rails-annotate-columns` (new) | annotate gem `# == Schema Information` blocks in `app/models` | 118 / 118 | 0.999 | 0.995 |
| chatwoot | `c9204f1` | `rails-annotate-columns` | same | 68 / 68 | 0.994 | 1 |

- **spring-petclinic-rest:** the old build scores tables 0.889 and column recall 0.933, because it missed `vet_specialties`.
- **jellyfin and bitwarden-server:** the old and new builds score identically. The misses are jellyfin `HomeSection` (no DbSet, reached only through a navigation), bitwarden `AccessPolicy` TPH child columns (an existing gap), and the implicit join table `ProjectSecret`.
- **mastodon:**
  - Recall is below 1 because of the Scenic views' columns.
  - Precision is below 1 because of `users.skip_sign_in_token`, which is in `schema.rb` but not in the annotation.
- **chatwoot:** precision is below 1 because of five columns from recent migrations whose annotations were not regenerated.

Each miss is explained in the manifest `$comment`s.

Bench changes:

- **New truth scripts:** `bench/truth/sql_ddl_columns.py`, `sqlite_columns.py`, `efcore_snapshot_columns.py` and `rails_annotate_columns.py`. They use the standard library only, read text or read-only sqlite, and run with `python3 -I`.
- **`bench/run.mjs`:** the column kinds are a `COLUMN_KINDS` set, and they all use `measureColumns`. `measureColumns` takes an optional `tableFiles` filter, so that a SQL reader cannot stand in for the model reader.
- **Not run end to end:** the scores come from the same arithmetic on the local clones at the pinned commits. Running `node bench/run.mjs` writes into the clone.

## Importers of the old helpers (not deleted)

| Helper | Importers left in `src/` | Importers left in `tests/` |
|---|---|---|
| `java-source.ts` | `endpoints/spring.ts`, `endpoints/spring-constants.ts` | `spring-endpoints` |
| `go-source.ts` | none | `go-endpoints` (`maskGoStrings`, `stripGoComments`); `gorm-schema` (`goSnakeCase`: switch the import to `../src/extract/schema/gorm.js`, which re-exports it, before deleting the helper) |
| `ruby-source.ts` | `endpoints/rails.ts`, `endpoints/rails-routes.ts` | `rails` |
| `php-source.ts` | none | `laravel` ("PHP source helpers", which tests the helper itself; delete that block with the helper) |
| `csharp-source.ts`, `csharp-constants.ts` | `endpoints/aspnet.ts`, `aspnet-controllers.ts`, `aspnet-minimal.ts`, `aspnet-chains.ts` | `aspnet-endpoints` |

All remaining `src/` importers are the endpoint readers in flight on other branches.

## Decisions the integrator should know

- **Parallel models.** `src/extract/jvm-tree.ts` parallels the JVM endpoint branch's model under `src/extract/endpoints/jvm/` (`v2/jvm`, not merged when this was written). Likewise, `src/extract/csharp-tree.ts` and `src/extract/ruby-literals.ts` may parallel helpers on the ASP.NET and Ruby endpoint branches. They can be folded together after both land.
- **Shared PHP helpers.** `endpoints/symfony-annotations.ts`, `endpoints/go-syntax.ts` and `endpoints/go-packages.ts` are imported unchanged. If `v2/php` changes `parseAnnotations`, re-run `doctrine-schema.test.ts`.
- **Synchronous parse functions.** These now need the grammar loaded first: `scanJpaTypes`, `parseSpringJobs`, `foldLaravelMigrations`, `parseGormStructs` and `parseRailsSchema`. Each provider loads its grammar, and the tests load it in `beforeAll`.
- **Quarkus job ids.** They change from `job:spring:` to `job:quarkus:`, which a diff against an old snapshot shows as one removed and one added job.
- **Skip messages.** `no-job-source-detected` does not yet mention Go cron schedules, and `no-schema-source-detected` does not mention ent; this was left alone to avoid conflicts.

## Not finished

- **JPA:**
  - `@ElementCollection` tables are still reported, not listed.
  - Column length and `@GeneratedValue` are not shown (no field in `SchemaField`).
  - `@MapsId`, `@JoinColumnOrFormula`, `@OrderColumn`, map keys and multi-column join columns are not listed.
  - Same-simple-name targets resolve to the first by path.
- **Quartz (JVM):** factory beans, `quartz.properties`, JDBC stores and `spring.quartz.*` are not read.
- **Doctrine:** XML/YAML/PHP mapping drivers are reported, not read. Column length and precision are not shown.
- **Symfony:**
  - Messenger routing by interface or parent class, `when@env` overrides, and `messenger.php` / XML config are not followed.
  - The Messenger and Scheduler readers have no real-repository exercise: none of the listed repositories uses them.
- **EF Core:** owned types, TPH/TPT, entities reached only through navigations, implicit many-to-many joins, `[MaxLength]`, and `<Nullable Condition>` are not handled.
- **Quartz.NET:** runtime one-off triggers, configuration-driven schedules and conditional registration are not handled.
- **Go:**
  - xorm (gitea), sqlx and bun are not read.
  - gitea's `RegisterTaskFatal` is not read.
  - ent has not been tested on a real repository.
  - GORM costs +2.5–3.5 s on large Go repositories (it parses every candidate file).
- **Rails:** mini_scheduler `every` and pre-1.0 Solid Queue `config/solid_queue.yml` are not read.
- **Bench:** `bench/run.mjs` was not executed end to end.

## Files touched outside the schema and jobs area

- **`src/extract/schema/index.ts`:** registers `doctrineProvider` and `entProvider`, and adds "Doctrine entity" to the skip message.
- **`src/extract/jobs/index.ts`:** registers `extractSymfonyJobs` and `extractGoJobs`, and adds "Symfony" to the skip message.
- **`src/detect/signatures.ts`:** the Symfony signature covers `['endpoints', 'schema', 'jobs']`, and its note is updated.
- **New shared modules:** `src/extract/jvm-tree.ts`, `src/extract/csharp-tree.ts`, `src/extract/ruby-literals.ts` and `src/extract/php-composer.ts`.
- **Bench:** `bench/run.mjs`, `bench/manifest.json` (6 entries), `bench/README.md` (4 kind rows), and `bench/truth/*.py` (4 new).
- **Not touched:** `src/types/*`, `src/drift/*`, `src/render/*`, the old helpers, the endpoint readers, CHANGELOG.md, README.md and `docs/`.
