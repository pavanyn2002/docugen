import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportedHandlerMethods, extractNextApiEndpoints } from '../src/extract/endpoints/next-api.js';
import { parseSourceFile } from '../src/util/ts-ast.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function repository(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docgen-next-reexports-'));
  roots.push(root);
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }
  return root;
}

function methodsOf(code: string): readonly string[] {
  return exportedHandlerMethods(parseSourceFile('route.ts', code)).map((entry) => entry.method);
}

// Each form below is how one of dub's App Router handlers exports its methods.
describe('Next.js route handler export forms', () => {
  it('reads local export specifiers by their exported name', () => {
    expect(methodsOf('const handler = NextAuth(options);\nexport { handler as GET, handler as POST };')).toEqual([
      'GET',
      'POST',
    ]);
    expect(methodsOf('const handler = x;\nexport { handler as DELETE, handler as GET, handler as POST, handler as PUT };'))
      .toEqual(['DELETE', 'GET', 'POST', 'PUT']);
    // The local name is not what the module exports.
    expect(methodsOf('function GET() {}\nexport { GET as handler };')).toEqual([]);
    expect(methodsOf('type GET = string;\nexport type { GET };')).toEqual([]);
  });

  it('reads named re-exports from another module', () => {
    expect(methodsOf('export { POST } from "../route";')).toEqual(['POST']);
    expect(methodsOf("export { GET as HEAD, helper } from './x';")).toEqual(['HEAD']);
  });

  it('reads names bound by a destructuring export', () => {
    expect(methodsOf('export const { POST } = serve<Input>(async (context) => {});')).toEqual(['POST']);
    expect(methodsOf('export const { GET, POST, ...rest } = handlers;')).toEqual(['GET', 'POST']);
    expect(methodsOf('export const { handler: PUT } = factory();')).toEqual(['PUT']);
  });

  it('still reads function and const exports', () => {
    expect(methodsOf('export const GET = withWorkspace(async () => {});\nexport async function POST() {}')).toEqual([
      'GET',
      'POST',
    ]);
  });
});

describe('Next.js export * route handlers', () => {
  it('follows relative export * to the target route module', async () => {
    const root = await repository({
      'app/api/links/route.ts': 'export const GET = withWorkspace(a);\nexport const POST = withWorkspace(b);\n',
      'app/api/(old)/projects/[slug]/links/route.ts': 'export * from "../../../../links/route";\n',
      'app/api/analytics/route.ts': 'export const GET = withWorkspace(c);\n',
      'app/api/analytics/[eventType]/route.ts': 'export * from "..";\n',
      'app/api/stats/route.ts': 'export * from "../analytics";\n',
    });
    const result = await extractNextApiEndpoints({ root, exclude: [], workspaces: [] });

    expect(result.gaps).toEqual([]);
    const old = result.entries.filter((entry) => entry.path === '/api/projects/[slug]/links');
    expect(old.map((entry) => entry.method)).toEqual(['GET', 'POST']);
    expect(old[0]).toMatchObject({
      source: { file: 'app/api/(old)/projects/[slug]/links/route.ts', line: 1 },
      handler: { file: 'app/api/links/route.ts', line: 1 },
    });
    expect(old[1]?.handler).toEqual({ file: 'app/api/links/route.ts', line: 2 });
    expect(result.entries.filter((entry) => entry.path === '/api/analytics/[eventType]').map((entry) => entry.method))
      .toEqual(['GET']);
    expect(result.entries.filter((entry) => entry.path === '/api/stats').map((entry) => entry.method)).toEqual(['GET']);
  });

  it('follows chains, prefers local exports, and stops at cycles', async () => {
    const root = await repository({
      'app/a/route.ts': 'export * from "../b/route";\nexport function DELETE() {}\n',
      'app/b/route.ts': 'export * from "../a/route";\nexport * from "./shared";\nexport function GET() {}\n',
      'app/b/shared.ts': 'export function PATCH() {}\n',
    });
    const result = await extractNextApiEndpoints({ root, exclude: [], workspaces: [] });

    expect(result.gaps).toEqual([]);
    const a = result.entries.filter((entry) => entry.path === '/a');
    expect(a.map((entry) => `${entry.method} ${entry.handler?.file}`)).toEqual([
      'DELETE app/a/route.ts',
      'GET app/b/route.ts',
      'PATCH app/b/shared.ts',
    ]);
    expect(result.entries.filter((entry) => entry.path === '/b').map((entry) => `${entry.method} ${entry.handler?.file}`))
      .toEqual(['DELETE app/a/route.ts', 'GET app/b/route.ts', 'PATCH app/b/shared.ts']);
  });

  it('keeps a gap when the re-exported module cannot be resolved', async () => {
    const root = await repository({
      'app/alias/route.ts': 'export * from "@/app/api/links/route";\n',
      'app/missing/route.ts': 'export * from "../nowhere/route";\n',
      'app/partial/route.ts': 'export * from "../gone";\nexport function GET() {}\n',
      'app/escape/route.ts': 'export * from "../../../outside/route";\n',
    });
    const result = await extractNextApiEndpoints({ root, exclude: [], workspaces: [] });

    expect(result.entries.map((entry) => `${entry.method} ${entry.path}`)).toEqual(['GET /partial']);
    expect(result.gaps.map((gap) => `${gap.kind} ${gap.source?.file}`)).toEqual([
      'route-handler-no-methods app/alias/route.ts',
      'route-handler-no-methods app/escape/route.ts',
      'route-handler-no-methods app/missing/route.ts',
      'route-handler-reexport-unresolved app/partial/route.ts',
    ]);
    expect(result.gaps[0]?.message).toContain("'@/app/api/links/route'");
  });
});

describe('Next.js workspaces', () => {
  it('reads route.ts only in workspaces that declare Next, or have no manifest', async () => {
    // Mealie's Nuxt frontend has `app/lib/api/base/route.ts`, an API client; it
    // was read as a Next.js route handler. Nuxt 4 keeps its whole app in `app/`.
    const root = await repository({
      'frontend/package.json': JSON.stringify({ dependencies: { nuxt: '^4.0.0' } }),
      'frontend/app/lib/api/base/route.ts': 'export function GET() {}\n',
      'web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'web/app/api/health/route.ts': 'export function GET() {}\n',
      'app/api/legacy/route.ts': 'export function POST() {}\n',
    });
    const result = await extractNextApiEndpoints({ root, exclude: [], workspaces: ['', 'frontend', 'web'] });
    expect(result.entries.map((entry) => `${entry.method} ${entry.path} ${entry.source.file}`).sort()).toEqual([
      'GET /api/health web/app/api/health/route.ts',
      'POST /api/legacy app/api/legacy/route.ts',
    ]);
    expect(result.gaps).toEqual([]);
  });
});
