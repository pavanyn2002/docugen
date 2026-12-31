import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

interface Reconciled {
  readonly equivalent: readonly { reference: string; code: string[]; how: string }[];
  readonly missing: readonly string[];
  readonly incorrect: readonly { reference: string; code: string }[];
  readonly undocumented: readonly string[];
  readonly unconfirmed: readonly string[];
  readonly duplicate: number;
}
const { equivalence, reconcile } = await import(pathToFileURL(path.join(import.meta.dirname, '../../../bench/reconcile.mjs')).href) as {
  equivalence: (code: string, reference: string) => string | undefined;
  reconcile: (input: Record<string, unknown>) => Reconciled;
};

const sort = (missing: string[], unexpected: string[], more: Record<string, unknown> = {}): Reconciled =>
  reconcile({ missing, unexpected, matched: 0, listed: unexpected.length, extracted: unexpected.length, unresolved: 0, writtenIn: () => true, ...more });

describe('sorting benchmark disagreements', () => {
  it.each([
    ['/repos/{}/contents/*', '/repos/{}/contents/{}', 'wildcard'],
    ['/import/*', '/import', 'wildcard'],
    ['/users/{}/{}', '/users/{}/limited', 'values'],
    ['/svg/album', '/svg/{}', 'values'],
  ])('%s and %s are the same route', (code, reference, how) => { expect(equivalence(code, reference)).toBe(how); });

  it.each([
    ['/repos/{}/contents/*', '/repos/{}/branches/{}'],
    ['/users/{}', '/users/{}/posts'],
    ['/{}/{}', '/users/me'],
    ['/*', '/users'],
    ['/users/list', '/users/all'],
  ])('%s and %s are not', (code, reference) => { expect(equivalence(code, reference)).toBeUndefined(); });

  it('never matches across methods, except for a route that accepts every method', () => {
    expect(sort(['GET /a/{}'], ['POST /a/*']).missing).toEqual(['GET /a/{}']);
    expect(sort(['GET /a/b'], ['ALL /a/b']).equivalent).toEqual([{ reference: 'GET /a/b', code: ['ALL /a/b'], how: 'any-method' }]);
  });

  it('counts a route without its prefix as incorrect, and still as missing', () => {
    const result = sort(['GET /endpoints/{}/helm'], ['GET /{}/helm']);
    expect(result.incorrect).toEqual([{ reference: 'GET /endpoints/{}/helm', code: 'GET /{}/helm' }]);
    expect(result.missing).toEqual(['GET /endpoints/{}/helm']);
    expect(result.undocumented).toEqual([]);
  });

  it('calls a route undocumented only when its path is written in the source', () => {
    const result = sort([], ['GET /docs', 'GET /made-up'], { writtenIn: (_key: string, text: string) => text === 'docs' });
    expect(result).toMatchObject({ undocumented: ['GET /docs'], unconfirmed: ['GET /made-up'] });
  });

  it('knows the long form of a route with an optional part', () => {
    const result = sort(['GET /me/all'], [], { alternates: new Map([['GET /me/{}', 'GET /me']]) });
    expect(result.equivalent[0]).toMatchObject({ how: 'optional', code: ['GET /me'] });
  });

  it('counts routes listed twice', () => { expect(sort([], ['GET /a'], { listed: 3 }).duplicate).toBe(2); });
});
