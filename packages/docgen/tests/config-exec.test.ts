import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCli } from '../src/cli.js';
import { configExecutionDisabled, loadConfig, NO_CONFIG_EXEC_ENV } from '../src/config/load.js';
import { DocgenError } from '../src/util/errors.js';

const created: string[] = [];
const saved = process.env[NO_CONFIG_EXEC_ENV];

afterEach(async () => {
  if (saved === undefined) delete process.env[NO_CONFIG_EXEC_ENV];
  else process.env[NO_CONFIG_EXEC_ENV] = saved;
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** A repository whose config leaves a file behind if it is ever executed. */
async function repoWithCodeConfig(): Promise<{ root: string; marker: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-config-exec-'));
  created.push(root);
  const marker = path.join(root, 'executed.txt');
  await fs.writeFile(
    path.join(root, 'docgen.config.mjs'),
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\nexport default { outDir: 'docs/out' };\n`,
  );
  return { root, marker };
}

const exists = (file: string): Promise<boolean> => fs.access(file).then(() => true, () => false);

describe('executing a repository config', () => {
  it('runs a JS config by default (the documented behaviour this switch exists to turn off)', async () => {
    delete process.env[NO_CONFIG_EXEC_ENV];
    const { root, marker } = await repoWithCodeConfig();
    const config = await loadConfig({ root });
    expect(config.outDir).toBe('docs/out');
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
