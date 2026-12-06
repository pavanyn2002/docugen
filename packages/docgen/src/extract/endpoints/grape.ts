import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import { option } from '../ruby-ast.js';
import type { RubyCall, RubyNode } from '../ruby-ast.js';
import type { RubyRepo } from '../ruby-repo.js';
import { constantText, listValue, stringValue } from '../ruby-values.js';
import { joinPath } from './paths.js';
import { blockLabel } from './ruby-routes.js';
import type { RubyRoute } from './ruby-routes.js';

/**
 * Grape APIs on syntax trees.
 *
 * A Grape route's URL is built from, in order: the paths it is mounted at
 * (stacked through every `mount`), the API's `prefix`, its path `version`, the
 * enclosing `namespace` / `resource` / `route_param` segments, and the route's
 * own path. `before` filters apply to the routes declared after them in the
 * same namespace and below, including mounted APIs, as Grape snapshots its
 * settings when an endpoint is defined.
 */

const VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  head: 'HEAD',
  options: 'OPTIONS',
});

const NAMESPACES: ReadonlySet<string> = new Set(['namespace', 'resource', 'resources', 'group', 'segment']);

/** Class-level blocks that declare no routes. */
const NON_ROUTE_BLOCKS: ReadonlySet<string> = new Set([
  'helpers',
  'params',
  'rescue_from',
  'desc',
  'route_setting',
  'after',
  'after_validation',
  'finally',
  'configure',
  'represent',
  'formatter',
  'parser',
  'error_formatter',
  'content_type',
  'default_format',
  'format',
  'logger',
  'namespace_setting',
  'route_param_setting',
  'expose',
]);

const FILTERS: ReadonlySet<string> = new Set(['before', 'before_validation']);
const AUTH_MACROS: ReadonlySet<string> = new Set(['http_basic', 'http_digest', 'auth']);

export interface GrapeContext {
  readonly mountPath: string;
  readonly prefix?: string;
  /** Path versions (`version 'v1', using: :path`). */
  readonly versions?: readonly string[];
  readonly namespace: string;
  readonly guards: readonly string[];
  readonly constrained: boolean;
  readonly resolved: boolean;
}

export const GRAPE_ROOT: GrapeContext = Object.freeze({ mountPath: '', namespace: '', guards: [], constrained: false, resolved: true });

export interface GrapeResult {
  readonly routes: readonly RubyRoute[];
  readonly gaps: readonly Gap[];
  /** Grape classes read, mounted ones included. */
  readonly read: ReadonlySet<string>;
}

/** True when the class descends from Grape::API (directly or through classes in the repository). */
export function isGrapeApi(repo: RubyRepo, className: string): boolean {
  return repo.ancestors(className).some((ancestor) => /^Grape::API(?:::Instance)?$/.test(ancestor));
}

/** Every Grape API class in the repository. */
export function grapeClasses(repo: RubyRepo): readonly string[] {
  const names = new Set<string>();
  for (const file of repo.filesWith('grape')) {
    for (const declaration of repo.declarationsIn(file)) {
      if (!declaration.isModule && isGrapeApi(repo, declaration.name)) names.add(declaration.name);
    }
  }
  return [...names].sort();
}

/** The classes a Grape API mounts, resolved to full names where they are in the repository. */
export function grapeMounts(repo: RubyRepo, className: string): readonly string[] {
  const mounted: string[] = [];
  const visit = (statements: readonly RubyNode[], nesting: readonly string[]): void => {
    for (const statement of statements) {
      if (statement.kind === 'call' && statement.receiver === undefined && statement.name === 'mount') {
        const target = mountTarget(statement);
        const resolved = target === undefined ? undefined : repo.resolve(target.app, nesting);
        if (resolved !== undefined) mounted.push(resolved);
      }
      if (statement.kind === 'call' && statement.block !== undefined) visit(statement.block.body, nesting);
      if (statement.kind === 'branch') for (const branch of statement.branches) visit(branch, nesting);
    }
  };
  for (const declaration of repo.find(className)) visit(declaration.body, className.split('::'));
  return mounted;
}

function mountTarget(call: RubyCall): { app: string; path?: RubyNode } | undefined {
  const rocket = call.pairs.find((pair) => pair.symbolKey === undefined);
  const appNode = rocket?.key ?? call.args[0];
  const app = constantText(appNode);
  if (app === undefined) return undefined;
  const path = rocket?.value ?? option(call, 'at');
  return { app, ...(path === undefined ? {} : { path }) };
}

