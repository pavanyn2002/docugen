import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalisedSource } from '../src/logic/read.js';
import { changedSources, hashSource } from '../src/narrate/engine.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });

describe('normalised source', () => {
  const same: readonly [string, string, string][] = [
    ['a.py', 'def f(a, b):\n    # note\n    return g(a, b)\n', 'def f(\n    a,\n    b,\n):\n    return g(a, b)  # x\n'],
    ['a.ts', "import { a } from './a';\ninterface T { x: string; }\nconst f = (x) => { return a(x); };\n", 'import { a } from "./a"\n/** doc */\ninterface T {\n  x: string\n}\nconst f = x => {\n  return a(x)\n}\n'],
    ['a.go', 'package a\n\nfunc F() int { return 1 }\n', '// Package a.\npackage a\n\nfunc F() int {\n\treturn 1\n}\n'],
  ];
  it.each(same)('%s: formatting and comments do not count', async (file, before, after) => {
    expect(await normalisedSource(file, after)).toBe(await normalisedSource(file, before));
  });

  const different: readonly [string, string, string, string][] = [
    ['a.py', 'indentation', 'if a:\n    b()\n    c()\n', 'if a:\n    b()\nc()\n'],
    ['a.py', 'an import', 'from a import b\n', 'from c import b\n'],
    ['a.ts', 'a field type', 'interface T { x: string }\n', 'interface T { x: number }\n'],
    ['a.ts', 'a decorator argument', '@Get("a") class A {}\n', '@Get("b") class A {}\n'],
    ['a.py', 'a docstring', 'def f():\n    """Old."""\n', 'def f():\n    """New."""\n'],
  ];
  it.each(different)('%s: %s counts', async (file, _, before, after) => {
    expect(await normalisedSource(file, after)).not.toBe(await normalisedSource(file, before));
  });

  it('does not vouch for a file it could not read in full', async () => {
    expect(await normalisedSource('a.py', 'def f(:\n  ][\n')).toBeUndefined();
    expect(await normalisedSource('a.sql', 'select 1;')).toBeUndefined();
  });
});

it('a guide section stays current when its sources are only reformatted', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-sources-'));
  roots.push(root);
  const write = (text: string): Promise<void> => fs.writeFile(path.join(root, 'a.py'), text);
  await write('LIMIT = 5\n');
  const hash = await hashSource(root, 'a.py') as string;
  const { createHash } = await import('node:crypto');
  const logic = createHash('sha256').update(await normalisedSource('a.py', 'LIMIT = 5\n') as string).digest('hex').slice(0, 16);
  await write('# How many.\nLIMIT  =  5\n');
  expect(await changedSources(root, { sources: [{ file: 'a.py', hash, logic }] })).toEqual([]);
  expect(await changedSources(root, { sources: [{ file: 'a.py', hash }] })).toEqual(['a.py']);
  await write('LIMIT = 6\n');
  expect(await changedSources(root, { sources: [{ file: 'a.py', hash, logic }] })).toEqual(['a.py']);
});
