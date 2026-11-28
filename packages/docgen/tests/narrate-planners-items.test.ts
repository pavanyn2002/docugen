import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { runExtraction } from '../src/pipeline.js';
import { buildPlanContext } from '../src/narrate/plan.js';
import { planItemUnits } from '../src/narrate/planners/items.js';
import type { PlanContext, UnitSpec } from '../src/narrate/types.js';
import { createLogger } from '../src/util/logger.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(TEST_DIR, 'fixtures');

const silent = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

const created: string[] = [];

afterAll(async () => {
  await Promise.all(created.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function makeRepo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-itemplan-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, 'utf8');
  }
  return root;
}

async function contextFor(root: string, includeSymbols = false): Promise<PlanContext> {
  const config = await loadConfig({ root });
  return buildPlanContext(await runExtraction({ config, logger: silent, includeSymbols }));
}

async function planFor(root: string, includeSymbols = false): Promise<readonly UnitSpec[]> {
  return planItemUnits(await contextFor(root, includeSymbols));
}

const fixture = (name: string): string => path.join(FIXTURES, name);

/** The parts of a plan that must not depend on symbols or on the run. */
const identity = (specs: readonly UnitSpec[]): unknown =>
  specs.map((spec) => ({
    id: spec.id,
    slug: spec.slug,
    page: spec.page,
    order: spec.order,
    sections: spec.sections.map((section) => section.id),
  }));

describe('item unit planner: identity', () => {
  it.each(['express-service', 'prisma-app', 'jobs-service', 'config-app', 'nest-app'])(
    'plans the same units for %s on every run, with or without symbols',
    async (name) => {
      const first = await planFor(fixture(name));
      const second = await planFor(fixture(name));
      const withSymbols = await planFor(fixture(name), true);

      expect(first.length).toBeGreaterThan(0);
      expect(identity(second)).toEqual(identity(first));
      expect(identity(withSymbols)).toEqual(identity(first));
    },
  );

  it.each(['express-service', 'prisma-app', 'jobs-service', 'config-app'])(
    'gives %s unique guide- slugs, unique ids, and unique section ids per unit',
    async (name) => {
      const specs = await planFor(fixture(name), true);

      expect(new Set(specs.map((spec) => spec.id)).size).toBe(specs.length);
      expect(new Set(specs.map((spec) => spec.slug)).size).toBe(specs.length);
      for (const spec of specs) {
        expect(spec.slug).toMatch(/^guide-[a-z0-9][a-z0-9._-]*$/);
        expect(new Set(spec.sections.map((section) => section.id)).size).toBe(spec.sections.length);
        expect(spec.sections.length).toBeGreaterThan(0);
        expect(spec.evidence.length).toBeGreaterThan(0);
        expect(spec.task.length).toBeGreaterThan(20);
      }
    },
  );

  it.each(['express-service', 'prisma-app', 'jobs-service', 'config-app'])(
    'only requests evidence that exists in %s',
    async (name) => {
      const root = fixture(name);
      for (const spec of await planFor(root, true)) {
        for (const request of spec.evidence) {
          expect(request.file).not.toMatch(/(^|\/)\.env$/);
          await expect(fs.stat(path.join(root, request.file))).resolves.toBeDefined();
        }
      }
    },
  );
});