/** Read a Grape API (and everything it mounts) in the given context. */
export function readGrapeApi(repo: RubyRepo, className: string, context: GrapeContext): GrapeResult {
  const reader = new GrapeReader(repo);
  reader.readClass(className, context, new Set());
  return { routes: reader.routes, gaps: reader.gaps, read: reader.read };
}

class GrapeReader {
  readonly routes: RubyRoute[] = [];
  readonly gaps: Gap[] = [];
  readonly read = new Set<string>();

  constructor(private readonly repo: RubyRepo) {}

  readClass(className: string, context: GrapeContext, visiting: ReadonlySet<string>): void {
    if (visiting.has(className)) return;
    this.read.add(className);
    const next = new Set([...visiting, className]);
    // A class reopened in several files continues with the settings of the previous body.
    let current = context;
    for (const declaration of this.repo.find(className)) {
      const syntax = this.repo.takeSyntaxGap(declaration.file);
      if (syntax !== undefined) this.gaps.push(syntax);
      current = this.run(declaration.body, current, declaration.file, declaration.name.split('::'), next);
    }
  }

  /** Literal values, with constants resolved from the class's nesting (`mount V1 => API_VERSION`). */
  private str(node: RubyNode | undefined, nesting: readonly string[]): string | undefined {
    return stringValue(node, { constant: (name) => this.repo.constant(name, nesting) });
  }

  private gap(kind: string, message: string, file: string, line: number): void {
    this.gaps.push({ extractor: 'endpoints', kind, message, source: { file, line } });
  }

  /** Statements of one namespace level. Settings and filters accumulate in order. */
  private run(statements: readonly RubyNode[], start: GrapeContext, file: string, nesting: readonly string[], visiting: ReadonlySet<string>): GrapeContext {
    let context = start;
    for (const statement of statements) {
      if (statement.kind === 'branch') {
        const before = this.routes.length;
        for (const branch of statement.branches) this.run(branch, context, file, nesting, visiting);
        if (this.routes.length > before) {
          this.gap('grape-conditional-routes', `Routes inside \`${statement.text.slice(0, 60)}\` are registered only when the condition holds.`, file, statement.line);
        }
        continue;
      }
      if (statement.kind !== 'call' || statement.receiver !== undefined) continue;
      context = this.call(statement, context, file, nesting, visiting);
    }
    return context;
  }

  private call(call: RubyCall, context: GrapeContext, file: string, nesting: readonly string[], visiting: ReadonlySet<string>): GrapeContext {
    const name = call.name;
    if (name === 'prefix') {
      const value = this.str(call.args[0], nesting);
      if (value === undefined) {
        this.gap('grape-prefix-unresolved', `\`${call.text.slice(0, 60)}\` sets a prefix that is not a literal, so the routes below are listed without it.`, file, call.line);
        return { ...context, resolved: false };
      }
      return { ...context, prefix: value };
    }
    if (name === 'version') {
      const using = this.str(option(call, 'using'), nesting) ?? 'path';
      if (using !== 'path') return context;
      const versions = call.args.map((arg) => this.str(arg, nesting));
      if (versions.some((version) => version === undefined) || versions.length === 0) {
        this.gap('grape-version-unresolved', `\`${call.text.slice(0, 60)}\` names a version that is not a literal, so the routes below are listed without it.`, file, call.line);
        return { ...context, resolved: false };
      }
      return { ...context, versions: versions as string[] };
    }
    if (FILTERS.has(name)) {
      const label = filterLabel(name, call);
      return { ...context, guards: [...context.guards, label] };
    }
    if (AUTH_MACROS.has(name)) return { ...context, guards: [...context.guards, name] };
    if (name === 'use') {
      const middleware = constantText(call.args[0]);
      return middleware === undefined ? context : { ...context, guards: [...context.guards, middleware] };
    }
    if (NAMESPACES.has(name) || name === 'route_param') {
      this.namespace(call, context, file, nesting, visiting);
      return context;
    }
    if (name === 'mount') {
      this.mount(call, context, file, nesting, visiting);
      return context;
    }
    if (VERBS[name] !== undefined || name === 'route') {
      this.route(call, context, file, nesting);
      return context;
    }
    if (name === 'add_swagger_documentation') {
      this.gap(
        'grape-swagger-routes-not-extracted',
        `\`${call.text.slice(0, 60)}\` makes grape-swagger serve its documentation routes at runtime; they are not documented.`,
        file,
        call.line,
      );
      return context;
    }
    if (call.block !== undefined && !NON_ROUTE_BLOCKS.has(name)) {
      this.gap(
        'grape-block-not-understood',
        `The block \`${call.text.slice(0, 60)}\` is not a Grape construct this reader knows; the routes inside it are read as if it were not there.`,
        file,
        call.line,
      );
      this.run(call.block.body, context, file, nesting, visiting);
    }
    return context;
  }

