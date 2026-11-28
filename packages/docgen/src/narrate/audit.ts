import { createHash } from 'node:crypto';
import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { AgentBackend } from '../agents/types.js';
import { NARRATIVE_AUDIT_FILE } from '../config/paths.js';
import { extractJsonObject } from '../infer/cards.js';
import { loadConfig } from '../config/load.js';
import { runExtraction } from '../pipeline.js';
import type { RunResult } from '../pipeline.js';
import { createLogger } from '../util/logger.js';
import { redactSecrets } from '../privacy/redact.js';
import { writeFileAtomically } from '../util/atomic.js';
import { DocgenError, describeUnknownError } from '../util/errors.js';
import { assertGeneratedPath, isGeneratedFile } from '../util/generated.js';
import { toPosix } from '../util/paths.js';
import { compareStrings } from '../util/sort.js';
import { buildPathFacts, buildRepoFacts, renderFactsBlock } from './audit-facts.js';
import type { FactsBlock } from './audit-facts.js';
import { collectRepoReferences, endpointKnown, envKnown, findDocReferences, mechanicalFindings } from './audit-mechanical.js';
import type { DocReference, RepoReferences } from './audit-mechanical.js';
import { AUDIT_PROMPT_VERSION, AUDIT_SCHEMA_VERSION } from './audit-types.js';
import type { AuditFact, AuditFinding, AuditFindingKind, AuditStore, AuditedDocument } from './audit-types.js';
import { inlineText } from './sanitize.js';

/** Most findings kept per document from the model pass. */
const MAX_MODEL_FINDINGS = 20;
/** A quote shorter than this could be found on almost any line. */
const MIN_QUOTE_CHARACTERS = 12;
/**
 * Documents named for what they hold. They are never read, whatever their
 * extension: a `secrets.md` or `credentials.md` is exactly the file that must
 * not be sent to a model.
 */
const SECRET_NAMED = /(?:^|[/._-])(?:secrets?|credentials?|passwords?|passwd|tokens?|api[-_]?keys?|private[-_]?keys?)(?:[._-][^/]*)?\.[A-Za-z]+$|(?:^|\/)\.env/i;
/** Most documents audited in one run; a repository with more is told so. */
export const MAX_AUDIT_DOCUMENTS = 200;

// ── discovery ────────────────────────────────────────────────────────────────

const DEFAULT_PATTERNS = ['README*', 'CONTRIBUTING*', '*.md', '*.mdx', 'docs/**/*.md', 'docs/**/*.mdx'];
const NEVER_AUDITED = [
  '**/CHANGELOG*',
  '**/HISTORY*',
  '**/LICENSE*',
  '**/LICENCE*',
  '**/NOTICE*',
  '**/CODE_OF_CONDUCT*',
  '**/docs/.*/**',
  '**/.docgen/**',
  '**/docs/legacy-archive/**',
  '**/docs/handoffs/**',
  '**/vendor/**',
  '**/.github/**',
];

export interface DiscoveredDoc {
  readonly file: string;
  readonly contents: string;
}

/**
 * The documents a person wrote: READMEs and the docs folder, at the root and in
 * each workspace. Anything docgen generated, and its own stores, are excluded —
 * auditing output against the code it was generated from would prove nothing.
 */
export async function discoverDocs(args: {
  run: RunResult;
  /** Replace the default patterns (`--paths`). */
  patterns?: readonly string[];
}): Promise<{ readonly docs: readonly DiscoveredDoc[]; readonly skipped: number }> {
  const { run } = args;
  const root = run.config.root;
  const outDir = toPosix(run.config.outDir).replace(/\/+$/, '');

  const patterns =
    args.patterns !== undefined && args.patterns.length > 0
      ? [...args.patterns]
      : [
          ...DEFAULT_PATTERNS,
          ...run.stack.workspaces
            .map((workspace) => workspace.dir)
            .filter((dir) => dir !== '')
            .flatMap((dir) => DEFAULT_PATTERNS.map((pattern) => `${dir}/${pattern}`)),
        ];

  const found = (
    await fg(patterns, {
      cwd: root,
      ignore: [...run.config.effectiveExclude, ...NEVER_AUDITED, `${outDir}/**`],
      onlyFiles: true,
      dot: false,
      followSymbolicLinks: false,
      caseSensitiveMatch: false,
    })
  )
    .map(toPosix)
    .filter((file) => /\.(?:md|mdx|markdown)$/i.test(file) || /(?:^|\/)(?:README|CONTRIBUTING)[^/.]*$/i.test(file));

  const unique = [...new Set(found)].sort(
    (a, b) => a.split('/').length - b.split('/').length || compareStrings(a, b),
  );

  const docs: DiscoveredDoc[] = [];
  let skipped = 0;
  for (const file of unique) {
    if (docs.length >= MAX_AUDIT_DOCUMENTS) {
      skipped += 1;
      continue;
    }
    let contents: string;
    try {
      contents = await fs.readFile(path.join(root, file), 'utf8');
    } catch {
      continue;
    }
    if (contents.includes('\u0000') || contents.trim().length === 0) continue;
    if (isGeneratedFile(file, contents)) continue;
    if (SECRET_NAMED.test(file)) continue;
    docs.push({ file, contents });
  }
  return { docs: docs.sort((a, b) => compareStrings(a.file, b.file)), skipped };
}

