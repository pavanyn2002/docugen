import { beforeAll, describe, expect, it } from 'vitest';
import { analyseGoFile, evaluateGoRoutes } from '../src/extract/endpoints/go-http.js';
import { readGoConstants } from '../src/extract/endpoints/go-constants.js';
import { readFileLogic } from '../src/logic/read.js';
import { loadGrammar } from '../src/parse/tree-sitter.js';

beforeAll(async () => { await loadGrammar('go'); });

/** Paths whose beginning comes from configuration, and files generated code makes very deep. */
const evaluate = (body: string) => {
  const source = `package server\nimport "github.com/gin-gonic/gin"\ntype Conf struct{ Base string }\nfunc Start(cfg *Conf) {\n\tr := gin.New()\n${body}\n}\n`;
  const analysis = analyseGoFile('server.go', source);
  return evaluateGoRoutes(analysis === undefined ? [] : [analysis], [readGoConstants('server.go', source)]);
};
const listed = (body: string): readonly string[] => evaluate(body).entries.map((entry) => `${entry.method} ${entry.path}${entry.finalPathResolved === false ? ' (unresolved)' : ''}`);

describe('a path that begins with a configured value', () => {
  it('keeps the part of a group prefix that is written in the code, and says what is missing', () => {
    const body = '\tapi := r.Group(cfg.Base + "/shop" + "/v1")\n\tapi.GET("/orders", list)';
    expect(listed(body)).toEqual(['GET /shop/v1/orders (unresolved)']);
    expect(evaluate(body).gaps).toEqual([expect.objectContaining({ kind: 'go-route-path-unresolved', message: expect.stringContaining('begins with cfg.Base, which is computed') })]);
  });

  it.each(['cfg.Base + "v1"', '"/api" + cfg.Base', 'cfg.Base + "/a/" + cfg.Base', 'cfg.Base'])('does not guess when %s leaves a segment open', (prefix) => {
    expect(listed(`\tr.Group(${prefix}).GET("/orders", list)`)).toEqual(['GET /orders (unresolved)']);
    expect(evaluate(`\tr.Group(${prefix}).GET("/orders", list)`).gaps[0]?.message).toContain('documented without it');
  });
});

it('follows the router Use returns', () => {
  const result = evaluate('\tr.Group("/user").Use(auth).POST("", create)');
  expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['POST /user']);
  expect(result.entries[0]?.middleware?.join(' ') ?? JSON.stringify(result.entries[0])).toContain('auth');
});

it('reads files that join thousands of strings', { timeout: 30_000 }, async () => {
  const sum = Array.from({ length: 6_000 }, () => '"x"').join(' +\n\t\t');
  expect(listed(`\tconst page = ${sum}\n\tr.GET("/page", h)`)).toEqual(['GET /page']);
  for (const [file, text] of [
    ['a.go', `package a\nconst Page = ${sum}\n`], ['a.ts', `export const page = ${sum};\n`], ['a.js', `const page = ${sum};\n`],
    ['a.java', `class A { static final String PAGE = ${sum}; }\n`], ['a.cs', `class A { const string Page = ${sum}; }\n`],
    ['a.py', `page = (${sum})\n`], ['a.rb', `PAGE = ${sum.replace(/\n\t\t/g, ' ')}\n`],
  ] as const) await expect(readFileLogic(file, text), file).resolves.toBeDefined();
});
