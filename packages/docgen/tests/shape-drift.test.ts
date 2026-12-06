import { describe, expect, it } from 'vitest';
import { diffSnapshots } from '../src/drift/diff.js';
import { buildSnapshot, parseSnapshot, serialiseSnapshot, SNAPSHOT_FORMAT, SNAPSHOT_MARKER } from '../src/drift/snapshot.js';
import type { ShapeFacts, ShapeFieldFacts, Snapshot } from '../src/drift/snapshot.js';
import type { ExtractResult, ExtractorId } from '../src/types/core.js';
import type { EndpointEntry, EndpointsResult, ShapeField, ShapeRef } from '../src/types/entries.js';
import { renderApiPage } from '../src/render/pages/api.js';
import type { StackReport } from '../src/detect/stack.js';

const base = (parts: Partial<Snapshot>): Snapshot => ({ $generated: SNAPSHOT_MARKER, format: SNAPSHOT_FORMAT, gaps: {}, ...parts });
const endpointFacts = { method: 'POST', path: '/orders', params: [], guards: [], resolved: true, certainty: 'high', file: 'a.ts' };

type Use = 'request' | 'response' | 'both';

/** A snapshot with one endpoint using `Order` as `use`, whose fields are `fields`. */
function snapshot(use: Use, fields: readonly ShapeFieldFacts[] | undefined, complete = true): Snapshot {
  const shape: ShapeFacts = { name: 'Order', kind: 'typescript', file: 'dto.ts', ...(fields === undefined ? {} : { fields, complete }) };
  return base({
    endpoints: {
      'POST /orders': {
        ...endpointFacts,
        ...(use !== 'response' ? { request: 'Order', requestKey: 'typescript:Order' } : {}),
        ...(use !== 'request' ? { response: 'Order', responseKey: 'typescript:Order' } : {}),
      },
    },
    shapes: { 'typescript:Order': shape },
  });
}

const id: ShapeFieldFacts = { name: 'id', type: 'string' };
const brief = (result: ReturnType<typeof diffSnapshots>): string[] =>
  result.changes.map((change) => `${change.impact} ${change.category} ${change.change} ${change.subject} .${change.field ?? ''}`);

