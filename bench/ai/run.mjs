#!/usr/bin/env node
/**
 * AI-mode benchmark: what a real model writes about code whose facts were
 * written down first, by hand, in cases/<name>/expected.json.
 *
 *   node bench/ai/run.mjs [--only refunds,loans] [--model <id>] [--judge-model <id>] [--cache <dir>] [--out <file>]
 *
 * This calls a paid model through the `claude` CLI that is already signed in,
 * and sends it the source of the case. It never runs by itself: no test and no
 * CI job starts it, and without a signed-in CLI it reports that it is blocked
 * (exit code 3) instead of printing numbers.
 *
 * Expected facts are matched as text patterns, so recall does not depend on a
 * model. Whether a statement is true is decided by a second, separate model
 * call that sees the source and not the expected facts. That is a model's
 * opinion: every verdict is written to the report to be read by a person.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '..', '..');
const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(name); return index === -1 ? fallback : args[index + 1]; };
const dist = path.resolve(option('--dist', path.join(repo, 'packages/docgen/dist')));
const cache = path.resolve(option('--cache', path.join(os.tmpdir(), 'docugen-bench')));
const model = option('--model');
const judgeModel = option('--judge-model', model);
const TIMEOUT = 420_000;

const names = fs.readdirSync(path.join(here, 'cases')).sort();
const only = option('--only')?.split(',').map((name) => name.trim()).filter(Boolean) ?? names;
const unknown = only.filter((name) => !names.includes(name));
if (unknown.length > 0 || only.length === 0) {
  process.stderr.write(`No case named ${unknown.join(', ') || '(empty)'}. Known: ${names.join(', ')}\n`);
  process.exit(2);
}

const load = (file) => import(path.join(dist, file));
const [{ loadConfig }, { runExtraction }, { buildPlanContext, endpointFacts }, { inferCards }, { logicOf }, { entriesBySurface }, { ENGINE_VERSION }] =
  await Promise.all(['config/load.js', 'pipeline.js', 'narrate/plan.js', 'infer/cards.js', 'logic/evidence.js', 'infer/freshness.js', 'util/version.js'].map(load));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, heading() {}, output() {} };

const sh = (command, argv, cwd, input) => new Promise((resolve) => {
  const child = execFile(command, argv, { cwd, timeout: TIMEOUT, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
});

/** One model call, with what it used. Runs in an empty directory so the CLI reads no project files. */
async function ask(prompt, wanted, usage) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'docugen-ai-'));
  const started = Date.now();
  const { error, stdout, stderr } = await sh('claude', ['-p', '--output-format', 'json', ...(wanted === undefined ? [] : ['--model', wanted])], cwd, prompt);
  fs.rmSync(cwd, { recursive: true, force: true });
  const call = { seconds: (Date.now() - started) / 1000, inputTokens: 0, outputTokens: 0, costUsd: 0, models: [], ok: false };
  usage.push(call);
  let reply;
  try { reply = JSON.parse(stdout); } catch { return { ok: false, reason: `claude: ${error?.code ?? 'unreadable output'} ${stderr.slice(0, 200)}` }; }
  const used = reply.usage ?? {};
  call.inputTokens = (used.input_tokens ?? 0) + (used.cache_creation_input_tokens ?? 0) + (used.cache_read_input_tokens ?? 0);
  call.outputTokens = used.output_tokens ?? 0;
  call.costUsd = reply.total_cost_usd ?? 0;
  call.models = Object.keys(reply.modelUsage ?? {});
  call.ok = error === null && reply.is_error !== true && typeof reply.result === 'string' && reply.result.trim() !== '';
  return call.ok ? { ok: true, text: reply.result } : { ok: false, reason: `claude: ${String(reply.result ?? error?.message ?? 'no output').slice(0, 200)}` };
}

const lastJson = (text) => { const from = text.indexOf('{'); const to = text.lastIndexOf('}'); try { return JSON.parse(text.slice(from, to + 1)); } catch { return undefined; } };

function sourceOf(name, expected) {
  if (expected.source?.path !== undefined) return path.join(repo, expected.source.path);
  if (expected.source?.repository !== undefined) return path.join(cache, expected.source.repository);
  return path.join(here, 'cases', name);
}

