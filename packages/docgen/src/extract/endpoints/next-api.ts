import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { parseSourceFile, ts } from '../../util/ts-ast.js';
import { parseAppSegments, parsePagesSegments, stripRouteExtension } from '../routes/segments.js';
import { paramsOf } from './paths.js';
import { compareStrings } from '../../util/sort.js';

/**
 * Next.js API endpoints.
 *
 * App Router `route.ts` files export one function per HTTP method, so the
 * exported names are the methods — no inference needed. Pages Router
 * `pages/api/**` files export a single handler that branches on `req.method`
 * internally, which static analysis cannot decompose reliably; those are
 * recorded as ALL with a gap saying so, rather than guessing at GET.
 */

const ROUTE_HANDLER_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

export interface NextApiResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  readonly found: boolean;
}

/**
 * The conventional directories a Next.js app serves handlers from, relative to
 * the workspace that declares Next as a dependency.
 */
const APP_ROUTE_DIRS = ['app', 'src/app'] as const;
const PAGES_API_DIRS = ['pages/api', 'src/pages/api'] as const;

/**
 * Resolve the conventional directories against every workspace.
 *
 * Looking only at the repo root is wrong in exactly the repos that need this
 * most: `apps/web/app/api/**` is the ordinary Next monorepo layout, and scanning
 * only `app/` there found nothing while the skip message went on to state that
 * no Next.js API handler existed. Routes detection has always been workspace
 * aware; endpoints must be too, or the two disagree about the same app.
 */
function candidateDirs(
  workspaces: readonly string[],
  conventional: readonly string[],
): readonly string[] {
  const dirs = new Set<string>();
  for (const workspace of workspaces.length === 0 ? [''] : workspaces) {
    for (const dir of conventional) {
      dirs.add(workspace === '' ? dir : `${workspace}/${dir}`);
    }
  }
  return [...dirs].sort();
}

/**
 * Workspaces that may hold a Next.js app: those whose package.json declares
 * `next`, and those with no package.json of their own (as before). A
 * workspace whose manifest names other dependencies but not `next` is some
 * other app. Mealie's Nuxt frontend has `app/lib/api/base/route.ts`, an API
 * client, which was read as a route handler; Nuxt 4 puts everything in `app/`.
 */
async function nextWorkspaces(root: string, workspaces: readonly string[]): Promise<readonly string[]> {
  const kept: string[] = [];
  for (const workspace of workspaces.length === 0 ? [''] : workspaces) {
    let manifest: string;
    try {
      manifest = await fs.readFile(path.join(root, workspace, 'package.json'), 'utf8');
    } catch {
      kept.push(workspace);
      continue;
    }
    try {
      const parsed = JSON.parse(manifest) as Record<string, unknown>;
      const declares = ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => {
        const block = parsed[field];
        return typeof block === 'object' && block !== null && 'next' in block;
      });
      if (declares) kept.push(workspace);
    } catch {
      kept.push(workspace); // An unreadable manifest proves nothing either way.
    }
  }
  return kept;
}

