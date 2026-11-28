# LinkedIn post and accuracy check

## Publication status

Checked on 2026-11-28 against the 1.3.0 working tree. The repository is MIT
licensed. The published npm 1.1.1 archive still contains the old TatvaOps
internal-use license and the old coverage, so publish 1.3.0 before using the npm
installation call to action in the draft below.

At 1.3.0 the suite is 2,837 tests across 124 files, all passing, with line
coverage above 95%. Each new reader was also run against at least one public
repository and compared with a search of its source; the numbers are in
[Supported stacks](supported-stacks.md). Tests and sample repositories establish
exercised behavior; they do not guarantee accuracy on every repository, and no
large production codebase has been measured.

## Claims checked

| Claim | Evidence and qualification |
| --- | --- |
| Usable across companies and teams | No TatvaOps-specific runtime configuration or service is required. Repository licensing is MIT. The older npm artifact has not changed. |
| Frontend routing | Providers for Next.js App Router, Pages Router, and React Router; coverage is based on recognizable code patterns. |
| API extraction | Providers for Express, Fastify, Koa, Hono, NestJS, Next.js, Vercel functions, FastAPI, Flask, Django and Django REST Framework, Spring MVC, Go (Gin, Echo, Fiber, chi), Rails, Laravel, and ASP.NET Core. JavaScript and TypeScript are read from the syntax tree; the other languages by pattern matching, marked heuristic. |
| Database schema extraction | Prisma, Drizzle, Knex migrations, MikroORM, Mongoose, TypeORM, Sequelize, SQL DDL, Django models, SQLAlchemy, SQLModel, JPA, GORM, Rails `schema.rb`, Laravel migrations, and EF Core. Python, Java, Go, PHP and C# extraction is heuristic and marked low-certainty. Live database introspection is not performed. |
| Background jobs | Recognizable Bull/BullMQ, Agenda, node-cron, node-schedule, amqplib, Celery, RQ, APScheduler, Spring scheduling and listeners, Rails and Laravel jobs, .NET hosted services and Hangfire, plus Vercel and GitHub Actions schedules. This does not imply support for every queue or scheduler. |
| Code relationships | TypeScript/JavaScript compiler AST and Python Tree-sitter symbol adapters. These report statically resolved relationships, not complete runtime execution. |
| AI interpretation | Optional `bootstrap` (behaviour per surface) and `document` (a written guide: overview, architecture, descriptions, setup) through configured coding CLIs or the API backend. Each sentence must cite lines it was shown, agree with extracted facts, and pass a second model check; it still stays marked inferred, and semantic correctness still requires review. Run live on three repositories, the largest about 200 files. |
| Requirements and tests | Human answers can be classified; traceability scans requirement references in tests. It does not execute tests or prove assertion quality. |
| Documentation checks | Offline regeneration and drift comparison from current evidence and saved cards. Passing does not prove that saved AI behavior has been reassessed after code changes. |
| Screenshot walkthroughs | Authored image imports and optional Playwright capture. Review confirms a guide snapshot, not backend correctness. |

Avoid promises such as “works with every tech stack,” “100% accurate,” “cannot
hallucinate,” “verifies all requirements,” or “AI is free.”

## Draft — use after 1.3.0 is published to npm

Outdated documentation creates real engineering work: slower onboarding,
repeated explanations, and QA testing against old assumptions.

I built Docugen to help developers generate documentation from their
repositories and see where each statement came from.

It documents routes, API endpoints, schema declarations, background jobs,
environment-variable usage, and module dependencies, with links back to source
evidence.

It keeps three kinds of information distinguishable:

- Verified: extracted facts or recorded human answers.
- Inferred: AI interpretations with source citations, awaiting review.
- Unknown: unresolved observations and questions needing clarification.

Static analysis runs locally without model calls. An optional AI mode writes the
guide a team would otherwise write by hand — overview, architecture, what each
endpoint and table is for, setup — through Claude Code, Codex CLI, or Cursor
Agent. Every sentence it writes cites its source lines, is re-checked by a second
pass, and stays marked as inferred; what the code cannot answer becomes a
question for a developer. It prints an estimate before it spends anything.

Current coverage includes:

- Frontend routing: Next.js App Router, Pages Router, and React Router.
- APIs: Express, Fastify, Koa, Hono, NestJS, Next.js, FastAPI, Flask, Django and
  Django REST Framework, Spring Boot, Go (Gin, Echo, Fiber, chi), Rails, Laravel,
  and ASP.NET Core.
- Schema sources: Prisma, Drizzle, Knex, TypeORM, MikroORM, Sequelize, Mongoose,
  SQL migrations, Django models, SQLAlchemy, SQLModel, JPA, GORM, Rails schema,
  Laravel migrations, and EF Core.
- Jobs: common JavaScript queues and schedulers, Celery, RQ, APScheduler, Spring
  scheduling, Rails and Laravel jobs, and .NET hosted services.
- Code relationships: TypeScript, JavaScript, and Python.

It supports monorepos and multiple services. JavaScript and TypeScript are read
from the compiler's syntax tree; Python, Java, Go, Ruby, PHP and C# are read by
pattern matching and marked as heuristic. Coverage varies by framework and
coding pattern, and anything the tool cannot prove is reported as a gap rather
than guessed. I measured it on eighteen public sample repositories; it has not
yet been run on a large production codebase.

Use it to give new developers a repository map, inspect potential change impact,
record confirmed requirements, link requirements to tests, and generate QA
handoffs. Screenshot walkthroughs help document visible user flows, and a
deterministic CI check detects generated-documentation drift.

Start from your repository root:

```bash
npx @pavanyn/docugen extract
```

Open `docs/generated/README.md` to inspect the results. To connect it to your
coding-agent workflow:

```bash
npx @pavanyn/docugen init
```

Requires Node.js 20.11 or newer.

Repository and getting-started guide:
https://github.com/pavanyn2002/docugen

#DeveloperTools #Documentation #SoftwareEngineering #DevTools
