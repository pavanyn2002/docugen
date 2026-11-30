import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runDiffCommand } from '../src/commands/diff.js';
import { runExtractCommand } from '../src/commands/extract.js';
import { extractGraphqlOperations } from '../src/extract/endpoints/graphql.js';
import { extractTrpcEndpoints } from '../src/extract/endpoints/trpc.js';
import { createLogger } from '../src/util/logger.js';

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-rpc-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents, 'utf8');
  }
  return root;
}

const rows = (entries: readonly { method: string; path: string; middleware: readonly string[] }[]): Record<string, readonly string[]> =>
  Object.fromEntries(entries.map((entry) => [`${entry.method} ${entry.path}`, entry.middleware]));

describe('tRPC procedures', () => {
  // Modelled on cal.com: routers nested across files, a router file that only
  // composes others, procedures declared in their own file, guards from the
  // procedure builder, and a router nothing mounts.
  const TRPC = {
    'package.json': '{"dependencies":{"@trpc/server":"^10"}}',
    'server/trpc.ts':
      "import { initTRPC } from '@trpc/server';\nconst t = initTRPC.create();\n" +
      'export const router = t.router;\nexport const publicProcedure = t.procedure;\nexport const mergeRouters = t.mergeRouters;\n' +
      'export const authedProcedure = t.procedure.use(isAuthed);\n',
    'server/routers/_app.ts':
      "import { router } from '../trpc';\nimport { viewerRouter } from './viewer';\nexport const appRouter = router({ viewer: viewerRouter });\n" +
      'export type AppRouter = typeof appRouter;\n',
    'server/routers/viewer.ts':
      "import { router, mergeRouters } from '../trpc';\nimport { bookingsRouter } from './bookings';\nimport { get } from './get';\nimport { publicRouter } from './public';\n" +
      'export const viewerRouter = mergeRouters(router({ bookings: bookingsRouter, get }), publicRouter);\n',
    'server/routers/bookings.ts':
      "import { router, authedProcedure, publicProcedure } from '../trpc';\nimport { ZCreateBooking } from './schemas';\n" +
      'export const bookingsRouter = router({\n' +
      '  list: authedProcedure.query(() => []),\n' +
      '  create: authedProcedure.use(rateLimit).input(ZCreateBooking).mutation(() => null),\n' +
      "  remove: createPermissionProcedure('booking.delete').mutation(() => null),\n" +
      '  onChange: publicProcedure.subscription(() => null),\n' +
      '  nested: router({ ping: publicProcedure.query(() => 1) }),\n});\n',
    'server/routers/get.ts': "import { authedProcedure } from '../trpc';\nexport const get = authedProcedure.query(() => ({}));\n",
    'server/routers/public.ts': "import { router, publicProcedure } from '../trpc';\nexport const publicRouter = router({ health: publicProcedure.query(() => 'ok') });\n",
    'server/routers/dead.ts': "import { router, publicProcedure } from '../trpc';\nexport const deadRouter = router({ orphan: publicProcedure.query(() => 1) });\n",
    // Vue Router's createRouter takes an object too; it is not tRPC.
    'web/router.ts': "import { createRouter } from 'vue-router';\nexport const r = createRouter({ history, routes });\n",
  };

  it('reads the router tree with paths, kinds, guards and inputs', async () => {
    const result = await extractTrpcEndpoints({ root: await repo(TRPC), exclude: [] });
    expect(rows(result.entries)).toEqual({
      'QUERY viewer.bookings.list': ['authedProcedure'],
      'MUTATION viewer.bookings.create': ['authedProcedure', 'rateLimit'],
      'MUTATION viewer.bookings.remove': ['createPermissionProcedure()'],
      'SUBSCRIPTION viewer.bookings.onChange': [],
      'QUERY viewer.bookings.nested.ping': [],
      'QUERY viewer.get': ['authedProcedure'],
      'QUERY viewer.health': [],
      'QUERY orphan': [],
    });
    expect(result.entries.find((entry) => entry.path === 'viewer.bookings.create')?.requestShape?.name).toBe('ZCreateBooking');
    // A router nothing mounts or serves is reported, and its paths are not claimed as reachable.
    expect(result.gaps.map((gap) => `${gap.kind} ${gap.source?.file}`)).toEqual(['trpc-router-not-mounted server/routers/dead.ts']);
    expect(result.entries.find((entry) => entry.path === 'orphan')?.finalPathResolved).toBe(false);
    expect(result.entries.find((entry) => entry.path === 'viewer.get')?.finalPathResolved).toBeUndefined();
  });
});

