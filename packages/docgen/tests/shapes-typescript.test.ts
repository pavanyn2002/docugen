import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractNestEndpoints } from '../src/extract/endpoints/nest.js';
import { resolveEndpointShapes } from '../src/extract/shapes/index.js';
import type { EndpointEntry, ShapeRef } from '../src/types/entries.js';

const created: string[] = [];
afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function repo(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-shapes-ts-'));
  created.push(root);
  for (const [name, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), contents, 'utf8');
  }
  return root;
}

const entry = (file: string, request?: ShapeRef, response?: ShapeRef): EndpointEntry => ({
  id: `POST:${file}`, source: { file, line: 1 }, extractionMethod: 'ast', certainty: 'high',
  method: 'POST', path: '/x', params: [], middleware: [],
  ...(request === undefined ? {} : { requestShape: request }),
  ...(response === undefined ? {} : { responseShape: response }),
});

async function resolve(files: Record<string, string>, from: string, request: ShapeRef, response?: ShapeRef) {
  const root = await repo(files);
  const result = await resolveEndpointShapes({ root, exclude: [], entries: [entry(from, request, response)] });
  return { ...result, entry: result.entries[0] as EndpointEntry };
}

/** `name:type` plus `?` optional, `!null` nullable, `[]` list, `->Shape`. */
const brief = (shape: ShapeRef | undefined): string[] => (shape?.fields ?? []).map((field) =>
  `${field.name}:${field.type}${field.optional === true ? '?' : ''}${field.nullable === true ? ' null' : ''}${field.list === true ? ' []' : ''}${field.shape === undefined ? '' : ` ->${field.shape}`}`);

describe('NestJS DTO classes', () => {
  const DTO = `import { ApiProperty, ApiPropertyOptional, PartialType, PickType, OmitType, IntersectionType } from '@nestjs/swagger';
import { IsOptional, IsArray, ValidateNested } from 'class-validator';
import { Type, Expose, Exclude } from 'class-transformer';
import { BaseDto } from './base';

export class LineDto {
  sku!: string;
  qty!: number;
}

export class CreateOrderDto extends BaseDto {
  customerId!: string;
  @IsOptional() note?: string | null;
  @ApiPropertyOptional() coupon: string;
  @ApiProperty({ nullable: true, required: false }) giftWrap: boolean;
  @IsArray() @ValidateNested({ each: true }) @Type(() => LineDto) lines!: LineDto[];
  @Expose({ name: 'external_ref' }) externalRef: string;
  @Exclude() internal: string;
  static VERSION = 1;
  private secret = 'x';
  tags: Array<string> = [];
}

export class UpdateOrderDto extends PartialType(CreateOrderDto) {}
export class RefDto extends PickType(CreateOrderDto, ['customerId', 'note'] as const) {}
export class NoNoteDto extends OmitType(CreateOrderDto, ['note'] as const) {}
export class BothDto extends IntersectionType(LineDto, RefDto) {}
export class OutsideDto extends SomethingFromNpm {}
`;
  const BASE = 'export abstract class BaseDto {\n  requestId!: string;\n}\n';

  it('reads properties with class-validator, swagger and class-transformer decorators, bases first, nested DTOs catalogued', async () => {
    const { entry: result, shapes } = await resolve({ 'src/dto.ts': DTO, 'src/base.ts': BASE, 'src/c.ts': "import { CreateOrderDto } from './dto';\n" },
      'src/c.ts', { name: 'CreateOrderDto', kind: 'typescript' });
    expect(result.requestShape).toMatchObject({ name: 'CreateOrderDto', kind: 'typescript', source: { file: 'src/dto.ts', line: 11 }, fieldsComplete: true });
    expect(brief(result.requestShape)).toEqual([
      'requestId:string',
      'customerId:string',
      'note:string | null? null',
      'coupon:string?',
      'giftWrap:boolean? null',
      'lines:LineDto[] [] ->LineDto',
      'external_ref:string',
      'tags:Array<string> []',
    ]);
    expect(shapes.map((shape) => shape.name)).toEqual(['LineDto']);
    expect(brief(shapes[0])).toEqual(['sku:string', 'qty:number']);
  });

  it('applies PartialType, PickType, OmitType and IntersectionType', async () => {
    const files = { 'src/dto.ts': DTO, 'src/base.ts': BASE };
    const partial = (await resolve(files, 'src/dto.ts', { name: 'UpdateOrderDto', kind: 'typescript' })).entry.requestShape;
    expect(partial?.fields?.every((field) => field.optional === true)).toBe(true);
    expect(brief((await resolve(files, 'src/dto.ts', { name: 'RefDto', kind: 'typescript' })).entry.requestShape))
      .toEqual(['customerId:string', 'note:string | null? null']);
    expect(brief((await resolve(files, 'src/dto.ts', { name: 'NoNoteDto', kind: 'typescript' })).entry.requestShape)).not.toContain('note:string | null? null');
    expect(brief((await resolve(files, 'src/dto.ts', { name: 'BothDto', kind: 'typescript' })).entry.requestShape))
      .toEqual(['sku:string', 'qty:number', 'customerId:string', 'note:string | null? null']);
  });

  it('marks a class whose base is outside the repository incomplete, and leaves unknown names untouched', async () => {
    const files = { 'src/dto.ts': DTO, 'src/base.ts': BASE };
    expect((await resolve(files, 'src/dto.ts', { name: 'OutsideDto', kind: 'typescript' })).entry.requestShape).toMatchObject({ fields: [], fieldsComplete: false });
    const missing = await resolve(files, 'src/dto.ts', { name: 'Nope', kind: 'typescript' });
    expect(missing.entry.requestShape).toEqual({ name: 'Nope', kind: 'typescript' });
    expect(missing.gaps).toEqual([]);
  });

  it('reads the Nest @Body() type and the handler return type end to end', async () => {
    const root = await repo({
      'src/dto.ts': DTO,
      'src/base.ts': BASE,
      'src/orders.controller.ts': `import { Body, Controller, Get, Post, Res } from '@nestjs/common';
import { CreateOrderDto, LineDto } from './dto';
@Controller('orders')
export class OrdersController {
  @Post() create(@Body() dto: CreateOrderDto): Promise<LineDto> { return null as any; }
  @Get() list(): Observable<LineDto[]> { return null as any; }
  @Get('raw') raw(@Res() res: any): LineDto { return null as any; }
  @Get('text') text(): string { return ''; }
}
`,
    });
    const nest = await extractNestEndpoints({ root, exclude: [] });
    const { entries } = await resolveEndpointShapes({ root, exclude: [], entries: nest.entries });
    const byPath = new Map(entries.map((item) => [`${item.method} ${item.path}`, item]));
    expect(byPath.get('POST /orders')?.requestShape?.fields).toHaveLength(8);
    expect(byPath.get('POST /orders')?.responseShape).toMatchObject({ name: 'LineDto', fieldsComplete: true });
    expect(byPath.get('GET /orders')?.responseShape).toEqual({ name: 'LineDto[]', kind: 'typescript' });
    expect(byPath.get('GET /orders/raw')).not.toHaveProperty('responseShape');
    expect(byPath.get('GET /orders/text')).not.toHaveProperty('responseShape');
  });
});

