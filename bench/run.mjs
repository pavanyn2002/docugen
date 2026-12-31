#!/usr/bin/env node
/**
 * Accuracy suite: run docgen on pinned public repositories and compare what it
 * extracted with independent ground truth.
 *
 *   node bench/run.mjs [--only mealie,gitea] [--manifest <file>] [--cache <dir>] [--cli <path to dist/cli.js>] [--json]
 *
 * Needs network (to clone), git and python3. Safety:
 * - Targets are cloned into the cache directory and never built, installed or run.
 * - docgen runs with --no-config-exec, so no config file from a target executes.
 * - Truth scripts are this repository's own files, run with `python3 -I`; they
 *   parse the target with Python's `ast` (or read it as text) and never import it
 *   (sqlite_columns.py opens a committed SQLite file read-only and reads its schema).
 *
 * Exit code 1 when any measured value is below the manifest's minimum.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcile } from './reconcile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const only = option('--only')?.split(',').map((name) => name.trim()).filter((name) => name !== '');
const cache = path.resolve(option('--cache', path.join(os.tmpdir(), 'docugen-bench')));
const cli = path.resolve(option('--cli', path.join(here, '..', 'packages', 'docgen', 'dist', 'cli.js')));
const asJson = args.includes('--json');
const OUT_DIR = 'docs/docugen-bench';

const manifest = JSON.parse(fs.readFileSync(path.resolve(option('--manifest', path.join(here, 'manifest.json'))), 'utf8'));
// A name that matches nothing would otherwise run no check and exit 0.
const unknown = (only ?? []).filter((name) => !manifest.repositories.some((repo) => repo.name === name));
if (unknown.length > 0 || only?.length === 0) {
  process.stderr.write(`No repository named ${unknown.join(', ') || '(empty)'} in the manifest. Known: ${manifest.repositories.map((repo) => repo.name).join(', ')}\n`);
  process.exit(2);
}
const log = (message) => { if (!asJson) process.stderr.write(`${message}\n`); };
const run = (command, argv, cwd) => execFileSync(command, argv, { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

/** Clone (shallow, at the pinned commit) once; reuse afterwards. */
function checkout(repo) {
  const dir = path.join(cache, repo.name);
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(dir, { recursive: true });
    run('git', ['init', '-q'], dir);
    run('git', ['remote', 'add', 'origin', repo.url], dir);
  }
  const head = (() => { try { return run('git', ['rev-parse', 'HEAD'], dir).trim(); } catch { return ''; } })();
  if (head !== repo.commit) {
    log(`  fetching ${repo.name}@${repo.commit.slice(0, 12)}`);
    run('git', ['fetch', '-q', '--depth', '1', 'origin', repo.commit], dir);
    run('git', ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--force', repo.commit], dir);
  }
  return dir;
}

function extract(dir) {
  const started = Date.now();
  run(process.execPath, [cli, '--no-config-exec', '--cwd', dir, '--quiet', 'extract', '--out', OUT_DIR], dir);
  const seconds = (Date.now() - started) / 1000;
  const snapshot = JSON.parse(fs.readFileSync(path.join(dir, OUT_DIR, 'snapshot.json'), 'utf8'));
  return { snapshot, seconds };
}

/** Truth scripts whose first argument is a spec file rather than the repository. */
const SPEC_SCRIPTS = new Set(['openapi_operations.py', 'openapi_yaml_operations.py']);

/**
 * A check's truth may live in another repository (`truthRepository`: a
 * project's separately published API documentation); it is checked out
 * beside the target the same way and only read.
 */
function truth(check, dir, repo) {
  const [script, ...rest] = check.truth;
  const specDir = check.truthRepository === undefined ? dir : checkout({ name: `${repo.name}-truth`, ...check.truthRepository });
  const argv = ['-I', path.join(here, 'truth', script), ...(SPEC_SCRIPTS.has(script) ? [path.join(specDir, rest[0]), ...rest.slice(1)] : [dir, ...rest])];
  return JSON.parse(run('python3', argv, here));
}

// Django and Flask parameters (`<pk>`, `<int:pk>`), then every brace form, so a constraint such as `{id:int}` or `{id:[0-9]+}` (gorilla/mux, chi,
// ASP.NET; the pattern may hold `:` and one level of braces) is never read as an Express `:param`,
// and `{*slug}` / `{id?}` stay one segment. Then `:name` and `*name` (a named catch-all).
const normalisePath = (value) => value
  .replace(/<(?:[\w.]+(?:\([^()]*\))?:)?\w+>/g, '{}')
  .replace(/\[\[?(?:\.\.\.)?[\w-]+\]\]?/g, '{}')
  .replace(/\{\w+:(?:[^{}]|\{[^{}]*\})*\}/g, '{}')
  .replace(/\{[^{}]+\}/g, '{}')
  .replace(/[:*](\w+)\??/g, '{}')
  .replace(/\/+$/, '') || '/';
