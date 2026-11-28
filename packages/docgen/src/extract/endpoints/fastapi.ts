import fg from 'fast-glob';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod } from '../../types/entries.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { joinPath } from './paths.js';
import {
  lineOf,
  PYTHON_METHOD,
  pythonParams,
  readPythonImports,
  resolvePythonModule,
  stripPythonComments,
} from './python.js';

/**
 * FastAPI endpoints.
 *
 * The declaration itself is easy — a decorator with a literal path. The hard
 * part is the same one Express has: a router declares `/items` and something
 * else mounts it with `include_router(router, prefix="/api/v1")`, so a reader
 * of the router file alone sees the wrong URL. Both prefixes have to be
 * followed across modules or every endpoint is documented at the wrong path,
 * which is worse than not documenting it at all.
 */

const HTTP_METHODS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
]);

export interface FastApiResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: FastApiResult = { found: false, entries: [], gaps: [] };

interface Registration {
  readonly variable: string;
  readonly method: HttpMethod;
  readonly routePath: string;
  readonly line: number;
  readonly handler?: string;
  /** `router.get("/x")(handler)`: only trusted on a router declared in the file. */
  readonly callStyle?: boolean;
}

interface RouterDecl {
  /** '' for a FastAPI app, or the router's own `prefix=` argument. */
  readonly ownPrefix: string;
  readonly isApp: boolean;
  /**
   * The class instantiated, when it is neither `FastAPI` nor `APIRouter` and so
   * has to be shown to be an APIRouter before the router is believed:
   * `BackofficeRouter` in `router = BackofficeRouter()`.
   */
  readonly customClass?: string;
  /** `get_api_router_class(Route)()`: `customClass` is a factory, not a class. */
  readonly fromFactory?: boolean;
}

interface Include {
  /** The router the call was made on: `app` in `app.include_router(...)`. */
  readonly receiver: string;
  /** Expression passed to include_router, e.g. `router` or `items.router`. */
  readonly target: string;
  readonly prefix: string;
  readonly line: number;
}

interface FileAnalysis {
  readonly file: string;
  readonly routers: ReadonlyMap<string, RouterDecl>;
  readonly registrations: readonly Registration[];
  readonly includes: readonly Include[];
  readonly imports: ReadonlyMap<string, string>;
}

/**
 * `X = APIRouter(prefix="/items")` / `X = FastAPI()` / `X = BackofficeRouter()`,
 * or `X = factory(...)()`. Only the opening bracket is matched; the arguments
 * are read to their balancing bracket, since they hold calls of their own.
 */
