#!/usr/bin/env node
/**
 * Compare the module graph docgen builds with independent import truth.
 *
 *   node bench/module-edges.mjs <repository> <python|java|csharp|go> [truth script arguments...]
 *
 * Prints edge precision and recall as JSON, for declared edges and with the
 * ones docgen marks as inferred, plus how the grouped diagram accounts for
 * them. The truth comes from `truth/*_edges.py`, which never see docgen's
 * output. Set PYTHON to use another interpreter: `ast` only parses the syntax
 * of its own version. Nothing is written into the repository.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [repository, language, ...truthArgs] = process.argv.slice(2);
const SCRIPTS = {
  python: 'python_import_edges.py', java: 'java_import_edges.py',
  csharp: 'dotnet_project_edges.py', go: 'go_import_edges.py',
};
if (repository === undefined || SCRIPTS[language] === undefined) {
  process.stderr.write('usage: node bench/module-edges.mjs <repository> <python|java|csharp|go> [truth script arguments...]\n');
  process.exit(2);
}

const root = path.resolve(repository);
const truth = JSON.parse(execFileSync(
  process.env.PYTHON ?? 'python3',
  ['-I', path.join(here, 'truth', SCRIPTS[language]), root, ...truthArgs],
  { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 },
));

const dist = (file) => import(pathToFileURL(path.join(here, '..', 'packages', 'docgen', 'dist', file)).href);
process.env.DOCGEN_NO_CONFIG_EXEC = '1';
const { loadConfig } = await dist('config/load.js');
const { runExtraction } = await dist('pipeline.js');
const { createLogger } = await dist('util/logger.js');
const { buildModuleGraphView } = await dist('render/module-graph.js');
const config = await loadConfig({ root });
const run = await runExtraction({ config, logger: createLogger({ level: 'silent' }), only: ['deps'] });
const deps = run.results.get('deps');

const key = (from, to) => `${from} -> ${to}`;
const entries = deps.entries.filter((entry) => entry.language === language);
const extracted = new Set(entries.flatMap((entry) => entry.imports.map((to) => key(entry.module, to))));
const inferred = new Set(entries.flatMap((entry) => (entry.inferredImports ?? []).map((to) => key(entry.module, to))));
const declared = [...extracted].filter((edge) => !inferred.has(edge));
const expected = new Set(truth.edges.map(([from, to]) => key(from, to)));
const ratio = (part, whole) => (whole === 0 ? 1 : Number((part / whole).toFixed(4)));
const matched = declared.filter((edge) => expected.has(edge)).length;

const view = buildModuleGraphView(deps, config.diagrams.maxNodes);
const between = view.clustered?.edges.reduce((sum, edge) => sum + edge.count, 0);
const { modules, edges, ...rest } = truth;
process.stdout.write(`${JSON.stringify({
  modules: entries.length,
  truthModules: modules.length,
  truthEdges: expected.size,
  declaredEdges: declared.length,
  precision: ratio(matched, declared.length),
  recall: ratio(matched, expected.size),
  inferredEdges: inferred.size,
  missing: [...expected].filter((edge) => !extracted.has(edge)).sort().slice(0, 10),
  unexpected: declared.filter((edge) => !expected.has(edge)).sort().slice(0, 10),
  truthNotes: Object.fromEntries(Object.entries(rest).map(([name, value]) => [name, value.length])),
  diagram: view.clustered === undefined ? { grouped: false, arrows: view.graph.edges.length } : {
    grouped: true, allModules: view.graph.modules.length, allEdges: view.graph.edges.length,
    clusters: view.clustered.clusters.length, arrows: view.clustered.edges.length,
    edgesBetweenClusters: between, edgesInsideClusters: view.graph.edges.length - between, detailDiagrams: view.details.length,
  },
}, null, 2)}\n`);