/** Rails optional segments: `/(/locale/:locale)/api/x` is served as `/api/x` too. */
const withoutOptional = (value) => {
  let previous;
  let current = value;
  do {
    previous = current;
    current = current.replace(/\([^()]*\)/g, '');
  } while (current !== previous);
  return current.replace(/\/{2,}/g, '/');
};
/** Every path a route with Rails optional parts is served at. */
const optionalForms = (value) => {
  const group = /\(([^()]*)\)/.exec(value);
  if (group === null) return [value];
  const [before, after] = [value.slice(0, group.index), value.slice(group.index + group[0].length)];
  return [...optionalForms(before + after), ...(group[1] === '.:format' ? [] : optionalForms(before + group[1] + after))];
};
const ratio = (part, whole) => (whole === 0 ? 1 : part / whole);

/**
 * gRPC checks score one kind of entry each: `grpc-rpcs` the RPC methods,
 * `grpc-http-bindings` the HTTP routes transcoded from google.api.http
 * options (their source is the .proto file). `fastapi-routes` reads HTTP
 * operations only, so WebSocket and Socket.IO entries are not scored against it.
 * Other kinds score every entry.
 */
const NON_HTTP = new Set(['RPC', 'WS', 'EVENT']);
const KIND_SCOPE = {
  'fastapi-routes': (facts) => !NON_HTTP.has(facts.method),
  'grpc-rpcs': (facts) => facts.method === 'RPC',
  'grpc-http-bindings': (facts) => !NON_HTTP.has(facts.method) && facts.file.endsWith('.proto'),
};

