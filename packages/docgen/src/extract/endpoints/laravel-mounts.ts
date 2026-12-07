import type { Gap } from '../../types/core.js';
import type { SyntaxNode } from '../../parse/tree-sitter.js';
import { descendants, field, lineOf, withTreeSync } from '../../parse/tree-sitter.js';
import { argumentAt, evaluate, fileVariables, importsOf, namespaceOf, pathOf, staticCallChain, stringOf } from '../php-tree.js';
import type { PhpArgument, PhpEvalContext, PhpValue } from '../php-tree.js';
import { middlewareNames } from './laravel-declare.js';
import type { LaravelRoute, LaravelScope } from './laravel-routes.js';
import { joinPath } from './paths.js';

/**
 * How Laravel 11+ `bootstrap/app.php` and broadcasting mount routes:
 *
 * - `->withRouting(web: ..., api: ..., apiPrefix: ..., health: ..., channels: ...)`
 *   mounts the web files with the `web` middleware group and the API files
 *   under `/<apiPrefix>` (default `api`) with the `api` group, and registers
 *   `GET <health>`. Given `using:`, Laravel calls that closure instead and
 *   ignores `web`, `api` and `health`; the closure is evaluated with the file.
 * - `channels:`, `->withBroadcasting(...)` and `Broadcast::routes(...)`
 *   register the channel authorisation endpoint, `GET|POST /broadcasting/auth`,
 *   with the `web` group unless other attributes are given.
 *
 * Broadcast channels themselves (`Broadcast::channel('orders.{id}', ...)` in
 * routes/channels.php) are not endpoints: their callbacks authorise a
 * subscription during that HTTP request, and no message on the socket is
 * handled by application code, so they do not fit the `EVENT` entry kind.
 */

export type Mount =
  | { readonly kind: 'file'; readonly file: string; readonly scope: Partial<LaravelScope> }
  | { readonly kind: 'route'; readonly route: LaravelRoute };

export function readMounts(file: string, contents: string, appDir: string): { mounts: readonly Mount[]; gaps: readonly Gap[] } {
  if (!/withRouting|withBroadcasting|Broadcast\s*::\s*routes/.test(contents)) return { mounts: [], gaps: [] };
  return withTreeSync('php', contents, (root) => {
    const mounts: Mount[] = [];
    const gaps: Gap[] = [];
    const variables = fileVariables(root);
    const base = { file, appDir, namespace: namespaceOf(root), imports: importsOf(root) };
    const context: PhpEvalContext = {
      ...base,
      env: new Map(),
      fileVariable: (name, offset) => {
        const single = variables.single.get(name);
        if (single === undefined || single.offset >= offset) return undefined;
        const value = evaluate(single.value, { ...base, env: new Map() });
        return value.kind === 'unknown' ? undefined : value;
      },
    };
    const gap = (kind: string, message: string, node: SyntaxNode): void => {
      gaps.push({ extractor: 'endpoints', kind, message, source: { file, line: lineOf(node) } });
    };
    const broadcasting = (attributes: PhpValue | undefined, node: SyntaxNode): void => {
      const routes = broadcastRoutes(attributes, file, lineOf(node));
      if (routes !== undefined) {
        for (const route of routes) mounts.push({ kind: 'route', route });
        return;
      }
      gap(
        'laravel-route-prefix-unresolved',
        'The broadcasting routes are given attributes that are not a literal array, so /broadcasting/auth is listed without them.',
        node,
      );
      for (const route of broadcastRoutes({ kind: 'array', items: [] }, file, lineOf(node)) ?? []) {
        mounts.push({ kind: 'route', route: { ...route, resolved: false } });
      }
    };

    for (const call of descendants(root, ['member_call_expression', 'scoped_call_expression'])) {
      const name = field(call, 'name')?.text;
      const args = argumentsList(call);
      if (call.type === 'member_call_expression' && name === 'withRouting') {
        readWithRouting(args, context, call, mounts, gap, broadcasting);
      } else if (call.type === 'member_call_expression' && name === 'withBroadcasting') {
        const attributes = argumentAt(args, 1, 'attributes');
        const value = attributes === undefined ? undefined : evaluate(attributes.value, context);
        broadcasting(value?.kind === 'array' && value.items.length === 0 ? undefined : value, call);
      } else if (call.type === 'scoped_call_expression' && name === 'routes') {
        const chain = staticCallChain(call);
        if (chain === undefined || chain.scope.replace(/^\\/, '').split('\\').pop() !== 'Broadcast') continue;
        const attributes = argumentAt(args, 0, 'attributes');
        const value = attributes === undefined ? undefined : evaluate(attributes.value, context);
        broadcasting(value?.kind === 'null' ? undefined : value, call);
      }
    }
    return { mounts, gaps };
  });
}

