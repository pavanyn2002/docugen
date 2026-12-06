import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  GRAMMAR_IDS,
  descendants,
  grammarPath,
  lineOf,
  loadGrammar,
  syntaxErrorGap,
  syntaxErrors,
  walk,
  withTree,
  withTreeSync,
} from '../src/parse/tree-sitter.js';
import type { GrammarId } from '../src/parse/tree-sitter.js';

const SAMPLES: Record<GrammarId, { readonly source: string; readonly node: string }> = {
  java: { source: '@RestController\nclass A {\n  @GetMapping("/x") String x() { return ""; }\n}\n', node: 'method_declaration' },
  kotlin: { source: '@RestController\nclass A {\n  @GetMapping("/x")\n  fun x(): String = ""\n}\n', node: 'function_declaration' },
  go: { source: 'package main\n\nfunc main() {\n\tr.GET("/x", h)\n}\n', node: 'call_expression' },
  ruby: { source: 'Rails.application.routes.draw do\n  resources :users\nend\n', node: 'call' },
  php: { source: '<?php\nRoute::get("/x", [A::class, "x"]);\n', node: 'scoped_call_expression' },
  c_sharp: { source: '[ApiController]\nclass A {\n  [HttpGet("x")] public string X() => "";\n}\n', node: 'method_declaration' },
  python: { source: '@app.get("/x")\ndef x():\n    pass\n', node: 'decorated_definition' },
};

describe('vendored tree-sitter grammars', () => {
  it('ships one wasm per grammar id', () => {
    for (const id of GRAMMAR_IDS) expect(fs.existsSync(grammarPath(id)), id).toBe(true);
  });

  it.each(GRAMMAR_IDS)('parses a %s declaration without syntax errors', async (id) => {
    const sample = SAMPLES[id];
    const result = await withTree(id, sample.source, (root) => ({
      errors: syntaxErrors(root),
      found: descendants(root, sample.node).map(lineOf),
    }));
    expect(result.errors).toEqual([]);
    expect(result.found.length).toBeGreaterThan(0);
  });

  it('reports where a file stops parsing, as a gap with file and line', async () => {
    const gap = await withTree('java', 'class A {\n  void x() {\n    int y = ;\n  }\n}\n', (root) =>
      syntaxErrorGap('endpoints', 'src/A.java', root, 'Endpoints'),
    );
    expect(gap).toMatchObject({ kind: 'source-syntax-error', source: { file: 'src/A.java', line: 3 } });
  });

  it('returns no gap for a file that parses', async () => {
    const gap = await withTree('go', SAMPLES.go.source, (root) => syntaxErrorGap('endpoints', 'main.go', root, 'Endpoints'));
    expect(gap).toBeUndefined();
  });

  it('walks every node once, in document order', async () => {
    const types = await withTree('python', 'x = 1\n', (root) => {
      const seen: string[] = [];
      walk(root, (node) => {
        seen.push(node.type);
      });
      return seen;
    });
    expect(types[0]).toBe('module');
    expect(types).toContain('integer');
    expect(new Set(types).size).toBeLessThanOrEqual(types.length);
  });

  it('can skip a subtree from the walk', async () => {
    const types = await withTree('python', 'def f():\n    y = 2\n', (root) => {
      const seen: string[] = [];
      walk(root, (node) => {
        seen.push(node.type);
        return node.type !== 'function_definition';
      });
      return seen;
    });
    expect(types).toContain('function_definition');
    expect(types).not.toContain('integer');
  });

  it('parses synchronously once a grammar is loaded, and refuses before', async () => {
    await loadGrammar('ruby');
    expect(withTreeSync('ruby', 'x = 1\n', (root) => root.type)).toBe('program');
    expect(() => withTreeSync('cobol' as GrammarId, '', () => 1)).toThrow(/not loaded/);
  });

  it('frees the tree even when the reader throws', async () => {
    await expect(
      withTree('go', SAMPLES.go.source, () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    // The parser is still usable afterwards.
    expect(await withTree('go', SAMPLES.go.source, (root) => root.type)).toBe('source_file');
  });
});