function measureEndpoints(snapshot, expected, check, dir) {
  // `optionalSegments: "omit"` compares Rails routes in the form without their optional groups;
  // `endpointPaths` keeps only extracted routes under a path prefix (the part of the app a spec covers).
  // `ignoreCase`: ASP.NET Core matches paths without regard to case.
  const folded = (value) => (check.ignoreCase === true ? value.toLowerCase() : value);
  const pathOf = (value) => folded(normalisePath(check.optionalSegments === 'omit' ? withoutOptional(value) : value));
  const inScope = Object.values(snapshot.endpoints ?? {})
    .filter((facts) => check.endpointFiles === undefined || facts.file.startsWith(check.endpointFiles))
    .filter((facts) => check.endpointPaths === undefined || pathOf(facts.path).startsWith(check.endpointPaths))
    .filter(KIND_SCOPE[check.kind] ?? (() => true));
  // An OpenAPI document describes only what its server publishes: routes under
  // its base path that the code does not hide from it. Routes the code itself
  // marks hidden (@ApiExcludeEndpoint, include_in_schema=False, ...) and routes
  // outside the base path cannot be in the spec, so they are counted
  // separately instead of being scored as false positives.
  // The spec's base path: openapi_operations.py takes `<spec> [base]`, openapi_union.py `<base> <spec>...`.
  const specBase = check.kind !== 'openapi-operations' ? '' : (check.truth[0] === 'openapi_union.py' ? check.truth[1] : check.truth[2]) ?? '';
  const outsideBase = (facts) => specBase !== '' && facts.path !== specBase && !facts.path.startsWith(`${specBase}/`);
  const hidden = check.kind === 'openapi-operations' ? inScope.filter((facts) => facts.specExcluded === true && !outsideBase(facts)) : [];
  const outside = check.kind === 'openapi-operations' ? inScope.filter((facts) => outsideBase(facts) && !facts.path.includes('${')) : [];
  // A route whose path holds an expression docgen could not evaluate (`/${RouteKey.ASSET}/x`)
  // is reported, but cannot be compared: it is counted on its own, never as a match.
  const unresolved = inScope.filter((facts) => facts.path.includes('${'));
  const extracted = inScope.filter((facts) => !hidden.includes(facts) && !outside.includes(facts) && !unresolved.includes(facts));
  const got = new Map();
  for (const facts of extracted) got.set(`${facts.method} ${pathOf(facts.path)}`, facts);
  const want = new Map(expected.map((item) => [`${item.method} ${folded(normalisePath(item.path))}`, item]));
  const matched = [...want.keys()].filter((key) => got.has(key));
  const missing = [...want.keys()].filter((key) => !got.has(key));
  const unexpected = [...got.keys()].filter((key) => !want.has(key));
  const source = new Map();
  const writtenIn = (key, text) => {
    const file = path.join(dir, got.get(key).file);
    if (!source.has(file)) source.set(file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    return source.get(file).includes(text);
  };
  // `/articles/me(/:status)` was compared as `/articles/me`; the reference may list the longer form too.
  const alternates = new Map([...got].flatMap(([key, facts]) => optionalForms(facts.path)
    .map((form) => [`${facts.method} ${normalisePath(form)}`, key])
    .filter(([form]) => form !== key)));
  const sorted = reconcile({ missing, unexpected, alternates, matched: matched.length, listed: extracted.length, extracted: got.size, unresolved: unresolved.length, writtenIn });
  const result = {
    'endpoints.truth': want.size,
    'endpoints.extracted': got.size,
    'endpoints.matched': matched.length,
    'endpoints.precision': ratio(matched.length, got.size),
    'endpoints.recall': ratio(matched.length, want.size),
    missing: missing.slice(0, 10),
    unexpected: unexpected.slice(0, 10),
    reconciled: sorted,
    ...(check.kind === 'openapi-operations' ? {
      'endpoints.hiddenFromSpec': hidden.length,
      'endpoints.outsideSpecBase': outside.length,
      ...(unresolved.length > 0 ? { 'endpoints.unresolved': unresolved.length, unresolved: unresolved.map((facts) => `${facts.method} ${facts.path}`).sort().slice(0, 10) } : {}),
      ...(outside.length > 0 ? { outsideSpecBase: outside.map((facts) => `${facts.method} ${facts.path}`).sort().slice(0, 10) } : {}),
    } : {}),
  };
  if (check.measure.includes('guards')) {
    const exact = matched.filter((key) => {
      const a = [...(want.get(key).guards ?? [])].sort().join('\0');
      const b = [...got.get(key).guards].sort().join('\0');
      return a === b;
    });
    result['guards.exact'] = ratio(exact.length, matched.length);
    // An empty truth would match an empty extraction, so its size is reported and can be given a minimum.
    result['guards.truth'] = [...want.values()].filter((item) => (item.guards ?? []).length > 0).length;
    // Routes per guard, found on the same route by both sides: `guards.matched.get_admin_user`.
    if (check.measure.includes('guard-names')) {
      for (const name of [...new Set([...want.values()].flatMap((item) => item.guards ?? []))].sort()) {
        result[`guards.matched.${name}`] = matched.filter((key) => want.get(key).guards?.includes(name) && got.get(key).guards.includes(name)).length;
      }
    }
    result.guardMismatches = matched.filter((key) => !exact.includes(key)).slice(0, 10);
  }
  return result;
}

/** Checks scored by `measureColumns`: their truth is `{ tables: { name: [column, ...] } }`. */
const COLUMN_KINDS = new Set(['sqlalchemy-columns', 'sql-ddl-columns', 'sqlite-columns', 'efcore-snapshot-columns', 'rails-annotate-columns']);

/**
 * `tableFiles` limits the measured tables to those read from files under that
 * prefix (the ORM's model sources), so a table docgen also reads from the very
 * SQL file used as truth cannot stand in for one the model reader missed.
 */
function measureColumns(snapshot, expected, check) {
  const tables = new Map(Object.values(snapshot.tables ?? {})
    .filter((facts) => check.tableFiles === undefined || facts.file.startsWith(check.tableFiles))
    .map((facts) => [facts.name, new Set(Object.keys(facts.columns))]));
  let truthColumns = 0;
  let found = 0;
  let extractedOnTruthTables = 0;
  let tablesFound = 0;
  const differences = [];
  for (const [table, columns] of Object.entries(expected.tables)) {
    truthColumns += columns.length;
    const got = tables.get(table);
    if (got === undefined) continue;
    tablesFound += 1;
    extractedOnTruthTables += got.size;
    const hit = columns.filter((column) => got.has(column)).length;
    found += hit;
    if (hit !== columns.length || got.size !== columns.length) {
      differences.push({ table, missing: columns.filter((column) => !got.has(column)), extra: [...got].filter((column) => !columns.includes(column)) });
    }
  }
  return {
    'tables.truth': Object.keys(expected.tables).length,
    'tables.recall': ratio(tablesFound, Object.keys(expected.tables).length),
    'columns.truth': truthColumns,
    'columns.precision': ratio(found, extractedOnTruthTables),
    'columns.recall': ratio(found, truthColumns),
    differences: differences.slice(0, 10),
  };
}

/**
 * Foreign keys as a reader of schema.md sees them: the rows of each table's
 * Relations section whose key that table holds. The snapshot keeps the
 * declarations, not the relationships built from them.
 */
function foreignKeyRows(dir) {
  const rows = [];
  let table;
  let header;
  for (const line of fs.readFileSync(path.join(dir, OUT_DIR, 'schema.md'), 'utf8').split('\n')) {
    const heading = /^### (.+)$/.exec(line);
    if (heading !== null) [table, header] = [heading[1], undefined];
    if (!line.startsWith('|') || table === undefined) {
      if (line.trim() !== '') header = undefined;
      continue;
    }
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim());
    if (header === undefined) {
      header = cells;
      continue;
    }
    if (header[4] !== 'Key' || header[3] !== 'Related row' || cells[0].startsWith('---')) continue;
    const key = /^`(.+?)`(?: → `(.+)`)?$/.exec(cells[4]);
    const prefix = `${table}.`;
    if (key === null || !key[1].startsWith(prefix) || cells[2].startsWith('one-to-many') || cells[3] === '—') continue;
    rows.push({
      id: `${table}(${key[1].slice(prefix.length)})->${cells[1].replaceAll('`', '')}`,
      nullable: { optional: true, required: false }[cells[3]],
      unique: cells[2].startsWith('one-to-one'),
    });
  }
  return rows;
}