function argumentsList(call: SyntaxNode): readonly PhpArgument[] {
  const list = field(call, 'arguments');
  if (list === undefined) return [];
  const result: PhpArgument[] = [];
  for (const argument of list.namedChildren) {
    if (argument === null || argument.type !== 'argument') continue;
    const nameNode = field(argument, 'name');
    const value = argument.namedChildren.find((child) => child !== null && child.id !== nameNode?.id) ?? undefined;
    if (value === undefined || value === null) continue;
    result.push({ ...(nameNode === undefined ? {} : { name: nameNode.text }), value, spread: argument.text.startsWith('...') });
  }
  return result;
}

function readWithRouting(
  args: readonly PhpArgument[],
  context: PhpEvalContext,
  call: SyntaxNode,
  mounts: Mount[],
  gap: (kind: string, message: string, node: SyntaxNode) => void,
  broadcasting: (attributes: PhpValue | undefined, node: SyntaxNode) => void,
): void {
  const named = new Map(args.filter((arg) => arg.name !== undefined).map((arg) => [arg.name as string, arg.value]));
  const channels = named.get('channels');
  if (channels !== undefined) broadcasting(undefined, call);
  // `using:` replaces the default routing callback entirely; the closure is evaluated with the file.
  if (named.has('using') || args.some((arg) => arg.name === undefined)) return;

  const files = (key: string): readonly string[] => {
    const node = named.get(key);
    if (node === undefined) return [];
    const value = evaluate(node, context);
    const listed = value.kind === 'array' ? value.items.map((item) => item.value) : [value];
    const result: string[] = [];
    for (const item of listed) {
      const target = pathOf(item);
      if (target === undefined) {
        gap(
          'laravel-route-file-unresolved',
          `The route file given as withRouting(${key}: ${node.text.replace(/\s+/g, ' ').slice(0, 60)}) could not be resolved, so its routes are not documented.`,
          node,
        );
      } else {
        result.push(target);
      }
    }
    return result;
  };

  for (const web of files('web')) mounts.push({ kind: 'file', file: web, scope: { middleware: ['web'] } });

  const api = files('api');
  if (api.length > 0) {
    const written = named.get('apiPrefix');
    const prefix = written === undefined ? 'api' : stringOf(evaluate(written, context));
    if (prefix === undefined) {
      gap(
        'laravel-route-prefix-unresolved',
        `apiPrefix: ${written?.text ?? ''} is not a literal, so the API routes are listed without their prefix.`,
        call,
      );
    }
    for (const file of api) {
      mounts.push({
        kind: 'file',
        file,
        scope: { prefix: prefix === undefined ? '' : joinPath('', prefix), middleware: ['api'], resolved: prefix !== undefined },
      });
    }
  }

  const health = named.get('health');
  if (health !== undefined) {
    const healthPath = stringOf(evaluate(health, context));
    if (healthPath === undefined) {
      gap('laravel-route-path-unresolved', `withRouting(health: ${health.text.slice(0, 60)}) is not a literal path, so the health route is not documented.`, health);
    } else {
      mounts.push({
        kind: 'route',
        route: { method: 'GET', path: joinPath('', healthPath), file: context.file, line: lineOf(health), middleware: [], resolved: true },
      });
    }
  }
}

/**
 * `Broadcast::routes($attributes)`: `GET|POST /broadcasting/auth` in a group
 * with the attributes (default: the `web` middleware group). Undefined when
 * the attributes are not a literal array.
 */
function broadcastRoutes(attributes: PhpValue | undefined, file: string, line: number): LaravelRoute[] | undefined {
  let prefix = '';
  let middleware: readonly string[] = ['web'];
  if (attributes !== undefined) {
    if (attributes.kind !== 'array') return undefined;
    middleware = [];
    for (const item of attributes.items) {
      const key = item.key === undefined ? undefined : stringOf(item.key);
      if (key === 'prefix') {
        const value = stringOf(item.value);
        if (value === undefined) return undefined;
        prefix = value;
      } else if (key === 'middleware') {
        const names = middlewareNames(item.value);
        if (names === undefined) return undefined;
        middleware = names;
      }
    }
  }
  const path = joinPath(prefix, '/broadcasting/auth');
  return (['GET', 'POST'] as const).map((method) => ({
    method,
    path,
    action: { className: 'Illuminate\\Broadcasting\\BroadcastController', method: 'authenticate' },
    file,
    line,
    middleware,
    resolved: true,
  }));
}
