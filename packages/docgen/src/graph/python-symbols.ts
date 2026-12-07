import fs from 'node:fs/promises';
import path from 'node:path';
import fg from '../util/glob.js';
import { loadGrammar } from '../parse/tree-sitter.js';
import { compareStrings } from '../util/sort.js';
import { toPosix } from '../util/paths.js';
import { EvidenceGraphBuilder } from './builder.js';
import { graphEdgeId, graphNodeId } from './ids.js';
import { readPythonModule } from './python-module.js';
import type { PythonExpression, PythonModule, PythonSymbol } from './python-module.js';
import type { EvidenceGraph, GraphNode, GraphProvenance } from './types.js';

interface PythonResolutionContext {
  readonly modules: readonly PythonModule[];
  readonly moduleByFile: ReadonlyMap<string, PythonModule>;
  readonly filesByModuleName: ReadonlyMap<string, readonly string[]>;
  readonly outputFiles?: ReadonlySet<string>;
}

function emitsModule(context: PythonResolutionContext, file: string): boolean {
  return context.outputFiles === undefined || context.outputFiles.has(file);
}

function provenance(file: string, line: number, column = 1): GraphProvenance {
  return {
    origin: 'extracted',
    extractionMethods: ['ast'],
    certainty: 'high',
    evidence: [{ file, line, column }],
  };
}

function moduleNames(file: string): readonly string[] {
  const withoutExtension = file.replace(/\.py$/, '');
  const canonical = withoutExtension.endsWith('/__init__')
    ? withoutExtension.slice(0, -'/__init__'.length)
    : withoutExtension;
  const names = [canonical.replaceAll('/', '.')];
  if (canonical.startsWith('src/')) names.push(canonical.slice('src/'.length).replaceAll('/', '.'));
  return [...new Set(names.filter((name) => name.length > 0))];
}

function moduleNameIndex(files: readonly string[]): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>();
  for (const file of files) {
    for (const name of moduleNames(file)) {
      const matches = result.get(name) ?? [];
      matches.push(file);
      result.set(name, matches);
    }
  }
  return new Map(
    [...result].map(([name, matches]) => [name, [...new Set(matches)].sort(compareStrings)]),
  );
}