describe('item unit planner: API units', () => {
  it('plans one unit per endpoint group with a section per endpoint', async () => {
    const context = await contextFor(fixture('express-service'));
    const specs = (await planItemUnits(context)).filter((spec) => spec.page === 'api');
    const groups = context.surfaces.filter((surface) => surface.kind === 'endpoint-group');

    expect(specs.map((spec) => spec.id)).toEqual(groups.map((group) => `api:${group.id}`));
    for (const [index, spec] of specs.entries()) {
      expect(spec.sections).toHaveLength(groups[index]?.endpoints.length ?? -1);
      expect(spec.sections[0]?.heading).toMatch(/^`[A-Z]+ \//);
      expect(spec.sections[0]?.fact).toContain('](');
    }
  });

  it('states the guards declared on a route, and says so when there are none', async () => {
    const root = await makeRepo({
      'package.json': '{"dependencies":{"express":"4"}}',
      'src/app.js':
        "const express = require('express');\nconst app = express();\n" +
        "function requireAuth(req, res, next) { next(); }\n" +
        "app.get('/orders', requireAuth, (req, res) => res.json([]));\n" +
        "app.get('/health', (req, res) => res.send('ok'));\n" +
        'module.exports = app;\n',
    });
    const sections = (await planFor(root)).filter((spec) => spec.page === 'api').flatMap((spec) => spec.sections);

    const orders = sections.find((section) => section.heading === '`GET /orders`');
    const health = sections.find((section) => section.heading === '`GET /health`');
    expect(orders?.fact).toContain('`requireAuth`');
    expect(health?.fact).toContain('No guard is declared on the route itself');
  });

  it('splits a group of more than thirty endpoints into stable numbered units', async () => {
    const routes = Array.from({ length: 65 }, (_, index) => `app.get('/things/r${String(index).padStart(2, '0')}', h);`);
    const root = await makeRepo({
      'package.json': '{"dependencies":{"express":"4"}}',
      'src/app.js': `const express = require('express');\nconst app = express();\nconst h = (req, res) => res.end();\n${routes.join('\n')}\napp.get('/other/x', h);\nmodule.exports = app;\n`,
    });
    const context = await contextFor(root);
    const group = context.surfaces.find((surface) => surface.kind === 'endpoint-group' && surface.endpoints.length === 65);
    const specs = (await planItemUnits(context)).filter((spec) => spec.id.startsWith(`api:${group?.id}`));

    expect(group).toBeDefined();
    expect(specs.map((spec) => spec.id)).toEqual([`api:${group?.id}`, `api:${group?.id}#2`, `api:${group?.id}#3`]);
    expect(specs.map((spec) => spec.sections.length)).toEqual([30, 30, 5]);
    expect(new Set(specs.flatMap((spec) => spec.sections.map((section) => section.id))).size).toBe(65);
  });
});

describe('item unit planner: data model units', () => {
  it('plans a section per table with key and relation facts', async () => {
    const context = await contextFor(fixture('prisma-app'));
    const tables = context.bundle.schema?.entries ?? [];
    const specs = (await planItemUnits(context)).filter((spec) => spec.page === 'data-model');

    expect(specs.flatMap((spec) => spec.sections)).toHaveLength(tables.length);
    expect(specs.every((spec) => spec.id.startsWith('data-model:'))).toBe(true);
    const withRelation = tables.find((table) => table.relations.length > 0);
    const section = specs.flatMap((spec) => spec.sections).find((item) => item.heading.includes(`\`${withRelation?.name}\``));
    expect(section?.fact).toContain(withRelation?.relations[0]?.targetModel ?? 'missing');
    expect(section?.fact).toMatch(/\d+ fields?/);
  });

  it('batches the tables of one file six to a unit', async () => {
    const models = Array.from({ length: 14 }, (_, index) => `model T${String(index).padStart(2, '0')} {\n  id Int @id\n}\n`);
    const root = await makeRepo({
      'package.json': '{"dependencies":{"@prisma/client":"5"}}',
      'prisma/schema.prisma': `datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n\n${models.join('\n')}`,
    });
    const specs = (await planFor(root)).filter((spec) => spec.page === 'data-model');

    expect(specs.map((spec) => spec.id)).toEqual([
      'data-model:prisma/schema.prisma',
      'data-model:prisma/schema.prisma#2',
      'data-model:prisma/schema.prisma#3',
    ]);
    expect(specs.map((spec) => spec.sections.length)).toEqual([6, 6, 2]);
  });
});

describe('item unit planner: jobs and configuration', () => {
  it('plans a section per background job with its trigger', async () => {
    const context = await contextFor(fixture('jobs-service'));
    const jobs = context.bundle.jobs?.entries ?? [];
    const sections = (await planItemUnits(context)).filter((spec) => spec.page === 'jobs').flatMap((spec) => spec.sections);

    expect(jobs.length).toBeGreaterThan(0);
    expect(sections).toHaveLength(jobs.length);
    const scheduled = jobs.find((job) => job.schedule !== undefined);
    if (scheduled !== undefined) {
      expect(sections.some((section) => section.fact?.includes(scheduled.schedule as string))).toBe(true);
    }
  });

  it('plans configuration by the file that reads it, twelve variables to a unit, in name order', async () => {
    const names = Array.from({ length: 26 }, (_, index) => `SETTING_${String(index).padStart(2, '0')}`);
    const root = await makeRepo({
      'package.json': '{"name":"x"}',
      'src/config.js': names.map((name) => `export const ${name.toLowerCase()} = process.env.${name};`).join('\n'),
    });
    const specs = (await planFor(root)).filter((spec) => spec.page === 'configuration');

    expect(specs.map((spec) => spec.id)).toEqual(['configuration:src/config.js', 'configuration:src/config.js#2', 'configuration:src/config.js#3']);
    expect(specs.map((spec) => spec.sections.length)).toEqual([12, 12, 2]);
    expect(specs.flatMap((spec) => spec.sections.map((section) => section.heading))).toEqual(names.map((name) => `\`${name}\``));
  });

  it('never prints a secret-shaped default, in a fact or in the facts block', async () => {
    const root = await makeRepo({
      'package.json': '{"name":"x"}',
      'src/config.js':
        "export const key = process.env.STRIPE_SECRET_KEY || 'sk_live_51HabcDEFghiJKLmnoPQRstu';\n" +
        "export const token = process.env.SERVICE_URL || 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';\n" +
        "export const port = process.env.PORT || '3000';\n",
    });
    const specs = (await planFor(root)).filter((spec) => spec.page === 'configuration');
    const everything = JSON.stringify(specs);

    expect(everything).not.toContain('sk_live_51HabcDEFghiJKLmnoPQRstu');
    expect(everything).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(everything).toContain('STRIPE_SECRET_KEY');
    const port = specs.flatMap((spec) => spec.sections).find((section) => section.heading === '`PORT`');
    expect(port?.fact).toMatch(/Default in code: `'?3000'?`/);
  });
});

describe('configuration unit identity', () => {
  // Position-numbered batches changed identity whenever a setting was added
  // early in the alphabet, rewriting every later unit and detaching its answers.
  it('does not change for one file when a setting is added in another', async () => {
    const files = {
      'package.json': '{"name":"x"}',
      'src/db.js': 'export const url = process.env.DATABASE_URL;',
      'src/mail.js': 'export const host = process.env.SMTP_HOST;',
    };
    const before = (await planFor(await makeRepo(files))).filter((spec) => spec.page === 'configuration');
    const after = (
      await planFor(await makeRepo({ ...files, 'src/app.js': 'export const a = process.env.AAA_FIRST;' }))
    ).filter((spec) => spec.page === 'configuration');

    const idOf = (specs: typeof before, file: string) => specs.find((spec) => spec.id.endsWith(file))?.id;
    expect(idOf(after, 'src/db.js')).toBe(idOf(before, 'src/db.js'));
    expect(idOf(after, 'src/mail.js')).toBe(idOf(before, 'src/mail.js'));
    expect(after).toHaveLength(before.length + 1);
  });
});

describe('one endpoint declared more than once', () => {
  const app = [
    "import express from 'express';",
    'const app = express();',
    "app.get('/users', listUsers);",
    "app.get('/users/', requireAuth, listUsersAgain);",
    "app.post('/users', createUser);",
    'app.listen(3000);',
    '',
  ].join(String.fromCharCode(10));

  // Two sections with one heading, told apart by position, let a stored
  // description move from one declaration to the other.
  it('gets one section that names every declaration', async () => {
    const root = await makeRepo({ 'package.json': '{"dependencies":{"express":"^4"}}', 'src/app.ts': app });
    const api = (await planFor(root)).filter((spec) => spec.page === 'api');
    const sections = api.flatMap((spec) => spec.sections);
    const users = sections.filter((section) => section.heading === '`GET /users`');

    expect(users).toHaveLength(1);
    expect(users[0]?.fact).toContain('Declared 2 times');
    expect(users[0]?.fact).toContain('differ in their guards');
    expect(new Set(sections.map((section) => section.id)).size).toBe(sections.length);
    expect(sections.every((section) => !/-\d$/.test(section.id) || /-[0-9a-f]{8}$/.test(section.id))).toBe(true);
  });
});

describe('a default value on a fact line', () => {
  it('is withheld unless it is plainly harmless, whatever the setting is called', async () => {
    const root = await makeRepo({
      'package.json': '{"name":"x"}',
      'src/config.js': [
        "export const a = process.env.DB_PASS || 'Sup3rDbPassDefault!';",
        "export const b = process.env.PGPASSWORD || 'Sup3rPoolPw';",
        "export const c = process.env.MSSQL_CONN || 'Server=db;User Id=sa;Password=Sup3rConnDefault;';",
        "export const d = process.env.ADMIN_PIN || '84729105';",
        "export const e = process.env.WELCOME_TEXT || 'Sup3rWelcome9x';",
        "export const f = process.env.PORT || '3000';",
        "export const g = process.env.LOG_LEVEL || 'info';",
        '',
      ].join(String.fromCharCode(10)),
    });
    const specs = (await planFor(root)).filter((spec) => spec.page === 'configuration');
    const everything = JSON.stringify(specs);

    for (const secret of ['Sup3rDbPassDefault', 'Sup3rPoolPw', 'Sup3rConnDefault', '84729105', 'Sup3rWelcome9x']) {
      expect(everything, secret).not.toContain(secret);
    }
    expect(everything).toContain("Default in code: `'3000'`.");
    expect(everything).toContain("Default in code: `'info'`.");
    expect(everything).not.toMatch(/Default in code: [^.]*Sup/);
  });
});

describe('unit slugs', () => {
  it('differ when the parts differ, even if they join to the same text', async () => {
    const { unitSlug, sectionId } = await import('../src/narrate/planners/shared.js');
    expect(unitSlug('api', 'api-orders', '2')).not.toBe(unitSlug('api', 'api-orders-2', ''));
    expect(sectionId('table', 'a-b')).not.toBe(sectionId('table-a', 'b'));
    expect(unitSlug('overview')).toBe('guide-overview');
    expect(unitSlug('security')).toBe('guide-security');
  });
});