// ── preparation ──────────────────────────────────────────────────────────────

/** Fence info strings whose contents are settings rather than prose or logic. */
const CONFIG_FENCE = /^(?:ya?ml|json5?|jsonc|toml|ini|env|dotenv|properties|dockerfile|docker|hcl|tf|terraform|xml|conf|cfg)$/i;
const SHELL_FENCE = /^(?:|sh|bash|zsh|shell|console|terminal|shell-session|powershell|ps1|pwsh|cmd|bat|text|txt|plain)$/i;

/**
 * A document as it may be shown to a model.
 *
 * Hand-written documentation is where credentials end up in the forms no
 * key-and-value rule recognises: "the admin password is hunter2", a table of
 * variables with a values column, a `curl -u user:pass` line, a pasted YAML
 * snippet. So prose is redacted as prose, and each fenced block as what its
 * info string says it is — a `yaml` block by the rules for settings files, a
 * shell block by the rules for prose, anything else as code.
 *
 * Every rule replaces within a line, so line numbers are unchanged and a
 * finding still cites the real line of the real file.
 */
export function redactDocument(contents: string): string {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let block: string[] = [];
  let fence: { readonly marker: string; readonly mode: 'code' | 'config' | 'prose' } | undefined;

  const flush = (mode: 'code' | 'config' | 'prose'): void => {
    if (block.length === 0) return;
    const redacted = redactSecrets(block.join('\n'), { mode }).text.split('\n');
    // A rule that changed the number of lines would move every later line
    // number; fall back to masking the whole block rather than misnumber.
    out.push(...(redacted.length === block.length ? redacted : block.map(() => '[REDACTED:block]')));
    block = [];
  };

  for (const line of lines) {
    const opened = /^\s{0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+.#-]*)/.exec(line);
    if (fence === undefined && opened !== null) {
      flush('prose');
      const info = opened[2] ?? '';
      fence = {
        marker: (opened[1] as string)[0] as string,
        mode: CONFIG_FENCE.test(info) ? 'config' : SHELL_FENCE.test(info) ? 'prose' : 'code',
      };
      out.push(line);
      continue;
    }
    if (fence !== undefined && new RegExp(`^\\s{0,3}\\${fence.marker}{3,}\\s*$`).test(line)) {
      flush(fence.mode);
      fence = undefined;
      out.push(line);
      continue;
    }
    block.push(line);
  }
  // An unclosed fence still holds whatever it holds.
  flush(fence?.mode ?? 'prose');
  return out.join('\n');
}

export interface PreparedDoc {
  readonly file: string;
  readonly contents: string;
  /**
   * The text the model is shown and that its quotes are checked against:
   * `contents` with credentials masked when redaction is on, unchanged when off.
   */
  readonly shown: string;
  readonly contentHash: string;
  readonly inputHash: string;
  readonly references: readonly DocReference[];
  readonly mechanical: readonly AuditFinding[];
  readonly facts: readonly AuditFact[];
  /** One prompt per chunk of the document. */
  readonly prompts: readonly string[];
  readonly promptBytes: number;
}

/**
 * Everything needed to audit one document, without calling a model: its
 * mechanical findings, the facts it will be checked against, and the exact
 * prompts that would be sent.
 */
export async function prepareDoc(args: {
  doc: DiscoveredDoc;
  repo: RepoReferences;
  repoFacts: FactsBlock;
  maxChunkBytes: number;
  redact: boolean;
}): Promise<PreparedDoc> {
  const template = await loadAuditPrompt();
  const references = await findDocReferences({ file: args.doc.file, contents: args.doc.contents, repo: args.repo });
  const pathFacts = buildPathFacts(references);
  const factsText = renderFactsBlock(args.repoFacts, pathFacts);

  // Redacted before it is numbered and split, so what the model quotes is the
  // text its quote will be checked against.
  const shown = args.redact ? redactDocument(args.doc.contents) : args.doc.contents.replace(/\r\n/g, '\n');
  const prompts = chunkDocument(shown, args.maxChunkBytes).map((chunk) => {
    const raw = template.replace(/\{\{([A-Z]+)\}\}/g, (match, key: string) =>
      key === 'FILE' ? args.doc.file : key === 'DOCUMENT' ? chunk : key === 'FACTS' ? factsText : match,
    );
    // A second pass over the assembled prompt: the file name and the facts go
    // through it too, and anything the document rules left is caught by the
    // general ones.
    return args.redact ? redactSecrets(raw).text : raw;
  });

  const hash = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 32);
  return {
    file: args.doc.file,
    contents: args.doc.contents,
    shown,
    contentHash: hash(args.doc.contents.replace(/\r\n/g, '\n')),
    inputHash: hash([AUDIT_PROMPT_VERSION, ...prompts].join('\u0000')),
    references,
    mechanical: mechanicalFindings(references),
    facts: [...args.repoFacts.facts, ...pathFacts],
    prompts,
    promptBytes: prompts.reduce((sum, prompt) => sum + Buffer.byteLength(prompt), 0),
  };
}