  private namespace(call: RubyCall, context: GrapeContext, file: string, nesting: readonly string[], visiting: ReadonlySet<string>): void {
    if (call.block === undefined) return;
    let segment: string | undefined;
    if (call.name === 'route_param') {
      const param = this.str(call.args[0], nesting);
      segment = param === undefined ? undefined : `:${param}`;
    } else {
      segment = call.args.length === 0 ? '' : this.str(call.args[0], nesting);
    }
    if (segment === undefined) {
      this.gap('grape-namespace-unresolved', `\`${call.text.slice(0, 60)}\` names a namespace that is not a literal, so the routes inside it are listed without it.`, file, call.line);
      this.run(call.block.body, { ...context, resolved: false }, file, nesting, visiting);
      return;
    }
    this.run(call.block.body, { ...context, namespace: joinPath(context.namespace, segment) }, file, nesting, visiting);
  }

  private mount(call: RubyCall, context: GrapeContext, file: string, nesting: readonly string[], visiting: ReadonlySet<string>): void {
    const target = mountTarget(call);
    const resolved = target === undefined ? undefined : this.repo.resolve(target.app, nesting);
    const path = target?.path === undefined ? '' : this.str(target.path, nesting);
    if (target === undefined || resolved === undefined || path === undefined) {
      this.gap(
        'grape-mount-not-followed',
        `\`${call.text.slice(0, 80)}\` mounts ${target === undefined ? 'an application' : target.app} that ${resolved === undefined ? 'is not declared in this repository' : 'is mounted at a path that is not a literal'}, so its routes are not documented.`,
        file,
        call.line,
      );
      return;
    }
    // The mount path stacks onto the mount paths above; prefix, version and namespaces are inherited.
    this.readClass(resolved, { ...context, mountPath: joinPath(context.mountPath, path) }, visiting);
  }

  private route(call: RubyCall, context: GrapeContext, file: string, nesting: readonly string[]): void {
    let methods: readonly HttpMethod[];
    let pathNode: RubyNode | undefined;
    if (call.name === 'route') {
      const verbs = listValue(call.args[0]);
      if (verbs === undefined) {
        this.gap('grape-route-unresolved', `\`${call.text.slice(0, 60)}\` names its HTTP methods with a value that is not a literal, so it is not documented.`, file, call.line);
        return;
      }
      methods = verbs.some((verb) => verb.toLowerCase() === 'any')
        ? ['ALL']
        : verbs.map((verb) => VERBS[verb.toLowerCase()]).filter((method): method is HttpMethod => method !== undefined);
      pathNode = call.args[1];
    } else {
      methods = [VERBS[call.name] as HttpMethod];
      pathNode = call.args[0];
    }
    const routePath = pathNode === undefined ? '' : this.str(pathNode, nesting);
    if (routePath === undefined) {
      this.gap('grape-route-path-unresolved', `The path of \`${call.text.slice(0, 60)}\` is computed at runtime, so the route is not documented.`, file, call.line);
      return;
    }
    const versions = context.versions ?? [undefined];
    for (const version of versions) {
      const full = [context.mountPath, context.prefix ?? '', version ?? '', context.namespace, routePath].reduce((left, right) => joinPath(left, right), '');
      for (const method of methods) {
        this.routes.push({
          method,
          path: full,
          file,
          line: call.line,
          handler: { file, line: call.line },
          guards: context.guards,
          resolved: context.resolved,
          ...(context.constrained ? { constrained: true } : {}),
        });
      }
    }
  }
}

/** `before { authenticate! }` is named by its single call; anything longer is a block. */
function filterLabel(name: string, call: RubyCall): string {
  return blockLabel(`${name} (block)`, call.block?.body ?? []);
}