describe('TypeScript interfaces and type aliases', () => {
  const TYPES = `export interface Address { street: string; zip?: string }
export interface Person { name: string; age: number | undefined; address: Address; tags: readonly string[] }
export interface Employee extends Person { company: string }
export interface Employee { badge: number }
export type Patch = Partial<Person> & { reason: string };
export type Picked = Pick<Person, 'name' | 'age'>;
export type Dict = { [key: string]: string; known: string };
export type Union = Person | Address;
export interface Outside extends External { own: string }
`;
  const read = async (name: string) => (await resolve({ 'src/types.ts': TYPES }, 'src/types.ts', { name, kind: 'typescript' }));

  it('reads interfaces with extends and declaration merging, and nested interfaces', async () => {
    const { entry: result, shapes } = await read('Employee');
    expect(brief(result.requestShape)).toEqual(['name:string', 'age:number | undefined?', 'address:Address ->Address', 'tags:readonly string[] []', 'company:string', 'badge:number']);
    expect(result.requestShape?.fieldsComplete).toBe(true);
    expect(shapes.map((shape) => shape.name)).toEqual(['Address']);
  });

  it('reads intersections and utility types, and marks index signatures and outside bases incomplete', async () => {
    expect(brief((await read('Patch')).entry.requestShape)).toEqual([
      'name:string?', 'age:number | undefined?', 'address:Address? ->Address', 'tags:readonly string[]? []', 'reason:string',
    ]);
    expect(brief((await read('Picked')).entry.requestShape)).toEqual(['name:string', 'age:number | undefined?']);
    expect((await read('Dict')).entry.requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'known' }] });
    expect((await read('Outside')).entry.requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'own' }] });
  });

  it('reports a union type alias as a gap instead of guessing fields', async () => {
    const { entry: result, gaps } = await read('Union');
    expect(result.requestShape).toEqual({ name: 'Union', kind: 'typescript' });
    expect(gaps.map((gap) => `${gap.kind} ${gap.source?.file}:${gap.source?.line}`)).toEqual(['shape-fields-unread src/types.ts:8']);
  });

  it('reads a type written inline at the use', async () => {
    const { entry: result } = await resolve({ 'src/types.ts': TYPES }, 'src/types.ts', { name: 'Partial<Address>', kind: 'typescript', source: { file: 'src/types.ts', line: 1 } });
    expect(brief(result.requestShape)).toEqual(['street:string?', 'zip:string?']);
    expect(result.requestShape?.source).toEqual({ file: 'src/types.ts', line: 1 });
  });

  it('survives a self-referencing shape', async () => {
    const { entry: result, shapes } = await resolve({ 'src/t.ts': 'export interface Node { value: number; next?: Node; children: Node[] }\n' },
      'src/t.ts', { name: 'Node', kind: 'typescript' });
    expect(brief(result.requestShape)).toEqual(['value:number', 'next:Node? ->Node', 'children:Node[] [] ->Node']);
    expect(shapes).toEqual([]);
  });
});