/**
 * Number every line and split at headings so each chunk fits the budget.
 *
 * Line numbers are absolute, so a finding from any chunk cites the real line.
 */
export function chunkDocument(contents: string, maxBytes: number): readonly string[] {
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  const numbered = lines.map((text, index) => `${(index + 1).toString().padStart(5, ' ')} | ${text}`);

  const chunks: string[] = [];
  let current: string[] = [];
  let bytes = 0;
  let inFence = false;

  const flush = (): void => {
    if (current.length > 0) chunks.push(current.join('\n'));
    current = [];
    bytes = 0;
  };

  for (const [index, line] of numbered.entries()) {
    const text = lines[index] as string;
    if (/^\s*(?:```|~~~)/.test(text)) inFence = !inFence;
    const size = Buffer.byteLength(line) + 1;
    const atHeading = !inFence && /^#{1,2}\s/.test(text);
    // Prefer to break before a heading once the chunk is reasonably full; break
    // anywhere when a single section alone exceeds the budget.
    if (current.length > 0 && (bytes + size > maxBytes || (atHeading && bytes > maxBytes * 0.6))) flush();
    current.push(line);
    bytes += size;
  }
  flush();
  return chunks.length === 0 ? [''] : chunks;
}

// ── the model pass and its gates ─────────────────────────────────────────────

export interface ModelAuditOutcome {
  readonly ok: boolean;
  readonly reason?: string;
  readonly findings: readonly AuditFinding[];
  readonly dropped: number;
  readonly calls: number;
}

export async function auditWithModel(args: {
  prepared: PreparedDoc;
  repo: RepoReferences;
  backend: AgentBackend;
  root: string;
  timeoutMs: number;
  model?: string;
}): Promise<ModelAuditOutcome> {
  const raw: unknown[] = [];
  let calls = 0;

  for (const prompt of args.prepared.prompts) {
    calls += 1;
    const outcome = await args.backend.run({
      prompt,
      cwd: args.root,
      timeoutMs: args.timeoutMs,
      ...(args.model === undefined ? {} : { model: args.model }),
    });
    if (!outcome.ok) return { ok: false, reason: outcome.reason, findings: [], dropped: 0, calls };

    const parsed = parseFindings(outcome.text);
    if (parsed === undefined) {
      return { ok: false, reason: 'The model returned no readable findings object.', findings: [], dropped: 0, calls };
    }
    raw.push(...parsed);
  }

  const gated = gateModelFindings({
    raw,
    contents: args.prepared.shown,
    facts: args.prepared.facts,
    references: args.prepared.references,
    repo: args.repo,
  });
  return { ok: true, findings: gated.findings, dropped: gated.dropped, calls };
}

function parseFindings(text: string): readonly unknown[] | undefined {
  const json = extractJsonObject(text);
  if (json === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const findings = (parsed as Record<string, unknown>)['findings'];
    return Array.isArray(findings) ? findings : undefined;
  } catch {
    return undefined;
  }
}

const FINDING_KINDS: ReadonlySet<string> = new Set(['contradicted', 'stale-reference', 'unverifiable']);

/**
 * Decide which of a model's findings may be published.
 *
 * Nothing is taken on the model's word. The quote must be on the line it
 * cites; the fact it names must be one it was given; and where the repository
 * can settle the matter itself — does this script exist, is this endpoint
 * extracted — the repository's answer wins.
 */
export function gateModelFindings(args: {
  raw: readonly unknown[];
  contents: string;
  facts: readonly AuditFact[];
  references: readonly DocReference[];
  repo: RepoReferences;
}): { readonly findings: readonly AuditFinding[]; readonly dropped: number } {
  const lines = args.contents.replace(/\r\n/g, '\n').split('\n');
  const factsById = new Map(args.facts.map((fact) => [fact.id, fact]));
  const findings: AuditFinding[] = [];
  const seen = new Set<number>();
  let dropped = 0;

  for (const entry of args.raw) {
    const finding = readRawFinding(entry);
    const fact = finding === undefined ? undefined : factsById.get(finding.factRef);
    const lineText = finding === undefined ? undefined : lines[finding.line - 1];

    if (finding === undefined || fact === undefined || lineText === undefined || !quoteIsOnLine(finding.quote, lineText)) {
      dropped += 1;
      continue;
    }
    // The model was quoting text that had been masked. Whatever it concluded
    // about a value it could not see is not a finding.
    if (finding.quote.includes('[REDACTED:')) {
      dropped += 1;
      continue;
    }
    if (finding.kind === 'stale-reference' && !staleReferenceHolds(finding.line, lineText, fact, args.references, args.repo)) {
      dropped += 1;
      continue;
    }

    // One finding per line: a second is how one sentence gets reported five ways.
    if (seen.has(finding.line) || findings.length >= MAX_MODEL_FINDINGS) {
      dropped += 1;
      continue;
    }
    seen.add(finding.line);

    findings.push({
      line: finding.line,
      quote: collapse(finding.quote),
      kind: finding.kind,
      origin: 'model',
      explanation: finding.explanation,
      factRef: fact.id,
      factText: inlineText(fact.text, 600),
      ...(fact.source === undefined ? {} : { factSource: fact.source }),
    });
  }

  return { findings, dropped };
}

function readRawFinding(
  entry: unknown,
): { line: number; quote: string; kind: AuditFindingKind; factRef: string; explanation: string } | undefined {
  if (entry === null || typeof entry !== 'object') return undefined;
  const record = entry as Record<string, unknown>;
  const { line, quote, kind, factRef, explanation } = record;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) return undefined;
  if (typeof quote !== 'string' || typeof kind !== 'string' || typeof factRef !== 'string') return undefined;
  if (!FINDING_KINDS.has(kind)) return undefined;
  if (typeof explanation !== 'string') return undefined;
  // Model text is flattened to one harmless line before it is stored. A line
  // break in an explanation would otherwise end its bullet and start another,
  // carrying a badge the model has no right to print.
  const safeExplanation = inlineText(explanation, 600);
  if (safeExplanation.length === 0) return undefined;
  return {
    line,
    quote,
    kind: kind as AuditFindingKind,
    factRef: factRef.trim().slice(0, 20),
    explanation: safeExplanation,
  };
}

/** Whitespace runs to single spaces; nothing else is forgiven. */
function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * A quote counts only when it is real text from that line, not a paraphrase.
 *
 * It must appear on the line exactly, as one run of characters, and be long
 * enough to identify a sentence: a three-letter quote such as "the" is on
 * nearly every line and would let a finding attach itself anywhere. A line
 * shorter than the minimum may be quoted whole.
 */
function quoteIsOnLine(quote: string, lineText: string): boolean {
  const wanted = collapse(quote);
  const line = collapse(lineText);
  if (wanted.length === 0 || !line.includes(wanted)) return false;
  return wanted.replace(/\s/g, '').length >= MIN_QUOTE_CHARACTERS || wanted === line;
}

/**
 * Whether the repository agrees that something on this line no longer exists.
 *
 * A reference the mechanical pass parsed is already reported by it when absent,
 * and refutes the model when present — either way the model's copy adds
 * nothing. The model's finding survives only for a mention the parser could
 * not read, and then only if a looser look at the line does not find the thing
 * after all.
 */
function staleReferenceHolds(
  line: number,
  lineText: string,
  fact: AuditFact,
  references: readonly DocReference[],
  repo: RepoReferences,
): boolean {
  if (fact.kind !== 'path' && fact.kind !== 'script' && fact.kind !== 'endpoint' && fact.kind !== 'env') return false;
  if (references.some((reference) => reference.line === line && reference.kind === fact.kind)) return false;

  if (fact.kind === 'endpoint') {
    const paths = [...lineText.matchAll(/(?:^|[\s`(])(\/[A-Za-z0-9_\-./:{}<>*[\]]+)/g)].map((match) => match[1] as string);
    if (paths.length === 0 || paths.some((routePath) => endpointKnown(repo, undefined, routePath))) return false;
  }
  if (fact.kind === 'env') {
    const names = [...lineText.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)].map((match) => match[0]);
    if (names.length === 0 || names.some((name) => envKnown(repo, name))) return false;
  }
  if (fact.kind === 'script') {
    const words = new Set(lineText.split(/[^A-Za-z0-9:_.-]+/));
    if ([...repo.scripts.keys()].some((name) => words.has(name))) return false;
  }
  // A path fact exists only for a parsed reference, which was handled above.
  return fact.kind !== 'path';
}

