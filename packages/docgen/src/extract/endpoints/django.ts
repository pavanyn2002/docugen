import fg from '../../util/glob.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
import path from 'node:path';
import { descendants, field, loadGrammar, namedChildren, withTreeSync } from '../../parse/tree-sitter.js';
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
import {
  classViewFacts,
  expandRouter,
  findRouter,
  functionViewPermissions,
  PythonIndex,
  routerNameOfInclude,
  routersAssignedToUrlpatterns,
} from './drf.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * Django URL configuration.
 *
 * Two things make this different from every other endpoint extractor.
 *
 * The URL tree is assembled through `include()`, so a path in an app's
 * `urls.py` is only half the address — the project's root urlconf supplies the
 * rest. Following that is the whole job, exactly as with an Express mount.
 *
 * And a Django URL carries no HTTP method: the view decides which verbs it
 * answers. Where the view says so in a way that can be read — an `@api_view`
 * list, or the handler methods of a class-based view — those verbs are
 * recorded. Where it does not, the endpoint is `ALL` and a gap says the method
 * set was not determined. Writing `GET` because most views are GET would be a
 * claim nothing in the code supports.
 */

export interface DjangoResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: DjangoResult = { found: false, entries: [], gaps: [] };

/**
 * `path('x/', view)` and `re_path(r'^x$', view)`.
 *
 * The view is captured up to the next comma rather than the next paren, because
 * `views.PostDetail.as_view()` carries parens of its own — stopping at the first
 * one truncated the name to `views.PostDetail.as_view(` and produced a broken
 * pattern downstream.
 */