describe('zod, Joi and JSON schemas', () => {
  const SCHEMAS = `import { z } from 'zod';
import Joi from 'joi';
const Email = z.string().email().optional();
export const Line = z.object({ sku: z.string(), qty: z.number().int().default(1) });
export const Base = z.object({ id: z.string().uuid() });
export const CreateOrder = Base.extend({
  email: Email,
  note: z.string().nullish(),
  status: z.enum(['open', 'closed']),
  lines: z.array(Line),
  tags: z.string().array().optional(),
  meta: z.record(z.string(), z.any()).nullable(),
  when: z.coerce.date(),
  ...Line.shape,
});
export const Patch = CreateOrder.partial().omit({ lines: true });
export const Picked = CreateOrder.pick({ id: true, email: true }).strict();
export const Merged = Base.merge(Line);
export const Computed = z.object({ a: makeField() });
export const Listy = z.array(Line);
export const schemas = { create: CreateOrder };
export const JoiUser = Joi.object({ name: Joi.string().required(), nick: Joi.string().allow(null), roles: Joi.array().items(Joi.string()) });
export const jsonBody = { type: 'object', required: ['title'], properties: { title: { type: 'string' }, count: { type: ['integer', 'null'] }, tags: { type: 'array', items: { type: 'string' } } } } as const;
`;
  const read = async (name: string, kind = 'trpc-input') => resolve({ 'src/schemas.ts': SCHEMAS }, 'src/schemas.ts', { name, kind });

  it('reads z.object with extend, spreads of .shape, modifiers, enums, arrays, and nested schemas', async () => {
    const { entry: result, shapes } = await read('CreateOrder');
    expect(result.requestShape).toMatchObject({ name: 'CreateOrder', kind: 'zod', fieldsComplete: true });
    expect(brief(result.requestShape)).toEqual([
      'id:string',
      'email:Email?',
      'note:string? null',
      'status:enum(open | closed)',
      'lines:Line[] [] ->Line',
      'tags:string[]? []',
      'meta:record(z.string(), z.any()) null',
      'when:date',
      'sku:string',
      'qty:number?',
    ]);
    expect(shapes.map((shape) => `${shape.kind}:${shape.name}`)).toEqual(['zod:Line']);
  });

  it('applies partial, omit, pick, merge; neutral methods change nothing', async () => {
    const patch = (await read('Patch')).entry.requestShape;
    expect(patch?.fields?.map((field) => field.name)).not.toContain('lines');
    expect(patch?.fields?.every((field) => field.optional === true)).toBe(true);
    expect(brief((await read('Picked')).entry.requestShape)).toEqual(['id:string', 'email:Email?']);
    expect(brief((await read('Merged')).entry.requestShape)).toEqual(['id:string', 'sku:string', 'qty:number?']);
  });

  it('marks a field built by a function incomplete, and leaves a non-object schema unread', async () => {
    expect((await read('Computed')).entry.requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'a', type: 'makeField()' }] });
    expect((await read('Listy')).entry.requestShape).toEqual({ name: 'Listy', kind: 'trpc-input' });
  });

  it('reads the schema inside z.preprocess, and marks .or(), .and() and unknown constructors incomplete', async () => {
    const files = { 'src/s.ts': `import { z } from 'zod';
export const Pre = z.object({ logo: z.preprocess((v) => v, z.string().nullable().optional()), count: z.preprocess(Number, z.number()) });
export const Either = z.object({ id: z.string().or(z.number()) });
export const Custom = z.object({ blob: z.custom<Blob>() });
` };
    const pre = (await resolve(files, 'src/s.ts', { name: 'Pre', kind: 'zod' })).entry.requestShape;
    expect(pre).toMatchObject({ fieldsComplete: true });
    expect(brief(pre)).toEqual(['logo:string? null', 'count:number']);
    expect((await resolve(files, 'src/s.ts', { name: 'Either', kind: 'zod' })).entry.requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'id' }] });
    expect((await resolve(files, 'src/s.ts', { name: 'Custom', kind: 'zod' })).entry.requestShape).toMatchObject({ fieldsComplete: false, fields: [{ name: 'blob' }] });
  });

  it('reads nestjs-zod createZodDto classes, .extend(Other.shape) and zod 4 namespaces such as z.iso', async () => {
    const { entry: result, shapes } = await resolve({
      'src/dto.ts': `import { createZodDto } from 'nestjs-zod';
import z from 'zod';
const User = z.object({ id: z.uuidv4() });
const Album = z.object({ name: z.string(), when: z.iso.datetime().optional(), owner: User }).extend(z.object({ shared: z.boolean() }).shape);
export class AlbumDto extends createZodDto(Album) {}
export class DeleteDto extends createZodDto({ force: z.boolean().optional() }) {}
`,
    }, 'src/dto.ts', { name: 'AlbumDto', kind: 'typescript' });
    expect(result.requestShape).toMatchObject({ kind: 'typescript', fieldsComplete: true, source: { line: 5 } });
    expect(brief(result.requestShape)).toEqual(['name:string', 'when:datetime?', 'owner:User ->User', 'shared:boolean']);
    expect(shapes.map((shape) => shape.name)).toEqual(['User']);
    const literal = (await resolve({ 'src/dto.ts': "import { createZodDto } from 'nestjs-zod';\nimport { z } from 'zod';\nexport class DeleteDto extends createZodDto({ force: z.boolean().optional() }) {}\n" },
      'src/dto.ts', { name: 'DeleteDto', kind: 'typescript' })).entry.requestShape;
    expect(brief(literal)).toEqual(['force:boolean?']);
  });

  it('follows a property of an object of schemas (tRPC .input(schemas.create))', async () => {
    expect((await read('schemas.create')).entry.requestShape).toMatchObject({ name: 'schemas.create', kind: 'zod', fieldsComplete: true });
  });

  it('reads Joi keys as optional unless required, and JSON schema properties with their required list', async () => {
    expect(brief((await read('JoiUser', 'validator-argument')).entry.requestShape)).toEqual(['name:string', 'nick:string? null', 'roles:array? []']);
    const json = (await read('jsonBody', 'fastify-schema')).entry.requestShape;
    expect(json?.kind).toBe('json-schema');
    expect(brief(json)).toEqual(['title:string', 'count:integer? null', 'tags:string[]? []']);
    expect(json?.fieldsComplete).toBe(true);
    const composed = (await resolve({ 'src/s.ts': "export const body = { type: 'object', properties: { a: { $ref: 'Item#' }, b: { oneOf: [{ type: 'string' }, { type: 'number' }] } } };\n" },
      'src/s.ts', { name: 'body', kind: 'fastify-schema' })).entry.requestShape;
    expect(composed).toMatchObject({ fieldsComplete: false });
    expect(brief(composed)).toEqual(['a:Item#?', 'b:unknown?']);
  });

  it('follows imports through barrels, tsconfig aliases and workspace packages', async () => {
    const root = await repo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
      'packages/shared/package.json': JSON.stringify({ name: '@acme/shared' }),
      'packages/shared/zod.ts': "import { z } from 'zod';\nexport const Shared = z.object({ a: z.string() });\n",
      'src/schemas/index.ts': "export * from './orders';\n",
      'src/schemas/orders.ts': "import { z } from 'zod';\nexport const Order = z.object({ id: z.number() });\n",
      'src/router.ts': "import { Order } from '@/schemas';\nimport { Shared } from '@acme/shared/zod';\n",
    });
    const { entries } = await resolveEndpointShapes({ root, exclude: [], entries: [
      entry('src/router.ts', { name: 'Order', kind: 'trpc-input' }),
      { ...entry('src/router.ts', { name: 'Shared', kind: 'trpc-input' }), id: 'b' },
    ] });
    expect(entries[0]?.requestShape).toMatchObject({ kind: 'zod', source: { file: 'src/schemas/orders.ts' }, fields: [{ name: 'id', type: 'number' }] });
    expect(entries[1]?.requestShape).toMatchObject({ kind: 'zod', source: { file: 'packages/shared/zod.ts' }, fields: [{ name: 'a' }] });
  });

  it('is deterministic', async () => {
    const files = { 'src/schemas.ts': SCHEMAS };
    const a = await resolve(files, 'src/schemas.ts', { name: 'CreateOrder', kind: 'trpc-input' });
    const b = await resolve(files, 'src/schemas.ts', { name: 'CreateOrder', kind: 'trpc-input' });
    expect(JSON.stringify(a.entries)).toBe(JSON.stringify(b.entries));
    expect(JSON.stringify(a.shapes)).toBe(JSON.stringify(b.shapes));
  });
});
