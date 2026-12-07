import type { Gap } from '../../types/core.js';
import type { EndpointEntry } from '../../types/entries.js';
import { compareStrings } from '../../util/sort.js';
import { loadRubyGrammar, visitRuby } from '../ruby-ast.js';
import type { RubyNode } from '../ruby-ast.js';
import { RubyRepo } from '../ruby-repo.js';
import { constantText, stringValue } from '../ruby-values.js';
import { cableMountPathFromConfig, readActionCable } from './actioncable.js';
import type { CableMount } from './actioncable.js';
import { GRAPE_ROOT, grapeClasses, grapeMounts, isGrapeApi, readGrapeApi } from './grape.js';
import { joinPath } from './paths.js';
import { mountedEngineGap, readRailsApps } from './rails.js';
import { fillRubyShapes } from '../shapes/ruby.js';
import { rubyRouteEntry } from './ruby-routes.js';
import type { RubyRoute } from './ruby-routes.js';
import {
  SINATRA_ROOT,
  classicSinatraFiles,
  isSinatraApp,
  readClassicSinatra,
  readSinatraClass,
  sinatraClasses,
  sinatraUses,
} from './sinatra.js';

/**
 * Every Ruby endpoint: Rails routes (and engines), Grape APIs, Sinatra
 * applications and ActionCable channels, read from syntax trees.
 *
 * They are read together because they mount one another: a Rails route file
 * mounts a Grape API or a Sinatra app at a prefix, a Grape API mounts others,
 * `config.ru` maps applications to paths. An application is read once, at
 * the place it is mounted; one that nothing in the repository mounts is read
 * at its own paths and marked as not resolved.
 */

export interface RubyEndpointsResult {
  readonly found: boolean;
  /** `rails`, `grape`, `sinatra`, `actioncable`, as found. */
  readonly frameworks: readonly string[];
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const NONE: RubyEndpointsResult = { found: false, frameworks: [], entries: [], gaps: [] };

export async function extractRubyEndpoints(args: { root: string; exclude: readonly string[] }): Promise<RubyEndpointsResult> {
  const repo = await RubyRepo.load(args.root, args.exclude);
  if (repo.files.length === 0) return NONE;
  await loadRubyGrammar();

  const routes: RubyRoute[] = [];
  const gaps: Gap[] = [];
  const frameworks = new Set<string>();
  const readGrape = new Set<string>();
  const readSinatra = new Set<string>();
  let cableMount: CableMount | undefined;
  let cableGuards: readonly string[] = [];

  const rails = readRailsApps(repo);
  if (rails.found) frameworks.add('rails');
  routes.push(...rails.routes);
  gaps.push(...rails.gaps);

  for (const { route } of rails.mounts) {
    const target = (route.mount ?? '').replace(/^::/, '');
    if (target === 'ActionCable.server') {
      cableMount ??= { path: route.path, file: route.file, line: route.line };
      cableGuards = route.routeGuards;
      continue;
    }
    const resolved = repo.resolve(target, []);
    const context = { mountPath: route.path, guards: route.routeGuards, constrained: route.constrained === true, resolved: route.resolved };
    if (resolved !== undefined && isGrapeApi(repo, resolved)) {
      const grape = readGrapeApi(repo, resolved, { ...GRAPE_ROOT, ...context });
      routes.push(...grape.routes);
      gaps.push(...grape.gaps);
      for (const name of grape.read) readGrape.add(name);
      continue;
    }
    if (resolved !== undefined && isSinatraApp(repo, resolved)) {
      const sinatra = readSinatraClass(repo, resolved, { ...SINATRA_ROOT, ...context });
      routes.push(...sinatra.routes);
      gaps.push(...sinatra.gaps);
      for (const name of sinatra.read) readSinatra.add(name);
      continue;
    }
    // A gem's engine or a Rack app: the mount point is real, what it serves is not readable here.
    routes.push({
      method: route.method,
      path: route.path,
      file: route.file,
      line: route.line,
      guards: route.routeGuards,
      resolved: route.resolved,
      ...(route.constrained === true ? { constrained: true } : {}),
    });
    gaps.push(mountedEngineGap(route));
  }

  const rackup = rackupMounts(repo);

  // Grape APIs nothing has mounted yet: those another Grape API mounts are read through it.
  const grape = grapeClasses(repo);
  if (grape.length > 0) frameworks.add('grape');
  const mountedByGrape = new Set(grape.flatMap((name) => grapeMounts(repo, name)));
  for (const name of grape) {
    if (readGrape.has(name) || mountedByGrape.has(name)) continue;
    const mounts = rackup.get(name);
    if (mounts === undefined) {
      gaps.push(unmountedGap('grape-api-mount-unknown', name, repo));
    }
    for (const mount of mounts ?? [undefined]) {
      const result = readGrapeApi(repo, name, { ...GRAPE_ROOT, mountPath: mount?.path ?? '', resolved: mount !== undefined });
      routes.push(...result.routes);
      gaps.push(...result.gaps);
      for (const read of result.read) readGrape.add(read);
    }
  }

  const sinatra = sinatraClasses(repo);
  const classic = classicSinatraFiles(repo);
  if (sinatra.length > 0 || classic.length > 0) frameworks.add('sinatra');
  const usedBySinatra = new Set(sinatra.flatMap((name) => sinatraUses(repo, name)));
  for (const name of sinatra) {
    if (readSinatra.has(name) || usedBySinatra.has(name)) continue;
    const mounts = rackup.get(name) ?? (runsItself(repo, name) ? [{ path: '' }] : undefined);
    if (mounts === undefined) gaps.push(unmountedGap('sinatra-app-mount-unknown', name, repo));
    for (const mount of mounts ?? [undefined]) {
      const result = readSinatraClass(repo, name, { ...SINATRA_ROOT, mountPath: mount?.path ?? '', resolved: mount !== undefined });
      routes.push(...result.routes);
      gaps.push(...result.gaps);
      for (const read of result.read) readSinatra.add(read);
    }
  }
  for (const file of classic) {
    const result = readClassicSinatra(repo, file, SINATRA_ROOT);
    routes.push(...result.routes);
    gaps.push(...result.gaps);
  }

  if (repo.filesWith('cable').length > 0 || cableMount !== undefined) {
    const mount = cableMount ?? cableMountPathFromConfig(repo);
    const cable = readActionCable(repo, mount).map((route) =>
      route.method === 'WS' ? { ...route, guards: [...cableGuards, ...route.guards] } : route,
    );
    if (cable.length > 0) frameworks.add('actioncable');
    routes.push(...cable);
  }

  if (frameworks.size === 0) return NONE;
  return {
    found: true,
    frameworks: [...frameworks].sort(),
    entries: fillRubyShapes(
      routes.map(rubyRouteEntry).sort(
        (a, b) =>
          compareStrings(a.path, b.path) ||
          compareStrings(a.method, b.method) ||
          compareStrings(a.source.file, b.source.file) ||
          (a.source.line ?? 0) - (b.source.line ?? 0),
      ),
      repo,
    ),
    gaps: [...gaps].sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    ),
  };
}