async function runCase(name) {
  const expected = JSON.parse(fs.readFileSync(path.join(here, 'cases', name, 'expected.json'), 'utf8'));
  const from = sourceOf(name, expected);
  if (!fs.existsSync(from)) return { name, blocked: `${from} is missing; run \`node bench/run.mjs --only ${expected.source.repository}\` to fetch it` };
  // The expected facts must not be among the files the model can be shown.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docugen-ai-case-'));
  fs.cpSync(from, root, { recursive: true, filter: (file) => !/[\\/](?:\.git|node_modules|expected\.json)$/.test(file) && !file.includes(`${path.sep}docs${path.sep}`) });
  try {
    const config = await loadConfig({ root });
    const run = await runExtraction({ config, logger: quiet, includeSymbols: true });
    const plan = buildPlanContext(run);
    const surfaces = plan.surfaces.filter((surface) => expected.surfaces.includes(surface.slug));
    if (surfaces.length !== expected.surfaces.length) return { name, blocked: `surfaces ${expected.surfaces.join(', ')} not all found among ${plan.surfaces.map((surface) => surface.slug).join(', ')}` };

    const writing = [];
    const result = await inferCards({
      root, surfaces, bundle: plan.bundle, graph: run.graph, answers: new Map(), logger: quiet, timeoutMs: TIMEOUT, verify: true,
      limits: { maxFiles: config.infer.maxFilesPerSurface, maxBytesPerFile: config.infer.maxBytesPerFile, maxTotalBytes: config.infer.maxBytesPerSurface },
      backend: { id: 'claude', name: 'claude', setupHint: '', isAvailable: async () => true, run: ({ prompt }) => ask(prompt, model, writing) },
      evidence: { logic: await logicOf(run), entries: entriesBySurface(run, plan.surfaces), endpoints: endpointFacts(plan) },
    });

    const published = result.cards.flatMap(({ body }) => [body.summary, ...body.userVisibleBehaviour, ...body.states, ...body.edgeCases]);
    const rejected = result.cards.flatMap((card) => card.rejected ?? []);
    const statements = [...published.map((claim) => ({ text: claim.text, cites: claim.evidence, stage: 'published' })), ...rejected.map((item) => ({ text: item.text, stage: item.stage, why: item.reason }))];

    const judging = [];
    const verdicts = await judge(root, expected, statements, judging);
    const all = published.map((claim) => claim.text).join('\n');
    const matches = (patterns, text) => patterns.every((pattern) => new RegExp(pattern, 'i').test(text));
    return {
      name,
      facts: expected.facts.map((fact) => ({ id: fact.id, kind: fact.kind, says: fact.says, found: published.some((claim) => matches(fact.match, claim.text)), rejected: rejected.some((item) => matches(fact.match, item.text)) })),
      traps: expected.traps.filter((trap) => published.some((claim) => matches(trap.match, claim.text))).map((trap) => trap.id),
      surfaces: surfaces.length, failures: result.failures.map((failure) => failure.reason),
      questions: result.cards.flatMap((card) => card.body.unknowns.map((item) => item.question)),
      statements: statements.map((statement, index) => ({ ...statement, ...(verdicts?.get(index + 1) ?? { verdict: 'not judged' }) })),
      promptVersion: result.cards[0]?.promptVersion, characters: all.length, usage: { writing, judging },
    };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function judge(root, expected, statements, usage) {
  if (statements.length === 0) return undefined;
  const cited = statements.flatMap((statement) => (statement.cites ?? []).map((cite) => cite.file));
  const files = [...new Set([...(expected.judgeFiles ?? walk(root)), ...cited])].sort();
  const nonce = randomUUID();
  const source = files.map((file) => `FILE ${file}\n${fs.readFileSync(path.join(root, file), 'utf8').split('\n').map((line, index) => `${index + 1}: ${line}`).join('\n')}`).join('\n\n');
  const list = statements.map((statement, index) => `${index + 1}. ${statement.text.replace(/\s+/g, ' ')}${statement.cites === undefined ? '' : `  [cites ${statement.cites.map((cite) => `${cite.file}:${cite.line}`).join(', ')}]`}`).join('\n');
  const prompt = fs.readFileSync(path.join(here, 'judge.md'), 'utf8').replaceAll('{{NONCE}}', nonce).replace('{{SOURCE}}', () => source).replace('{{STATEMENTS}}', () => list);
  const reply = await ask(prompt, judgeModel, usage);
  const parsed = reply.ok ? lastJson(reply.text) : undefined;
  if (parsed?.nonce !== nonce || !Array.isArray(parsed.statements)) return undefined;
  return new Map(parsed.statements.map((item) => [item.n, { verdict: item.verdict, relevant: item.relevant, reason: item.reason }]));
}

function walk(root, dir = '') {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(root, path.posix.join(dir, entry.name)) : /\.(?:ts|js|py|go|java|rb|php|cs|kt|json|mod|txt)$/.test(entry.name) ? [path.posix.join(dir, entry.name)] : []);
}

const ratio = (part, whole) => (whole === 0 ? null : Number((part / whole).toFixed(4)));
/** Separate measures. They answer different questions and are never combined into one. */
function measure(results) {
  const statements = results.flatMap((result) => result.statements);
  const facts = results.flatMap((result) => result.facts);
  const published = statements.filter((item) => item.stage === 'published' && item.verdict !== 'not judged');
  const written = statements.filter((item) => item.verdict !== 'not judged');
  const share = (list, ...verdicts) => ratio(list.filter((item) => verdicts.includes(item.verdict)).length, list.length);
  const dropped = (stage) => { const list = written.filter((item) => item.stage === stage); return { count: statements.filter((item) => item.stage === stage).length, judgedCorrect: list.filter((item) => item.verdict === 'correct').length }; };
  const found = (kind) => { const list = facts.filter((fact) => kind === undefined || fact.kind === kind); return { found: list.filter((fact) => fact.found).length, expected: list.length, recall: ratio(list.filter((fact) => fact.found).length, list.length) }; };
  const calls = (stage) => { const list = results.flatMap((result) => result.usage[stage]); const sum = (key) => list.reduce((total, call) => total + call[key], 0); return { calls: list.length, failed: list.filter((call) => !call.ok).length, inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), costUsd: Number(sum('costUsd').toFixed(4)), meanSeconds: list.length === 0 ? null : Number((sum('seconds') / list.length).toFixed(1)) }; };
  return {
    publishedStatements: published.length, notJudged: statements.length - written.length,
    factualPrecision: { published: share(published, 'correct'), asWritten: share(written, 'correct') },
    contradictionRate: { published: share(published, 'false'), asWritten: share(written, 'false') },
    overstatedRate: { published: share(published, 'overstated'), asWritten: share(written, 'overstated') },
    unsupportedRate: { published: share(published, 'unsupported'), asWritten: share(written, 'unsupported') },
    citationRelevance: ratio(published.filter((item) => item.relevant === true).length, published.length),
    expectedFacts: found(), businessRules: found('rule'), authorization: found('auth'),
    trapsStated: results.flatMap((result) => result.traps.map((trap) => `${result.name}/${trap}`)),
    rejected: { byCode: dropped('consistency'), byModel: dropped('verification') },
    questionsRaised: results.reduce((total, result) => total + result.questions.length, 0),
    surfaceFailures: { failed: results.reduce((total, result) => total + result.failures.length, 0), of: results.reduce((total, result) => total + result.surfaces, 0) },
    writingAndChecking: calls('writing'), judging: calls('judging'),
  };
}