function measureForeignKeys(dir, expected) {
  const rows = foreignKeyRows(dir);
  const got = new Map(rows.map((row) => [row.id, row]));
  const want = new Map(expected.foreignKeys.map((key) => [`${key.table}(${key.columns.join(', ')})->${key.target}`, key]));
  const matched = [...want.keys()].filter((id) => got.has(id));
  const wrongNull = matched.filter((id) => (got.get(id).nullable ?? null) !== want.get(id).nullable);
  const wrongUnique = matched.filter((id) => got.get(id).unique !== want.get(id).unique);
  return {
    'foreignKeys.truth': want.size,
    'foreignKeys.listed': rows.length,
    'foreignKeys.precision': ratio(matched.length, rows.length),
    'foreignKeys.recall': ratio(matched.length, want.size),
    'nullability.exact': ratio(matched.length - wrongNull.length, matched.length),
    'cardinality.exact': ratio(matched.length - wrongUnique.length, matched.length),
    missing: [...want.keys()].filter((id) => !got.has(id)).slice(0, 10),
    unexpected: rows.map(({ id }) => id).filter((id) => !want.has(id)).slice(0, 10),
    differences: [...new Set([...wrongNull, ...wrongUnique])].slice(0, 10),
  };
}

const report = [];
let failed = false;
for (const repo of manifest.repositories) {
  if (only !== undefined && !only.includes(repo.name)) continue;
  log(`${repo.name} (${repo.stack})`);
  const dir = checkout(repo);
  const { snapshot, seconds } = extract(dir);
  log(`  extracted in ${seconds.toFixed(1)}s`);
  for (const check of repo.checks) {
    const expected = truth(check, dir, repo);
    const measured = COLUMN_KINDS.has(check.kind)
      ? measureColumns(snapshot, expected, check)
      : check.kind === 'sqlalchemy-foreign-keys'
      ? measureForeignKeys(dir, expected)
      : measureEndpoints(snapshot, check.kind === 'openapi-operations' ? expected.operations : expected.routes, check, dir);
    const below = Object.entries(check.minimum).filter(([key, minimum]) => !(measured[key] >= minimum));
    if (below.length > 0) failed = true;
    report.push({ repository: repo.name, commit: repo.commit, check: check.kind, seconds, measured, below });
    for (const [key, value] of Object.entries(measured)) {
      if (typeof value === 'number') log(`  ${check.kind} ${key.padEnd(20)} ${Number.isInteger(value) ? value : value.toFixed(4)}${check.minimum[key] === undefined ? '' : `  (minimum ${check.minimum[key]})`}`);
    }
    if (measured.reconciled !== undefined) {
      const counts = Object.entries(measured.reconciled).map(([key, value]) => `${key} ${Array.isArray(value) ? value.length : value}`);
      log(`  reconciled: ${counts.join(', ')}`);
    }
    for (const [key, minimum] of below) log(`  BELOW MINIMUM ${key}: ${measured[key]} < ${minimum}`);
    for (const key of ['missing', 'unexpected', 'unresolved', 'outsideSpecBase', 'guardMismatches', 'differences']) {
      if (Array.isArray(measured[key]) && measured[key].length > 0) log(`  ${key}: ${JSON.stringify(measured[key])}`);
    }
  }
}
if (asJson) process.stdout.write(`${JSON.stringify({ ok: !failed, report }, null, 2)}\n`);
process.exit(failed ? 1 : 0);