const ROUTER_DECL = /^[ \t]*(\w+)[ \t]*=[ \t]*((?:\w+\.)*(\w+))[ \t]*\(/gm;

/** A class name that reads as a router: `APIRouter`, `BackofficeRouter`. */
const ROUTER_CLASS_NAME = /^\w+Router$/;

/** `@router.get("/x", ...)` — the decorator that declares a route. */
const DECORATOR = /^[ \t]*@(\w+)\.(\w+)[ \t]*\(\s*(["'])([^"']*)\3/gm;

/** `router.get("/x")(handler)` — the decorator applied by hand. */
const CALL_ROUTE = /^[ \t]*(\w+)\.(\w+)[ \t]*\(/gm;

const FASTAPI_IMPORT = /\bfrom\s+fastapi\b|\bimport\s+fastapi\b/;

/** Index just past the bracket that closes the one opening at `open - 1`. */
function closeOf(text: string, open: number): number | undefined {
  let depth = 1;
  let quote: string | undefined;
  for (let cursor = open; cursor < text.length; cursor += 1) {
    const char = text[cursor] as string;
    if (quote !== undefined) {
      if (char === '\\') cursor += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return cursor + 1;
    }
  }
  return undefined;
}

/** `app.include_router(items.router, prefix="/api")`. */
const INCLUDE = /(\w+)\.include_router\s*\(\s*([\w.]+)([\s\S]*?)\)/gm;

/** `prefix="/x"` inside a call's argument text. */
function prefixArg(argumentText: string): string {
  const match = /prefix\s*=\s*(["'])([^"']*)\1/.exec(argumentText);
  return match?.[2] ?? '';
}

export function analyseFastApiFile(file: string, rawContents: string): FileAnalysis {
  const contents = stripPythonComments(rawContents);

  const routers = new Map<string, RouterDecl>();
  ROUTER_DECL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ROUTER_DECL.exec(contents)) !== null) {
    const variable = match[1] as string;
    const callee = match[2] as string;
    const kind = match[3] as string;
    const argsStart = match.index + match[0].length;
    const argsEnd = closeOf(contents, argsStart);
    if (argsEnd === undefined) continue;
    let argumentText = contents.slice(argsStart, argsEnd - 1);

    // `get_api_router_class(Route)()`: a factory returning a router class,
    // instantiated on the spot (Polar's checkout-link app).
    const second = /^[ \t]*\(/.exec(contents.slice(argsEnd));
    if (second !== null) {
      const secondStart = argsEnd + second[0].length;
      const secondEnd = closeOf(contents, secondStart);
      if (secondEnd === undefined) continue;
      argumentText = contents.slice(secondStart, secondEnd - 1);
      routers.set(variable, {
        ownPrefix: prefixArg(argumentText),
        isApp: false,
        customClass: callee,
        fromFactory: true,
      });
      continue;
    }

    if (kind === 'FastAPI') {
      routers.set(variable, { ownPrefix: '', isApp: true });
    } else if (ROUTER_CLASS_NAME.test(kind)) {
      // Every router kind serves its own `prefix=`; a custom subclass is
      // still an APIRouter and takes the same arguments.
      routers.set(variable, {
        ownPrefix: prefixArg(argumentText),
        isApp: false,
        ...(kind === 'APIRouter' ? {} : { customClass: callee }),
      });
    }
  }

  const registrations: Registration[] = [];
  DECORATOR.lastIndex = 0;
  while ((match = DECORATOR.exec(contents)) !== null) {
    const variable = match[1] as string;
    const verb = (match[2] as string).toLowerCase();
    if (!HTTP_METHODS.has(verb)) continue;

    const line = lineOf(contents, match.index);
    // The decorated function is the handler; it is the next def after this.
    const after = contents.slice(match.index);
    const handler = /^\s*(?:async[ \t]+)?def[ \t]+(\w+)/m.exec(after.replace(/^[^\n]*\n/, ''));

    registrations.push({
      variable,
      method: verb.toUpperCase() as HttpMethod,
      routePath: match[4] as string,
      line,
      ...(handler?.[1] === undefined ? {} : { handler: handler[1] }),
    });
  }

  // `app.get("/robots.txt", include_in_schema=False)(robots_txt)` registers the
  // route exactly as the decorator would (Polar's checkout-link app). Only read
  // on a router declared in this file: `cache.get("key")(arg)` is not a route.
  CALL_ROUTE.lastIndex = 0;
  while ((match = CALL_ROUTE.exec(contents)) !== null) {
    const variable = match[1] as string;
    const verb = (match[2] as string).toLowerCase();
    if (!HTTP_METHODS.has(verb) || !routers.has(variable)) continue;
    const argsStart = match.index + match[0].length;
    const routePath = /^\s*(["'])([^"']*)\1/.exec(contents.slice(argsStart));
    const argsEnd = closeOf(contents, argsStart);
    if (routePath === null || argsEnd === undefined) continue;
    const applied = /^[ \t]*\(\s*([\w.]+)\s*\)/.exec(contents.slice(argsEnd));
    if (applied === null) continue;
    registrations.push({
      variable,
      method: verb.toUpperCase() as HttpMethod,
      routePath: routePath[2] as string,
      line: lineOf(contents, match.index),
      handler: applied[1] as string,
      callStyle: true,
    });
  }

  const includes: Include[] = [];
  INCLUDE.lastIndex = 0;
  while ((match = INCLUDE.exec(contents)) !== null) {
    includes.push({
      receiver: match[1] as string,
      target: match[2] as string,
      prefix: prefixArg(match[3] as string),
      line: lineOf(contents, match.index),
    });
  }

  return { file, routers, registrations, includes, imports: readPythonImports(contents) };
}

export async function extractFastApiEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<FastApiResult> {
  const files = (
    await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);

  if (files.length === 0) return EMPTY;

  const fileSet = new Set(files);
  const analyses = new Map<string, FileAnalysis>();
  const routerClasses = new RouterClassResolver(args.root, fileSet);

  for (const relative of files) {
    let contents: string;
    try {
      contents = await fs.readFile(path.join(args.root, relative), 'utf8');
    } catch {
      continue;
    }
    // A route file need not import fastapi itself: Polar's endpoint modules
    // import `APIRouter` from `polar.routing` and the backoffice ones build
    // `BackofficeRouter()`, and its root `polar/api.py` only includes them.
    // Such files are admitted on a router declaration or an include, and then
    // kept only if the router is shown to be an APIRouter (below), so Django's
    // `router = DefaultRouter()` does not make a FastAPI app of a DRF project.
    const importsFastApi = FASTAPI_IMPORT.test(contents);
    if (!importsFastApi && !/\w+Router\s*\(|\.include_router\s*\(/.test(contents)) continue;

    const raw = analyseFastApiFile(relative, contents);
    const analysis = await confirmRouters(raw, importsFastApi, routerClasses);
    if (analysis.routers.size === 0 && analysis.registrations.length === 0) continue;
    analyses.set(relative, analysis);
  }

  if (analyses.size === 0) return EMPTY;

  const gaps: Gap[] = [];

  /**
   * Where each (file, router variable) is mounted — the prefix contributed by
   * whatever included it, *not* counting its own `prefix=`.
   *
   * Kept separate from the router's own prefix because the two compose: a
   * router declaring `prefix="/items"` and included at `prefix="/api/v1"`
   * serves `/api/v1/items`, and only that. Seeding this map with the own
   * prefix instead made the router look mounted at both paths and documented
   * every one of its endpoints twice.
   *
   * A router included from two places genuinely does serve both, so a set.
   */
  const mounts = new Map<string, Set<string>>();
  const key = (file: string, variable: string): string => `${file}#${variable}`;

  // An app is the root of the tree: it is mounted at the origin by definition.
  for (const analysis of analyses.values()) {
    for (const [variable, decl] of analysis.routers) {
      if (decl.isApp) mounts.set(key(analysis.file, variable), new Set(['']));
    }
  }

  /** Resolve `items.router` / `router` to the file and variable it names. */
  const resolveTarget = (
    analysis: FileAnalysis,
    target: string,
  ): { file: string; variable: string } | undefined => {
    const [head, tail] = target.split('.');
    if (head === undefined) return undefined;

    // Declared in this file: `include_router(router)`.
    if (tail === undefined && analysis.routers.has(head)) {
      return { file: analysis.file, variable: head };
    }

    const specifier = analysis.imports.get(head);
    if (specifier === undefined) return undefined;

    // `from .routers import items` + `items.router`, or
    // `from .routers.items import router` + `router`.
    const moduleSpec = tail === undefined ? stripLastSegment(specifier) : specifier;
    const variable = tail ?? (specifier.split('.').pop() as string);

    const resolved = resolvePythonModule(analysis.file, moduleSpec, fileSet);
    if (resolved === undefined) return undefined;

    const targetAnalysis = analyses.get(resolved);
    if (targetAnalysis === undefined || !targetAnalysis.routers.has(variable)) return undefined;
    return { file: resolved, variable };
  };

  // Iterated to a fixed point so a router included through two hops still gets
  // the full prefix. Bounded because a cycle would otherwise never settle.
  for (let pass = 0; pass < analyses.size + 1; pass += 1) {
    let changed = false;

    for (const analysis of analyses.values()) {
      for (const include of analysis.includes) {
        const resolved = resolveTarget(analysis, include.target);
        if (resolved === undefined) {
          if (pass === 0) {
            gaps.push({
              extractor: 'endpoints',
              kind: 'include-router-unresolved',
              message:
                `include_router(${include.target}, ...) could not be followed to a router in ` +
                'this repository, so the endpoints it mounts are documented without this prefix.',
              source: { file: analysis.file, line: include.line },
            });
          }
          continue;
        }

        // The including router's *full* path is its own mount plus its own
        // prefix; that is what the included router hangs off.
        const parentVariable = include.receiver;
        const parentMounts = mounts.get(key(analysis.file, parentVariable)) ?? new Set(['']);
        const parentOwn = analysis.routers.get(parentVariable)?.ownPrefix ?? '';

        const bucket = mounts.get(key(resolved.file, resolved.variable)) ?? new Set<string>();
        for (const parentMount of parentMounts) {
          const combined = `${parentMount}${parentOwn}${include.prefix}`;
          if (!bucket.has(combined)) {
            bucket.add(combined);
            changed = true;
          }
        }
        mounts.set(key(resolved.file, resolved.variable), bucket);
      }
    }

    if (!changed) break;
  }

  const entries: EndpointEntry[] = [];

  for (const analysis of analyses.values()) {
    for (const registration of analysis.registrations) {
      // A router never included anywhere still serves its own prefix; saying
      // nothing about it would hide endpoints that exist in the file.
      const own = analysis.routers.get(registration.variable)?.ownPrefix ?? '';
      const bucket = mounts.get(key(analysis.file, registration.variable));
      const effective =
        bucket === undefined || bucket.size === 0
          ? [own]
          : [...bucket].map((mount) => `${mount}${own}`).sort(compareStrings);

      for (const prefix of [...new Set(effective)]) {
        const fullPath = joinPath(prefix, registration.routePath);
        entries.push({
          id: `endpoint:${registration.method}:${fullPath}`,
          source: { file: analysis.file, line: registration.line },
          extractionMethod: PYTHON_METHOD,
          certainty: 'low',
          method: registration.method,
          path: fullPath,
          params: pythonParams(fullPath),
          middleware: [],
          ...(registration.handler === undefined
            ? {}
            : { handler: { file: analysis.file, line: registration.line } }),
        });
      }
    }
  }

  return { found: true, entries, gaps };
}

/**
 * Keep the routers of a file that are shown to be FastAPI routers, and the
 * routes and includes that hang off them.
 *
 * `FastAPI` and `APIRouter` are taken at their word. Any other `*Router` class
 * is followed to its definition: Polar's `BackofficeRouter` is
 * `get_api_router_class(TransactionalAPIRoute)`, a factory defined in a module
 * that imports `APIRouter` from fastapi, whereas DRF's `DefaultRouter` and
 * Sentry's `SiloRouter` lead elsewhere and are not FastAPI routers at all.
 */
async function confirmRouters(
  analysis: FileAnalysis,
  importsFastApi: boolean,
  resolver: RouterClassResolver,
): Promise<FileAnalysis> {
  const routers = new Map<string, RouterDecl>();
  for (const [variable, decl] of analysis.routers) {
    if (decl.customClass === undefined) {
      routers.set(variable, decl);
      continue;
    }
    const verdict = await resolver.verdict(analysis.file, decl.customClass);
    // A class from a package outside the repository cannot be followed; in a
    // file that imports fastapi a `*Router` is still most likely an APIRouter
    // subclass (fastapi-utils' `InferringRouter`), as before this check. A
    // factory call proves nothing by its name, so it needs a positive answer.
    const accepted =
      verdict === true || (verdict === undefined && importsFastApi && decl.fromFactory !== true);
    if (accepted) routers.set(variable, decl);
  }

  // A file that imports fastapi keeps every decorated route, as it always has:
  // a router this check cannot confirm is still more likely real than not.
  // Elsewhere only routes on a confirmed router are believed.
  const registrations = analysis.registrations.filter(
    (registration) =>
      routers.has(registration.variable) || (importsFastApi && registration.callStyle !== true),
  );
  const includes = analysis.includes.filter(
    (include) => routers.has(include.receiver) || importsFastApi,
  );
  return { ...analysis, routers, registrations, includes };
}

/**
 * Whether a name in a file denotes an APIRouter class (or a factory of one):
 * true when shown, false when it is shown to be something else, undefined when
 * the trail leaves the repository or cannot be read.
 */
class RouterClassResolver {
  private readonly sources = new Map<string, string | undefined>();

  constructor(
    private readonly root: string,
    private readonly files: ReadonlySet<string>,
  ) {}

  async verdict(file: string, name: string, depth = 0): Promise<boolean | undefined> {
    const last = name.split('.').pop() as string;
    if (last === 'APIRouter') return true;
    if (depth > 8) return undefined;
    const source = await this.source(file);
    if (source === undefined) return undefined;
    const imports = readPythonImports(source);

    // `routing.BackofficeRouter`: follow the module named by the head.
    if (name.includes('.')) {
      const [head, ...rest] = name.split('.');
      const specifier = imports.get(head as string);
      if (specifier === undefined) return undefined;
      const moduleSpec = [specifier, ...rest.slice(0, -1)].join('.');
      return this.followModule(file, moduleSpec, last, depth);
    }

    const imported = imports.get(name);
    if (imported !== undefined) {
      // `from ..routing import X` is `..routing.X`: the module is everything
      // before the last segment, leading dots included.
      const [, dots = '', dotted = ''] = /^(\.*)(.*)$/.exec(imported) ?? [];
      const segments = dotted.split('.');
      const importedName = segments.pop() as string;
      return this.followModule(file, `${dots}${segments.join('.')}`, importedName, depth);
    }

    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const classHeader = new RegExp(`^class[ \\t]+${escaped}[ \\t]*\\(([^)]*)\\)[ \\t]*:`, 'm').exec(source);
    if (classHeader !== null) {
      const bases = (classHeader[1] as string)
        .split(',')
        .map((base) => base.trim().replace(/\[[\s\S]*$/, ''))
        .filter((base) => /^[\w.]+$/.test(base));
      let verdict: boolean | undefined = false;
      for (const base of bases) {
        const answer = await this.verdict(file, base, depth + 1);
        if (answer === true) return true;
        if (answer === undefined) verdict = undefined;
      }
      return verdict;
    }

    // `BackofficeRouter = get_api_router_class(TransactionalAPIRoute)` or a
    // plain alias: the answer is whatever the right-hand side names.
    const assigned = new RegExp(`^${escaped}[ \\t]*(?::[^=\\n]+)?=[ \\t]*([\\w.]+)`, 'm').exec(source);
    if (assigned?.[1] !== undefined && assigned[1] !== name) {
      return this.verdict(file, assigned[1], depth + 1);
    }

    // A factory function: believed when its module imports APIRouter from
    // fastapi, which is what it builds the class from.
    if (new RegExp(`^(?:async[ \\t]+)?def[ \\t]+${escaped}\\b`, 'm').test(source)) {
      return [...imports.values()].some((specifier) => /^fastapi(?:\.\w+)*\.APIRouter$/.test(specifier));
    }
    return undefined;
  }

  private async followModule(
    file: string,
    moduleSpec: string,
    name: string,
    depth: number,
  ): Promise<boolean | undefined> {
    const resolved = resolvePythonModule(file, moduleSpec, this.files);
    if (resolved === undefined) {
      // Out of the repository: only fastapi itself (or a package built on it,
      // like `fastapi_utils`) is known to export routers.
      return /^fastapi\w*(?:\.|$)/.test(moduleSpec) ? true : undefined;
    }
    return this.verdict(resolved, name, depth + 1);
  }

  private async source(file: string): Promise<string | undefined> {
    if (!this.sources.has(file)) {
      let contents: string | undefined;
      try {
        contents = stripPythonComments(await fs.readFile(path.join(this.root, file), 'utf8'));
      } catch {
        contents = undefined;
      }
      this.sources.set(file, contents);
    }
    return this.sources.get(file);
  }
}

/** `.routers.items` -> `.routers`, so a module import can be resolved. */
function stripLastSegment(specifier: string): string {
  const index = specifier.lastIndexOf('.');
  return index <= 0 ? specifier : specifier.slice(0, index);
}
