import fg from '../../util/glob.js';
import { PYTHON_TEST_GLOBS } from '../test-sources.js';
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
import { readRepoText } from '../../util/repo-files.js';

/**
 * Flask endpoints.
 *
 * A Flask route is a decorator on a view function, owned by an application or
 * a blueprint. As with FastAPI routers, the file that declares the route rarely
 * knows its final URL: the blueprint is created in a package `__init__`, the
 * routes live in sibling modules that import it, and an application factory
 * somewhere else decides the prefix with `register_blueprint(bp, url_prefix=)`.
 * All three have to be joined or every endpoint is documented at the wrong path.
 *
 * Routes registered imperatively (`add_url_rule`, class-based views,
 * Flask-RESTful resources) are not decorators and are not read; each such call
 * is recorded as a gap so their absence from the page is explained.
 */

const VERB_SHORTCUTS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete']);

const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
]);

export interface FlaskResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const EMPTY: FlaskResult = { found: false, entries: [], gaps: [] };

/** A `Flask(...)` application or a `Blueprint(...)` bound to a variable. */
export interface FlaskOwner {
  readonly isApp: boolean;
  /** The blueprint's own `url_prefix=`; always '' for an application. */
  readonly ownPrefix: string;
  /** True when the owner declares a prefix that is not a string literal. */
  readonly prefixComputed: boolean;
  readonly line: number;
  /** For a Flask-RESTX `Api(app_or_blueprint)`: the name it was constructed on. */
  readonly attachedTo?: string;
}

/** A verb method of a class-based view: `def get(self)`. */
export interface FlaskClassMethod {
  readonly verb: string;
  readonly line: number;
}

export interface FlaskDecorator {
  /** Dotted name as written, without the `@` or the call: `bp.route`. */
  readonly name: string;
  /** Argument text between the parentheses; undefined for a bare decorator. */
  readonly args?: string;
  readonly line: number;
}

/** Every decorator stacked on one function, in source order. */
export interface FlaskDecoratorStack {
  readonly decorators: readonly FlaskDecorator[];
  readonly handler?: string;
  readonly handlerLine?: number;
  /**
   * Set when the stack decorates a class (`MethodView`, a RESTX `Resource`):
   * the verb methods its body defines. Empty when it defines none.
   */
  readonly classMethods?: readonly FlaskClassMethod[];
  /** Names listed in the class's `decorators = [...]` / `method_decorators`. */
  readonly classDecorators?: readonly string[];
}

export interface FlaskRegistration {
  /** The app or parent blueprint the call was made on. */
  readonly receiver: string;
  /** First argument when it is a plain name such as `bp` or `users.bp`. */
  readonly target?: string;
  /** Raw first argument, for the gap message when it is not a plain name. */
  readonly targetText: string;
  /** Literal `url_prefix=`; undefined when the call does not pass one. */
  readonly prefix?: string;
  /** True when `url_prefix=` is present but is not a string literal. */
  readonly prefixComputed: boolean;
  /** `register_blueprint` or `add_namespace`. */
  readonly call: string;
  readonly line: number;
}

export interface FlaskFileAnalysis {
  readonly file: string;
  readonly importsFlask: boolean;
  readonly owners: ReadonlyMap<string, FlaskOwner>;
  readonly stacks: readonly FlaskDecoratorStack[];
  readonly registrations: readonly FlaskRegistration[];
  /** `add_url_rule` / `add_resource` calls: routes that are not decorators. */
  readonly dynamic: readonly { readonly call: string; readonly line: number }[];
  readonly imports: ReadonlyMap<string, string>;
}

const FLASK_IMPORT = /^[ \t]*(?:from|import)[ \t]+flask(?:_\w+)?\b/m;

