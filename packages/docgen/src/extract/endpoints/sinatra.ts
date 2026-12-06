import type { Gap } from '../../types/core.js';
import type { HttpMethod } from '../../types/entries.js';
import type { RubyCall, RubyNode } from '../ruby-ast.js';
import type { RubyRepo } from '../ruby-repo.js';
import { constantText, stringValue } from '../ruby-values.js';
import { joinPath } from './paths.js';
import { blockLabel } from './ruby-routes.js';
import type { RubyRoute } from './ruby-routes.js';

/**
 * Sinatra applications on syntax trees: classic (top-level `get '/x' do`) and
 * modular (`class App < Sinatra::Base`), with sinatra-contrib's `namespace`.
 *
 * Sinatra runs `before` filters at request time for every route whose path
 * matches the filter's pattern (all routes when there is none), so filters
 * apply regardless of where they are declared; a filter inside a `namespace`
 * is limited to that namespace.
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

/** Class-level blocks that declare no routes. */
const NON_ROUTE_BLOCKS: ReadonlySet<string> = new Set([
  'helpers',
  'configure',
  'error',
  'not_found',
  'after',
  'set',
  'template',
  'register',
  'condition',
  'class_eval',
]);

const SINATRA_BASES: readonly RegExp[] = [/^Sinatra::(?:Base|Application)$/];

export interface SinatraContext {
  readonly mountPath: string;
  readonly guards: readonly string[];
  readonly constrained: boolean;
  readonly resolved: boolean;
}

export const SINATRA_ROOT: SinatraContext = Object.freeze({ mountPath: '', guards: [], constrained: false, resolved: true });

export interface SinatraResult {
  readonly routes: readonly RubyRoute[];
  readonly gaps: readonly Gap[];
  readonly read: ReadonlySet<string>;
}

export function isSinatraApp(repo: RubyRepo, className: string): boolean {
  return repo.ancestors(className).some((ancestor) => SINATRA_BASES.some((base) => base.test(ancestor)));
}

/** Every modular Sinatra application class in the repository. */
export function sinatraClasses(repo: RubyRepo): readonly string[] {
  const names = new Set<string>();
  for (const file of repo.filesWith('sinatra')) {
    for (const declaration of repo.declarationsIn(file)) {
      if (!declaration.isModule && isSinatraApp(repo, declaration.name)) names.add(declaration.name);
    }
  }
  return [...names].sort();
}