export async function extractNextApiEndpoints(args: {
  root: string;
  exclude: readonly string[];
  /** Repo-relative workspace directories; '' is the repo root. */
  workspaces?: readonly string[];
}): Promise<NextApiResult> {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  let found = false;
  const workspaces = await nextWorkspaces(args.root, args.workspaces ?? ['']);

  for (const appDir of candidateDirs(workspaces, APP_ROUTE_DIRS)) {
    const files = await fg(['**/route.{ts,tsx,js,mjs}'], {
      cwd: path.join(args.root, appDir),
      ignore: [...args.exclude],
      onlyFiles: true,
    });
    if (files.length === 0) continue;
    found = true;

    for (const relative of files.map(toPosix).sort()) {
      const file = toPosix(path.posix.join(appDir, relative));
      const dirname = path.posix.dirname(relative);
      const parsed = parseAppSegments(dirname === '.' ? '' : dirname);
      if (parsed.isPrivate) continue;

      const { methods, unresolved } = await routeModuleMethods(args.root, file, new Set());

      if (methods.length === 0) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'route-handler-no-methods',
          message:
            'This route handler exports no recognised HTTP method function, so the methods it ' +
            'serves are unknown.' +
            (unresolved.length > 0
              ? ` It re-exports ${unresolved.map((spec) => `'${spec}'`).join(', ')}, which could not be resolved to a file.`
              : ''),
          source: { file },
        });
        continue;
      }

      // Some methods are known but an `export *` could not be followed: the
      // list may be incomplete, and saying so beats implying it is whole.
      for (const specifier of unresolved) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'route-handler-reexport-unresolved',
          message:
            `This route handler re-exports '${specifier}', which could not be resolved to a file, ` +
            'so it may serve methods beyond those listed.',
          source: { file },
        });
      }

      for (const { method, line, handler } of methods) {
        entries.push({
          id: `endpoint:${method}:${parsed.path}`,
          source: { file, line },
          extractionMethod: 'manifest',
          certainty: 'high',
          method,
          path: parsed.path,
          params: parsed.params,
          handler,
          middleware: [],
        });
      }
    }
  }

  for (const pagesDir of candidateDirs(workspaces, PAGES_API_DIRS)) {
    const files = await fg(['**/*.{ts,tsx,js,mjs}'], {
      cwd: path.join(args.root, pagesDir),
      ignore: [...args.exclude],
      onlyFiles: true,
    });
    if (files.length === 0) continue;
    found = true;

    for (const relative of files.map(toPosix).sort()) {
      const withoutExtension = stripRouteExtension(relative);
      if (withoutExtension === undefined) continue;
      if (path.posix.basename(withoutExtension).startsWith('_')) continue;

      const file = toPosix(path.posix.join(pagesDir, relative));
      const parsed = parsePagesSegments(withoutExtension);
      const apiPath = `/api${parsed.path === '/' ? '' : parsed.path}`;

      // The handler branches on req.method at runtime. Claiming a specific
      // verb here would be a guess; ALL states what is actually known.
      entries.push({
        id: `endpoint:ALL:${apiPath}`,
        source: { file, line: 1 },
        extractionMethod: 'manifest',
        certainty: 'high',
        method: 'ALL',
        path: apiPath,
        params: paramsOf(apiPath),
        handler: { file, line: 1 },
        middleware: [],
      });

      gaps.push({
        extractor: 'endpoints',
        kind: 'pages-api-method-undetermined',
        message:
          `${apiPath} is a Pages Router handler, which selects behaviour from req.method at runtime. ` +
          'The HTTP methods it actually accepts are not statically determined.',
        source: { file },
      });
    }
  }

  return { entries, gaps, found };
}

interface RouteMethod {
  readonly method: HttpMethod;
  /** Line in the route file that exports the method. */
  readonly line: number;
  /** Where the handler is declared; a different file when reached through `export *`. */
  readonly handler: { readonly file: string; readonly line: number };
}

/**
 * The methods a route module exports, following `export * from './x'`.
 *
 * dub serves eighteen of its routes purely by star re-export — the `(old)`
 * `/projects/[slug]/...` aliases are one-line `export * from
 * "../../../../links/route"` files — so not following them reported each as
 * serving nothing. `visited` guards against modules that re-export each other.
 */
async function routeModuleMethods(
  root: string,
  file: string,
  visited: Set<string>,
): Promise<{ methods: readonly RouteMethod[]; unresolved: readonly string[] }> {
  visited.add(file);
  const contents = await fs.readFile(path.join(root, file), 'utf8');
  const source = parseSourceFile(file, contents);

  const methods: RouteMethod[] = exportedHandlerMethods(source).map(({ method, line }) => ({
    method,
    line,
    handler: { file, line },
  }));
  const unresolved: string[] = [];

  for (const { specifier, line } of starReExports(source)) {
    const target = await resolveRelativeModule(root, file, specifier);
    if (target === undefined) {
      unresolved.push(specifier);
      continue;
    }
    if (visited.has(target)) continue;

    const nested = await routeModuleMethods(root, target, visited);
    unresolved.push(...nested.unresolved);
    for (const method of nested.methods) {
      // A local export shadows a star re-export of the same name (ES module
      // semantics), and two stars exporting one name collapse to one.
      if (methods.some((existing) => existing.method === method.method)) continue;
      methods.push({ method: method.method, line, handler: method.handler });
    }
  }

  return { methods: methods.sort((a, b) => compareStrings(a.method, b.method)), unresolved };
}