// ── the store ────────────────────────────────────────────────────────────────

/**
 * A stored finding is always a model finding. There is deliberately no
 * `origin` or `certainty` field to set: the only way a `verified` line reaches
 * the page is by being recomputed from the repository at render time.
 */
const storedFindingSchema = z
  .object({
    line: z.number().int().positive(),
    quote: z.string().min(1).max(2000),
    kind: z.enum(['contradicted', 'stale-reference', 'unverifiable']),
    explanation: z.string().min(1).max(700),
    factRef: z.string().regex(/^[A-Z]\d{1,5}$/),
    factText: z.string().min(1).max(700),
  })
  .strict();

const storedDocumentSchema = z
  .object({
    file: z.string().min(1),
    contentHash: z.string().min(1),
    inputHash: z.string().min(1),
    status: z.enum(['audited', 'mechanical-only', 'failed']),
    reason: z.string().max(1000).optional(),
    producedBy: z.string().max(100).optional(),
    findings: z.array(storedFindingSchema).max(MAX_MODEL_FINDINGS),
    dropped: z.number().int().nonnegative(),
  })
  .strict();

const storeSchema = z
  .object({
    schemaVersion: z.literal(AUDIT_SCHEMA_VERSION),
    promptVersion: z.string(),
    digest: z.string().min(1),
    documents: z.array(storedDocumentSchema).max(MAX_AUDIT_DOCUMENTS),
  })
  .strict();

