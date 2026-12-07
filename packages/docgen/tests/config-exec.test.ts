import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCli } from '../src/cli.js';
import {
  ALLOW_CONFIG_EXEC_ENV,
  configExecutionAllowed,
  configExecutionDisabled,
  loadConfig,
  NO_CONFIG_EXEC_ENV,
} from '../src/config/load.js';
import { DocgenError } from '../src/util/errors.js';

const created: string[] = [];
const saved = process.env[NO_CONFIG_EXEC_ENV];
const savedAllow = process.env[ALLOW_CONFIG_EXEC_ENV];

afterEach(async () => {
  if (saved === undefined) delete process.env[NO_CONFIG_EXEC_ENV];
  else process.env[NO_CONFIG_EXEC_ENV] = saved;
  if (savedAllow === undefined) delete process.env[ALLOW_CONFIG_EXEC_ENV];
  else process.env[ALLOW_CONFIG_EXEC_ENV] = savedAllow;
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/**
 * A repository whose config leaves a file behind if it is ever executed. Its
 * value is computed, so it cannot be read without executing it.
 */
async function repoWithCodeConfig(): Promise<{ root: string; marker: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-config-exec-'));
  created.push(root);
  const marker = path.join(root, 'executed.txt');
  await fs.writeFile(
    path.join(root, 'docgen.config.mjs'),
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\nexport default { outDir: ['docs', 'out'].join('/') };\n`,
  );
  return { root, marker };
}

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

describe('executing a repository config', () => {
  // Since 2.0: a config that is not a plain literal is refused by default,
  // and nothing in it runs. 1.x executed it unless --no-config-exec was given.
  it('refuses a JS config that is not a plain literal by default, and runs nothing', async () => {
    delete process.env[NO_CONFIG_EXEC_ENV];
    delete process.env[ALLOW_CONFIG_EXEC_ENV];
    const { root, marker } = await repoWithCodeConfig();
    const error = await loadConfig({ root }).catch((caught: unknown) => caught);
    expect((error as DocgenError).code).toBe('config-exec-refused');
    expect((error as DocgenError).remedy).toContain('--allow-config-exec');
    expect(await exists(marker)).toBe(false);
  });

  it('runs such a config only when the user opts in with DOCGEN_ALLOW_CONFIG_EXEC', async () => {
    delete process.env[NO_CONFIG_EXEC_ENV];
    process.env[ALLOW_CONFIG_EXEC_ENV] = '1';
    const { root, marker } = await repoWithCodeConfig();
    const config = await loadConfig({ root });
    expect(config.outDir).toBe('docs/out');
    expect(await exists(marker)).toBe(true);
  });

  it('lets --no-config-exec override the opt-in', async () => {
    process.env[ALLOW_CONFIG_EXEC_ENV] = '1';
    process.env[NO_CONFIG_EXEC_ENV] = '1';
    const { root, marker } = await repoWithCodeConfig();
    const error = await loadConfig({ root }).catch((caught: unknown) => caught);
    expect((error as DocgenError).code).toBe('config-exec-refused');
    expect(await exists(marker)).toBe(false);
    expect(configExecutionAllowed({ [ALLOW_CONFIG_EXEC_ENV]: '1', [NO_CONFIG_EXEC_ENV]: '1' })).toBe(false);
    expect(configExecutionAllowed({ [ALLOW_CONFIG_EXEC_ENV]: '1' })).toBe(true);
    expect(configExecutionAllowed({})).toBe(false);
  });

  it('reads the literal export of a config that also has side effects, without running them', async () => {
    delete process.env[ALLOW_CONFIG_EXEC_ENV];
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-config-side-'));
    created.push(root);
    const marker = path.join(root, 'executed.txt');
    await fs.writeFile(
      path.join(root, 'docgen.config.mjs'),
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\nexport default { outDir: 'docs/literal' };\n`,
    );
    expect((await loadConfig({ root })).outDir).toBe('docs/literal');
    expect(await exists(marker)).toBe(false);
  });

  it('reads a typed plain-literal config statically, with no flag, and runs nothing', async () => {
    delete process.env[ALLOW_CONFIG_EXEC_ENV];
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-config-static-'));
    created.push(root);
    await fs.writeFile(
      path.join(root, 'docgen.config.ts'),
      "import { defineConfig } from '@pavanyn/docugen/config';\n" +
        "const shared = ['legacy/**'];\n" +
        "export default defineConfig({ outDir: 'docs/static', exclude: [...shared, 'tmp/**'] }) satisfies object;\n",
    );
    const config = await loadConfig({ root });
    expect(config.outDir).toBe('docs/static');
    expect(config.exclude).toEqual(['legacy/**', 'tmp/**']);
  });

  it('--allow-config-exec on the command line opts in for every command', async () => {
    delete process.env[NO_CONFIG_EXEC_ENV];
    delete process.env[ALLOW_CONFIG_EXEC_ENV];
    const { root, marker } = await repoWithCodeConfig();
    const program = buildCli().exitOverride();
    await program.parseAsync(['node', 'docgen', '--cwd', root, '--quiet', '--allow-config-exec', 'report', '--json'])
      .catch((caught: unknown) => caught);
    expect(await exists(marker)).toBe(true);
  });

  it('refuses, without running anything, when DOCGEN_NO_CONFIG_EXEC is set', async () => {
    process.env[NO_CONFIG_EXEC_ENV] = '1';
    const { root, marker } = await repoWithCodeConfig();
    const error = await loadConfig({ root }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DocgenError);
    expect((error as DocgenError).code).toBe('config-exec-refused');
    expect(await exists(marker)).toBe(false);
    // An explicit --config path to a code module is refused too.
    const explicit = await loadConfig({ root, configFile: 'docgen.config.mjs' }).catch((caught: unknown) => caught);
    expect((explicit as DocgenError).code).toBe('config-exec-refused');
    expect(await exists(marker)).toBe(false);
  });

  it('still reads docgen.config.json, which is parsed and never executed', async () => {
    process.env[NO_CONFIG_EXEC_ENV] = '1';
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-config-json-'));
    created.push(root);
    await fs.writeFile(path.join(root, 'docgen.config.json'), JSON.stringify({ outDir: 'docs/json' }));
    expect((await loadConfig({ root })).outDir).toBe('docs/json');
  });

  it('reads the switch the way a shell user writes it', () => {
    expect(configExecutionDisabled({})).toBe(false);
    expect(configExecutionDisabled({ [NO_CONFIG_EXEC_ENV]: '' })).toBe(false);
    expect(configExecutionDisabled({ [NO_CONFIG_EXEC_ENV]: '0' })).toBe(false);
    expect(configExecutionDisabled({ [NO_CONFIG_EXEC_ENV]: 'false' })).toBe(false);
    expect(configExecutionDisabled({ [NO_CONFIG_EXEC_ENV]: '1' })).toBe(true);
    expect(configExecutionDisabled({ [NO_CONFIG_EXEC_ENV]: 'true' })).toBe(true);
  });

  it('--no-config-exec applies to every command', async () => {
    delete process.env[NO_CONFIG_EXEC_ENV];
    const { root, marker } = await repoWithCodeConfig();
    const program = buildCli().exitOverride();
    const run = program.parseAsync(['node', 'docgen', '--cwd', root, '--quiet', '--no-config-exec', 'report', '--json'])
      .catch((caught: unknown) => caught);
    const error = await run;
    expect((error as DocgenError).code).toBe('config-exec-refused');
    expect(await exists(marker)).toBe(false);
  });
});
