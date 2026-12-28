import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { COVERAGE_NOTE, coverageLines, descriptionCoverage, extractionCoverage } from '../src/analysis/coverage.js';
import type { ExtractionCoverage } from '../src/analysis/coverage.js';
import { loadConfig } from '../src/config/load.js';
import { runCheckCommand } from '../src/commands/check.js';
import { runReportCommand } from '../src/commands/report.js';
import { collectStatus } from '../src/status/collect.js';
import { runSyncCommand } from '../src/commands/sync.js';
import type { CardFreshness } from '../src/infer/freshness.js';
import type { FeatureCard } from '../src/infer/types.js';
import { runExtraction } from '../src/pipeline.js';
import { createLogger } from '../src/util/logger.js';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });
const FILES = {
  'requirements.txt': 'fastapi\nsqlalchemy\n',
  'app/models.py': 'from sqlalchemy import Column, ForeignKey, Integer\nfrom sqlalchemy.orm import declarative_base\nBase = declarative_base()\nclass Owner(Base):\n    __tablename__ = "owner"\n    id = Column(Integer, primary_key=True)\nclass Pet(Base):\n    __tablename__ = "pet"\n    id = Column(Integer, primary_key=True)\n    owner_id = Column(Integer, ForeignKey("owner.id"), nullable=False)\n',
  'app/main.py': 'from fastapi import Depends, FastAPI, HTTPException\nfrom elsewhere import mystery\nfrom settings import PATH\napp = FastAPI()\ndef user(token: str = ""):\n    if token != "x":\n        raise HTTPException(status_code=401)\n@app.get("/a", dependencies=[Depends(user)])\ndef a(): ...\n@app.get("/b")\ndef b(m=Depends(mystery)): ...\n@app.get("/c")\ndef c(): ...\n@app.get(PATH)\ndef d(): ...\n',
};
async function repo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-coverage-'));
  roots.push(root);
  for (const [file, text] of Object.entries(FILES)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  }
  return root;
}
const EXPECTED = {
  note: COVERAGE_NOTE,
  endpoints: { documented: 3, pathPartlyKnown: 0 },
  authentication: { guarded: 1, optional: 0, noneFound: 1, unknown: 1, notAssessed: 0, dependencies: { resolved: 1, unresolved: 1 } },
  database: { tables: 2, columns: 3, relationships: 1 },
  businessLogic: { entries: 3, read: 3, unread: 0 },
};

it('counts what was read apart from what could not be', async () => {
  const root = await repo();
  const coverage = await extractionCoverage(await runExtraction({ config: await loadConfig({ root }), logger: createLogger({ level: 'silent' }) }));
  expect(coverage).toMatchObject({ ...EXPECTED, files: { discovered: 3, tooLarge: 0 }, dependencyGraph: [expect.objectContaining({ language: 'Python', read: true })] });
  expect(coverage.files.read).toBeGreaterThan(0);
  expect(coverage.endpoints.unresolvedPlaces).toBeGreaterThanOrEqual(1);
  expect(coverage.gaps.byKind['route-path-unresolved']).toBe(1);
  expect(coverageLines(coverage).join('\n')).toContain('1 guarded, 0 optional, 1 none found, 1 unknown');
  expect(JSON.stringify(coverage)).not.toMatch(/accura(?:te|cy)|precision|recall|%/i);
});

it('gives the same counts in report, status and check, beside the fields that were there before', async () => {
  const root = await repo();
  const quiet = createLogger({ level: 'silent' });
  await runSyncCommand({ cwd: root, logger: quiet });
  const printed: string[] = [];
  const logger = { ...quiet, output: (text: string) => { printed.push(text); } };
  await runReportCommand({ cwd: root, json: true, logger });
  await runCheckCommand({ cwd: root, json: true, logger });
  const [report, check] = printed.map((text) => JSON.parse(text) as { extractionCoverage: ExtractionCoverage; coverage?: unknown; ok?: boolean });
  const status = await collectStatus({ cwd: root, logger: quiet });
  expect(report?.extractionCoverage).toMatchObject(EXPECTED);
  expect(Array.isArray(report?.coverage)).toBe(true);
  expect(check).toMatchObject({ ok: true, extractionCoverage: EXPECTED });
  expect(status.extractionCoverage).toEqual(check?.extractionCoverage);
  expect(report?.extractionCoverage.diagrams?.drawn).toBeGreaterThan(0);
});

it('separates the states a statement can be in', () => {
  const states = ['current', 'current', 'stale', 'partially-stale', 'contradictory', 'missing-evidence', 'verification-required'];
  const freshness = [{ claims: states.map((state) => ({ state })) }] as unknown as CardFreshness[];
  const cards = [{ rejected: [{ stage: 'consistency' }, { stage: 'verification' }, { stage: 'verification' }] }, {}] as unknown as FeatureCard[];
  expect(descriptionCoverage(cards, freshness, 4)).toEqual({ cards: 2, supported: 2, stale: 2, contradictory: 1, unverified: 2, rejected: { byCode: 1, byReview: 2 }, humanConfirmed: 4 });
});