describe('shape field rules', () => {
  // [description, before fields, after fields, request outcome, response outcome, changed attribute]
  const rules: readonly [string, ShapeFieldFacts[], ShapeFieldFacts[], string, string, string][] = [
    ['required field added', [id], [id, { name: 'note', type: 'string' }], 'breaking', 'additive', 'added Order.note .field'],
    ['optional field added', [id], [id, { name: 'note', type: 'string', optional: true }], 'additive', 'additive', 'added Order.note .field'],
    ['field removed', [id, { name: 'note', type: 'string' }], [id], 'info', 'breaking', 'removed Order.note .field'],
    ['optional to required', [{ ...id, optional: true }], [id], 'breaking', 'additive', 'changed Order.id .optional'],
    ['required to optional', [id], [{ ...id, optional: true }], 'additive', 'breaking', 'changed Order.id .optional'],
    ['nullable to non-null', [{ ...id, nullable: true }], [id], 'breaking', 'additive', 'changed Order.id .nullable'],
    ['non-null to nullable', [id], [{ ...id, nullable: true }], 'additive', 'breaking', 'changed Order.id .nullable'],
    ['type changed', [id], [{ ...id, type: 'number' }], 'breaking', 'breaking', 'changed Order.id .type'],
    ['scalar to list', [id], [{ ...id, type: 'string[]', list: true }], 'breaking', 'breaking', 'changed Order.id .list'],
    ['list to scalar', [{ ...id, type: 'string[]', list: true }], [id], 'breaking', 'breaking', 'changed Order.id .list'],
  ];

  for (const [description, before, after, request, response, what] of rules) {
    it(`${description}: ${request} in a request, ${response} in a response, the stricter when used in both`, () => {
      expect(brief(diffSnapshots(snapshot('request', before), snapshot('request', after)))).toEqual([`${request} shape ${what}`]);
      expect(brief(diffSnapshots(snapshot('response', before), snapshot('response', after)))).toEqual([`${response} shape ${what}`]);
      const strict = ['breaking', 'additive', 'info'].find((impact) => impact === request || impact === response);
      expect(brief(diffSnapshots(snapshot('both', before), snapshot('both', after)))).toEqual([`${strict} shape ${what}`]);
    });
  }

  it('reports nothing when fields are equal, reordered, or the type text is the same', () => {
    const fields = [id, { name: 'note', type: 'string', optional: true as const }];
    expect(diffSnapshots(snapshot('request', fields), snapshot('request', [...fields].reverse())).changes).toEqual([]);
  });

  it('judges `X | None`, `Optional[X]` and `X | null` by the nullable rule, not again as a type change', () => {
    const was: ShapeFieldFacts = { name: 'id', type: 'UUID4' };
    for (const type of ['UUID4 | None', 'Optional[UUID4]', 'UUID4 | null']) {
      expect(brief(diffSnapshots(snapshot('response', [was]), snapshot('response', [{ ...was, type, nullable: true }]))))
        .toEqual(['breaking shape changed Order.id .nullable']);
    }
    expect(brief(diffSnapshots(snapshot('response', [was]), snapshot('response', [{ ...was, type: 'int | None', nullable: true }]))))
      .toEqual(['breaking shape changed Order.id .nullable', 'breaking shape changed Order.id .type']);
  });

  it('names a direction only when the outcome depends on it', () => {
    const [type] = diffSnapshots(snapshot('both', [id]), snapshot('both', [{ ...id, type: 'number' }])).changes;
    expect(type?.message).toMatch(/^Field Order\.id type changed from string to number\. Used by/);
    const [removed] = diffSnapshots(snapshot('both', [id]), snapshot('both', [])).changes;
    expect(removed?.message).toMatch(/^Response field Order\.id was removed .* used in both requests and responses; the stricter outcome is reported\./);
  });

  it('never claims breaking on partial knowledge:fields not fully read on either side downgrade to info', () => {
    const before = [id, { name: 'note', type: 'string' }];
    const after = [id];
    for (const [wasComplete, nowComplete] of [[false, true], [true, false], [false, false]] as const) {
      const result = diffSnapshots(snapshot('response', before, wasComplete), snapshot('response', after, nowComplete));
      const removed = result.changes.find((change) => change.change === 'removed');
      expect(removed?.impact).toBe('info');
      expect(removed?.message).toMatch(/not fully read/);
    }
    // Additive stays additive.
    const added = diffSnapshots(snapshot('response', [id], false), snapshot('response', [id, { name: 'x', type: 'string' }], false));
    expect(brief(added)).toEqual(['additive shape added Order.x .field']);
  });

  it('reports a change of completeness as info', () => {
    expect(brief(diffSnapshots(snapshot('response', [id], true), snapshot('response', [id], false))))
      .toEqual(['info shape changed Order .complete']);
  });

  it('compares nothing field by field when either side has no fields (not read)', () => {
    expect(diffSnapshots(snapshot('request', undefined), snapshot('request', [id])).changes).toEqual([]);
    expect(diffSnapshots(snapshot('request', [id]), snapshot('request', undefined)).changes).toEqual([]);
  });

  it('ignores shapes no endpoint uses', () => {
    const lonely = (fields: ShapeFieldFacts[]): Snapshot => base({
      endpoints: { 'POST /orders': endpointFacts },
      shapes: { 'typescript:Order': { name: 'Order', kind: 'typescript', fields, complete: true } },
    });
    expect(diffSnapshots(lonely([id]), lonely([])).changes).toEqual([]);
  });

  it('propagates a change inside a nested shape to every endpoint, reported once with the endpoint list', () => {
    const nested = (lineFields: ShapeFieldFacts[]): Snapshot => base({
      endpoints: Object.fromEntries(['/a', '/b', '/c'].map((path) => [`GET ${path}`, {
        ...endpointFacts, method: 'GET', path, response: 'Order', responseKey: 'typescript:Order',
      }])),
      shapes: {
        'typescript:Line': { name: 'Line', kind: 'typescript', fields: lineFields, complete: true },
        'typescript:Order': { name: 'Order', kind: 'typescript', fields: [{ name: 'lines', type: 'Line[]', list: true, shape: 'typescript:Line' }], complete: true },
      },
    });
    const result = diffSnapshots(nested([id, { name: 'sku', type: 'string' }]), nested([id]));
    expect(result.changes).toHaveLength(1);
    expect(result.changes[0]).toMatchObject({
      category: 'shape', impact: 'breaking', subject: 'Line.sku', shape: 'typescript:Line', endpoints: ['GET /a', 'GET /b', 'GET /c'],
    });
    expect(result.changes[0]?.message).toMatch(/Used by GET \/a, GET \/b, GET \/c\./);
    expect(result.counts.breaking).toBe(1);
  });

  it('survives a cycle between shapes', () => {
    const cyclic = (extra: ShapeFieldFacts[]): Snapshot => base({
      endpoints: { 'POST /orders': { ...endpointFacts, request: 'Node', requestKey: 'typescript:Node' } },
      shapes: { 'typescript:Node': { name: 'Node', kind: 'typescript', fields: [{ name: 'next', type: 'Node', optional: true, shape: 'typescript:Node' }, ...extra], complete: true } },
    });
    expect(brief(diffSnapshots(cyclic([]), cyclic([{ name: 'v', type: 'number' }])))).toEqual(['breaking shape added Node.v .field']);
  });

  it('names at most five endpoints in the message and every one in the change', () => {
    const many = (fields: ShapeFieldFacts[]): Snapshot => base({
      endpoints: Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`GET /${n}`, { ...endpointFacts, method: 'GET', path: `/${n}`, response: 'Order', responseKey: 'typescript:Order' }])),
      shapes: { 'typescript:Order': { name: 'Order', kind: 'typescript', fields, complete: true } },
    });
    const [change] = diffSnapshots(many([id]), many([])).changes;
    expect(change?.endpoints).toHaveLength(7);
    expect(change?.message).toMatch(/and 2 more\.$/);
  });

  it('pairs a shape whose key gained its file because a second shape of that name appeared', () => {
    const before = snapshot('request', [id]);
    const after = base({
      endpoints: { 'POST /orders': { ...endpointFacts, request: 'Order', requestKey: 'typescript:Order @ dto.ts' } },
      shapes: {
        'typescript:Order @ dto.ts': { name: 'Order', kind: 'typescript', file: 'dto.ts', fields: [id, { name: 'n', type: 'number' }], complete: true },
        'typescript:Order @ other.ts': { name: 'Order', kind: 'typescript', file: 'other.ts' },
      },
    });
    expect(brief(diffSnapshots(before, after))).toEqual(['breaking shape added Order.n (dto.ts) .field']);
  });

  it('reports a moved shape declaration as info', () => {
    const moved = snapshot('request', [id]);
    const after = { ...moved, shapes: { 'typescript:Order': { ...(moved.shapes?.['typescript:Order'] as ShapeFacts), file: 'dto2.ts' } } };
    expect(brief(diffSnapshots(moved, after))).toEqual(['info shape changed Order .file']);
  });
});

