import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load.js';
import { runExtraction } from '../src/pipeline.js';
import { createLogger, progressWanted } from '../src/util/logger.js';

function stream(isTTY: boolean): { stream: NodeJS.WritableStream; lines: () => string[] } {
  const chunks: string[] = [];
  const target = { isTTY, write(chunk: string): boolean { chunks.push(chunk); return true; } } as unknown as NodeJS.WritableStream;
  return { stream: target, lines: () => chunks.join('').split('\n').filter(Boolean) };
}

describe('progress output', () => {
  it('is shown on a terminal at info level, and nowhere a script or CI log would see it', () => {
    const tty = stream(true);
    createLogger({ level: 'info', stderr: tty.stream }).progress?.('reading endpoints');
    expect(tty.lines()).toHaveLength(1);
    expect(tty.lines()[0]).toContain('reading endpoints');

    const piped = stream(false);
    createLogger({ level: 'info', stderr: piped.stream }).progress?.('reading endpoints');
    expect(piped.lines()).toEqual([]);

    const quiet = stream(true);
    createLogger({ level: 'error', stderr: quiet.stream }).progress?.('reading endpoints');
    expect(quiet.lines()).toEqual([]);
  });

  it('can be forced on or off with DOCGEN_PROGRESS', () => {
    expect(progressWanted(stream(false).stream, { DOCGEN_PROGRESS: '1' })).toBe(true);
    expect(progressWanted(stream(true).stream, { DOCGEN_PROGRESS: '0' })).toBe(false);
    expect(progressWanted(stream(true).stream, {})).toBe(true);
    expect(progressWanted(stream(false).stream, {})).toBe(false);
  });

  it('reports each extractor as it runs, with its counts and time', async () => {
    const out = stream(false);
    const logger = createLogger({ level: 'info', stderr: out.stream, progress: true });
    const config = await loadConfig({ root: path.join(import.meta.dirname, 'fixtures', 'express-service') });
    await runExtraction({ config, logger });
    const lines = out.lines().map((line) => line.replace(/\u001b\[[0-9;]*m/g, ''));
    expect(lines[0]).toBe('… detecting the stack');
    for (const id of ['routes', 'schema', 'endpoints', 'jobs', 'config', 'deps']) {
      expect(lines).toContain(`… reading ${id}`);
      expect(lines.some((line) => new RegExp(`^… ${id}: \\d+ entries, \\d+ gaps, \\d+\\.\\ds$`).test(line))).toBe(true);
    }
    expect(lines.at(-1)).toBe('… building the evidence graph');
  });
});
