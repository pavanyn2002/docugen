import fg from '../../util/glob.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { importedModules, parseSourceFile, positionOf, ts } from '../../util/ts-ast.js';
import { toPosix } from '../../util/paths.js';
import { paramsOf } from './paths.js';

/** A dependency name that only a project deployed to Vercel installs. */
const isVercelPackage = (name: string): boolean => name === 'vercel' || name.startsWith('@vercel/');

/**
 * Standalone Vercel functions live directly under each application's api/.
 *
 * `api/` is also the most common name there is for a backend package, so the
 * directory alone proves nothing: directus keeps its whole Express server in
 * an `api/` workspace, and reading its default-exported modules as functions
 * invented 31 `ALL /api/src/...` endpoints and a Vercel deployment that does
 * not exist. A directory is read only when the project it belongs to shows
 * Vercel evidence — `vercel.json`, a `.vercel/` link, a `vercel` or
 * `@vercel/*` dependency, or a handler importing `@vercel/*` — and never when
 * `api/` is itself a package with its own package.json.
 */
export async function extractVercelEndpoints(args: {
  root: string;
  exclude: readonly string[];
  workspaces: readonly string[];
}): Promise<{ entries: readonly EndpointEntry[]; gaps: readonly Gap[]; found: boolean }> {
  const entries: EndpointEntry[] = [];
  const gaps: Gap[] = [];
  const bases = [...new Set(['', ...args.workspaces])];
  const evidence = new Map<string, boolean>();
  for (const base of bases) evidence.set(base, await hasVercelEvidence(args.root, base));
  const rootEvidence = evidence.get('') === true;

  const directories: { dir: string; base: string }[] = [];
  for (const base of bases) {
    const dir = path.posix.join(base, 'api');
    // A package of its own is a workspace, not a folder of functions.
    if (await exists(path.join(args.root, dir, 'package.json'))) continue;
    directories.push({ dir, base });
  }
  const files = await fg(directories.map(({ dir }) => `${fg.escapePath(dir)}/**/*.{js,ts,mjs,cjs}`), {
    cwd: args.root, ignore: [...args.exclude], onlyFiles: true,
  });

  const candidates = new Map<string, { file: string; source: ts.SourceFile; handler: ts.Statement; importsVercel: boolean }[]>();
  for (const file of files.map(toPosix).sort()) {
    if (file.endsWith('.d.ts')) continue;
    const source = parseSourceFile(file, await fs.readFile(path.join(args.root, file), 'utf8'));
    const handler = source.statements.find(statement => {
      if (ts.isFunctionDeclaration(statement)) {
        return statement.body !== undefined && ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) === true;
      }
      const expression = ts.isExportAssignment(statement) && !statement.isExportEquals
        ? statement.expression
        : ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)
          && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && statement.expression.left.getText(source) === 'module.exports'
          ? statement.expression.right : undefined;
      return expression !== undefined && (ts.isFunctionExpression(expression) || ts.isArrowFunction(expression));
    });
    if (handler === undefined) continue;
    const dir = directories.map(candidate => candidate.dir)
      .filter(candidate => file.startsWith(candidate + '/')).sort((a, b) => b.length - a.length)[0];
    if (dir === undefined) continue;
    const importsVercel = importedModules(source).some(isVercelPackage);
    candidates.set(dir, [...(candidates.get(dir) ?? []), { file, source, handler, importsVercel }]);
  }

  for (const { dir, base } of directories) {
    const handlers = candidates.get(dir) ?? [];
    if (handlers.length === 0) continue;
    const confirmed = rootEvidence || evidence.get(base) === true || handlers.some(handler => handler.importsVercel);
    if (!confirmed) {
      // Reported rather than dropped: these may still be Vercel functions
      // configured only in the Vercel dashboard.
      gaps.push({ extractor: 'endpoints', kind: 'vercel-functions-unconfirmed',
        message: `${dir}/ holds ${handlers.length} default-exported handler(s) laid out like Vercel functions, but the project shows no Vercel evidence (vercel.json, .vercel/, a vercel or @vercel/* dependency), so they are not documented as endpoints.`,
        source: { file: (handlers[0] as { file: string }).file },
      });
      continue;
    }
    for (const { file, source, handler } of handlers) {
      const segments = file.slice(dir.length + 1).replace(/\.(?:js|ts|mjs|cjs)$/, '').split('/');
      if (segments.at(-1) === 'index') segments.pop();
      const route = '/api' + (segments.length === 0 ? '' : '/' + segments.map(segment =>
        /^\[\.\.\.[^\]]+\]$/.test(segment) ? '*' : segment.replace(/^\[([^\]]+)\]$/, ':$1'),
      ).join('/'));
      const ref = positionOf(source, handler, file);
      entries.push({ id: `endpoint:ALL:${route}`, source: ref, handler: ref,
        extractionMethod: 'ast', certainty: 'high', method: 'ALL', path: route,
        params: paramsOf(route), middleware: [],
      });
      gaps.push({ extractor: 'endpoints', kind: 'vercel-method-undetermined',
        message: `${route} is a Vercel function. The HTTP methods it accepts are not statically determined.`, source: ref,
      });
    }
  }
  return { entries, gaps, found: entries.length > 0 };
}

async function hasVercelEvidence(root: string, base: string): Promise<boolean> {
  const dir = path.join(root, base);
  if (await exists(path.join(dir, 'vercel.json')) || await exists(path.join(dir, '.vercel'))) return true;
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(field => {
      const deps = manifest[field];
      return typeof deps === 'object' && deps !== null && Object.keys(deps).some(isVercelPackage);
    });
  } catch {
    return false;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}
