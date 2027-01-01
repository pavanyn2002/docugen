import type { ExtractorId } from '../types/core.js';

/**
 * The technologies docgen knows how to recognise.
 *
 * Recognising a technology and being able to parse it are deliberately
 * separate. `covers` lists the extractors that actually handle it today; an
 * empty list means docgen can see the technology but cannot document it, which
 * is reported to the user rather than passed over in silence.
 *
 * This is a data table on purpose. Supporting a new stack should be a matter of
 * adding a row and an extractor provider, not restructuring detection.
 */

export type TechCategory =
  | 'language'
  | 'web-framework'
  | 'api-framework'
  | 'job-runner'
  | 'orm'
  | 'datastore'
  | 'runtime'
  /** API gateways and reverse proxies whose committed config the endpoints extractor reads. */
  | 'gateway';

export interface TechSignature {
  readonly id: string;
  readonly name: string;
  readonly category: TechCategory;
  /** Dependency names that prove this technology, matched exactly. */
  readonly dependencies?: readonly string[];
  /** Repo-relative globs that prove it, for technologies without a dependency. */
  readonly files?: readonly string[];
  /** Extractors that can document this technology today. Empty means unsupported. */
  readonly covers: readonly ExtractorId[];
  /** Shown to the user when unsupported, explaining what will be missing. */
  readonly unsupportedNote?: string;
}

