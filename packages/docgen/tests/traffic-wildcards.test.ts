import { describe, expect, it } from 'vitest';
import { compareTraffic, parseTraffic } from '../src/drift/traffic.js';
import type { EndpointEntry } from '../src/types/entries.js';

const endpoint = (routePath: string): EndpointEntry => ({
  id: `endpoint:GET:${routePath}`, source: { file: 'main.go', line: 1 }, extractionMethod: 'ast', certainty: 'high',
  method: 'GET', path: routePath, params: [], middleware: [],
});

/** Which observed paths the declared route answers. */
const answered = (routePath: string, paths: readonly string[]): string[] => {
  const unknown = new Set(compareTraffic([endpoint(routePath)], parseTraffic(paths.map((item) => `GET ${item}`).join('\n'))).unknown.map((item) => item.path));
  return paths.filter((item) => !unknown.has(item));
};

describe('traffic against wildcards inside a path', () => {
  it('lets {name...} cover any number of segments and still checks what follows', () => {
    expect(answered('/commits/{ref...}/status', ['/commits/main/status', '/commits/a/b/status', '/commits/status', '/commits/main', '/commits/a/b/other'])).toEqual([
      '/commits/main/status',
      '/commits/a/b/status',
      '/commits/status',
    ]);
    expect(answered('/rpm/{group...}.repo', ['/rpm/a/b.repo', '/rpm/a.repo', '/rpm/a/b'])).toEqual(['/rpm/a/b.repo', '/rpm/a.repo']);
    expect(answered('/files/{rest...}', ['/files', '/files/a/b/c', '/other'])).toEqual(['/files', '/files/a/b/c']);
  });

  it('reads expressions with slashes or equals signs, and parameters inside a segment', () => {
    expect(answered('/npm/{id:(@[a-z]+/)?[a-z]+}/-/{file}', ['/npm/pkg/-/x', '/npm/scope/pkg/-/x', '/npm/-'])).toEqual(['/npm/pkg/-/x', '/npm/scope/pkg/-/x']);
    expect(answered('/uploads/{uuid:[-.=]+}', ['/uploads/x', '/uploads'])).toEqual(['/uploads/x']);
    expect(answered('/pool/{name}_{version}.deb', ['/pool/a_1.deb', '/pool/a.deb', '/pool/_1.deb', '/pool/a_1.rpm'])).toEqual(['/pool/a_1.deb']);
  });

  it('stays fast on a long hostile path', () => {
    const started = Date.now();
    expect(answered('/{a...}/{b...}/{c...}/{d...}/end', [`/${'x/'.repeat(3000)}y`])).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
