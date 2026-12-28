import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { runExtraction } from '../src/pipeline.js';
import { createLogger } from '../src/util/logger.js';
import { validateEvidenceGraph } from '../src/graph/builder.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
async function run(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-large-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  return runExtraction({ config: await loadConfig({ root }), logger: createLogger({ level: 'silent' }) });
}
const PACKAGE = '{"name":"shop","dependencies":{"express":"4","@nestjs/core":"10","@nestjs/common":"10"}}';

it('does not read compiled scripts of several megabytes, and says so once', { timeout: 30_000 }, async () => {
  const route = "const express = require('express');\nconst app = express();\napp.get('/orders', list);\n";
  const result = await run({ 'package.json': PACKAGE, 'src/app.js': route, 'public/main (1).dart.js': `${route.replace('orders', 'compiled')}//${'x'.repeat(5_000_001)}\n` });
  expect(result.results.get('endpoints')?.entries.map((entry) => (entry as { path?: string }).path)).toEqual(['/orders']);
  const gaps = [...result.results.values()].flatMap((item) => item.gaps).filter((gap) => gap.kind === 'source-file-too-large');
  expect(gaps).toEqual([expect.objectContaining({ source: { file: 'public/main (1).dart.js' }, message: expect.stringContaining('5.0 MB') })]);
});

it('keeps the evidence graph valid when a body type is written over several lines', async () => {
  const result = await run({ 'package.json': PACKAGE, 'src/a.controller.ts': "import { Body, Controller, Patch } from '@nestjs/common';\n@Controller('a')\nexport class A {\n  @Patch()\n  set(@Body() body: Base & {\n    color: string;\n  }) {}\n}\n" });
  expect(result.results.get('endpoints')?.entries).toMatchObject([{ requestShape: { name: 'Base & { color: string; }' } }]);
  expect(validateEvidenceGraph(result.graph)).toEqual([]);
});