/** `app = Flask(__name__)` / `bp = Blueprint('api', __name__, url_prefix='/api')`. */
const OWNER_DECL =
  /^[ \t]*(\w+)[ \t]*=[ \t]*(?:\w+\.)?(Flask|APIFlask|Blueprint|APIBlueprint|Namespace|Api)[ \t]*\(/gm;

const DECORATOR_START = /^[ \t]*@([A-Za-z_][\w.]*)[ \t]*(\()?/gm;

/** `app.register_blueprint(bp, url_prefix=)` and Flask-RESTX `api.add_namespace(ns, path=)`. */
const REGISTER = /(\w+)\.(register_blueprint|add_namespace)[ \t]*\(/g;

const CLASS_VERBS: ReadonlySet<string> = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

const DYNAMIC = /\.(add_url_rule|add_resource)[ \t]*\(/g;

/** A plain (optionally raw) string literal that is the whole first argument. */
const LEADING_LITERAL = /^\s*[rR]?(["'])([^"'\n]*)\1\s*(?:,|$)/;

/**
 * Text between an opening parenthesis and its match, skipping string literals.
 *
 * A lazy regex stops at the first `)`, which is inside the route string for
 * `'/a)b'` and inside the list for `methods=tuple(METHODS)`.
 */
function balancedArgs(source: string, openIndex: number): { text: string; end: number } {
  let depth = 0;
  let quote: string | undefined;
  for (let i = openIndex; i < source.length; i += 1) {
    const char = source[i] as string;
    if (quote !== undefined) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') {
      depth -= 1;
      if (depth === 0) return { text: source.slice(openIndex + 1, i), end: i + 1 };
    }
  }
  return { text: source.slice(openIndex + 1), end: source.length };
}

/** A literal keyword argument, or `computed` when it is present but not a literal. */
function keywordLiteral(args: string, keyword: string): { value?: string; computed: boolean } {
  const present = new RegExp(`(?:^|[,(\\s])${keyword}\\s*=`).test(args);
  if (!present) return { computed: false };
  const literal = new RegExp(`(?:^|[,(\\s])${keyword}\\s*=\\s*[rR]?(["'])([^"'\\n]*)\\1`).exec(args);
  return literal?.[2] === undefined ? { computed: true } : { value: literal[2], computed: false };
}

export function analyseFlaskFile(file: string, rawContents: string): FlaskFileAnalysis {
  const contents = stripPythonComments(rawContents);
  let match: RegExpExecArray | null;

  const owners = new Map<string, FlaskOwner>();
  OWNER_DECL.lastIndex = 0;
  while ((match = OWNER_DECL.exec(contents)) !== null) {
    const kind = match[2] as string;
    const isApp = kind === 'Flask' || kind === 'APIFlask';
    const args = balancedArgs(contents, match.index + match[0].length - 1).text;
    const line = lineOf(contents, match.index);
    if (isApp) {
      owners.set(match[1] as string, { isApp, ownPrefix: '', prefixComputed: false, line });
    } else if (kind === 'Namespace') {
      // A RESTX namespace is served at `path=`, or at `/<name>` without one.
      const declared = keywordLiteral(args, 'path');
      const name = LEADING_LITERAL.exec(args)?.[2];
      owners.set(match[1] as string, {
        isApp,
        ownPrefix: declared.value ?? (declared.computed || name === undefined ? '' : `/${name}`),
        prefixComputed: declared.computed || (declared.value === undefined && name === undefined),
        line,
      });
    } else if (kind === 'Api') {
      const declared = keywordLiteral(args, 'prefix');
      const attachedTo = /^\s*([A-Za-z_][\w.]*)\s*(?:,|$)/.exec(args)?.[1];
      owners.set(match[1] as string, {
        isApp,
        ownPrefix: declared.value ?? '',
        prefixComputed: declared.computed,
        line,
        ...(attachedTo === undefined ? {} : { attachedTo }),
      });
    } else {
      const declared = keywordLiteral(args, 'url_prefix');
      owners.set(match[1] as string, {
        isApp,
        ownPrefix: declared.value ?? '',
        prefixComputed: declared.computed,
        line,
      });
    }
  }

  const stacks: FlaskDecoratorStack[] = [];
  let pending: FlaskDecorator[] = [];
  let pendingEnd = 0;
  const flush = (): void => {
    if (pending.length === 0) return;
    // A `def` directly after the stack makes it a view function; a `class`
    // makes it a class-based view. A dangling decorator is not a route.
    const rest = contents.slice(pendingEnd);
    const handler = /^\s*(?:async[ \t]+)?def[ \t]+(\w+)/.exec(rest);
    const viewClass = /^\s*class[ \t]+(\w+)[^\n]*:/.exec(rest);
    if (handler !== null) {
      const defIndex = pendingEnd + handler[0].lastIndexOf('def');
      stacks.push({
        decorators: pending,
        handler: handler[1] as string,
        handlerLine: lineOf(contents, defIndex),
      });
    } else if (viewClass !== null) {
      const classIndex = pendingEnd + viewClass[0].lastIndexOf('class');
      const body = readClassBody(contents, pendingEnd + viewClass[0].length);
      stacks.push({
        decorators: pending,
        handler: viewClass[1] as string,
        handlerLine: lineOf(contents, classIndex),
        classMethods: body.methods,
        classDecorators: body.decorators,
      });
    }
    pending = [];
  };

  DECORATOR_START.lastIndex = 0;
  while ((match = DECORATOR_START.exec(contents)) !== null) {
    // Anything but whitespace between two decorators means the first stack ended.
    if (pending.length > 0 && contents.slice(pendingEnd, match.index).trim() !== '') flush();

    const atIndex = match.index + match[0].indexOf('@');
    let end = match.index + match[0].length;
    let args: string | undefined;
    if (match[2] !== undefined) {
      const call = balancedArgs(contents, end - 1);
      args = call.text;
      end = call.end;
      DECORATOR_START.lastIndex = end;
    }
    pending.push({
      name: match[1] as string,
      ...(args === undefined ? {} : { args }),
      line: lineOf(contents, atIndex),
    });
    pendingEnd = end;
  }
  flush();

  const registrations: FlaskRegistration[] = [];
  REGISTER.lastIndex = 0;
  while ((match = REGISTER.exec(contents)) !== null) {
    const args = balancedArgs(contents, match.index + match[0].length - 1).text;
    const target = /^\s*([A-Za-z_][\w.]*)\s*(?:,|$)/.exec(args)?.[1];
    const call = match[2] as string;
    const prefix = keywordLiteral(args, call === 'add_namespace' ? 'path' : 'url_prefix');
    registrations.push({
      receiver: match[1] as string,
      ...(target === undefined ? {} : { target }),
      targetText: (args.split(',')[0] ?? '').trim(),
      ...(prefix.value === undefined ? {} : { prefix: prefix.value }),
      prefixComputed: prefix.computed,
      call,
      line: lineOf(contents, match.index),
    });
  }

  const dynamic: { call: string; line: number }[] = [];
  DYNAMIC.lastIndex = 0;
  while ((match = DYNAMIC.exec(contents)) !== null) {
    dynamic.push({ call: match[1] as string, line: lineOf(contents, match.index) });
  }

  return {
    file,
    importsFlask: FLASK_IMPORT.test(contents),
    owners,
    stacks,
    registrations,
    dynamic,
    imports: readPythonImports(contents),
  };
}

/**
 * The verb methods and declared decorators of a class body starting at `start`.
 *
 * Only methods at the body's own indentation count: a `def get` nested inside
 * another method is not a handler.
 */
function readClassBody(
  contents: string,
  start: number,
): { methods: readonly FlaskClassMethod[]; decorators: readonly string[] } {
  const methods: FlaskClassMethod[] = [];
  const decorators: string[] = [];
  let bodyIndent: number | undefined;
  let offset = contents.indexOf('\n', start);
  if (offset === -1) return { methods, decorators };
  offset += 1;

  while (offset < contents.length) {
    const lineEnd = contents.indexOf('\n', offset);
    const line = contents.slice(offset, lineEnd === -1 ? contents.length : lineEnd);
    if (line.trim() !== '') {
      const indent = line.length - line.trimStart().length;
      if (indent === 0) break;
      bodyIndent ??= indent;
      if (indent === bodyIndent) {
        const method = /^\s*(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\(/.exec(line)?.[1];
        if (method !== undefined && CLASS_VERBS.has(method)) {
          methods.push({ verb: method, line: lineOf(contents, offset) });
        }
        const listed = /^\s*(?:decorators|method_decorators)[ \t]*=[ \t]*[[(]([^\])]*)[\])]/.exec(line)?.[1];
        if (listed !== undefined) {
          for (const piece of listed.split(',')) {
            const name = /^\s*([A-Za-z_][\w.]*)/.exec(piece)?.[1];
            if (name !== undefined) decorators.push(name);
          }
        }
      }
    }
    if (lineEnd === -1) break;
    offset = lineEnd + 1;
  }
  return { methods, decorators };
}

interface OwnerRef {
  readonly file: string;
  readonly variable: string;
}

/** A URL prefix an owner is served under, and whether every part of it was a literal. */
interface MountedPrefix {
  readonly prefix: string;
  readonly resolved: boolean;
}

const ownerKey = (ref: OwnerRef): string => `${ref.file}#${ref.variable}`;

/** A route decorator's owner variable and verb, or undefined for any other decorator. */
function routeShape(name: string): { variable: string; verb: string } | undefined {
  const parts = name.split('.');
  if (parts.length !== 2) return undefined;
  const [variable, verb] = parts as [string, string];
  return verb === 'route' || VERB_SHORTCUTS.has(verb) ? { variable, verb } : undefined;
}

export async function extractFlaskEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<FlaskResult> {
  const files = (
    await fg(['**/*.py'], { cwd: args.root, ignore: [...args.exclude, ...PYTHON_TEST_GLOBS], onlyFiles: true })
  )
    .map(toPosix)
    .sort(compareStrings);
  if (files.length === 0) return EMPTY;

  const fileSet = new Set(files);
  const builder: Gap[] = [];
  const analyses = new Map<string, FlaskFileAnalysis>();
  for (const relative of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, relative));
    } catch {
      continue;
    }
    builder.push(...appBuilderGap(relative, contents));
    // A routes module may import nothing from flask but its blueprint, so the
    // flask import cannot be the filter; a decorator or a registration is.
    if (!/flask|register_blueprint|^[ \t]*@\w+\.\w+[ \t]*\(/m.test(contents)) continue;
    analyses.set(relative, analyseFlaskFile(relative, contents));
  }

  const declaresOwner = [...analyses.values()].some(
    (analysis) => analysis.importsFlask && analysis.owners.size > 0,
  );
  if (!declaresOwner) return builder.length === 0 ? EMPTY : { found: true, entries: [], gaps: builder };

  /** Follow a name such as `bp`, `api_bp` or `users.bp` to the owner it names. */
  const resolveOwner = (analysis: FlaskFileAnalysis, name: string): OwnerRef | undefined => {
    const [head, tail, extra] = name.split('.');
    if (head === undefined || extra !== undefined) return undefined;

    if (tail === undefined && analysis.owners.has(head)) {
      return { file: analysis.file, variable: head };
    }
    const specifier = analysis.imports.get(head);
    if (specifier === undefined) return undefined;

    // `from app.api import bp as api_bp` binds a variable inside a module;
    // `from app.api import users` + `users.bp` binds the module itself.
    const lastDot = specifier.lastIndexOf('.');
    const moduleSpec = tail === undefined ? specifier.slice(0, lastDot) || '.' : specifier;
    // `from . import bp` leaves `.bp`, whose module is the package itself.
    const normalisedModule = /^\.*$/.test(moduleSpec) && tail === undefined
      ? specifier.slice(0, lastDot + 1)
      : moduleSpec;
    const variable = tail ?? specifier.slice(lastDot + 1);

    const resolved = resolvePythonModule(analysis.file, normalisedModule, fileSet);
    if (resolved === undefined) return undefined;
    return analyses.get(resolved)?.owners.has(variable) === true
      ? { file: resolved, variable }
      : undefined;
  };

  const ownerOf = (ref: OwnerRef): FlaskOwner =>
    analyses.get(ref.file)?.owners.get(ref.variable) as FlaskOwner;

  const gaps: Gap[] = [...builder];

  /** Where each blueprint is registered: its parent, and the prefix given there. */
  const registeredAt = new Map<
    string,
    { parent: OwnerRef | undefined; prefix?: string; computed: boolean }[]
  >();

  for (const analysis of analyses.values()) {
    // `Api(app)` / `Api(blueprint, prefix='/v1')` hangs the API off what it wraps.
    for (const [variable, owner] of analysis.owners) {
      if (owner.attachedTo === undefined) continue;
      const parent = resolveOwner(analysis, owner.attachedTo);
      if (parent === undefined) continue;
      const key = ownerKey({ file: analysis.file, variable });
      registeredAt.set(key, [...(registeredAt.get(key) ?? []), { parent, computed: false }]);
    }

    for (const registration of analysis.registrations) {
      const target =
        registration.target === undefined ? undefined : resolveOwner(analysis, registration.target);
      if (target === undefined) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'register-blueprint-unresolved',
          message:
            `${registration.call}(${registration.targetText}, ...) could not be followed to a ` +
            `${registration.call === 'add_namespace' ? 'Namespace' : 'Blueprint'} in this repository, ` +
            'so the routes it mounts are documented without the prefix given here, or not at all.',
          source: { file: analysis.file, line: registration.line },
        });
        continue;
      }
      if (registration.prefixComputed) {
        gaps.push({
          extractor: 'endpoints',
          kind: 'register-blueprint-unresolved',
          message:
            `${registration.call}(${registration.targetText}, ...) passes a prefix that is ` +
            'not a string literal, so the routes it mounts are documented without it.',
          source: { file: analysis.file, line: registration.line },
        });
      }
      // An unresolved receiver is an application handed in from elsewhere
      // (`def init_app(app)`), which is mounted at the origin.
      const bucket = registeredAt.get(ownerKey(target)) ?? [];
      bucket.push({
        parent: resolveOwner(analysis, registration.receiver),
        ...(registration.prefix === undefined ? {} : { prefix: registration.prefix }),
        computed: registration.prefixComputed,
      });
      registeredAt.set(ownerKey(target), bucket);
    }
  }

  /**
   * Every full URL prefix an owner serves under.
   *
   * The prefix given to `register_blueprint` replaces the blueprint's own
   * `url_prefix` rather than adding to it — that is Flask's rule — while a
   * nested blueprint hangs off whatever its parent ends up mounted at. A
   * blueprint that is never registered keeps its own prefix, so its routes are
   * still documented rather than dropped.
   */
  const fullPrefixes = (ref: OwnerRef, visiting: ReadonlySet<string>): readonly MountedPrefix[] => {
    const owner = ownerOf(ref);
    if (owner.isApp) return [{ prefix: '', resolved: true }];
    const sites = registeredAt.get(ownerKey(ref));
    if (sites === undefined || visiting.has(ownerKey(ref))) {
      return [{ prefix: owner.ownPrefix, resolved: !owner.prefixComputed }];
    }

    const next = new Set([...visiting, ownerKey(ref)]);
    // A prefix reached both resolved and unresolved is reported unresolved:
    // one of the ways it is mounted could not be read.
    const prefixes = new Map<string, boolean>();
    for (const site of sites) {
      const parents: readonly MountedPrefix[] =
        site.parent === undefined ? [{ prefix: '', resolved: true }] : fullPrefixes(site.parent, next);
      // The computed own prefix only matters when the registration does not replace it.
      const ownResolved = !site.computed && (site.prefix !== undefined || !owner.prefixComputed);
      for (const parent of parents) {
        const prefix = `${parent.prefix}${site.prefix ?? owner.ownPrefix}`;
        prefixes.set(prefix, (prefixes.get(prefix) ?? true) && parent.resolved && ownResolved);
      }
    }
    return [...prefixes.entries()]
      .sort((a, b) => compareStrings(a[0], b[0]))
      .map(([prefix, resolved]) => ({ prefix, resolved }));
  };

  /** Owners already reported as having a prefix that could not be read. */
  const reportedUnresolved = new Set<string>();

  const entries: EndpointEntry[] = [];

  for (const analysis of analyses.values()) {
    for (const call of analysis.dynamic) {
      if (!analysis.importsFlask) continue;
      gaps.push({
        extractor: 'endpoints',
        kind: 'flask-dynamic-registration-not-extracted',
        message:
          `${call.call}(...) registers a route imperatively (a view function, a class-based view, ` +
          'or a Flask-RESTful resource). Only decorator routes are read, so this one is not documented.',
        source: { file: analysis.file, line: call.line },
      });
    }

    for (const stack of analysis.stacks) {
      const routes: {
        decorator: FlaskDecorator;
        verb: string;
        prefixes: readonly MountedPrefix[];
        owner?: OwnerRef;
      }[] = [];
      const middleware: string[] = [...(stack.classDecorators ?? [])];

      for (const decorator of stack.decorators) {
        const shape = decorator.args === undefined ? undefined : routeShape(decorator.name);
        const owner = shape === undefined ? undefined : resolveOwner(analysis, shape.variable);
        if (shape !== undefined && owner !== undefined) {
          routes.push({ decorator, verb: shape.verb, prefixes: fullPrefixes(owner, new Set()), owner });
        } else if (shape?.verb === 'route' && analysis.importsFlask) {
          // `@app.route` on an app that arrives as a parameter: the route is
          // real, only its owner — and so any prefix — cannot be seen.
          routes.push({ decorator, verb: shape.verb, prefixes: [{ prefix: '', resolved: true }] });
          gaps.push({
            extractor: 'endpoints',
            kind: 'flask-route-owner-unresolved',
            message:
              `'${shape.variable}' in @${decorator.name}(...) could not be followed to a Flask app or ` +
              'Blueprint declared in this repository, so the route is documented without any url_prefix.',
            source: { file: analysis.file, line: decorator.line },
          });
        } else {
          middleware.push(decorator.name);
        }
      }

      for (const { decorator, verb, prefixes, owner } of routes) {
        if (owner !== undefined && prefixes.some((mounted) => !mounted.resolved)) {
          if (!reportedUnresolved.has(ownerKey(owner))) {
            reportedUnresolved.add(ownerKey(owner));
            gaps.push({
              extractor: 'endpoints',
              kind: 'flask-blueprint-prefix-unresolved',
              message:
                `The URL prefix of '${owner.variable}', or of something it is mounted on, is not a ` +
                'string literal. Its routes are listed without that part of the path and are marked ' +
                'as not finally resolved.',
              source: { file: owner.file, line: ownerOf(owner).line },
            });
          }
        }
        const argumentText = decorator.args ?? '';
        const literal = LEADING_LITERAL.exec(argumentText);
        if (literal?.[2] === undefined) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'flask-route-path-unresolved',
            message:
              `@${decorator.name}(...) on '${stack.handler ?? 'a view'}' takes a path that is not a ` +
              'string literal, so the route is not documented rather than guessed.',
            source: { file: analysis.file, line: decorator.line },
          });
          continue;
        }

        // A class-based view answers the verbs its body defines, one handler each.
        if (stack.classMethods !== undefined) {
          if (verb !== 'route') continue;
          if (stack.classMethods.length === 0) {
            gaps.push({
              extractor: 'endpoints',
              kind: 'flask-class-view-methods-unresolved',
              message:
                `@${decorator.name}('${literal[2]}') decorates the class '${stack.handler ?? ''}', which ` +
                'defines no get/post/put/patch/delete method of its own, so the verbs it answers ' +
                'could not be read and the route is not documented.',
              source: { file: analysis.file, line: decorator.line },
            });
            continue;
          }
          for (const mounted of prefixes) {
            const fullPath = joinPath(mounted.prefix, literal[2]);
            for (const classMethod of stack.classMethods) {
              const method = classMethod.verb.toUpperCase() as HttpMethod;
              entries.push({
                id: `endpoint:${method}:${fullPath}`,
                source: { file: analysis.file, line: decorator.line },
                extractionMethod: PYTHON_METHOD,
                certainty: 'low',
                method,
                path: fullPath,
                params: pythonParams(fullPath),
                middleware: [...middleware],
                handler: { file: analysis.file, line: classMethod.line },
                ...(mounted.resolved ? {} : { finalPathResolved: false }),
              });
            }
          }
          continue;
        }

        const methods = readMethods(verb, argumentText);
        if (methods === undefined) {
          gaps.push({
            extractor: 'endpoints',
            kind: 'flask-route-methods-unresolved',
            message:
              `@${decorator.name}('${literal[2]}', methods=...) passes methods that are not a literal ` +
              'list, so the route is not documented rather than guessed.',
            source: { file: analysis.file, line: decorator.line },
          });
          continue;
        }

        for (const mounted of prefixes) {
          const fullPath = joinPath(mounted.prefix, literal[2]);
          for (const method of methods) {
            entries.push({
              id: `endpoint:${method}:${fullPath}`,
              source: { file: analysis.file, line: decorator.line },
              extractionMethod: PYTHON_METHOD,
              certainty: 'low',
              method,
              path: fullPath,
              params: pythonParams(fullPath),
              middleware: [...middleware],
              ...(stack.handlerLine === undefined
                ? {}
                : { handler: { file: analysis.file, line: stack.handlerLine } }),
              ...(mounted.resolved ? {} : { finalPathResolved: false }),
            });
          }
        }
      }
    }
  }

  return {
    found: true,
    entries: entries.sort(
      (a, b) =>
        compareStrings(a.path, b.path) ||
        compareStrings(a.method, b.method) ||
        compareStrings(a.source.file, b.source.file) ||
        (a.source.line ?? 0) - (b.source.line ?? 0),
    ),
    gaps: gaps.sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0),
    ),
  };
}

