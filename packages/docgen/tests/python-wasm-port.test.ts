import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractDjangoEndpoints } from '../src/extract/endpoints/django.js';
import { EvidenceGraphBuilder } from '../src/graph/builder.js';
import { enrichGraphWithPythonSymbols } from '../src/graph/python-symbols.js';
import type { EvidenceGraph } from '../src/graph/types.js';

/**
 * The Python symbol graph and the Django `@api_view` reader parse with the
 * WebAssembly tree-sitter grammar and free each tree once the file is read.
 * These tests pin what has to survive that: everything read from a tree is
 * copied out before it is freed (decorators, nesting, call sites, local
 * bindings, positions), and a file that does not parse is still reported.
 */

const created: string[] = [];

async function makeRepo(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-python-wasm-'));
  created.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(root, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents, 'utf8');
  }
  return root;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function symbols(files: Readonly<Record<string, string>>): Promise<EvidenceGraph> {
  const root = await makeRepo(files);
  return enrichGraphWithPythonSymbols({ graph: new EvidenceGraphBuilder().build(), root, exclude: [] });
}

function symbolNode(graph: EvidenceGraph, id: string) {
  return graph.nodes.find((node) => node.id === id);
}

function edges(graph: EvidenceGraph, kind: string): string[] {
  return graph.edges
    .filter((edge) => edge.kind === kind)
    .map((edge) => `${edge.from} -> ${edge.to} @${edge.provenance.evidence[0]?.line}:${edge.provenance.evidence[0]?.column}`)
    .sort();
}