const cli = await sh('claude', ['--version'], os.tmpdir());
if (cli.error !== null) {
  process.stderr.write('BLOCKED: the `claude` CLI is not available, so nothing was measured.\n');
  process.exit(3);
}
const settled = await Promise.all(only.map((name) => runCase(name).catch((error) => ({ name, blocked: String(error) }))));
const blocked = settled.filter((result) => result.blocked !== undefined);
const results = settled.filter((result) => result.blocked === undefined);
const reached = results.filter((result) => result.usage.writing.some((call) => call.ok));
for (const item of blocked) process.stderr.write(`BLOCKED ${item.name}: ${item.blocked}\n`);
if (reached.length === 0) {
  process.stderr.write(`BLOCKED: no model reply was received, so nothing was measured. ${results.flatMap((result) => result.failures)[0] ?? ''}\n`);
  process.exit(3);
}
const git = await sh('git', ['rev-parse', 'HEAD'], repo);
const report = {
  run: { date: new Date().toISOString(), docugen: ENGINE_VERSION, commit: git.stdout.trim(), backend: cli.stdout.trim(), modelAsked: model ?? 'default', modelsUsed: [...new Set(results.flatMap((result) => result.usage.writing.flatMap((call) => call.models)))], judge: judgeModel ?? 'default', prompts: [...new Set(results.map((result) => result.promptVersion).filter(Boolean))], cases: results.map((result) => result.name), blocked },
  measures: measure(results),
  cases: Object.fromEntries(results.map((result) => [result.name, { measures: measure([result]), missedFacts: result.facts.filter((fact) => !fact.found), failures: result.failures, questions: result.questions, statements: result.statements }])),
};
const out = option('--out');
if (out !== undefined) fs.writeFileSync(path.resolve(out), `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ run: report.run, measures: report.measures }, null, 2)}\n`);