/**
 * Flask-AppBuilder classes serve routes of their own: `@expose` methods, plus
 * the ones `ModelRestApi` generates. They are not read, so each file that has
 * them says so; without this the page would look complete with none of them.
 */
function appBuilderGap(file: string, contents: string): readonly Gap[] {
  if (!/^[ \t]*(?:from|import)[ \t]+flask_appbuilder\b/m.test(contents)) return [];
  const source = stripPythonComments(contents);
  const exposed = [...source.matchAll(/^[ \t]+@expose[ \t]*\(/gm)];
  const first = exposed[0];
  if (first === undefined) return [];
  return [{
    extractor: 'endpoints',
    kind: 'flask-appbuilder-not-extracted',
    message:
      `${exposed.length} route(s) are declared with Flask-AppBuilder's @expose here. docgen does not read Flask-AppBuilder, ` +
      'so neither they nor the routes it generates for the same classes are documented.',
    source: { file, line: lineOf(source, first.index + (first[0].length - first[0].trimStart().length)) },
  }];
}

/**
 * The HTTP methods a route decorator declares; undefined when they are computed.
 *
 * Flask answers HEAD and OPTIONS for every route on its own. They are left out
 * because the code does not declare them, and listing them would triple the page.
 */
function readMethods(verb: string, argumentText: string): readonly HttpMethod[] | undefined {
  if (verb !== 'route') return [verb.toUpperCase() as HttpMethod];
  if (!/(?:^|[,\s])methods\s*=/.test(argumentText)) return ['GET'];

  const list = /(?:^|[,\s])methods\s*=\s*[[({]([^\])}]*)[\])}]/.exec(argumentText)?.[1];
  if (list === undefined) return undefined;

  const methods: HttpMethod[] = [];
  for (const piece of list.split(',')) {
    const trimmed = piece.trim();
    if (trimmed === '') continue;
    const name = /^(["'])([A-Za-z]+)\1$/.exec(trimmed)?.[2]?.toUpperCase();
    if (name === undefined || !KNOWN_METHODS.has(name)) return undefined;
    if (!methods.includes(name as HttpMethod)) methods.push(name as HttpMethod);
  }
  return methods.length === 0 ? undefined : methods;
}