function resolveModuleFile(
  sourceFile: string,
  specifier: string,
  context: PythonResolutionContext,
): string | undefined {
  const leadingDots = /^\.+/.exec(specifier)?.[0].length ?? 0;
  let name: string;
  if (leadingDots === 0) {
    name = specifier;
  } else {
    const sourceNames = moduleNames(sourceFile);
    const sourceName = sourceNames.at(-1) ?? '';
    const packageParts = sourceFile.endsWith('/__init__.py')
      ? sourceName.split('.').filter(Boolean)
      : sourceName.split('.').slice(0, -1);
    const keep = Math.max(0, packageParts.length - (leadingDots - 1));
    const suffix = specifier.slice(leadingDots);
    name = [...packageParts.slice(0, keep), ...suffix.split('.').filter(Boolean)].join('.');
  }
  const matches = context.filesByModuleName.get(name) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

function scopeVisible(candidate: PythonSymbol, caller: PythonSymbol): boolean {
  const bodyScope = [...caller.scope, caller.name];
  return (
    candidate.scope.length <= bodyScope.length &&
    candidate.scope.every((part, index) => bodyScope[index] === part)
  );
}

function resolveLocal(module: PythonModule, caller: PythonSymbol, name: string): PythonSymbol | undefined {
  const matches = module.symbols
    .filter((symbol) => symbol.name === name && scopeVisible(symbol, caller))
    .sort((a, b) => b.scope.length - a.scope.length || compareStrings(a.id, b.id));
  const best = matches[0];
  if (best === undefined || matches[1]?.scope.length === best.scope.length) return undefined;
  return best;
}

function topLevelSymbol(module: PythonModule, name: string): PythonSymbol | undefined {
  const matches = module.symbols.filter((symbol) => symbol.scope.length === 0 && symbol.name === name);
  return matches.length === 1 ? matches[0] : undefined;
}

function resolveExported(
  file: string,
  name: string,
  context: PythonResolutionContext,
  seen: ReadonlySet<string> = new Set(),
): PythonSymbol | undefined {
  const key = `${file}#${name}`;
  if (seen.has(key) || seen.size >= 16) return undefined;
  const module = context.moduleByFile.get(file);
  if (module === undefined) return undefined;
  const direct = topLevelSymbol(module, name);
  if (direct !== undefined && !direct.name.startsWith('_')) return direct;
  const binding = module.imports.get(name);
  if (binding?.importedName === undefined) return undefined;
  const targetFile = resolveModuleFile(file, binding.moduleSpecifier, context);
  return targetFile === undefined
    ? undefined
    : resolveExported(targetFile, binding.importedName, context, new Set(seen).add(key));
}

function resolveImported(
  module: PythonModule,
  localName: string,
  context: PythonResolutionContext,
): PythonSymbol | undefined {
  const binding = module.imports.get(localName);
  if (binding?.importedName === undefined) return undefined;
  const targetFile = resolveModuleFile(module.file, binding.moduleSpecifier, context);
  return targetFile === undefined
    ? undefined
    : resolveExported(targetFile, binding.importedName, context);
}

function resolveIdentifier(
  module: PythonModule,
  caller: PythonSymbol,
  name: string,
  context: PythonResolutionContext,
): PythonSymbol | undefined {
  if (caller.localNames.has(name)) return undefined;
  return resolveLocal(module, caller, name) ?? resolveImported(module, name, context);
}

function enclosingClass(module: PythonModule, caller: PythonSymbol): PythonSymbol | undefined {
  for (let length = caller.scope.length; length > 0; length -= 1) {
    const qualified = caller.scope.slice(0, length).join('.');
    const symbol = module.symbols.find(
      (candidate) => candidate.kind === 'class' && candidate.qualifiedName === qualified,
    );
    if (symbol !== undefined) return symbol;
  }
  return undefined;
}

function resolveAttribute(
  module: PythonModule,
  caller: PythonSymbol,
  expression: PythonExpression,
  context: PythonResolutionContext,
): PythonSymbol | undefined {
  const object = expression.object;
  const attribute = expression.attribute;
  if (object === undefined || attribute === undefined) return undefined;
  if (object.type === 'identifier' && (object.text === 'self' || object.text === 'cls')) {
    const owner = enclosingClass(module, caller);
    if (owner === undefined) return undefined;
    const matches = module.symbols.filter(
      (symbol) => symbol.scope.join('.') === owner.qualifiedName && symbol.name === attribute,
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (object.type !== 'identifier' || object.text === undefined) return undefined;
  const binding = module.imports.get(object.text);
  if (binding?.importedName !== undefined) return undefined;
  const targetFile =
    binding === undefined ? undefined : resolveModuleFile(module.file, binding.moduleSpecifier, context);
  return targetFile === undefined ? undefined : resolveExported(targetFile, attribute, context);
}

function addPythonNodes(builder: EvidenceGraphBuilder, modules: readonly PythonModule[]): void {
  for (const module of modules) {
    const fileId = graphNodeId('file', module.file);
    builder.addNode({ id: fileId, kind: 'file', label: module.file, provenance: provenance(module.file, 1) });
    const byQualified = new Map(module.symbols.map((symbol) => [symbol.qualifiedName, symbol]));
    for (const symbol of module.symbols) {
      const source = provenance(symbol.file, symbol.line, symbol.column);
      builder.addNode({
        id: symbol.id,
        kind: 'symbol',
        label: symbol.qualifiedName,
        provenance: source,
        properties: {
          symbolKind: symbol.kind,
          name: symbol.name,
          language: 'python',
          parserBackend: 'tree-sitter',
          exportedNames: symbol.scope.length === 0 && !symbol.name.startsWith('_') ? [symbol.name] : [],
          isAsync: symbol.isAsync,
        },
      });
      builder.addEdge({
        id: graphEdgeId('defined-in', symbol.id, fileId),
        kind: 'defined-in',
        from: symbol.id,
        to: fileId,
        provenance: source,
      });
      const parent = byQualified.get(symbol.scope.join('.'));
      if (parent !== undefined) {
        builder.addEdge({
          id: graphEdgeId('contains', parent.id, symbol.id),
          kind: 'contains',
          from: parent.id,
          to: symbol.id,
          provenance: source,
        });
      }
    }
  }
}

function addPythonInheritance(builder: EvidenceGraphBuilder, context: PythonResolutionContext): void {
  for (const module of context.modules) {
    if (!emitsModule(context, module.file)) continue;
    for (const symbol of module.symbols) {
      if (symbol.kind !== 'class') continue;
      for (const base of symbol.superclasses) {
        let target: PythonSymbol | undefined;
        if (base.type === 'identifier' && base.text !== undefined) {
          target = topLevelSymbol(module, base.text) ?? resolveImported(module, base.text, context);
        } else if (base.type === 'attribute') {
          const fakeCaller = symbol;
          target = resolveAttribute(module, fakeCaller, base, context);
        }
        if (target === undefined || target.kind !== 'class' || target.id === symbol.id) continue;
        builder.addEdge({
          id: graphEdgeId('extends', symbol.id, target.id),
          kind: 'extends',
          from: symbol.id,
          to: target.id,
          provenance: provenance(module.file, base.line, base.column),
        });
      }
    }
  }
}

function addPythonCalls(builder: EvidenceGraphBuilder, context: PythonResolutionContext): void {
  for (const module of context.modules) {
    if (!emitsModule(context, module.file)) continue;
    for (const { caller, callee } of module.calls) {
      const target = resolvePythonExpression(module, caller, callee, context);
      if (target === undefined || target.id === caller.id) continue;
      const kind = target.kind === 'class' ? 'instantiates' : 'calls';
      builder.addEdge({
        id: graphEdgeId(kind, caller.id, target.id),
        kind,
        from: caller.id,
        to: target.id,
        provenance: provenance(module.file, callee.line, callee.column),
      });
    }
  }
}

const PYTHON_MODEL_OPERATIONS: ReadonlySet<string> = new Set([
  'add',
  'aggregate',
  'all',
  'bulk_create',
  'count',
  'create',
  'delete',
  'exclude',
  'filter',
  'first',
  'get',
  'get_or_create',
  'last',
  'order_by',
  'select_related',
  'update',
  'update_or_create',
]);

const SQLALCHEMY_MODEL_OPERATIONS: ReadonlySet<string> = new Set([
  'delete',
  'insert',
  'select',
  'update',
]);

function pythonSchemaCandidates(graph: EvidenceGraph, symbol: PythonSymbol): readonly GraphNode[] {
  const key = symbol.name.toLocaleLowerCase('en-US');
  return graph.nodes.filter((node) => {
    if (node.kind !== 'schema') return false;
    if (!node.provenance.evidence.some((ref) => ref.file === symbol.file)) return false;
    const modelName = typeof node.properties?.modelName === 'string' ? node.properties.modelName : undefined;
    return [node.label, modelName]
      .filter((value): value is string => value !== undefined)
      .some((value) => value.toLocaleLowerCase('en-US') === key);
  });
}

function resolvePythonExpression(
  module: PythonModule,
  caller: PythonSymbol,
  expression: PythonExpression,
  context: PythonResolutionContext,
): PythonSymbol | undefined {
  if (expression.type === 'identifier' && expression.text !== undefined) {
    return resolveIdentifier(module, caller, expression.text, context);
  }
  if (expression.type === 'attribute') return resolveAttribute(module, caller, expression, context);
  return undefined;
}

function addPythonDatabaseReference(args: {
  readonly builder: EvidenceGraphBuilder;
  readonly graph: EvidenceGraph;
  readonly caller: PythonSymbol;
  readonly model: PythonSymbol;
  readonly operation: string;
  readonly orm: 'django-or-sqlalchemy' | 'sqlalchemy';
  readonly sourceNode: PythonExpression;
}): void {
  const candidates = pythonSchemaCandidates(args.graph, args.model);
  const source = {
    file: args.caller.file,
    line: args.sourceNode.line,
    column: args.sourceNode.column,
  };
  if (candidates.length !== 1) {
    if (candidates.length > 1) {
      args.builder.addGap({
        extractor: 'symbol',
        kind: 'database-model-ambiguous',
        message: `Python model '${args.model.name}' matched ${candidates.length} schema nodes from ${args.model.file}.`,
        source,
      });
    }
    return;
  }
  const target = candidates[0];
  if (target === undefined) return;
  args.builder.addEdge({
    id: graphEdgeId(
      'references',
      args.caller.id,
      target.id,
      `database:${args.orm}:${args.operation}`,
    ),
    kind: 'references',
    from: args.caller.id,
    to: target.id,
    provenance: {
      origin: 'extracted',
      extractionMethods: ['ast'],
      certainty: target.provenance.certainty === 'high' ? 'high' : 'low',
      evidence: [source],
    },
    properties: {
      referenceKind: 'database-access',
      orm: args.orm,
      operation: args.operation,
      model: args.model.name,
    },
  });
}

function addPythonDatabaseEdges(
  builder: EvidenceGraphBuilder,
  graph: EvidenceGraph,
  context: PythonResolutionContext,
): void {
  for (const module of context.modules) {
    if (!emitsModule(context, module.file)) continue;
    for (const { caller, callee: expression, firstArgument } of module.calls) {
      // `Model.objects.filter(...)` / `Model.query.get(...)`
      const operation = expression.type === 'attribute' ? expression.attribute : undefined;
      if (operation !== undefined && PYTHON_MODEL_OPERATIONS.has(operation)) {
        const manager = expression.object;
        if (manager?.type === 'attribute') {
          const managerName = manager.attribute;
          const modelExpression = manager.object;
          if ((managerName === 'objects' || managerName === 'query') && modelExpression !== undefined) {
            const model = resolvePythonExpression(module, caller, modelExpression, context);
            if (model?.kind === 'class') {
              addPythonDatabaseReference({
                builder,
                graph,
                caller,
                model,
                operation,
                orm: 'django-or-sqlalchemy',
                sourceNode: modelExpression,
              });
            }
          }
        }
      }

      // `select(Model)` with `select` imported from sqlalchemy.
      const name = expression.type === 'identifier' ? expression.text : undefined;
      if (name !== undefined && SQLALCHEMY_MODEL_OPERATIONS.has(name)) {
        const binding = module.imports.get(name);
        if (
          binding?.importedName === name &&
          (binding.moduleSpecifier === 'sqlalchemy' || binding.moduleSpecifier.startsWith('sqlalchemy.')) &&
          firstArgument !== undefined
        ) {
          const model = resolvePythonExpression(module, caller, firstArgument, context);
          if (model?.kind === 'class') {
            addPythonDatabaseReference({
              builder,
              graph,
              caller,
              model,
              operation: name,
              orm: 'sqlalchemy',
              sourceNode: firstArgument,
            });
          }
        }
      }
    }
  }
}

function addPythonExtractedLinks(
  builder: EvidenceGraphBuilder,
  graph: EvidenceGraph,
  context: PythonResolutionContext,
): void {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const edge of graph.edges) {
    if (edge.kind !== 'handled-by' && edge.kind !== 'implemented-by') continue;
    const target = nodeById.get(edge.to);
    if (target?.kind !== 'file') continue;
    const module = context.moduleByFile.get(target.label);
    const evidence = edge.provenance.evidence.find((item) => item.file === target.label);
    if (module === undefined || evidence?.line === undefined) continue;
    const candidates = module.symbols.filter(
      (symbol) =>
        symbol.kind !== 'class' &&
        symbol.fullStartLine <= (evidence.line as number) &&
        symbol.line >= (evidence.line as number),
    );
    if (candidates.length !== 1) continue;
    const symbol = candidates[0];
    if (symbol === undefined) continue;
    builder.addEdge({
      id: graphEdgeId(edge.kind, edge.from, symbol.id, 'resolved-python-symbol'),
      kind: edge.kind,
      from: edge.from,
      to: symbol.id,
      provenance: edge.provenance,
      properties: { resolution: 'symbol', language: 'python' },
    });
  }
}

export interface PythonSymbolOptions {
  readonly graph: EvidenceGraph;
  readonly root: string;
  readonly exclude: readonly string[];
  readonly partitionFiles?: ReadonlySet<string>;
}

/**
 * Add Python symbol evidence using the official tree-sitter Python grammar,
 * compiled to WebAssembly (`grammars/python.wasm`). Each file is parsed once,
 * read into plain data by `python-module.ts`, and its tree freed; names are
 * then resolved across modules from that data.
 */
export async function enrichGraphWithPythonSymbols(options: PythonSymbolOptions): Promise<EvidenceGraph> {
  const files = (
    await fg(['**/*.py'], {
      cwd: options.root,
      ignore: [...options.exclude],
      onlyFiles: true,
      followSymbolicLinks: false,
    })
  )
    .map(toPosix)
    .sort(compareStrings);

  // Most repositories in a mixed fleet are not Python projects. Avoid loading
  // and initialising the grammar when this adapter has nothing to do.
  if (files.length === 0) return options.graph;

  await loadGrammar('python');
  const modules: PythonModule[] = [];
  const syntaxErrors: { readonly file: string; readonly line: number; readonly column: number }[] = [];
  for (const file of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(options.root, file), 'utf8');
    } catch (error) {
      // A disappearing file is handled consistently with the other static analyzers;
      // parser and adapter failures are deliberately not swallowed.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    // Calls and local bindings are only read where edges are emitted; every
    // module still contributes its definitions and imports to name resolution.
    const readCalls = options.partitionFiles === undefined || options.partitionFiles.has(file);
    const reading = readPythonModule(file, contents, readCalls);
    if ('syntaxError' in reading) {
      syntaxErrors.push({ file, ...reading.syntaxError });
      continue;
    }
    modules.push(reading.module);
  }

  const builder = new EvidenceGraphBuilder();
  for (const node of options.graph.nodes) builder.addNode(node);
  for (const edge of options.graph.edges) builder.addEdge(edge);
  for (const gap of options.graph.gaps) builder.addGap(gap);
  for (const error of syntaxErrors) {
    if (options.partitionFiles !== undefined && !options.partitionFiles.has(error.file)) continue;
    builder.addGap({
      extractor: 'symbol',
      kind: 'python-syntax-error',
      message: 'Python symbol indexing skipped this file because Tree-sitter found invalid syntax.',
      source: { file: error.file, line: error.line, column: error.column },
    });
  }

  const context: PythonResolutionContext = {
    modules,
    moduleByFile: new Map(modules.map((module) => [module.file, module])),
    filesByModuleName: moduleNameIndex(files),
    ...(options.partitionFiles === undefined ? {} : { outputFiles: options.partitionFiles }),
  };
  addPythonNodes(
    builder,
    options.partitionFiles === undefined
      ? modules
      : modules.filter((module) => options.partitionFiles?.has(module.file) === true),
  );
  addPythonExtractedLinks(builder, options.graph, context);
  addPythonInheritance(builder, context);
  addPythonCalls(builder, context);
  addPythonDatabaseEdges(builder, options.graph, context);
  return builder.build();
}
