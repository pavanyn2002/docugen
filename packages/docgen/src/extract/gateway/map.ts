import path from 'node:path';
import picomatch from 'picomatch';
import type { EndpointEntry } from '../../types/entries.js';
import type { GatewayRoute, GatewayRouter, Rewrite } from './types.js';
import type { GatewaysConfig } from './explicit.js';
import { compareStrings } from '../../util/sort.js';

/**
 * Which application a gateway route forwards to.
 *
 * In order: the `gateways.services` config; a code directory the gateway
 * names (`dir:`, from a Compose `build:` or a SAM `CodeUri`), owned by one
 * workspace; an upstream name equal to an application's or workspace's
 * directory name; and, when the repository has exactly one application with
 * HTTP endpoints, that one. Anything else is unmapped — never a guess.
 */

export interface Application {
  readonly id: string;
  readonly workspace: string;
}

export type Mapping =
  | { readonly type: 'mapped'; readonly applications: ReadonlySet<string>; readonly rewrites: readonly Rewrite[]; readonly by: string }
  | { readonly type: 'unmapped'; readonly reason: string };

export class ApplicationMap {
  private readonly applications: readonly Application[];

  constructor(
    entries: readonly EndpointEntry[],
    private readonly workspaces: readonly string[],
    private readonly config: GatewaysConfig | undefined,
  ) {
    const seen = new Map<string, Application>();
    for (const entry of entries) {
      if (entry.application === undefined || !isHttp(entry)) continue;
      if (!seen.has(entry.application)) {
        seen.set(entry.application, { id: entry.application, workspace: entry.workspace ?? workspaceOf(entry.application) });
      }
    }
    this.applications = [...seen.values()].sort((a, b) => compareStrings(a.id, b.id));
  }

  get size(): number {
    return this.applications.length;
  }

  /** Applications named by a config value: an application id, or a workspace directory (`.` is the root). */
  resolve(reference: string): ReadonlySet<string> {
    const exact = this.applications.filter((app) => app.id === reference);
    if (exact.length > 0) return new Set(exact.map((app) => app.id));
    const dir = reference === '.' || reference === './' ? '' : reference.replace(/^\.\//, '').replace(/\/+$/, '');
    return new Set(this.applications.filter((app) => app.workspace === dir).map((app) => app.id));
  }

  all(): ReadonlySet<string> {
    return new Set(this.applications.map((app) => app.id));
  }

  mapRouter(router: GatewayRouter): Mapping | undefined {
    if (router.applications === undefined) return undefined;
    const applications = router.applications === 'all' ? this.all() : new Set(router.applications.flatMap((ref) => [...this.resolve(ref)]));
    if (applications.size === 0) return { type: 'unmapped', reason: `configured application ${router.applications === 'all' ? '' : router.applications.join(', ')} has no HTTP endpoints` };
    return { type: 'mapped', applications, rewrites: router.stripPrefix === undefined ? [] : [{ type: 'prefix', from: router.stripPrefix, to: '' }], by: 'config' };
  }

  map(route: GatewayRoute, router: GatewayRouter): Mapping {
    const fromRouter = this.mapRouter(router);
    if (fromRouter !== undefined) return fromRouter;
    const upstreams = [...route.upstreams, ...(router.upstreams ?? [])];

    for (const service of this.config?.services ?? []) {
      const byUpstream = service.upstream !== undefined && upstreams.some((name) => name === service.upstream || hostLabel(name) === hostLabel(service.upstream ?? ''));
      const byFile = service.file !== undefined && [route.source.file, router.file].some((file) => file === service.file || picomatch.isMatch(file, service.file ?? '', { dot: true }));
      if (!byUpstream && !byFile) continue;
      const applications = this.resolve(service.application);
      if (applications.size === 0) return { type: 'unmapped', reason: `\`gateways.services\` maps it to \`${service.application}\`, which has no HTTP endpoints` };
      return {
        type: 'mapped',
        applications,
        rewrites: service.stripPrefix === undefined ? [] : [{ type: 'prefix', from: service.stripPrefix, to: '' }],
        by: 'config',
      };
    }

    for (const name of upstreams) {
      if (!name.startsWith('dir:')) continue;
      const dir = name.slice(4);
      const owner = this.workspaces
        .filter((workspace) => workspace === '' || dir === workspace || dir.startsWith(`${workspace}/`))
        .sort((a, b) => b.length - a.length || compareStrings(a, b))[0];
      if (owner === undefined) continue;
      const applications = this.applications.filter((app) => app.workspace === owner);
      if (applications.length > 0) return { type: 'mapped', applications: new Set(applications.map((app) => app.id)), rewrites: [], by: `code directory ${dir || '.'}` };
    }

    const named = new Map<string, Set<string>>();
    for (const name of upstreams) {
      if (name.startsWith('dir:')) continue;
      const label = hostLabel(name);
      if (label === '') continue;
      for (const app of this.applications) {
        if (appNames(app).has(label)) named.set(app.id, new Set([...(named.get(app.id) ?? []), label]));
      }
    }
    const workspacesNamed = new Set([...named.keys()].map((id) => this.applications.find((app) => app.id === id)?.workspace ?? ''));
    if (named.size > 0 && workspacesNamed.size === 1) {
      return { type: 'mapped', applications: new Set(named.keys()), rewrites: [], by: `upstream name ${[...new Set([...named.values()].flatMap((labels) => [...labels]))].join(', ')}` };
    }
    if (workspacesNamed.size > 1) {
      return { type: 'unmapped', reason: `its upstream name matches more than one workspace (${[...workspacesNamed].sort(compareStrings).map((dir) => dir || '.').join(', ')})` };
    }

    if (this.applications.length === 1) {
      return { type: 'mapped', applications: new Set([this.applications[0]?.id ?? '']), rewrites: [], by: 'the only application with HTTP endpoints' };
    }
    const names = upstreams.filter((name) => !name.startsWith('dir:'));
    return {
      type: 'unmapped',
      reason: this.applications.length === 0
        ? 'the repository has no application with HTTP endpoints'
        : names.length === 0
          ? 'it names no upstream docgen can match to an application'
          : `its upstream ${names.map((name) => `\`${name}\``).join(', ')} matches no application or workspace directory name`,
    };
  }
}

/** HTTP endpoints only: GraphQL and tRPC operations and socket events have no URL path a gateway matches. */
export function isHttp(entry: EndpointEntry): boolean {
  if (['QUERY', 'MUTATION', 'SUBSCRIPTION', 'EVENT'].includes(entry.method)) return false;
  return entry.path.startsWith('/');
}

function workspaceOf(application: string): string {
  const first = application.split(':')[0] ?? '';
  return first === '.' ? '' : first;
}

/** Names an application answers to: its workspace directory, that directory's base name, and its root's. */
function appNames(app: Application): ReadonlySet<string> {
  const root = (app.id.split(':').slice(2).join(':').replace(/\s*\(.*\)$/, '') || '.').replace(/^\.\/?/, '');
  const names = [app.workspace, path.posix.basename(app.workspace), root, path.posix.basename(root)]
    .map((name) => name.toLowerCase())
    .filter((name) => name !== '' && name !== '.');
  return new Set(names);
}

/** `http://users-svc.default.svc.cluster.local:8080/x` → `users-svc`. */
export function hostLabel(name: string): string {
  const host = name.replace(/^[a-z]+:\/\//i, '').split('/')[0]?.replace(/:\d+$/, '') ?? '';
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  return (host.split('.')[0] ?? '').toLowerCase();
}