describe('snapshot shapes section', () => {
  const field = (name: string, extra: Partial<ShapeField> = {}): ShapeField => ({ name, type: 'string', ...extra });
  const entry = (method: string, path: string, shapes: { request?: ShapeRef; response?: ShapeRef }): EndpointEntry => ({
    id: `${method}:${path}`, source: { file: 'src/app.ts', line: 1 }, extractionMethod: 'ast', certainty: 'high',
    method: method as EndpointEntry['method'], path, params: [], middleware: [],
    ...(shapes.request === undefined ? {} : { requestShape: shapes.request }),
    ...(shapes.response === undefined ? {} : { responseShape: shapes.response }),
  });
  const results = (entries: EndpointEntry[], extra?: ShapeRef[]): ReadonlyMap<ExtractorId, ExtractResult> => new Map([[
    'endpoints' as const,
    { extractor: 'endpoints' as const, applicable: true, detected: ['nestjs'], entries, gaps: [], skips: [], durationMs: 0, ...(extra === undefined ? {} : { shapes: extra }) } as EndpointsResult,
  ]]);
  const create: ShapeRef = {
    name: 'CreateOrderDto', kind: 'typescript', source: { file: 'src/dto.ts', line: 3 },
    fields: [field('customerId'), field('note', { optional: true, nullable: true }), field('lines', { type: 'LineDto[]', list: true, shape: 'LineDto' })],
    fieldsComplete: true,
  };
  const line: ShapeRef = { name: 'LineDto', kind: 'typescript', source: { file: 'src/dto.ts', line: 9 }, fields: [field('sku')], fieldsComplete: false };

  it('records each distinct shape once, with fields, completeness, and nested shape keys; no line numbers', () => {
    const snapshot = buildSnapshot(results([
      entry('POST', '/orders', { request: create }),
      entry('PUT', '/orders/:id', { request: create, response: { name: 'OrderDto', kind: 'typescript' } }),
    ], [line]));
    expect(snapshot.shapes).toEqual({
      'typescript:CreateOrderDto': {
        name: 'CreateOrderDto', kind: 'typescript', file: 'src/dto.ts', complete: true,
        fields: [
          { name: 'customerId', type: 'string' },
          { name: 'note', type: 'string', optional: true, nullable: true },
          { name: 'lines', type: 'LineDto[]', list: true, shape: 'typescript:LineDto' },
        ],
      },
      'typescript:LineDto': { name: 'LineDto', kind: 'typescript', file: 'src/dto.ts', fields: [{ name: 'sku', type: 'string' }], complete: false },
      'typescript:OrderDto': { name: 'OrderDto', kind: 'typescript' },
    });
    expect(snapshot.endpoints?.['PUT /orders/:id']).toMatchObject({
      request: 'CreateOrderDto', requestKey: 'typescript:CreateOrderDto', response: 'OrderDto', responseKey: 'typescript:OrderDto',
    });
    const text = serialiseSnapshot(snapshot);
    expect(text).not.toMatch(/"line"/);
    expect(text.split('\n').filter((row) => row.startsWith('    "typescript:'))).toHaveLength(3);
    expect(parseSnapshot(text)).toEqual(snapshot);
  });

  it('adds the file to the key only when two shapes share kind and name', () => {
    const other: ShapeRef = { ...create, source: { file: 'src/v2/dto.ts', line: 1 }, fields: [field('id')] };
    const snapshot = buildSnapshot(results([entry('POST', '/a', { request: create }), entry('POST', '/b', { request: other })]));
    expect(Object.keys(snapshot.shapes ?? {})).toEqual(['typescript:CreateOrderDto @ src/dto.ts', 'typescript:CreateOrderDto @ src/v2/dto.ts']);
    expect(snapshot.endpoints?.['POST /b']?.requestKey).toBe('typescript:CreateOrderDto @ src/v2/dto.ts');
  });

  it('is deterministic whatever order the endpoints come in, and keeps the fullest reading of one declaration', () => {
    const bare: ShapeRef = { name: 'CreateOrderDto', kind: 'typescript', source: { file: 'src/dto.ts', line: 3 } };
    const a = serialiseSnapshot(buildSnapshot(results([entry('POST', '/a', { request: bare }), entry('POST', '/b', { request: create })])));
    const b = serialiseSnapshot(buildSnapshot(results([entry('POST', '/b', { request: create }), entry('POST', '/a', { request: bare })])));
    expect(a).toBe(b);
    expect(parseSnapshot(a).shapes?.['typescript:CreateOrderDto']?.fields).toHaveLength(3);
  });

  it('is left out when no endpoint names a shape, so such snapshots are unchanged', () => {
    const snapshot = buildSnapshot(results([entry('GET', '/health', {})]));
    expect(snapshot).not.toHaveProperty('shapes');
    expect(snapshot.endpoints?.['GET /health']).not.toHaveProperty('requestKey');
  });

  it('diffs a baseline written before shapes were recorded without any change', () => {
    const now = buildSnapshot(results([entry('POST', '/orders', { request: create })], [line]));
    // What 1.6 wrote: the same endpoint, request by name, no keys and no shapes section.
    const { requestKey: _key, ...oldEndpoint } = now.endpoints?.['POST /orders'] as NonNullable<Snapshot['endpoints']>[string];
    const old = { ...now, endpoints: { 'POST /orders': oldEndpoint } };
    delete (old as { shapes?: unknown }).shapes;
    const result = diffSnapshots(old, now);
    expect(result.changes).toEqual([]);
    expect(result.incomparable).toEqual([]);
    expect(diffSnapshots(now, old).changes).toEqual([]);
  });

  it('rejects a shapes section that is not an object', () => {
    expect(() => parseSnapshot(JSON.stringify({ format: SNAPSHOT_FORMAT, gaps: {}, shapes: [] }))).toThrow(/shapes/);
  });
});