type StoredDocument = z.infer<typeof storedDocumentSchema>;

/**
 * A digest of everything the store says.
 *
 * Not a signature: anyone can recompute it. It makes an edit deliberate, and
 * makes the tool distrust a file that is not what it wrote. What actually
 * limits a deliberate edit is the render-time gates: a stored finding can only
 * render `inferred`, must quote the line it cites, and must name a fact today's
 * extraction still produces.
 */
function storeDigest(promptVersion: string, documents: readonly StoredDocument[]): string {
  const canonical = JSON.stringify([
    promptVersion,
    documents.map((document) => [
      document.file,
      document.contentHash,
      document.inputHash,
      document.status,
      document.reason ?? null,
      document.producedBy ?? null,
      document.dropped,
      document.findings.map((finding) => [
        finding.line,
        finding.quote,
        finding.kind,
        finding.explanation,
        finding.factRef,
        finding.factText,
      ]),
    ]),
  ]);
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

export async function loadAuditStore(root: string): Promise<AuditStore | undefined> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, NARRATIVE_AUDIT_FILE), 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new DocgenError({
      code: 'audit-store-unparseable',
      message: `${NARRATIVE_AUDIT_FILE} is not valid JSON: ${describeUnknownError(cause)}`,
      remedy: 'Delete the file and run `docgen audit-docs` again.',
      file: NARRATIVE_AUDIT_FILE,
      cause,
    });
  }

  // A store from another schema, with fields this version does not write, or
  // whose contents do not match its digest is treated as absent, so it is
  // rebuilt by the next run instead of being published.
  const result = storeSchema.safeParse(parsed);
  if (!result.success) return undefined;
  if (result.data.digest !== storeDigest(result.data.promptVersion, result.data.documents)) return undefined;

  return {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    promptVersion: result.data.promptVersion,
    digest: result.data.digest,
    documents: result.data.documents.map(fromStored),
  };
}

