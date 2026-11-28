import fg from 'fast-glob';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { CSHARP_IGNORE_GLOBS, readCSharpSource } from '../csharp-source.js';
import { analyseControllers, sharedConstants } from './aspnet-controllers.js';
import { analyseMinimalApis } from './aspnet-minimal.js';

/**
 * ASP.NET Core endpoints: attribute-routed controllers and minimal APIs.
 *
 * There is no C# parser here (see csharp-source.ts), so every entry is `regex`
 * / low certainty. The two styles are read by separate modules because they
 * share nothing but the route-template syntax: a controller's URL comes from
 * attributes on a class hierarchy (aspnet-controllers.ts), a minimal API's from
 * following route builders through the program (aspnet-minimal.ts).
 *
 * Test projects and build output are never read. A test project routinely
 * declares a stub controller, and `obj/` holds generated copies of real ones.
 */

export interface AspNetResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: AspNetResult = { found: false, entries: [], gaps: [] };

/** Cheap pre-filter: a file with none of these cannot contribute an endpoint or a route constant. */
const RELEVANT =
  /\[\s*(?:Http[A-Z]|Route\b|ApiController\b|AcceptVerbs\b|Authorize\b|AllowAnonymous\b)|\.\s*Map[A-Z]\w*\s*[<(]|\bUseEndpoints\b|\bconst\s+string\b|\bICarterModule\b|\bEndpoint(?:WithoutRequest)?\s*<|:\s*[\w.]*Controller(?:Base)?\b|\b(?:IEndpointRouteBuilder|RouteGroupBuilder|WebApplication)\b/;

/** Analyse C# sources already in memory: repo-relative path → contents. */
export function analyseAspNetSources(files: ReadonlyMap<string, string>): AspNetResult {
  const sources = [...files]
    .filter(([, contents]) => RELEVANT.test(contents))
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([file, contents]) => readCSharpSource(file, contents));
  if (sources.length === 0) return EMPTY;

  const constants = sharedConstants(sources);
  const controllers = analyseControllers(sources, constants);
  const minimal = analyseMinimalApis(sources, constants);

  const entries = [...controllers.entries, ...minimal.entries].sort(
    (a, b) =>
      compareStrings(a.path, b.path) ||
      compareStrings(a.method, b.method) ||
      compareStrings(a.source.file, b.source.file) ||
      (a.source.line ?? 0) - (b.source.line ?? 0),
  );
  const gaps = [...controllers.gaps, ...minimal.gaps].sort(
    (a, b) =>
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
      (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
      compareStrings(a.message, b.message),
  );
  return entries.length === 0 && gaps.length === 0 ? EMPTY : { found: true, entries, gaps };
}

export async function extractAspNetEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<AspNetResult> {
  const files = (
    await fg(['**/*.cs'], {
      cwd: args.root,
      ignore: [...args.exclude, ...CSHARP_IGNORE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);
  if (files.length === 0) return EMPTY;

  const contents = new Map<string, string>();
  for (const relative of files) {
    try {
      contents.set(relative, await fs.readFile(path.join(args.root, relative), 'utf8'));
    } catch {
      continue;
    }
  }
  return analyseAspNetSources(contents);
}