describe('api.md shapes section', () => {
  const stack: StackReport = { technologies: [], workspaces: [], unsupported: [] };
  const entry = (method: EndpointEntry['method'], path: string, extra: Partial<EndpointEntry> = {}): EndpointEntry => ({
    id: `${method}:${path}`, source: { file: 'src/orders.controller.ts', line: 4 }, extractionMethod: 'ast', certainty: 'high',
    method, path, params: [], middleware: [], ...extra,
  });
  const render = (entries: EndpointEntry[], shapes?: ShapeRef[]): string => renderApiPage({
    result: { extractor: 'endpoints', applicable: true, detected: ['nestjs'], entries, gaps: [], skips: [], durationMs: 0, ...(shapes === undefined ? {} : { shapes }) },
    stack, context: { engineVersion: 'test' }, outDir: 'docs/generated', surfaces: [], surfaceNotes: [],
  });
  const create: ShapeRef = {
    name: 'CreateOrderDto', kind: 'typescript', source: { file: 'src/dto.ts', line: 3 }, fieldsComplete: false,
    fields: [
      { name: 'customerId', type: 'string' },
      { name: 'note', type: 'string | null', optional: true, nullable: true },
      { name: 'lines', type: 'LineDto[]', list: true, shape: 'LineDto' },
    ],
  };
  const line: ShapeRef = { name: 'LineDto', kind: 'typescript', source: { file: 'src/dto.ts', line: 12 }, fields: [{ name: 'sku', type: 'string' }], fieldsComplete: true };

  it('lists each read shape once with its fields, links rows and nested types to it, and notes partial reads', () => {
    const page = render([
      entry('POST', '/orders', { requestShape: create, responseShape: { name: 'OrderDto', kind: 'typescript' } }),
      entry('PUT', '/orders/:id', { requestShape: create }),
    ], [line]);
    expect(page).toContain('## Request and response shapes (2)');
    expect(page.match(/### `CreateOrderDto`/g)).toHaveLength(1);
    expect(page).toContain('| `POST` | `/orders` | — | [`CreateOrderDto`](#shape-typescript-createorderdto) | `OrderDto` |');
    expect(page).toContain('| `note` | `string \\| null` | optional | yes | — |');
    expect(page).toContain('| `lines` | `LineDto[]` → [`LineDto`](#shape-typescript-linedto) | required | — | yes |');
    expect(page).toContain('<a id="shape-typescript-linedto"></a>');
    expect(page).toContain('_Not every field could be read');
    expect(page).toContain('1 other shape is named by endpoints, but its declaration was not read.');
    const again = render([entry('POST', '/orders', { requestShape: create })], [line]);
    expect(again).toBe(render([entry('POST', '/orders', { requestShape: create })], [line]));
  });

  it('adds nothing, not even a Response column, when no shape was read and no response is named', () => {
    const page = render([entry('POST', '/orders', { requestShape: { name: 'CreateOrderDto', kind: 'typescript' } })]);
    expect(page).not.toContain('Request and response shapes');
    expect(page).not.toContain('| Response |');
    expect(page).toContain('| `POST` | `/orders` | — | `CreateOrderDto` |');
  });
});

describe('one declaration read once per direction', () => {
  const source = { file: 'main.go', line: 3 };
  const endpoint = (method: 'POST' | 'PUT', requestShape: ShapeRef, responseShape: ShapeRef): EndpointEntry =>
    ({ method, path: '/users', source, requestShape, responseShape }) as unknown as EndpointEntry;
  // A Go struct: a request may leave out `email`, a response always writes it.
  const asRequest: ShapeRef = {
    kind: 'go', name: 'User', source,
    fields: [{ name: 'name', type: 'string' }, { name: 'email', type: '*string', optional: true, nullable: true }],
    fieldsComplete: true,
  };
  const asResponse: ShapeRef = {
    kind: 'go', name: 'User', source,
    fields: [{ name: 'name', type: 'string' }, { name: 'email', type: '*string', nullable: true }, { name: 'id', type: 'int' }],
    fieldsComplete: true,
  };

  it('joins the readings into one entry that is true of both', async () => {
    const { catalogShapes } = await import('../src/drift/shape-catalog.js');
    const [only, ...rest] = catalogShapes([endpoint('POST', asRequest, asResponse)]).shapes;
    expect(rest).toEqual([]);
    // The fuller reading's order; `id`, only in the response, may be absent from a request.
    expect(only?.shape.fields).toEqual([
      { name: 'name', type: 'string' },
      { name: 'email', type: '*string', optional: true, nullable: true },
      { name: 'id', type: 'int', optional: true },
    ]);
    expect(only?.shape.fieldsComplete).toBe(true);
  });

  it('gives the same result whatever order the endpoints come in', async () => {
    const { catalogShapes } = await import('../src/drift/shape-catalog.js');
    const a = catalogShapes([endpoint('POST', asRequest, asResponse), endpoint('PUT', asResponse, asRequest)]).shapes;
    const b = catalogShapes([endpoint('PUT', asResponse, asRequest), endpoint('POST', asRequest, asResponse)]).shapes;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('is complete only when every reading is', async () => {
    const { catalogShapes } = await import('../src/drift/shape-catalog.js');
    const [only] = catalogShapes([endpoint('POST', asRequest, { ...asResponse, fieldsComplete: false })]).shapes;
    expect(only?.shape.fieldsComplete).toBe(false);
  });
});