function fromStored(document: StoredDocument): AuditedDocument {
  return {
    file: document.file,
    contentHash: document.contentHash,
    inputHash: document.inputHash,
    status: document.status,
    ...(document.reason === undefined ? {} : { reason: document.reason }),
    ...(document.producedBy === undefined ? {} : { producedBy: document.producedBy }),
    dropped: document.dropped,
    findings: document.findings.map((finding) => ({ ...finding, origin: 'model' as const })),
  };
}

/** Only model findings are written; repository findings are recomputed whenever they are needed. */
function toStored(document: AuditedDocument): StoredDocument {
  return {
    file: document.file,
    contentHash: document.contentHash,
    inputHash: document.inputHash,
    status: document.status,
    ...(document.reason === undefined ? {} : { reason: inlineText(document.reason, 900) }),
    ...(document.producedBy === undefined ? {} : { producedBy: document.producedBy }),
    dropped: document.dropped,
    findings: sortFindings(document.findings)
      .filter(
        (finding): finding is AuditFinding & { factRef: string; factText: string } =>
          finding.origin === 'model' && finding.factRef !== undefined && finding.factText !== undefined,
      )
      .slice(0, MAX_MODEL_FINDINGS)
      .map((finding) => ({
        line: finding.line,
        quote: finding.quote.slice(0, 2000),
        kind: finding.kind,
        explanation: inlineText(finding.explanation, 600),
        factRef: finding.factRef,
        factText: inlineText(finding.factText, 600),
      })),
  };
}

export async function saveAuditStore(root: string, documents: readonly AuditedDocument[]): Promise<string> {
  await assertGeneratedPath(root, NARRATIVE_AUDIT_FILE);
  const stored = [...documents].sort((a, b) => compareStrings(a.file, b.file)).map(toStored);
  const store = {
    schemaVersion: AUDIT_SCHEMA_VERSION,
    promptVersion: AUDIT_PROMPT_VERSION,
    digest: storeDigest(AUDIT_PROMPT_VERSION, stored),
    documents: stored,
  };
  const absolute = path.join(root, NARRATIVE_AUDIT_FILE);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await writeFileAtomically(absolute, `${JSON.stringify(store, null, 2)}\n`);
  return NARRATIVE_AUDIT_FILE;
}

export function sortFindings(findings: readonly AuditFinding[]): readonly AuditFinding[] {
  return [...findings].sort(
    (a, b) =>
      a.line - b.line ||
      compareStrings(a.origin, b.origin) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.quote, b.quote),
  );
}

/** A stored document as it may be shown now, given the file on disk today. */
export interface AuditView {
  readonly documents: readonly AuditedDocument[];
  /** Audited documents edited since; their findings may point at the wrong lines. */
  readonly changedSince: readonly string[];
}

/** A path the audit may read as a document: inside the repository, markdown, and not named for secrets. */
function isAuditablePath(file: string): boolean {
  const posix = toPosix(file);
  if (posix !== path.posix.normalize(posix) || posix.startsWith('../') || posix === '..' || path.posix.isAbsolute(posix)) return false;
  if (/^[A-Za-z]:/.test(posix) || /[\r\n\u0000]/.test(posix)) return false;
  if (SECRET_NAMED.test(posix)) return false;
  return /\.(?:md|mdx|markdown)$/i.test(posix) || /(?:^|\/)(?:README|CONTRIBUTING)[^/.]*$/i.test(posix);
}

const silentLogger = createLogger({
  level: 'silent',
  stderr: { write: () => true } as unknown as NodeJS.WritableStream,
  stdout: { write: () => true } as unknown as NodeJS.WritableStream,
});

/**
 * The stored audit, reconciled with the working tree without calling a model.
 *
 * Nothing is taken from the store on trust:
 *
 *   - A document that was deleted is dropped. One that was edited keeps its
 *     entry but not its findings: line numbers from the old text would now
 *     point at unrelated sentences.
 *   - Repository findings are not read from the store at all. They are
 *     recomputed here, from the document and the repository as they are now,
 *     which is the only source of a `verified` or `unknown` line.
 *   - A stored model finding is published only if it still passes the gates
 *     that need no model: its quote is on the line it cites, in the text the
 *     model would be shown today, and the fact it names is one today's
 *     extraction still produces, word for word.
 *
 * `run` is the extraction the caller already has. Without it one is performed
 * here, which is correct but costs a second pass over the repository.
 */