describe('GraphQL operations', () => {
  it('reads SDL: roots renamed by schema {}, extend type, arguments, and directive guards', async () => {
    const result = await extractGraphqlOperations({
      root: await repo({
        'schema/schema.graphqls':
          'schema { query: RootQuery mutation: RootMutation }\n' +
          '"""\nThe root query. Braces in a description { } and # are not syntax.\n"""\n' +
          'type RootQuery @auth {\n  "one user" user(id: ID!): User\n  # users(first: Int): [User!]!\n  users(first: Int = 10, after: String): [User!]! @deprecated(reason: "use search")\n}\n' +
          'type RootMutation {\n  deleteUser(id: ID!): Boolean @hasRole(role: ADMIN)\n  login(input: LoginInput!): Token\n}\n' +
          'extend type RootQuery { search(term: String!): [Result] }\n' +
          'type User { id: ID! name: String }\n',
      }),
      exclude: [],
    });
    expect(rows(result.entries)).toEqual({
      'QUERY user': ['@auth'],
      'QUERY users': ['@auth'],
      'QUERY search': [],
      'MUTATION deleteUser': ['@hasRole(role: ADMIN)'],
      'MUTATION login': [],
    });
    expect(result.entries.find((entry) => entry.path === 'users')?.params).toEqual(['first', 'after']);
  });

  it('reads NestJS code-first resolvers, and drops the printed copy of the same schema', async () => {
    const result = await extractGraphqlOperations({
      root: await repo({
        'src/users.resolver.ts':
          "import { Resolver, Query, Mutation, Args } from '@nestjs/graphql';\nimport { UseGuards } from '@nestjs/common';\n" +
          '@Resolver(() => User)\n@UseGuards(GqlAuthGuard)\nexport class UsersResolver {\n' +
          "  @Query(() => [User], { name: 'users' })\n  findAll(@Args('first') first: number) { return []; }\n" +
          "  @Mutation(() => User)\n  @UseGuards(AdminGuard)\n  removeUser(@Args('id') id: string) { return null; }\n" +
          '  helper() {}\n}\n',
        'src/rest.controller.ts':
          "import { Controller, Get, Query } from '@nestjs/common';\n@Controller('x')\nexport class X { @Get() list(@Query() q: unknown) {} }\n",
        'src/schema.gql': '# THIS FILE WAS AUTOMATICALLY GENERATED\ntype Query { users(first: Float!): [User!]! }\ntype Mutation { removeUser(id: String!): User! }\n',
      }),
      exclude: [],
    });
    expect(rows(result.entries)).toEqual({
      'QUERY users': ['GqlAuthGuard'],
      'MUTATION removeUser': ['GqlAuthGuard', 'AdminGuard'],
    });
    expect(result.entries.every((entry) => entry.source.file === 'src/users.resolver.ts')).toBe(true);
  });

  it('reads SDL embedded in gql template literals', async () => {
    const result = await extractGraphqlOperations({
      root: await repo({
        'src/schema.ts': "import gql from 'graphql-tag';\nexport const typeDefs = gql`\n  type Query {\n    books: [Book]\n  }\n  type Mutation { addBook(title: String): Book }\n`;\n",
      }),
      exclude: [],
    });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path} ${entry.source.line}`)).toEqual(['QUERY books 4', 'MUTATION addBook 6']);
  });

  it('reads Strawberry and Graphene schemas, following root bases, and reports a base it cannot follow', async () => {
    const result = await extractGraphqlOperations({
      root: await repo({
        'app/schema.py':
          'import strawberry\nfrom app.users import UsersQuery\n' +
          '@strawberry.type\nclass Query(UsersQuery, *plugin_queries):\n    pass\n\n' +
          '@strawberry.type\nclass Mutation:\n    @strawberry.mutation(permission_classes=[IsAuthenticated])\n    def create_user(self, info, user_name: str) -> User:\n        ...\n\n' +
          'schema = strawberry.Schema(query=Query, mutation=Mutation)\n',
        'app/users.py':
          'import strawberry, strawberry_django\n@strawberry.type\nclass UsersQuery:\n' +
          '    user: UserType = strawberry_django.field()\n    user_list: list[UserType] = strawberry_django.field(permission_classes=[IsStaff])\n' +
          '    _cache: dict = {}\n',
        'legacy/schema.py':
          'import graphene\nfrom graphql_jwt.decorators import login_required\n' +
          'class Query(graphene.ObjectType):\n    all_orders = graphene.List(OrderType, status=graphene.String())\n\n' +
          '    @login_required\n    def resolve_all_orders(self, info, status=None):\n        return []\n\n' +
          'schema = graphene.Schema(query=Query)\n',
      }),
      exclude: [],
    });
    expect(rows(result.entries)).toEqual({
      'QUERY user': [],
      'QUERY userList': ['IsStaff'],
      'MUTATION createUser': ['IsAuthenticated'],
      'QUERY allOrders': ['login_required'],
    });
    expect(result.entries.find((entry) => entry.path === 'createUser')?.params).toEqual(['userName']);
    expect(result.gaps.map((gap) => gap.kind)).toEqual(['graphql-root-base-unresolved']);
  });
});

describe('operations in the pipeline', () => {
  it('are documented, kept out of the OpenAPI comparison, and diffed: a mutation losing its guard is a security change', async () => {
    const schema = (guard: string): string => `type Query { me: User }\ntype Mutation { deleteAccount(id: ID!): Boolean ${guard} }\n`;
    const root = await repo({
      'package.json': '{"dependencies":{"@apollo/server":"^4"}}',
      'schema.graphql': schema('@auth(requires: ADMIN)'),
      'openapi.yaml': 'openapi: 3.0.0\ninfo: { title: x, version: "1" }\npaths: {}\n',
    });
    const quiet = createLogger({ level: 'error' });
    await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
    const page = await fs.readFile(path.join(root, 'docs/generated/api.md'), 'utf8');
    expect(page).toContain('| `MUTATION` | `deleteAccount` | `@auth(requires: ADMIN)` |');
    expect(page).not.toContain('Code endpoints absent from the applicable spec | 2');

    for (const args of [['init', '-q'], ['config', 'user.email', 'dev@example.com'], ['config', 'user.name', 'Dev'], ['add', '.'], ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']]) {
      execFileSync('git', args, { cwd: root, stdio: 'ignore' });
    }
    await fs.writeFile(path.join(root, 'schema.graphql'), schema(''));
    const chunks: string[] = [];
    const logger = createLogger({ level: 'error', stdout: { write: (chunk: string) => { chunks.push(chunk); return true; } } as unknown as NodeJS.WritableStream });
    await runDiffCommand({ cwd: root, json: true, logger });
    const changes = JSON.parse(chunks.join('')).changes as { impact: string; subject: string }[];
    expect(changes.map((change) => `${change.impact} ${change.subject}`)).toEqual(['security MUTATION deleteAccount']);
  });
});
