#!/usr/bin/env node
/**
 * Parse every diagram docugen wrote for the benchmark repositories with
 * Mermaid's own parser, the one GitHub renders with.
 *
 *   node bench/diagrams.mjs <cache dir> [repo ...]
 *
 * Run `node bench/run.mjs --cache <cache dir>` first. A diagram that only says
 * there is nothing to draw is counted as empty, never as a success.
 * Exit code 1 when a diagram does not parse.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const [cache, ...only] = process.argv.slice(2);
if (cache === undefined) {
  process.stderr.write('Usage: node bench/diagrams.mjs <cache dir> [repo ...]\n');
  process.exit(2);
}
const { window } = new JSDOM('');
globalThis.window = window;
globalThis.document = window.document;
const { default: mermaid } = await import('mermaid');
mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 5_000_000, maxEdges: 100_000 });

/** GitHub shows an error in place of a diagram above these sizes (Mermaid's defaults). */
const MAX_TEXT = 50_000;
const MAX_EDGES = 500;

let failed = false;
const total = { drawn: 0, empty: 0, invalid: 0, tooLarge: 0 };
for (const repo of only.length > 0 ? only : fs.readdirSync(cache).sort()) {
  const dir = path.join(cache, repo, 'docs/docugen-bench');
  if (!fs.existsSync(dir)) continue;
  const count = { drawn: 0, empty: 0, invalid: 0, tooLarge: 0 };
  for (const file of fs.readdirSync(dir, { recursive: true }).filter((name) => name.endsWith('.mmd')).sort()) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    try {
      await mermaid.parse(text);
    } catch (error) {
      count.invalid += 1;
      failed = true;
      process.stdout.write(`${repo}/${file}: ${String(error.message).split('\n').slice(0, 3).join(' | ')}\n`);
      continue;
    }
    const lines = text.split('\n').filter((line) => line.trim() !== '' && !line.trim().startsWith('%%'));
    const edges = lines.filter((line) => /-->|-\.->|==>|(?:--|\.\.)[|o}{]/.test(line)).length;
    if (text.length > MAX_TEXT || edges > MAX_EDGES) {
      count.tooLarge += 1;
      process.stdout.write(`${repo}/${file}: ${text.length} characters, ${edges} edges: over Mermaid's default limits\n`);
    } else if (lines.length <= 2 || /\bempty\b|["'(](?:none|no )/i.test(lines[1] ?? '') && lines.length <= 3) count.empty += 1;
    else count.drawn += 1;
  }
  for (const key of Object.keys(total)) total[key] += count[key];
  process.stdout.write(`${repo.padEnd(18)} drawn ${count.drawn}, empty ${count.empty}, over the limits ${count.tooLarge}, invalid ${count.invalid}\n`);
}
process.stdout.write(`total: ${JSON.stringify(total)}\n`);
process.exit(failed ? 1 : 0);