export async function loadAuditView(root: string, run?: RunResult): Promise<AuditView | undefined> {
  const store = await loadAuditStore(root);
  if (store === undefined || store.documents.length === 0) return undefined;

  const extraction =
    run ?? (await runExtraction({ config: await loadConfig({ root }), logger: silentLogger }));
  const repo = await collectRepoReferences(extraction);
  const repoFacts = buildRepoFacts(extraction, repo);
  const redact = extraction.config.privacy.redactSecrets;
  const outDir = `${toPosix(extraction.config.outDir).replace(/\/+$/, '')}/`;

  const documents: AuditedDocument[] = [];
  const changedSince: string[] = [];
  for (const document of [...store.documents].sort((a, b) => compareStrings(a.file, b.file))) {
    const file = toPosix(document.file);
    // The store names the file; that does not make it one the audit would read.
    if (!isAuditablePath(file) || file.startsWith(outDir) || /(?:^|\/)docs\/\.[^/]+\//.test(file)) continue;

    let contents: string;
    try {
      const target = path.join(root, file);
      if (!(await fs.lstat(target)).isFile()) continue;
      contents = await fs.readFile(target, 'utf8');
    } catch {
      continue;
    }
    if (contents.includes('\u0000') || isGeneratedFile(file, contents)) continue;

    const hash = createHash('sha256').update(contents.replace(/\r\n/g, '\n')).digest('hex').slice(0, 32);
    if (hash !== document.contentHash) {
      changedSince.push(file);
      continue;
    }

    const references = await findDocReferences({ file, contents, repo });
    const facts = new Map([...repoFacts.facts, ...buildPathFacts(references)].map((fact) => [fact.id, fact]));
    const shown = (redact ? redactDocument(contents) : contents.replace(/\r\n/g, '\n')).split('\n');

    const model: AuditFinding[] = [];
    const seen = new Set<number>();
    for (const finding of document.findings) {
      if (finding.origin !== 'model' || finding.factRef === undefined || finding.factText === undefined) continue;
      const fact = facts.get(finding.factRef);
      const lineText = shown[finding.line - 1];
      if (fact === undefined || lineText === undefined) continue;
      // The fact must be the one the finding was made against, not merely one
      // that now has the same id.
      if (inlineText(fact.text, 600) !== finding.factText) continue;
      if (finding.quote.includes('[REDACTED:') || !quoteIsOnLine(finding.quote, lineText)) continue;
      if (seen.has(finding.line)) continue;
      seen.add(finding.line);
      model.push({
        line: finding.line,
        quote: finding.quote,
        kind: finding.kind,
        origin: 'model',
        explanation: finding.explanation,
        factRef: fact.id,
        factText: finding.factText,
        // Taken from today's extraction, never from the file.
        ...(fact.source === undefined ? {} : { factSource: fact.source }),
      });
    }

    documents.push({
      file,
      contentHash: document.contentHash,
      inputHash: document.inputHash,
      status: document.status,
      ...(document.reason === undefined ? {} : { reason: document.reason }),
      ...(document.producedBy === undefined ? {} : { producedBy: document.producedBy }),
      dropped: document.dropped,
      findings: [...mechanicalFindings(references), ...model],
    });
  }

  if (documents.length === 0 && changedSince.length === 0) return undefined;
  return { documents, changedSince: changedSince.sort(compareStrings) };
}

let cachedPrompt: string | undefined;

async function loadAuditPrompt(): Promise<string> {
  if (cachedPrompt !== undefined) return cachedPrompt;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.resolve(here, '..', '..', 'prompts', `${AUDIT_PROMPT_VERSION}.md`),
    path.resolve(here, '..', '..', '..', 'prompts', `${AUDIT_PROMPT_VERSION}.md`),
  ]) {
    try {
      cachedPrompt = await fs.readFile(candidate, 'utf8');
      return cachedPrompt;
    } catch {
      // Try the next location.
    }
  }
  throw new Error(`Could not locate prompt pack ${AUDIT_PROMPT_VERSION}.md`);
}
