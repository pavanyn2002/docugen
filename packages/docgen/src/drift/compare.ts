import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RenderedFile } from '../render/index.js';
import { DocgenError } from '../util/errors.js';
import { assertGeneratedPath } from '../util/generated.js';
import { diffSnapshots } from './diff.js';
import type { SnapshotComparison } from './diff.js';
import { parseSnapshot, SNAPSHOT_FILE, SnapshotFormatError } from './snapshot.js';
import type { Snapshot } from './snapshot.js';
import { compareEvidence, EVIDENCE_FILE, EvidenceFormatError, parseRecord } from '../logic/record.js';
import type { EvidenceComparison, EvidenceRecord } from '../logic/record.js';
import { logicOf } from '../logic/evidence.js';
import type { RunResult } from '../pipeline.js';

const execFileAsync = promisify(execFile);

/** Outcome of comparing a committed snapshot with the one the code produces now. */
export type SemanticDrift =
  | { readonly status: 'compared'; readonly file: string; readonly comparison: SnapshotComparison }
  | { readonly status: 'missing' | 'invalid'; readonly file: string; readonly reason: string };

export function snapshotPath(outDir: string): string {
  return `${outDir.replace(/\/+$/, '')}/${SNAPSHOT_FILE}`;
}

/** The expected snapshot among the rendered files, parsed. */
export function expectedSnapshot(outDir: string, expected: readonly RenderedFile[]): Snapshot {
  const file = expected.find((candidate) => candidate.path === snapshotPath(outDir));
  if (file === undefined) throw new Error(`internal: ${snapshotPath(outDir)} was not rendered`);
  return parseSnapshot(file.contents);
}

/** The evidence committed in the working tree, or undefined when there is none that can be read. */
async function committedEvidence(root: string, outDir: string): Promise<EvidenceRecord | undefined> {
  const file = `${outDir.replace(/\/+$/, '')}/${EVIDENCE_FILE}`;
  await assertGeneratedPath(root, file);
  try {
    return parseRecord(await fs.readFile(path.join(root, file), 'utf8'));
  } catch (error) {
    if (error instanceof EvidenceFormatError || (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The evidence committed at a revision; undefined when that revision has none. */
export async function evidenceAtRevision(root: string, revision: string, outDir: string): Promise<EvidenceRecord | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['show', `${revision}:./${outDir.replace(/\/+$/, '')}/${EVIDENCE_FILE}`], {
      cwd: root, timeout: 15_000, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    });
    return parseRecord(stdout);
  } catch {
    return undefined;
  }
}

/** What changed in the logic since the evidence was recorded, or undefined without a baseline. */
export async function behaviourSince(run: RunResult, before: EvidenceRecord | undefined): Promise<EvidenceComparison | undefined> {
  return before === undefined || !run.config.evidence.enabled ? undefined : compareEvidence(before, (await logicOf(run)).evidence);
}

/** Compare the snapshot committed in the working tree with the current one. */
export async function semanticDrift(root: string, outDir: string, expected: readonly RenderedFile[], run?: RunResult): Promise<SemanticDrift> {
  const file = snapshotPath(outDir);
  await assertGeneratedPath(root, file);
  let text: string;
  try {
    text = await fs.readFile(path.join(root, file), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { status: 'missing', file, reason: 'no committed snapshot; run `docgen sync` once to start recording one' };
  }
  try {
    return { status: 'compared', file, comparison: diffSnapshots(parseSnapshot(text), expectedSnapshot(outDir, expected), run === undefined ? undefined : await behaviourSince(run, await committedEvidence(root, outDir))) };
  } catch (error) {
    if (error instanceof SnapshotFormatError) return { status: 'invalid', file, reason: error.message };
    throw error;
  }
}

/**
 * Read the snapshot as committed at a Git revision. Only `git show` is run,
 * with the revision validated and passed as an argument, never through a shell.
 */
export async function snapshotAtRevision(root: string, revision: string, outDir: string): Promise<Snapshot> {
  if (revision.length === 0 || revision.startsWith('-') || /[\0\r\n:]/.test(revision)) {
    throw new DocgenError({
      code: 'git-base-invalid',
      message: `Git base '${revision}' is not a safe revision name.`,
      remedy: "Use a commit, tag, or branch such as 'HEAD', 'main', or 'origin/main'.",
    });
  }
  const file = snapshotPath(outDir);
  let text: string;
  try {
    // `./` makes the path relative to the target root, which may be a
    // subdirectory of the Git checkout (a package in a monorepo).
    const result = await execFileAsync('git', ['show', `${revision}:./${file}`], {
      cwd: root,
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 256 * 1024 * 1024,
    });
    text = result.stdout;
  } catch (cause) {
    throw new DocgenError({
      code: 'snapshot-missing-at-base',
      message: `No ${file} is committed at '${revision}' (or the revision does not exist locally).`,
      remedy:
        'Run `docgen sync` and commit the snapshot on the base branch first. In CI, fetch the base ' +
        'branch (for example actions/checkout with fetch-depth: 0) so the revision exists locally.',
      file,
      cause,
    });
  }
  try {
    return parseSnapshot(text);
  } catch (error) {
    if (!(error instanceof SnapshotFormatError)) throw error;
    throw new DocgenError({
      code: 'snapshot-invalid',
      message: `${file} at '${revision}' is not a docugen snapshot: ${error.message}.`,
      remedy: 'Regenerate it with `docgen sync` on that branch.',
      file,
    });
  }
}

/** Read a snapshot from a file path (for `docgen diff --from/--to`). */
export async function snapshotFromFile(file: string): Promise<Snapshot> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (cause) {
    throw new DocgenError({ code: 'snapshot-unreadable', message: `Cannot read snapshot ${file}.`, remedy: 'Pass the path of a snapshot.json written by `docgen sync`.', file, cause });
  }
  try {
    return parseSnapshot(text);
  } catch (error) {
    if (!(error instanceof SnapshotFormatError)) throw error;
    throw new DocgenError({ code: 'snapshot-invalid', message: `${file} is not a docugen snapshot: ${error.message}.`, remedy: 'Pass a snapshot.json written by `docgen sync`.', file });
  }
}