export const TECH_SIGNATURES: readonly TechSignature[] = Object.freeze([
  // ── web frameworks ────────────────────────────────────────────────────────
  {
    id: 'next',
    name: 'Next.js',
    category: 'web-framework',
    dependencies: ['next'],
    covers: ['routes'],
  },
  {
    id: 'react-router',
    name: 'React Router',
    category: 'web-framework',
    dependencies: ['react-router', 'react-router-dom'],
    covers: ['routes'],
  },
  {
    id: 'express',
    name: 'Express',
    category: 'web-framework',
    dependencies: ['express'],
    covers: ['endpoints'],
  },
  {
    id: 'nestjs',
    name: 'NestJS',
    category: 'web-framework',
    dependencies: ['@nestjs/core'],
    covers: ['endpoints'],
  },
  {
    id: 'fastify',
    name: 'Fastify',
    category: 'web-framework',
    dependencies: ['fastify'],
    covers: ['endpoints'],
  },
  {
    id: 'medusa',
    name: 'MedusaJS',
    category: 'web-framework',
    dependencies: ['@medusajs/medusa', '@medusajs/framework'],
    covers: [],
    unsupportedNote: 'Medusa module routes and entities are not extracted.',
  },
  {
    id: 'fastapi',
    name: 'FastAPI',
    category: 'web-framework',
    dependencies: ['fastapi'],
    covers: ['endpoints'],
  },
  {
    id: 'flask',
    name: 'Flask',
    category: 'web-framework',
    dependencies: ['flask'],
    covers: ['endpoints'],
  },
  {
    id: 'django',
    name: 'Django',
    category: 'web-framework',
    dependencies: ['django', 'Django'],
    covers: ['schema', 'endpoints'],
  },
  {
    // Django itself is covered, which makes silence here especially misleading:
    // a DRF router registers a ViewSet and generates the URLs at runtime, so
    // none of those endpoints appear in any urlconf docgen can read.
    id: 'drf',
    name: 'Django REST Framework',
    category: 'api-framework',
    dependencies: ['djangorestframework', 'django-rest-framework'],
    covers: ['endpoints'],
  },
  {
    id: 'gin',
    name: 'Gin',
    category: 'web-framework',
    dependencies: ['github.com/gin-gonic/gin'],
    covers: ['endpoints'],
  },
  {
    id: 'echo',
    name: 'Echo',
    category: 'web-framework',
    dependencies: ['github.com/labstack/echo/v4', 'github.com/labstack/echo'],
    covers: ['endpoints'],
  },
  {
    id: 'fiber',
    name: 'Fiber',
    category: 'web-framework',
    dependencies: ['github.com/gofiber/fiber/v2', 'github.com/gofiber/fiber/v3', 'github.com/gofiber/fiber'],
    covers: ['endpoints'],
  },
  {
    id: 'chi',
    name: 'chi',
    category: 'web-framework',
    dependencies: ['github.com/go-chi/chi/v5', 'github.com/go-chi/chi'],
    covers: ['endpoints'],
  },
  {
    id: 'gorilla-mux',
    name: 'gorilla/mux',
    category: 'web-framework',
    dependencies: ['github.com/gorilla/mux'],
    covers: ['endpoints'],
  },
  {
    id: 'httprouter',
    name: 'httprouter',
    category: 'web-framework',
    dependencies: ['github.com/julienschmidt/httprouter'],
    covers: ['endpoints'],
  },
  {
    id: 'rails',
    name: 'Ruby on Rails',
    category: 'web-framework',
    files: ['config/routes.rb'],
    covers: ['endpoints', 'schema', 'jobs'],
  },
  {
    id: 'laravel',
    name: 'Laravel',
    category: 'web-framework',
    dependencies: ['laravel/framework'],
    covers: ['endpoints', 'schema', 'jobs'],
  },
  {
    id: 'spring-boot',
    name: 'Spring Boot',
    category: 'web-framework',
    dependencies: ['spring-boot-starter-web', 'spring-boot-starter-webflux', 'spring-boot-starter-parent'],
    files: ['**/SpringBootApplication.java', '**/application.properties', '**/application.yml', '**/application.yaml'],
    covers: ['endpoints', 'schema', 'jobs'],
  },

  // ── background job runners ────────────────────────────────────────────────
  // A runner with no reader must be named: an empty Background jobs page is
  // otherwise indistinguishable from a repo that runs nothing in the background.
  {
    id: 'celery',
    name: 'Celery',
    category: 'job-runner',
    dependencies: ['celery'],
    covers: ['jobs'],
  },
  {
    id: 'apscheduler',
    name: 'APScheduler',
    category: 'job-runner',
    dependencies: ['apscheduler', 'APScheduler'],
    covers: ['jobs'],
  },
  {
    id: 'rq',
    name: 'RQ',
    category: 'job-runner',
    dependencies: ['rq'],
    covers: ['jobs'],
  },
  {
    id: 'dramatiq',
    name: 'Dramatiq',
    category: 'job-runner',
    dependencies: ['dramatiq'],
    covers: [],
    unsupportedNote: 'Actors and their brokers are not extracted.',
  },

  // ── ORMs and schema sources ───────────────────────────────────────────────
  {
    id: 'mongoose',
    name: 'Mongoose',
    category: 'orm',
    dependencies: ['mongoose'],
    covers: ['schema'],
  },
  {
    id: 'prisma',
    name: 'Prisma',
    category: 'orm',
    dependencies: ['prisma', '@prisma/client'],
    covers: ['schema'],
  },
  {
    id: 'typeorm',
    name: 'TypeORM',
    category: 'orm',
    dependencies: ['typeorm'],
    covers: ['schema'],
  },
  {
    id: 'sequelize',
    name: 'Sequelize',
    category: 'orm',
    dependencies: ['sequelize', 'sequelize-typescript'],
    covers: ['schema'],
  },
  {
    id: 'sqlalchemy',
    name: 'SQLAlchemy',
    category: 'orm',
    dependencies: ['sqlalchemy', 'flask-sqlalchemy'],
    covers: ['schema'],
  },
  {
    id: 'sqlmodel',
    name: 'SQLModel',
    category: 'orm',
    dependencies: ['sqlmodel'],
    covers: ['schema'],
  },
  {
    id: 'mikro-orm',
    name: 'MikroORM',
    category: 'orm',
    dependencies: ['@mikro-orm/core'],
    covers: ['schema'],
  },
  {
    id: 'drizzle',
    name: 'Drizzle ORM',
    category: 'orm',
    dependencies: ['drizzle-orm'],
    covers: ['schema'],
  },
  {
    id: 'knex',
    name: 'Knex',
    category: 'orm',
    dependencies: ['knex'],
    covers: ['schema'],
  },
  {
    id: 'gorm',
    name: 'GORM',
    category: 'orm',
    dependencies: ['gorm.io/gorm'],
    covers: ['schema'],
  },
  {
    id: 'sql-migrations',
    name: 'SQL migrations',
    category: 'datastore',
    files: ['**/migrations/**/*.sql', '**/migration/**/*.sql', 'supabase/migrations/*.sql'],
    covers: ['schema'],
  },

  // ── recognised, not yet documented ────────────────────────────────────────
  // Each of these declares routes or tables docgen has no reader for. They are
  // listed so a repo built on one is told its output is incomplete, instead of
  // being handed empty pages that read as "this repo has nothing here".
  {
    id: 'tanstack-router',
    name: 'TanStack Router',
    category: 'web-framework',
    dependencies: ['@tanstack/react-router', '@tanstack/router'],
    covers: [],
    unsupportedNote: 'Screens are not extracted.',
  },
  {
    id: 'vue-router',
    name: 'Vue Router / Nuxt',
    category: 'web-framework',
    dependencies: ['vue-router', 'nuxt'],
    covers: [],
    unsupportedNote: 'Screens are not extracted.',
  },
  {
    id: 'angular',
    name: 'Angular',
    category: 'web-framework',
    dependencies: ['@angular/router'],
    covers: [],
    unsupportedNote: 'Screens are not extracted.',
  },
  {
    id: 'sveltekit',
    name: 'SvelteKit',
    category: 'web-framework',
    dependencies: ['@sveltejs/kit'],
    covers: [],
    unsupportedNote: 'Screens and server routes are not extracted.',
  },
  {
    id: 'remix',
    name: 'Remix',
    category: 'web-framework',
    dependencies: ['@remix-run/react', '@remix-run/node'],
    covers: [],
    unsupportedNote: 'Screens, loaders, and actions are not extracted.',
  },
  {
    id: 'koa',
    name: 'Koa',
    category: 'web-framework',
    dependencies: ['koa', '@koa/router', 'koa-router'],
    covers: ['endpoints'],
  },
  {
    id: 'hono',
    name: 'Hono',
    category: 'web-framework',
    dependencies: ['hono'],
    covers: ['endpoints'],
  },
  {
    id: 'hapi',
    name: 'hapi',
    category: 'web-framework',
    dependencies: ['@hapi/hapi'],
    covers: [],
    unsupportedNote: 'API endpoints are not extracted.',
  },
  {
    id: 'trpc',
    name: 'tRPC',
    category: 'api-framework',
    dependencies: ['@trpc/server'],
    covers: ['endpoints'],
  },
  {
    id: 'graphql',
    name: 'GraphQL',
    category: 'api-framework',
    dependencies: ['graphql', '@apollo/server', 'apollo-server', '@nestjs/graphql', 'type-graphql', 'graphene', 'strawberry-graphql', 'strawberry-graphql-django', 'github.com/99designs/gqlgen'],
    covers: ['endpoints'],
  },
  {
    id: 'grpc',
    name: 'gRPC',
    category: 'api-framework',
    dependencies: [
      '@grpc/grpc-js', 'grpc', 'grpcio', 'grpcio-tools', 'google.golang.org/grpc', 'io.grpc:grpc-stub', 'grpc-stub',
      'io.grpc:grpc-kotlin-stub', 'net.devh:grpc-server-spring-boot-starter', 'Grpc.AspNetCore',
    ],
    files: ['**/*.proto'],
    covers: ['endpoints'],
  },
  {
    id: 'socket.io',
    name: 'socket.io',
    category: 'api-framework',
    dependencies: ['socket.io', '@nestjs/platform-socket.io', 'python-socketio', 'flask-socketio'],
    covers: ['endpoints'],
  },
  {
    id: 'websocket',
    name: 'WebSocket servers (ws, NestJS gateways, @fastify/websocket, uWebSockets.js)',
    category: 'api-framework',
    dependencies: ['ws', '@nestjs/websockets', '@nestjs/platform-ws', '@fastify/websocket', 'uWebSockets.js'],
    covers: ['endpoints'],
  },
  {
    id: 'django-channels',
    name: 'Django Channels',
    category: 'api-framework',
    dependencies: ['channels'],
    covers: ['endpoints'],
  },
  {
    id: 'python-web-other',
    name: 'Starlette / Litestar / Sanic / aiohttp / Tornado',
    category: 'web-framework',
    dependencies: ['starlette', 'litestar', 'sanic', 'aiohttp', 'tornado'],
    covers: [],
    unsupportedNote: 'Python routes and endpoints are not extracted.',
  },
  {
    id: 'kysely',
    name: 'Kysely',
    category: 'orm',
    dependencies: ['kysely'],
    covers: [],
    unsupportedNote: 'Migrations and table types are not extracted; the tables they define will be missing.',
  },
  {
    id: 'python-orm-other',
    name: 'Peewee / Tortoise ORM',
    category: 'orm',
    dependencies: ['peewee', 'tortoise-orm', 'pony'],
    covers: [],
    unsupportedNote: 'Models are not extracted; the database schema will be missing.',
  },
  {
    id: 'rust-web',
    name: 'Actix / Axum / Rocket / Warp',
    category: 'web-framework',
    dependencies: ['actix-web', 'axum', 'rocket', 'warp'],
    covers: [],
    unsupportedNote: 'Routes are not extracted.',
  },
  {
    id: 'rust-orm',
    name: 'Diesel / SeaORM / SQLx',
    category: 'orm',
    dependencies: ['diesel', 'sea-orm', 'sqlx'],
    covers: [],
    unsupportedNote: 'Table definitions are not extracted.',
  },
  {
    id: 'sinatra',
    name: 'Sinatra',
    category: 'web-framework',
    dependencies: ['sinatra'],
    covers: ['endpoints'],
  },
  {
    id: 'grape',
    name: 'Grape',
    category: 'web-framework',
    dependencies: ['grape'],
    covers: ['endpoints'],
  },
  {
    id: 'hanami',
    name: 'Hanami',
    category: 'web-framework',
    dependencies: ['hanami', 'hanami-router'],
    covers: [],
    unsupportedNote: 'Routes are not extracted.',
  },
  {
    id: 'symfony',
    name: 'Symfony',
    category: 'web-framework',
    dependencies: ['symfony/framework-bundle'],
    covers: ['endpoints', 'schema', 'jobs'],
    unsupportedNote: 'Console commands are not extracted; Doctrine XML and YAML mapping files are reported, not read.',
  },
  {
    id: 'quarkus',
    name: 'Quarkus / Micronaut',
    category: 'web-framework',
    dependencies: [
      'quarkus-resteasy', 'quarkus-rest', 'quarkus-resteasy-reactive', 'quarkus-rest-jackson', 'quarkus-resteasy-jackson',
      'quarkus-resteasy-reactive-jackson', 'micronaut-http-server-netty', 'micronaut-http-server',
    ],
    covers: ['endpoints'],
  },
  {
    id: 'jax-rs',
    name: 'JAX-RS (Jersey, RESTEasy)',
    category: 'web-framework',
    dependencies: ['jersey-server', 'jersey-container-servlet', 'resteasy-core', 'resteasy-jaxrs', 'jakarta.ws.rs-api', 'javax.ws.rs-api'],
    covers: ['endpoints'],
  },
  {
    id: 'ktor',
    name: 'Ktor',
    category: 'web-framework',
    dependencies: ['io.ktor:ktor-server-core', 'ktor-server-core', 'io.ktor:ktor-server-core-jvm', 'ktor-server-core-jvm', 'ktor-server-netty', 'ktor-server-netty-jvm'],
    covers: ['endpoints'],
  },

  // ── datastores ────────────────────────────────────────────────────────────
  {
    id: 'postgres',
    name: 'PostgreSQL',
    category: 'datastore',
    dependencies: ['pg', 'postgres', 'psycopg2', 'psycopg2-binary', 'psycopg'],
    covers: [],
  },
  {
    id: 'mongodb',
    name: 'MongoDB',
    category: 'datastore',
    dependencies: ['mongodb', 'pymongo'],
    covers: [],
  },
  {
    id: 'redis',
    name: 'Redis',
    category: 'datastore',
    dependencies: ['redis', 'ioredis', '@upstash/redis'],
    covers: [],
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'datastore',
    dependencies: ['@supabase/supabase-js', 'supabase'],
    covers: [],
  },

  // ── languages and runtimes ────────────────────────────────────────────────
  { id: 'typescript', name: 'TypeScript', category: 'language', files: ['tsconfig.json'], covers: [] },
  { id: 'python', name: 'Python', category: 'language', files: ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'], covers: [] },
  {
    id: 'dotnet',
    name: '.NET',
    category: 'web-framework',
    files: ['**/*.csproj'],
    covers: ['endpoints', 'schema', 'jobs'],
  },
  { id: 'go', name: 'Go', category: 'language', files: ['go.mod'], covers: [] },
  { id: 'ruby', name: 'Ruby', category: 'language', files: ['Gemfile'], covers: [] },
  { id: 'php', name: 'PHP', category: 'language', files: ['composer.json'], covers: [] },
  { id: 'java', name: 'Java', category: 'language', files: ['pom.xml', 'build.gradle', 'build.gradle.kts'], covers: [] },
  { id: 'rust', name: 'Rust', category: 'language', files: ['Cargo.toml'], covers: [] },
  { id: 'dart', name: 'Dart / Flutter', category: 'language', files: ['pubspec.yaml'], covers: [] },
]);

export type Ecosystem = 'npm' | 'python' | 'go' | 'ruby' | 'php' | 'jvm' | 'rust';

/**
 * The package ecosystem a dependency-based signature belongs to.
 *
 * Package names are only unique within a registry. Signatures listed here are
 * matched only against manifests of their own ecosystem; ones left out (the
 * datastores, GraphQL) name packages that mean the same thing everywhere.
 */
export const SIGNATURE_ECOSYSTEM: Readonly<Record<string, Ecosystem>> = Object.freeze({
  next: 'npm',
  'react-router': 'npm',
  express: 'npm',
  nestjs: 'npm',
  fastify: 'npm',
  medusa: 'npm',
  mongoose: 'npm',
  prisma: 'npm',
  typeorm: 'npm',
  sequelize: 'npm',
  'mikro-orm': 'npm',
  drizzle: 'npm',
  knex: 'npm',
  kysely: 'npm',
  'tanstack-router': 'npm',
  'vue-router': 'npm',
  angular: 'npm',
  sveltekit: 'npm',
  remix: 'npm',
  koa: 'npm',
  hono: 'npm',
  hapi: 'npm',
  trpc: 'npm',
  websocket: 'npm',
  'django-channels': 'python',
  fastapi: 'python',
  flask: 'python',
  django: 'python',
  drf: 'python',
  celery: 'python',
  apscheduler: 'python',
  rq: 'python',
  dramatiq: 'python',
  sqlalchemy: 'python',
  sqlmodel: 'python',
  'python-web-other': 'python',
  'python-orm-other': 'python',
  gin: 'go',
  echo: 'go',
  fiber: 'go',
  chi: 'go',
  'gorilla-mux': 'go',
  httprouter: 'go',
  gorm: 'go',
  sinatra: 'ruby',
  grape: 'ruby',
  hanami: 'ruby',
  laravel: 'php',
  symfony: 'php',
  'spring-boot': 'jvm',
  quarkus: 'jvm',
  'jax-rs': 'jvm',
  ktor: 'jvm',
  'rust-web': 'rust',
  'rust-orm': 'rust',
});
