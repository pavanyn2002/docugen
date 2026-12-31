import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCheckCommand } from '../src/commands/check.js';
import { runExtractCommand } from '../src/commands/extract.js';
import { runSyncCommand } from '../src/commands/sync.js';
import { scopePageFingerprint } from '../src/render/markdown.js';
import { createLogger } from '../src/util/logger.js';

const created: string[] = [];
const quiet = createLogger({ level: 'error' });

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const ROUTES = "import { Router } from 'express';\nimport { auth } from './auth';\nconst router = Router();\nrouter.delete('/orders/:id', auth, remove);\nexport default router;\n";

async function repo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-page-fp-'));
  created.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'shop', dependencies: { express: '^4.19.0', '@prisma/client': '^5.0.0', 'node-cron': '^3.0.0' } }),
    'src/routes.ts': ROUTES,
    'src/auth.ts': 'export function auth(req, res, next) { next(); }\n',
    'src/jobs.ts': "import cron from 'node-cron';\ncron.schedule('0 * * * *', () => {});\n",
    'src/config.ts': "export const port = process.env.PORT ?? '3000';\n",
    'prisma/schema.prisma': 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\nmodel User {\n  id Int @id\n}\n',
  };
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents);
  }
  return root;
}

async function pages(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await walk(relative);
      else out.set(relative, await fs.readFile(path.join(root, relative), 'utf8'));
    }
  }
  await walk('docs/generated');
  return out;
}

describe('per-page evidence fingerprints', () => {
  it('rewrites only the pages whose content changed', async () => {
    const root = await repo();
    await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
    const before = await pages(root);

    // Drop the guard from one endpoint: api.md, the snapshot and the
    // behavioural evidence change; the
    // schema, jobs and configuration pages state exactly what they did.
    await fs.writeFile(path.join(root, 'src/routes.ts'), ROUTES.replace(', auth, remove', ', remove'));
    await runSyncCommand({ cwd: root, json: false, logger: quiet });
    const after = await pages(root);

    const changed = [...after.keys()].filter((file) => after.get(file) !== before.get(file)).sort();
    expect(changed).toEqual(['docs/generated/api.md', 'docs/generated/evidence.json', 'docs/generated/snapshot.json']);
    await expect(runCheckCommand({ cwd: root, json: false, logger: quiet })).resolves.toBeUndefined();
  });

  it('gives each page its own fingerprint, and extract, sync and check agree on it', async () => {
    const root = await repo();
    await runExtractCommand({ cwd: root, dryRun: false, json: false, logger: quiet });
    const written = await pages(root);
    const fingerprints = [...written.entries()]
      .filter(([file]) => file.endsWith('.md'))
      .map(([, text]) => /evidence_fingerprint: (sha256:[0-9a-f]{64})/.exec(text)?.[1]);
    expect(fingerprints.every((value) => value !== undefined)).toBe(true);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);

    // sync on freshly extracted output writes nothing; check passes.
    const out: string[] = [];
    const capture = createLogger({ level: 'error', stdout: { write: (chunk: string) => { out.push(chunk); return true; } } as unknown as NodeJS.WritableStream });
    await runSyncCommand({ cwd: root, json: true, logger: capture });
    expect(JSON.parse(out.join('')).written).toEqual([]);
    await expect(runCheckCommand({ cwd: root, json: false, logger: quiet })).resolves.toBeUndefined();
  });

  it('is a hash of the page without its own line, so applying it twice changes nothing', () => {
    const page = `---\ngenerated: true\nevidence_fingerprint: sha256:${'a'.repeat(64)}\n---\n\n# Body\n`;
    const once = scopePageFingerprint(page);
    expect(once).not.toBe(page);
    expect(scopePageFingerprint(once)).toBe(once);
    expect(scopePageFingerprint(page.replace('# Body', '# Other'))).not.toBe(once);
    // No front matter, or no fingerprint line: untouched.
    expect(scopePageFingerprint('# Plain\n')).toBe('# Plain\n');
    expect(scopePageFingerprint('---\ngenerated: true\nevidence_fingerprint: unknown\n---\n')).toBe('---\ngenerated: true\nevidence_fingerprint: unknown\n---\n');
  });
});