const URL_ENTRY = /\b(path|re_path|url)\s*\(\s*((?:[rR]?(["'])[^"']*\3\s*)+),\s*([^,]+)/gm;

/**
 * The path a run of string literals spells. Python joins adjacent literals,
 * so `path("v2/" "items/", view)` is `v2/items/`; reading only the first one
 * failed the whole match and the route vanished without a gap.
 */
function joinedLiterals(text: string): string {
  return [...text.matchAll(/[rR]?(["'])([^"']*)\1/g)].map((literal) => literal[2] as string).join('');
}

/** `include('app.urls')` or `include(other)` inside the second argument. */
const INCLUDE_CALL = /^\s*include\s*\(\s*(?:(["'])([^"']*)\1|([\w.]+))/;

/** `include([` or `include(([`: a list of patterns written where a module would be named. */
const INLINE_INCLUDE = /^\s*include\s*\(\s*\(?\s*\[/;

const VIEW_METHODS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
]);

interface UrlRow {
  readonly rawPath: string;
  readonly target: string;
  readonly line: number;
  readonly isRegex: boolean;
  /** Path segments of the inline `include([...])` lists this row sits in. */
  readonly inlinePrefix: string;
  /** The row is itself an inline `include([...])`; its children carry the routes. */
  readonly isInlineInclude: boolean;
}

/** The bracketed list of one inline `include([...])`, by offset. */
interface InlineInclude {
  readonly start: number;
  readonly end: number;
  readonly segment: string;
}

interface UrlFile {
  readonly file: string;
  readonly rows: readonly UrlRow[];
  readonly inlineIncludes: readonly InlineInclude[];
  readonly imports: ReadonlyMap<string, string>;
}

/** Normalise a Django pattern to a URL path docgen can print. */
export function normaliseDjangoPath(rawPath: string, isRegex: boolean): string {
  if (!isRegex) return `/${rawPath}`.replace(/\/+/g, '/');
  // `^users/(?P<pk>\d+)/$` -> `/users/<pk>/`
  const named = rawPath
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    // `^tags/?$` accepts the path with or without the slash; `?` is regex
    // syntax, not part of the URL.
    .replace(/\/\?$/, '/')
    .replace(/\(\?P<(\w+)>[^)]*\)/g, '<$1>')
    .replace(/\([^)]*\)/g, '<unnamed>');
  return `/${named}`.replace(/\/+/g, '/');
}

export function analyseUrlFile(file: string, rawContents: string): UrlFile {
  // The same text `PythonIndex` reads, so an offset means the same place in both.
  const contents = stripPythonComments(rawContents.replace(/\r\n/g, '\n'));
  const rows: UrlRow[] = [];
  const inlineIncludes: InlineInclude[] = [];

  URL_ENTRY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_ENTRY.exec(contents)) !== null) {
    const isRegex = match[1] !== 'path';
    const rawPath = joinedLiterals(match[2] as string);
    const rawTarget = match[4] as string;
    const inlinePrefix = inlinePrefixAt(inlineIncludes, match.index);

    // `path('api/', include([path(...), ...]))`: the list is written in place,
    // so its rows are scanned next and take this row's path as their prefix.
    const inline = INLINE_INCLUDE.exec(rawTarget);
    if (inline !== null) {
      const start = match.index + match[0].length - rawTarget.length + inline[0].length - 1;
      inlineIncludes.push({
        start,
        end: closingBracket(contents, start),
        segment: joinPath(inlinePrefix, normaliseDjangoPath(rawPath, isRegex)),
      });
      URL_ENTRY.lastIndex = start + 1;
    }

    rows.push({
      rawPath,
      // One line, so a target that spans lines cannot break a table row.
      target: trimUnbalanced(rawTarget.trim()).replace(/\s+/g, ' '),
      line: lineOf(contents, match.index),
      isRegex,
      inlinePrefix,
      isInlineInclude: inline !== null,
    });
  }

  return { file, rows, inlineIncludes, imports: readPythonImports(contents) };
}

/** The joined path of every inline include list that contains `offset`. */
function inlinePrefixAt(includes: readonly InlineInclude[], offset: number): string {
  // Lists nest, and the innermost one already holds its ancestors' segments.
  const enclosing = includes.filter((item) => offset > item.start && offset < item.end);
  return enclosing[enclosing.length - 1]?.segment ?? '';
}

/** Offset of the `]` that closes the `[` at `open`; the end of text if it never closes. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote !== undefined) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '[') depth += 1;
    else if (char === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return text.length;
}

/**
 * Verbs a view answers, when the view says so plainly.
 *
 * Returns an empty list when it does not, which the caller turns into a gap
 * rather than a guess.
 */
export function methodsOfView(source: string, viewName: string): readonly HttpMethod[] {
  const stripped = stripPythonComments(source);
  // The name comes from the target repo's source, so it is escaped before being
  // built into a pattern. An unescaped one is a hard crash on input as ordinary
  // as `views.PostDetail.as_view()`.
  const name = escapeForRegExp(viewName);

  // @api_view(["GET", "POST"]) above a function view.
  const decorated = apiViewDecorator(source, viewName);
  if (decorated?.[1] !== undefined) {
    const verbs = [...decorated[1].matchAll(/["'](\w+)["']/g)]
      .map((entry) => (entry[1] as string).toUpperCase())
      .filter((verb) => VIEW_METHODS.has(verb.toLowerCase()));
    if (verbs.length > 0) return [...new Set(verbs)] as HttpMethod[];
  }

  // A class-based view: its handler methods are the verbs it answers.
  // The bases may wrap onto several lines (`class OrderView(\n    Mixin, APIView\n):`),
  // as formatters do once the list is long, so they are read up to their
  // closing bracket rather than to the end of the `class` line.
  const classBody = new RegExp(
    `class\\s+${name}\\b(?:\\s*\\((?:[^()]|\\([^()]*\\))*\\))?\\s*:[ \\t]*\\n([\\s\\S]*?)(?=\\nclass\\s|$)`,
  ).exec(stripped);
  if (classBody?.[1] !== undefined) {
    const verbs = [...classBody[1].matchAll(/^\s{4}(?:async\s+)?def\s+(\w+)\s*\(/gm)]
      .map((entry) => (entry[1] as string).toLowerCase())
      .filter((name) => VIEW_METHODS.has(name))
      .map((name) => name.toUpperCase() as HttpMethod);
    if (verbs.length > 0) return [...new Set(verbs)];
  }

  return [];
}

/**
 * Bind decorators through syntax so multiline arguments and quoted keywords cannot change ownership.
 *
 * Synchronous, so `loadGrammar('python')` must have been awaited first;
 * {@link extractDjangoEndpoints} does that before it reads any view. A source
 * that never names `api_view` cannot match and is not parsed at all.
 */
function apiViewDecorator(source: string, viewName: string): RegExpExecArray | null {
  if (!source.includes('api_view')) return null;
  return withTreeSync('python', source, (root) => {
    if (root.hasError) return null;
    for (const definition of descendants(root, 'function_definition')) {
      const owner = definition.parent;
      if (field(definition, 'name')?.text !== viewName || owner?.type !== 'decorated_definition') continue;
      for (const decorator of namedChildren(owner).filter((child) => child.type === 'decorator')) {
        const match = /^@api_view\s*\(\s*\[([^\]]*)\]/.exec(decorator.text);
        if (match !== null) return match;
      }
    }
    return null;
  });
}

export async function extractDjangoEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<DjangoResult> {
  const files = (
    await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);

  if (files.length === 0) return EMPTY;

  const fileSet = new Set(files);
  const sources = new Map<string, string>();
  const urlFiles = new Map<string, UrlFile>();

  for (const relative of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, relative));
    } catch {
      continue;
    }
    sources.set(relative, contents);
    if (!/\burlpatterns\b/.test(contents)) continue;
    // A urlconf that is nothing but `urlpatterns = router.urls` imports only DRF,
    // or only a router class the project derives from DRF's.
    if (!/django|rest_framework|\w+\.urls\b/.test(contents)) continue;
    urlFiles.set(relative, analyseUrlFile(relative, contents));
  }

  if (urlFiles.size === 0) return EMPTY;
  // `@api_view` lists are read from syntax trees, synchronously, while the URL tree is walked.
  await loadGrammar('python');

  const gaps: Gap[] = [];
  const index = new PythonIndex(sources, fileSet);

  /** Every urlconf that some other urlconf includes — the rest are roots. */
  const included = new Set<string>();
  for (const urlFile of urlFiles.values()) {
    for (const row of urlFile.rows) {
      const target = resolveInclude(urlFile, row, fileSet);
      if (target !== undefined) included.add(target);
    }
  }

  const roots = [...urlFiles.keys()].filter((file) => !included.has(file)).sort(compareStrings);
  const entries: EndpointEntry[] = [];
  const seen = new Set<string>();

  /** Emit the routes a DRF router serves, mounted at `mount`. */
  const reportedRouters = new Set<string>();
  const emitRouter = (file: string, routerName: string, mount: string): boolean => {
    const found = findRouter(index, file, routerName);
    if (found === undefined) return false;
    const expanded = expandRouter(index, found.file, found.router);
    // A router mounted twice serves its routes twice, but its gaps are one fact.
    if (!reportedRouters.has(`${found.file}#${routerName}`)) {
      reportedRouters.add(`${found.file}#${routerName}`);
      gaps.push(...expanded.gaps);
    }
    for (const route of expanded.routes) {
      const fullPath = joinPath(mount, route.path);
      const id = `endpoint:${route.method}:${fullPath}`;
      if (seen.has(id)) continue;
      seen.add(id);
      entries.push({
        id,
        source: route.source,
        extractionMethod: PYTHON_METHOD,
        certainty: 'low',
        method: route.method,
        path: fullPath,
        params: pythonParams(fullPath),
        handler: route.handler,
        middleware: route.middleware,
      });
    }
    return true;
  };

  const walk = (file: string, prefix: string, depth: number): void => {
    if (depth > 8) return;
    const urlFile = urlFiles.get(file);
    if (urlFile === undefined) return;

    for (const row of urlFile.rows) {
      // Its routes are the rows written inside it, which follow in this loop.
      if (row.isInlineInclude) continue;
      const segment = joinPath(row.inlinePrefix, normaliseDjangoPath(row.rawPath, row.isRegex));

      // `include(router.urls)` names a DRF router, not a urlconf module.
      const routerName = routerNameOfInclude(row.target);
      if (routerName !== undefined && emitRouter(file, routerName, joinPath(prefix, segment))) continue;

      const includeTarget = resolveInclude(urlFile, row, fileSet);
      if (includeTarget !== undefined) {
        walk(includeTarget, joinPath(prefix, segment), depth + 1);
        continue;
      }
      if (INCLUDE_CALL.test(row.target)) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'urlconf-include-unresolved',
          message:
            `${row.target.slice(0, 60)} could not be followed to a urls.py in this ` +
            'repository, so the URLs below it are not documented.',
          source: { file, line: row.line },
        });
        continue;
      }

      const fullPath = joinPath(prefix, segment);
      const view = viewFacts(index, urlFile, row.target);
      const declared = methodsForTarget(urlFile, row.target, sources, fileSet);
      // A DRF generic view binds its verbs in the base class, with no handler
      // method to read, so the class hierarchy is consulted when the body is silent.
      // Unioned rather than either/or: a ListCreateAPIView that rewrites only
      // post() still answers GET through its base. `http_method_names` then
      // removes whatever the class refuses.
      const methods = [...new Set([...declared, ...view.verbs])].filter(
        (method) => view.allowedVerbs === undefined || view.allowedVerbs.includes(method),
      );

      if (methods.length === 0) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'view-methods-undetermined',
          message:
            `The verbs served by '${row.target}' at ${fullPath} could not be read from the view, ` +
            'so it is recorded as ALL. A Django URL carries no method — the view decides.',
          source: { file, line: row.line },
        });
      }

      for (const method of methods.length === 0 ? (['ALL'] as HttpMethod[]) : methods) {
        const id = `endpoint:${method}:${fullPath}`;
        if (seen.has(id)) continue;
        seen.add(id);
        entries.push({
          id,
          source: { file, line: row.line },
          extractionMethod: PYTHON_METHOD,
          certainty: 'low',
          method,
          path: fullPath,
          params: pythonParams(fullPath),
          middleware: view.permissions,
        });
      }
    }

    // `urlpatterns = router.urls` / `urlpatterns += router.urls`.
    for (const assigned of routersAssignedToUrlpatterns(index.strippedSource(file) ?? '')) {
      emitRouter(file, assigned.name, joinPath(prefix, inlinePrefixAt(urlFile.inlineIncludes, assigned.index)));
    }
  };

  for (const root of roots) walk(root, '', 0);

  return { found: true, entries, gaps };
}

/**
 * Drop the closing parens that belong to the enclosing `path(...)` call.
 *
 * Capturing to the next comma takes `views.post_list)` from
 * `path("posts/", views.post_list)`, and a view named `post_list)` matches
 * nothing. Balanced parens are kept, so `views.PostDetail.as_view()` survives.
 */
function trimUnbalanced(value: string): string {
  // Everything from the paren that closes the enclosing call is not the view:
  // `views.health)] + router.urls` is the view `views.health`.
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '(') depth += 1;
    else if (value[index] === ')') {
      depth -= 1;
      if (depth < 0) return value.slice(0, index).trim();
    }
  }
  let result = value;
  for (;;) {
    const opens = (result.match(/\(/g) ?? []).length;
    const closes = (result.match(/\)/g) ?? []).length;
    if (closes <= opens || !result.endsWith(')')) return result.trim();
    result = result.slice(0, -1).trim();
  }
}

/** Make a literal safe to embed in a pattern. */
function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The urls.py an `include(...)` names, when it can be resolved. */
function resolveInclude(
  urlFile: UrlFile,
  row: UrlRow,
  files: ReadonlySet<string>,
): string | undefined {
  const match = INCLUDE_CALL.exec(row.target);
  if (match === null) return undefined;

  const literal = match[2];
  if (literal !== undefined) return resolvePythonModule(urlFile.file, literal, files);

  const symbol = match[3];
  if (symbol === undefined) return undefined;
  const specifier = urlFile.imports.get(symbol.split('.')[0] as string);
  return specifier === undefined
    ? undefined
    : resolvePythonModule(urlFile.file, specifier, files);
}

/** Read the verbs of the view a url row points at. */
function methodsForTarget(
  urlFile: UrlFile,
  target: string,
  sources: ReadonlyMap<string, string>,
  files: ReadonlySet<string>,
): readonly HttpMethod[] {
  // `views.user_detail` / `UserView.as_view()` / `user_detail`
  const cleaned = target.replace(/\.as_view\s*\(\s*\)/, '').trim();
  const parts = cleaned.split('.');
  const viewName = parts[parts.length - 1];
  if (viewName === undefined || viewName === '') return [];

  const candidates: string[] = [];
  if (parts.length > 1) {
    const specifier = urlFile.imports.get(parts[0] as string);
    if (specifier !== undefined) {
      const resolved = resolvePythonModule(urlFile.file, specifier, files);
      if (resolved !== undefined) candidates.push(resolved);
    }
  } else {
    const specifier = urlFile.imports.get(viewName);
    if (specifier !== undefined) {
      const resolved = resolvePythonModule(
        urlFile.file,
        specifier.slice(0, specifier.lastIndexOf('.')),
        files,
      );
      if (resolved !== undefined) candidates.push(resolved);
    }
  }
  // A views module beside the urlconf is the Django convention.
  candidates.push(path.posix.join(path.posix.dirname(urlFile.file), 'views.py'));

  for (const candidate of candidates) {
    const source = sources.get(candidate);
    if (source === undefined) continue;
    const methods = methodsOfView(source, viewName);
    if (methods.length > 0) return methods;
  }
  return [];
}

/**
 * Verbs and permission classes of the view a url row points at.
 *
 * DRF states who may call a view in `permission_classes` on the class, or in a
 * `@permission_classes` decorator on a function view. That is the nearest thing
 * Django has to route middleware, and the place authentication is declared.
 */
function viewFacts(
  index: PythonIndex,
  urlFile: UrlFile,
  target: string,
): {
  readonly verbs: readonly HttpMethod[];
  readonly permissions: readonly string[];
  readonly allowedVerbs?: readonly string[];
} {
  const none = { verbs: [], permissions: [] };
  const reference = target.replace(/\.as_view\s*\([\s\S]*$/, '').trim();
  if (!/^[\w.]+$/.test(reference)) return none;
  const sibling = path.posix.join(path.posix.dirname(urlFile.file), 'views.py');

  if (/\.as_view\s*\(/.test(target)) {
    return classViewFacts(index, urlFile.file, reference, [sibling]) ?? none;
  }

  const parts = reference.split('.');
  const name = parts[parts.length - 1] as string;
  const candidates: string[] = [];
  const specifier = index.importsOf(urlFile.file).get(parts[0] as string);
  if (specifier !== undefined) {
    const module = parts.length > 1 ? specifier : specifier.slice(0, Math.max(specifier.lastIndexOf('.'), 0)) || '.';
    const resolved = resolvePythonModule(urlFile.file, module, index.files);
    if (resolved !== undefined) candidates.push(resolved);
  }
  candidates.push(sibling);

  for (const candidate of candidates) {
    const source = index.sources.get(candidate);
    if (source === undefined) continue;
    const permissions = functionViewPermissions(source, name);
    if (permissions.length > 0) return { verbs: [], permissions };
  }
  return none;
}