/** Files of classic applications: `require 'sinatra'` and routes at the top level. */
export function classicSinatraFiles(repo: RubyRepo): readonly string[] {
  return repo.filesWith('sinatra').filter((file) => {
    const text = repo.text(file) ?? '';
    if (!/require\s*\(?\s*['"]sinatra['"]/.test(text)) return false;
    const parsed = repo.parse(file);
    return (parsed?.statements ?? []).some((node) => node.kind === 'call' && node.receiver === undefined && VERBS[node.name] !== undefined);
  });
}

/** Sinatra applications a class pulls in with `use OtherApp`: they answer at the same mount point. */
export function sinatraUses(repo: RubyRepo, className: string): readonly string[] {
  const used: string[] = [];
  for (const declaration of repo.find(className)) {
    for (const statement of declaration.body) {
      if (statement.kind !== 'call' || statement.receiver !== undefined || statement.name !== 'use') continue;
      const name = constantText(statement.args[0]);
      const resolved = name === undefined ? undefined : repo.resolve(name, declaration.name.split('::'));
      if (resolved !== undefined && isSinatraApp(repo, resolved)) used.push(resolved);
    }
  }
  return used;
}

interface PendingRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly namespace: string;
  readonly file: string;
  readonly line: number;
  readonly resolved: boolean;
}

interface Filter {
  /** Full pattern, namespace included; undefined for a filter without one. */
  readonly pattern?: string;
  readonly namespace: string;
  readonly label: string;
}

/** Read a modular application class (all its reopened bodies) at a mount point. */
export function readSinatraClass(repo: RubyRepo, className: string, context: SinatraContext): SinatraResult {
  const reader = new SinatraReader(repo, context);
  const visiting = new Set<string>();
  reader.readClass(className, visiting);
  return reader.finish();
}

/** Read a classic application file. */
export function readClassicSinatra(repo: RubyRepo, file: string, context: SinatraContext): SinatraResult {
  const reader = new SinatraReader(repo, context);
  const parsed = repo.parse(file);
  const syntax = repo.takeSyntaxGap(file);
  if (syntax !== undefined) reader.gaps.push(syntax);
  reader.run(parsed?.statements ?? [], '', file, [], true, new Set());
  return reader.finish();
}

class SinatraReader {
  readonly gaps: Gap[] = [];
  private readonly pending: PendingRoute[] = [];
  private readonly filters: Filter[] = [];
  private readonly middleware: string[] = [];
  readonly read = new Set<string>();

  constructor(
    private readonly repo: RubyRepo,
    private readonly context: SinatraContext,
  ) {}

  readClass(className: string, visiting: Set<string>): void {
    if (visiting.has(className)) return;
    visiting.add(className);
    this.read.add(className);
    for (const declaration of this.repo.find(className)) {
      const syntax = this.repo.takeSyntaxGap(declaration.file);
      if (syntax !== undefined) this.gaps.push(syntax);
      this.run(declaration.body, '', declaration.file, declaration.name.split('::'), true, visiting);
    }
  }

  private gap(kind: string, message: string, file: string, line: number): void {
    this.gaps.push({ extractor: 'endpoints', kind, message, source: { file, line } });
  }

  run(statements: readonly RubyNode[], namespace: string, file: string, nesting: readonly string[], resolved: boolean, visiting: Set<string>): void {
    for (const statement of statements) {
      if (statement.kind === 'branch') {
        const before = this.pending.length;
        for (const branch of statement.branches) this.run(branch, namespace, file, nesting, resolved, visiting);
        if (this.pending.length > before) {
          this.gap('sinatra-conditional-routes', `Routes inside \`${statement.text.slice(0, 60)}\` are registered only when the condition holds.`, file, statement.line);
        }
        continue;
      }
      if (statement.kind !== 'call' || statement.receiver !== undefined) continue;
      this.call(statement, namespace, file, nesting, resolved, visiting);
    }
  }

  private call(call: RubyCall, namespace: string, file: string, nesting: readonly string[], resolved: boolean, visiting: Set<string>): void {
    const name = call.name;
    const verb = VERBS[name];
    if (verb !== undefined) {
      this.route(call, verb, namespace, file, resolved);
      return;
    }
    if (name === 'namespace') {
      if (call.block === undefined) return;
      const segment = call.args.length === 0 ? '' : stringValue(call.args[0]);
      if (segment === undefined) {
        this.gap('sinatra-namespace-unresolved', `\`${call.text.slice(0, 60)}\` names a namespace that is not a literal (or a pattern), so the routes inside it are listed without it.`, file, call.line);
        this.run(call.block.body, namespace, file, nesting, false, visiting);
        return;
      }
      this.run(call.block.body, joinPath(namespace, segment), file, nesting, resolved, visiting);
      return;
    }
    if (name === 'before') {
      const pattern = call.args.length === 0 ? undefined : stringValue(call.args[0]);
      if (call.args.length > 0 && pattern === undefined) {
        this.gap('sinatra-filter-pattern-unresolved', `The pattern of \`${call.text.slice(0, 60)}\` is not a literal, so the routes it guards are not known; it is not listed.`, file, call.line);
        return;
      }
      this.filters.push({ ...(pattern === undefined ? {} : { pattern: joinPath(namespace, pattern) }), namespace, label: filterLabel(call) });
      return;
    }
    if (name === 'use') {
      const middleware = constantText(call.args[0]);
      if (middleware === undefined) return;
      const app = this.repo.resolve(middleware, nesting);
      // Another Sinatra application used as middleware answers at the same mount point.
      if (app !== undefined && isSinatraApp(this.repo, app)) this.readClass(app, visiting);
      else this.middleware.push(middleware);
      return;
    }
    if (call.block !== undefined && !NON_ROUTE_BLOCKS.has(name)) {
      this.gap(
        'sinatra-block-not-understood',
        `The block \`${call.text.slice(0, 60)}\` is not a Sinatra construct this reader knows; the routes inside it are read as if it were not there.`,
        file,
        call.line,
      );
      this.run(call.block.body, namespace, file, nesting, resolved, visiting);
    }
  }

  private route(call: RubyCall, method: HttpMethod, namespace: string, file: string, resolved: boolean): void {
    if (call.block === undefined && call.args.length === 0) return;
    const written = call.args.length === 0 ? '' : stringValue(call.args[0]);
    if (written === undefined) {
      this.gap(
        'sinatra-route-path-unresolved',
        `The path of \`${call.text.slice(0, 60)}\` is a pattern or a computed value, not a literal path, so the route is not documented.`,
        file,
        call.line,
      );
      return;
    }
    this.pending.push({ method, path: joinPath(namespace, written), namespace, file, line: call.line, resolved });
  }

  finish(): SinatraResult {
    const routes = this.pending.map((route): RubyRoute => {
      const filters = this.filters.filter((filter) =>
        filter.pattern === undefined ? isWithin(route.path, filter.namespace) : patternMatches(filter.pattern, route.path),
      );
      return {
        method: route.method,
        path: joinPath(this.context.mountPath, route.path),
        file: route.file,
        line: route.line,
        handler: { file: route.file, line: route.line },
        guards: [...this.context.guards, ...this.middleware, ...filters.map((filter) => filter.label)],
        resolved: this.context.resolved && route.resolved,
        ...(this.context.constrained ? { constrained: true } : {}),
      };
    });
    return { routes, gaps: this.gaps, read: this.read };
  }
}

function isWithin(routePath: string, namespace: string): boolean {
  if (namespace === '' || namespace === '/') return true;
  return routePath === namespace || routePath.startsWith(`${namespace}/`);
}

/**
 * A Sinatra (Mustermann) filter pattern against a declared route path: `*`
 * matches anything, `:name` one segment. A route parameter matches a `:name`
 * or `*` in the pattern but not a literal, since the request may or may not.
 */
function patternMatches(pattern: string, routePath: string): boolean {
  const source = pattern
    .split(/(\*|:[A-Za-z_]\w*)/)
    .map((part) => (part === '*' ? '.*' : part.startsWith(':') ? '[^/]+' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}/?$`).test(routePath);
}

/** `before { authenticate! }` is named by its single call; anything longer is a block. */
function filterLabel(call: RubyCall): string {
  const label = blockLabel('before (block)', call.block?.body ?? []);
  const pattern = call.args.length === 0 ? '' : ` ${stringValue(call.args[0]) ?? ''}`;
  return pattern === '' ? label : `${label} (before${pattern})`;
}
