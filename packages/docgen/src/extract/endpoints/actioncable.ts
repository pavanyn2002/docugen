import { visitRuby } from '../ruby-ast.js';
import type { RubyNode } from '../ruby-ast.js';
import type { RubyRepo } from '../ruby-repo.js';
import { stringValue } from '../ruby-values.js';
import type { RubyRoute } from './ruby-routes.js';

/**
 * ActionCable channels on syntax trees.
 *
 * A channel's public methods (other than the `subscribed` / `unsubscribed`
 * callbacks) are the actions a client can `perform` over the cable connection,
 * so each is an `EVENT` named `<cable mount>#Channel.method`. The mount is the
 * path of `mount ActionCable.server => '/cable'` or a literal
 * `config.action_cable.mount_path`; when neither is in the code it is left
 * empty rather than assumed.
 */

const CALLBACKS: ReadonlySet<string> = new Set(['subscribed', 'unsubscribed', 'initialize']);
const CHANNEL_BASES: readonly RegExp[] = [/^ActionCable::Channel::Base$/, /^ApplicationCable::Channel$/];

export interface CableMount {
  readonly path: string;
  readonly file: string;
  readonly line: number;
}

/** `config.action_cable.mount_path = '/ws'` with a literal value. */
export function cableMountPathFromConfig(repo: RubyRepo): CableMount | undefined {
  for (const file of repo.files) {
    if (!/(?:^|\/)config\/(?:application|environments\/production|initializers\/[^/]+)\.rb$/.test(file)) continue;
    if (!(repo.text(file) ?? '').includes('action_cable.mount_path')) continue;
    let found: CableMount | undefined;
    visitRuby(repo.parse(file)?.statements ?? [], (node) => {
      if (found !== undefined) return false;
      if (node.kind === 'assign' && /\baction_cable\.mount_path$/.test(node.target)) {
        const value = stringValue(node.value);
        if (value !== undefined) found = { path: value, file, line: node.line };
      }
      return true;
    });
    if (found !== undefined) return found;
  }
  return undefined;
}

/** True when the connection class rejects unauthenticated connections. */
function connectionGuard(repo: RubyRepo): string | undefined {
  for (const declaration of repo.find('ApplicationCable::Connection')) {
    let rejects = false;
    visitRuby(declaration.body, (node) => {
      if ((node.kind === 'call' || node.kind === 'ident') && node.name === 'reject_unauthorized_connection') rejects = true;
      return !rejects;
    });
    if (rejects) return 'reject_unauthorized_connection';
  }
  return undefined;
}

function rejectsSubscription(body: readonly RubyNode[]): boolean {
  let rejects = false;
  visitRuby(body, (node) => {
    if ((node.kind === 'call' && node.receiver === undefined && node.name === 'reject') || (node.kind === 'ident' && node.name === 'reject')) {
      rejects = true;
    }
    return !rejects;
  });
  return rejects;
}

export function isChannel(repo: RubyRepo, className: string): boolean {
  return repo.ancestors(className).some((ancestor) => CHANNEL_BASES.some((base) => base.test(ancestor)));
}

/** The cable connection itself (when mounted) and every channel action. */
export function readActionCable(repo: RubyRepo, mount: CableMount | undefined): readonly RubyRoute[] {
  const routes: RubyRoute[] = [];
  const connection = connectionGuard(repo);
  const connectionGuards = connection === undefined ? [] : [connection];
  if (mount !== undefined) {
    routes.push({
      method: 'WS',
      path: mount.path,
      file: mount.file,
      line: mount.line,
      guards: connectionGuards,
      resolved: true,
      protocol: 'actioncable',
    });
  }
  const channels = new Set<string>();
  for (const file of repo.filesWith('cable')) {
    for (const declaration of repo.declarationsIn(file)) {
      if (!declaration.isModule && declaration.name !== 'ApplicationCable::Channel' && isChannel(repo, declaration.name)) {
        channels.add(declaration.name);
      }
    }
  }
  const prefix = mount?.path ?? '';
  for (const channel of [...channels].sort()) {
    let visibility = 'public';
    const guards = [...connectionGuards];
    const actions: { name: string; file: string; line: number }[] = [];
    for (const declaration of repo.find(channel)) {
      visibility = 'public';
      for (const statement of declaration.body) {
        if (statement.kind === 'ident' && ['private', 'protected', 'public'].includes(statement.name)) {
          visibility = statement.name;
          continue;
        }
        if (statement.kind !== 'def' || statement.singleton) continue;
        if (statement.name === 'subscribed' && rejectsSubscription(statement.body)) guards.push('reject (subscribed)');
        if (visibility !== 'public' || CALLBACKS.has(statement.name)) continue;
        actions.push({ name: statement.name, file: declaration.file, line: statement.line });
      }
    }
    for (const action of actions) {
      routes.push({
        method: 'EVENT',
        path: `${prefix}#${channel}.${action.name}`,
        file: action.file,
        line: action.line,
        handler: { file: action.file, line: action.line },
        guards,
        resolved: true,
        protocol: 'actioncable',
      });
    }
  }
  return routes;
}