const MODULE_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs'] as const;

/**
 * Resolve a relative module specifier to a repo-relative file, the way the
 * bundler would for these sources. Bare and aliased specifiers (`@/app/...`)
 * depend on tsconfig paths and are left unresolved rather than guessed.
 */
async function resolveRelativeModule(
  root: string,
  fromFile: string,
  specifier: string,
): Promise<string | undefined> {
  const relative =
    specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
  if (!relative) return undefined;

  const base = path.posix.join(path.posix.dirname(fromFile), specifier);
  if (base.startsWith('../')) return undefined;

  // TypeScript ESM sources import `./x.js` for a file that is `./x.ts`.
  const stem = base.replace(/\.(?:js|mjs)$/, '');
  const candidates = [
    base,
    ...MODULE_EXTENSIONS.map((extension) => `${stem}${extension}`),
    ...MODULE_EXTENSIONS.map((extension) => `${base}/route${extension}`),
    ...MODULE_EXTENSIONS.map((extension) => `${base}/index${extension}`),
  ];

  for (const candidate of candidates) {
    if (!/\.(?:ts|tsx|js|mjs)$/.test(candidate)) continue;
    try {
      if ((await fs.stat(path.join(root, candidate))).isFile()) return candidate;
    } catch {
      // Not this candidate.
    }
  }
  return undefined;
}

/** `export * from './x'` statements; `export * as ns` exports a namespace, not methods. */
function starReExports(source: ts.SourceFile): readonly { specifier: string; line: number }[] {
  const found: { specifier: string; line: number }[] = [];
  for (const statement of source.statements) {
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.exportClause === undefined &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      const { line } = source.getLineAndCharacterOfPosition(statement.getStart(source));
      found.push({ specifier: statement.moduleSpecifier.text, line: line + 1 });
    }
  }
  return found;
}

/**
 * Exported names that are HTTP methods, in every form a route module uses to
 * export them. Each form below was seen serving real routes in dub:
 *
 * - `export function GET() {}` / `export const GET = withWorkspace(...)`
 * - `export { handler as GET, handler as POST }` — NextAuth and SAML handlers
 * - `export { POST } from "../route"` / `export { GET as HEAD } from './x'` —
 *   the exported name is the method, wherever the binding comes from
 * - `export const { POST } = serve(...)` — Upstash Workflow's handler factory
 */
function exportedHandlerMethods(
  source: ts.SourceFile,
): readonly { method: HttpMethod; line: number }[] {
  const methods: { method: HttpMethod; line: number }[] = [];

  const record = (name: string, node: ts.Node): void => {
    if (!ROUTE_HANDLER_METHODS.has(name)) return;
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    methods.push({ method: name as HttpMethod, line: line + 1 });
  };

  const recordBinding = (name: ts.BindingName, node: ts.Node): void => {
    if (ts.isIdentifier(name)) {
      record(name.text, node);
      return;
    }
    // Only the top level of a destructuring pattern: `{ POST }` and
    // `{ handler: POST }` bind POST; a rest element binds an object.
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element) || element.dotDotDotToken !== undefined) continue;
      if (ts.isIdentifier(element.name)) record(element.name.text, element);
    }
  };

  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const clause = statement.exportClause;
      if (clause === undefined || !ts.isNamedExports(clause)) continue;
      for (const element of clause.elements) {
        if (!element.isTypeOnly) record(element.name.text, element);
      }
      continue;
    }

    const isExported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      record(statement.name.text, statement);
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        recordBinding(declaration.name, declaration);
      }
    }
  }

  return methods.sort((a, b) =>compareStrings(a.method, b.method));
}

/** Exposed for tests. */
export { exportedHandlerMethods };