describe('Python symbols read from WebAssembly trees', () => {
  it('keeps decorated and nested definitions, with their positions and async flag', async () => {
    const graph = await symbols({
      'app/service.py': [
        'def factory():',
        '    class Inner:',
        '        @staticmethod',
        '        @cached(ttl=5)',
        '        async def load(self):',
        '            return self.parse()',
        '',
        '        def parse(self):',
        '            def helper():',
        '                return 1',
        '            return helper()',
        '    return Inner',
      ].join('\n'),
    });

    const load = symbolNode(graph, 'symbol:app/service.py#method:factory.Inner.load');
    expect(load?.provenance.evidence[0]).toEqual({ file: 'app/service.py', line: 5, column: 9 });
    expect(load?.properties).toMatchObject({ symbolKind: 'method', isAsync: true, exportedNames: [] });
    expect(symbolNode(graph, 'symbol:app/service.py#class:factory.Inner')?.properties).toMatchObject({ symbolKind: 'class', isAsync: false });
    expect(symbolNode(graph, 'symbol:app/service.py#function:factory.Inner.parse.helper')?.properties).toMatchObject({ symbolKind: 'function' });
    expect(edges(graph, 'contains')).toEqual([
      'symbol:app/service.py#class:factory.Inner -> symbol:app/service.py#method:factory.Inner.load @5:9',
      'symbol:app/service.py#class:factory.Inner -> symbol:app/service.py#method:factory.Inner.parse @8:9',
      'symbol:app/service.py#function:factory -> symbol:app/service.py#class:factory.Inner @2:5',
      'symbol:app/service.py#method:factory.Inner.parse -> symbol:app/service.py#function:factory.Inner.parse.helper @9:13',
    ]);
    expect(edges(graph, 'calls')).toEqual([
      'symbol:app/service.py#method:factory.Inner.load -> symbol:app/service.py#method:factory.Inner.parse @6:20',
      'symbol:app/service.py#method:factory.Inner.parse -> symbol:app/service.py#function:factory.Inner.parse.helper @11:20',
    ]);
  });

  it('attributes a call in a decorator or a parameter default to the scope around the definition', async () => {
    const graph = await symbols({
      'app/routes.py': [
        'def make():',
        '    pass',
        '',
        'def outer():',
        '    @register(make())',
        '    def inner(value=make()):',
        '        return value',
        '    return inner',
      ].join('\n'),
    });

    // Both calls sit outside inner's body, so outer makes them, not inner.
    // One caller-callee pair is one edge, evidenced by its first call.
    expect(edges(graph, 'calls')).toEqual([
      'symbol:app/routes.py#function:outer -> symbol:app/routes.py#function:make @5:15',
    ]);
  });

  it('resolves a base class across modules after the defining tree is freed', async () => {
    const graph = await symbols({
      'pkg/base.py': 'class Base:\n    pass\n',
      'pkg/models.py': 'import pkg.base as base\nfrom pkg.base import Base\n\nclass A(Base):\n    pass\n\nclass B(base.Base, metaclass=Meta):\n    pass\n',
    });

    expect(edges(graph, 'extends')).toEqual([
      'symbol:pkg/models.py#class:A -> symbol:pkg/base.py#class:Base @4:9',
      'symbol:pkg/models.py#class:B -> symbol:pkg/base.py#class:Base @7:9',
    ]);
  });

  it('reports columns in UTF-16 code units after non-ASCII text on the line', async () => {
    const graph = await symbols({
      'app/text.py': 'def target():\n    pass\n\ndef caller():\n    x = "é😀"; target()\n',
    });

    // `    x = "é😀"; ` is 15 UTF-16 code units, so the call starts in column 16.
    expect(edges(graph, 'calls')).toEqual(['symbol:app/text.py#function:caller -> symbol:app/text.py#function:target @5:16']);
  });

  it('reports the first syntax error of a file at its exact position and reads the other files', async () => {
    // `def broken(:` fails at the colon, column 12.
    const graph = await symbols({
      'app/broken.py': 'def fine():\n    pass\n\ndef broken(:\n    pass\n',
      'app/good.py': 'def ok():\n    pass\n',
    });

    expect(graph.gaps).toEqual([
      {
        extractor: 'symbol',
        kind: 'python-syntax-error',
        message: 'Python symbol indexing skipped this file because Tree-sitter found invalid syntax.',
        source: { file: 'app/broken.py', line: 4, column: 12 },
      },
    ]);
    expect(graph.nodes.filter((node) => node.kind === 'symbol').map((node) => node.id)).toEqual(['symbol:app/good.py#function:ok']);
  });

  it('gives the same graph on a second run, so no tree state leaks between runs', async () => {
    const root = await makeRepo({
      'a.py': 'from b import helper\n\ndef run():\n    helper()\n',
      'b.py': 'def helper():\n    return 1\n',
    });
    const first = await enrichGraphWithPythonSymbols({ graph: new EvidenceGraphBuilder().build(), root, exclude: [] });
    const second = await enrichGraphWithPythonSymbols({ graph: new EvidenceGraphBuilder().build(), root, exclude: [] });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(edges(first, 'calls')).toEqual(['symbol:a.py#function:run -> symbol:b.py#function:helper @4:5']);
  });
});

describe('Django @api_view read from WebAssembly trees', () => {
  it('reads the verbs of a decorated function view through extractDjangoEndpoints', async () => {
    const root = await makeRepo({
      'app/urls.py': "from django.urls import path\nfrom . import views\nurlpatterns = [path('items/', views.items)]\n",
      'app/views.py': "from rest_framework.decorators import api_view\n\n@api_view([\n    'GET',\n    'POST',\n])\ndef items(request):\n    pass\n",
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['GET /items', 'POST /items']);
    expect(result.gaps).toEqual([]);
  });

  it('does not silently drop a view whose module does not parse: it is ALL with a gap', async () => {
    const root = await makeRepo({
      'app/urls.py': "from django.urls import path\nfrom . import views\nurlpatterns = [path('items/', views.items)]\n",
      'app/views.py': "from rest_framework.decorators import api_view\n\n@api_view(['GET'])\ndef items(request):\n    pass\n\ndef broken(:\n    pass\n",
    });
    const result = await extractDjangoEndpoints({ root, exclude: [] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['ALL /items']);
    expect(result.gaps).toEqual([expect.objectContaining({ kind: 'view-methods-undetermined', source: { file: 'app/urls.py', line: 3 } })]);
  });
});
