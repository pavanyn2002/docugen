import { describe, expect, it } from 'vitest';
import { readStaticConfig, StaticConfigError } from '../src/config/static-config.js';

// docgen 2 reads JS/TS configs from the syntax tree instead of executing them.
// These pin what that reader accepts, and that anything else is refused with
// the line at fault rather than guessed at.

const read = (text: string, file = 'docgen.config.ts'): unknown => readStaticConfig(file, text);

function refusal(text: string, file = 'docgen.config.ts'): StaticConfigError {
  try {
    read(text, file);
  } catch (error) {
    if (error instanceof StaticConfigError) return error;
    throw error;
  }
  throw new Error('expected the config to be refused');
}

describe('reading a config without executing it', () => {
  it('reads defineConfig, satisfies, as const and parentheses', () => {
    expect(read("import { defineConfig } from '@pavanyn/docugen/config';\nexport default (defineConfig({ outDir: 'a' }) satisfies object);\n"))
      .toEqual({ outDir: 'a' });
    expect(read("export default { exclude: ['x/**'] } as const;\n")).toEqual({ exclude: ['x/**'] });
  });

  it('reads every literal kind, nested objects and arrays', () => {
    expect(read("export default { s: 'a', t: `b`, n: 3, neg: -2, f: 1.5, yes: true, no: false, nil: null, nested: { list: [1, 'two', { three: 3 }] }, 'quoted-key': 1, 7: 'seven' };\n"))
      .toEqual({ s: 'a', t: 'b', n: 3, neg: -2, f: 1.5, yes: true, no: false, nil: null, nested: { list: [1, 'two', { three: 3 }] }, 'quoted-key': 1, 7: 'seven' });
  });

  it('resolves top-level consts, shorthand properties and spreads of literals', () => {
    expect(read(
      "const outDir = 'docs/x';\nconst base = { respectGitignore: true };\nconst extra = ['b/**'];\n" +
      "const config = { ...base, outDir, exclude: ['a/**', ...extra] };\nexport default config;\n",
    )).toEqual({ respectGitignore: true, outDir: 'docs/x', exclude: ['a/**', 'b/**'] });
  });

  it('reads CommonJS module.exports', () => {
    expect(read("module.exports = { outDir: 'cjs' };\n", 'docgen.config.cjs')).toEqual({ outDir: 'cjs' });
  });

  it('refuses computed values, with the line at fault', () => {
    const error = refusal("export default {\n  outDir: process.env.OUT ?? 'docs',\n};\n");
    expect(error.line).toBe(2);
    expect(error.message).toContain('process.env.OUT');
  });

  it('refuses function calls other than defineConfig, methods, computed keys and lets', () => {
    expect(refusal("export default { outDir: path.join('a', 'b') };\n").message).toMatch(/not a literal/);
    expect(refusal('export default { plugin() { return 1; } };\n').message).toMatch(/method/);
    expect(refusal("const k = 'outDir';\nexport default { [k]: 'x' };\n").message).toMatch(/computed property/);
    expect(refusal("let outDir = 'x';\nexport default { outDir };\n").message).toMatch(/top-level const/);
  });

  it('refuses a self-referencing const instead of looping forever', () => {
    expect(refusal('const a = { b: a };\nexport default a;\n').message).toMatch(/top-level const/);
  });

  it('refuses a __proto__ key, which would change the prototype instead of adding a key', () => {
    expect(refusal("export default { ['__proto__']: {} };\n").message).toMatch(/computed property/);
    expect(refusal("export default { __proto__: { outDir: 'x' } };\n").message).toMatch(/__proto__/);
  });

  it('refuses a file with no exported value', () => {
    expect(refusal("const x = { outDir: 'a' };\n").message).toMatch(/no `export default`/);
  });
});