/** The Rails reader's view, kept for callers that only want Rails: `{ found, entries, gaps }`. */
export async function extractRailsEndpoints(args: {
  root: string;
  exclude: readonly string[];
}): Promise<{ readonly found: boolean; readonly entries: readonly EndpointEntry[]; readonly gaps: readonly Gap[] }> {
  const result = await extractRubyEndpoints(args);
  return { found: result.found, entries: result.entries, gaps: result.gaps };
}

function unmountedGap(kind: string, name: string, repo: RubyRepo): Gap {
  const declaration = repo.find(name)[0];
  return {
    extractor: 'endpoints',
    kind,
    message: `${name} is not mounted anywhere this reader can see (a Rails route, config.ru, or another application), so its routes are listed at their own paths, without the prefix they are served under.`,
    ...(declaration === undefined ? {} : { source: { file: declaration.file, line: declaration.line } }),
  };
}

/** `run! if app_file == $0` inside the class: the app serves itself at the root. */
function runsItself(repo: RubyRepo, name: string): boolean {
  return repo.find(name).some((declaration) =>
    declaration.body.some(
      (node) =>
        node.kind === 'branch' &&
        node.branches.some((branch) => branch.some((inner) => inner.kind === 'call' && inner.name === 'run!' && inner.receiver === undefined)),
    ),
  );
}

/**
 * Applications `config.ru` serves: `run App`, `map '/x' do run App end`,
 * `Rack::Cascade.new([A, B])` and `Rack::URLMap.new('/x' => A)`; and apps a
 * WEBrick server mounts through the Rack handler.
 */
function rackupMounts(repo: RubyRepo): ReadonlyMap<string, readonly { path: string }[]> {
  const mounts = new Map<string, { path: string }[]>();
  const add = (written: string | undefined, prefix: string): void => {
    if (written === undefined) return;
    const name = repo.resolve(written.replace(/\.new$/, ''), []) ?? written.replace(/\.new$/, '');
    const list = mounts.get(name) ?? [];
    if (!list.some((mount) => mount.path === prefix)) list.push({ path: prefix });
    mounts.set(name, list);
  };
  const app = (node: RubyNode | undefined, prefix: string): void => {
    if (node === undefined) return;
    if (node.kind === 'call' && node.name === 'new' && constantText(node.receiver) === 'Rack::Cascade') {
      const list = node.args[0];
      if (list?.kind === 'array') for (const element of list.elements) app(element, prefix);
      return;
    }
    if (node.kind === 'call' && node.name === 'new' && constantText(node.receiver) === 'Rack::URLMap') {
      for (const pair of node.pairs) {
        const path = stringValue(pair.key);
        if (path !== undefined) app(pair.value, joinPath(prefix, path));
      }
      return;
    }
    add(constantText(node), prefix);
  };
  const walk = (statements: readonly RubyNode[], prefix: string): void => {
    for (const statement of statements) {
      if (statement.kind !== 'call' || statement.receiver !== undefined) continue;
      if (statement.name === 'run') app(statement.args[0], prefix);
      else if (statement.name === 'map' && statement.block !== undefined) {
        const path = stringValue(statement.args[0]);
        if (path !== undefined) walk(statement.block.body, joinPath(prefix, path));
      } else if (statement.name === 'use') {
        // A Sinatra or Grape app used as middleware answers at the same prefix.
        add(constantText(statement.args[0]), prefix);
      } else if (statement.block !== undefined) walk(statement.block.body, prefix);
    }
  };
  for (const file of repo.filesWith('rackup')) walk(repo.parse(file)?.statements ?? [], '');
  // `server.mount '/_api', Rackup::Handler::WEBrick, App`: a Rack app served by WEBrick at a path.
  for (const file of repo.filesWith('webrick')) {
    visitRuby(repo.parse(file)?.statements ?? [], (node) => {
      if (node.kind !== 'call' || node.name !== 'mount' || node.receiver === undefined) return true;
      const handler = constantText(node.args[1]);
      const path = stringValue(node.args[0]);
      if (handler?.endsWith('Handler::WEBrick') === true && path !== undefined) add(constantText(node.args[2]), joinPath('', path));
      return true;
    });
  }
  return mounts;
}
