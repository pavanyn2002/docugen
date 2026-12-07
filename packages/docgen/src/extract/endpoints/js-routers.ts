import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap, SourceRef } from '../../types/core.js';
import type { EndpointEntry, EndpointProtocol, HttpMethod, ShapeRef } from '../../types/entries.js';
import { readModuleBindings, resolveImport, resolveSymbolToFile } from '../../util/modules.js';
import type { ModuleBindings } from '../../util/modules.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { loadPathAliases } from '../../util/tsconfig.js';
import type { PathAlias } from '../../util/tsconfig.js';
import { literalString, parseSourceFile, positionOf, ts } from '../../util/ts-ast.js';
import { joinPath, paramsOf } from './paths.js';
import { JS_TEST_SOURCE_GLOBS } from '../test-sources.js';
import { chainRoot, declarationOf, exportValue, isFunctionLike, requireSpecifier, unwrap } from './js-router-ast.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * A shared engine for JavaScript routers that are built by method calls on an
 * instance: Fastify, Koa's router, Hono.
 *
 * All three reduce to the same four facts. An *instance* exists; *routes* and
 * *middleware* are registered on it; and instances are *mounted* inside one
 * another at a prefix. Each framework module (an "adapter") turns its own calls
 * into those facts and this file composes them into endpoints.
 *
 * The rule that shapes everything here: a call is a route only when its
 * receiver is proven to be a framework instance. `client.get('/x')` on an HTTP
 * client looks identical to `app.get('/x')`, and documenting it would invent an
 * endpoint. A function parameter is a *candidate* instance, and its routes are
 * published only if a proven instance is shown to reach it.
 */

export interface JsModule {
  readonly file: string;
  readonly source: ts.SourceFile;
  readonly bindings: ModuleBindings;
  /** `const { Hono } = require('hono')` — local name to module specifier. */
  readonly destructuredRequires: ReadonlyMap<string, string>;
}

export interface Instance {
  readonly key: number;
  readonly file: string;
  readonly kind: string;
  /** Created by the framework's own constructor, as opposed to a parameter. */
  proven: boolean;
  /** A proven instance the framework itself treats as the application root. */
  rootProven: boolean;
  /** The function this instance is a parameter of, for candidates. */
  readonly fn?: ts.Node;
  base: string;
  baseResolved: boolean;
  /** A candidate known to be a real plugin although nothing readable mounts it. */
  orphanProof: boolean;
}

interface RouteFact {
  readonly instance: Instance;
  readonly method: HttpMethod;
  readonly path: string;
  readonly middleware: readonly string[];
  readonly requestShape?: ShapeRef;
  /** Set for a route that upgrades to a WebSocket (method `WS`). */
  readonly protocol?: EndpointProtocol;
  readonly position: SourceRef & { readonly line: number; readonly column: number };
  readonly order: number;
}

interface UseFact {
  readonly instance: Instance;
  /** Undefined covers every route of the instance. */
  readonly pattern?: string;
  readonly names: readonly string[];
  readonly file: string;
  readonly order: number;
  /** False when the framework applies it regardless of registration order. */
  readonly orderMatters: boolean;
  /** True when a pattern covers everything beneath it (Koa), not only an exact path. */
  readonly prefixMatch: boolean;
}

interface MountFact {
  readonly parent: Instance;
  readonly child: Instance;
  readonly prefix: string;
  readonly resolved: boolean;
  readonly file: string;
  readonly order: number;
  /** False when the parent's middleware never reaches the child (order-agnostic frameworks set it). */
  readonly orderMatters: boolean;
}

export interface ResolvedValue {
  readonly node: ts.Node;
  readonly module: JsModule;
  /** Passed through a wrapper the adapter named, e.g. `fastify-plugin`. */
  readonly wrapped: boolean;
  /** The value is imported from a package rather than this repository. */
  readonly packageSpecifier?: string;
}

export interface CallContext {
  readonly engine: RouterEngine;
  readonly module: JsModule;
  readonly instance: Instance;
  readonly method: string;
  readonly call: ts.CallExpression;
}

export interface Adapter {
  readonly id: string;
  /** Cheap text test: does this repository use the framework at all? */
  readonly repoHint: RegExp;
  /** Method names that mark a parameter as a possible instance. */
  readonly methods: ReadonlySet<string>;
  /** Call methods that hand back the instance they were called on: `router.routes()`. */
  readonly unwrapMethods: ReadonlySet<string>;
  /** Packages whose default export wraps a plugin without changing it. */
  readonly wrapperPackages: ReadonlySet<string>;
  /**
   * Gap kind for an instance nothing mounts or serves. When set, such an
   * instance is not trusted as an application root: its routes are listed as
   * unresolved, because a router that is never attached serves nothing.
   */
  readonly unmountedGapKind?: string;
  /** Does this expression construct an instance? */
  creation(node: ts.Expression, module: JsModule, engine: RouterEngine): CreationInfo | undefined;
  handle(context: CallContext): Promise<void>;
  /** Called once every file has been read, before endpoints are assembled. */
  finish?(engine: RouterEngine): Promise<void>;
}

export interface CreationInfo {
  readonly kind: string;
  readonly rootProven: boolean;
  readonly base?: string;
  readonly baseResolved?: boolean;
}

export interface RouterResult {
  readonly found: boolean;
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
}

const MAX_RESOLVE_DEPTH = 10;
const METHOD_CALL = new RegExp('[.][ \t]*[A-Za-z_$][A-Za-z0-9_$]*[ \t]*[(]');
const MAX_MOUNT_DEPTH = 12;

export class RouterEngine {
  readonly gaps: Gap[] = [];
  readonly instances: Instance[] = [];
  private readonly byNode = new Map<ts.Node, Instance>();
  private readonly routes: RouteFact[] = [];
  private readonly uses: UseFact[] = [];
  private readonly mounts: MountFact[] = [];
  private readonly modules = new Map<string, JsModule | undefined>();
  private unresolvedMounts = false;
  private readonly unresolvedMountOwners: Instance[] = [];
  private readonly conditionalGaps: { gap: Gap; instance: Instance }[] = [];
  private readonly strandedInstances = new Set<Instance>();
  private readonly manifests = new Map<string, { directory: string; text: string } | undefined>();

  constructor(
    readonly adapter: Adapter,
    private readonly root: string,
    readonly files: readonly string[],
    private readonly fileSet: ReadonlySet<string>,
    private readonly aliases: readonly PathAlias[],
  ) {}

  // ── modules ────────────────────────────────────────────────────────────────

  async load(file: string): Promise<JsModule | undefined> {
    if (this.modules.has(file)) return this.modules.get(file);
    let module: JsModule | undefined;
    try {
      const contents = await readRepoText(path.join(this.root, file));
      const source = parseSourceFile(file, contents);
      module = { file, source, bindings: readModuleBindings(source), destructuredRequires: readDestructuredRequires(source) };
    } catch {
      module = undefined;
    }
    this.modules.set(file, module);
    if (module !== undefined) this.findCreations(module);
    return module;
  }

  /** A file outside the scanned sources, such as package.json. Undefined when absent. */
  async readText(relative: string): Promise<string | undefined> {
    try {
      return await readRepoText(path.join(this.root, relative));
    } catch {
      return undefined;
    }
  }

  /** Every module read so far, in file order. */
  loadedModules(): readonly JsModule[] {
    return [...this.modules.values()]
      .filter((module): module is JsModule => module !== undefined)
      .sort((a, b) => compareStrings(a.file, b.file));
  }

  /** The nearest package.json at or above a file: the workspace the file belongs to. */
  async nearestManifest(file: string): Promise<{ directory: string; text: string } | undefined> {
    const start = path.posix.dirname(file);
    if (this.manifests.has(start)) return this.manifests.get(start);
    let found: { directory: string; text: string } | undefined;
    for (let directory = start; ; directory = path.posix.dirname(directory)) {
      const text = await this.readText(directory === '.' ? 'package.json' : `${directory}/package.json`);
      if (text !== undefined) {
        found = { directory, text };
        break;
      }
      if (directory === '.') break;
    }
    this.manifests.set(start, found);
    return found;
  }

  /** Is this instance attached inside another one? */
  isMounted(instance: Instance): boolean {
    return this.mounts.some((mount) => mount.child === instance);
  }

  /**
   * An instance returned by a call on another instance, such as Hono's
   * `app.basePath('/v1')`. The call, and a variable it initialises, name it.
   */
  derive(call: ts.CallExpression, module: JsModule, info: CreationInfo): Instance {
    const existing = this.byNode.get(call);
    if (existing !== undefined) return existing;
    const instance = this.newInstance(module.file, info, true);
    this.byNode.set(call, instance);
    let holder: ts.Node = call;
    while (
      ts.isParenthesizedExpression(holder.parent) ||
      ts.isAsExpression(holder.parent) ||
      ts.isNonNullExpression(holder.parent)
    ) {
      holder = holder.parent;
    }
    if (ts.isVariableDeclaration(holder.parent) && holder.parent.initializer === holder) {
      this.byNode.set(holder.parent, instance);
    }
    return instance;
  }

  /** The instance an expression names, by scope first and through imports second. */
  async instanceOf(expression: ts.Expression, module: JsModule): Promise<Instance | undefined> {
    return this.instanceOfReceiver(expression, module, false) ?? (await this.resolveInstance(expression, module));
  }

  resolveFile(fromFile: string, specifier: string): string | undefined {
    return resolveImport(fromFile, specifier, this.fileSet, this.aliases);
  }

  /** The package or module a local name was imported from. */
  importOf(module: JsModule, name: string): { specifier: string; importedName: string } | undefined {
    const binding = module.bindings.imports.get(name);
    if (binding !== undefined) return binding;
    const specifier = module.destructuredRequires.get(name);
    return specifier === undefined ? undefined : { specifier, importedName: name };
  }

  // ── facts ──────────────────────────────────────────────────────────────────

  position(module: JsModule, node: ts.Node): SourceRef & { readonly line: number; readonly column: number } {
    return positionOf(module.source, node, module.file);
  }

  /**
   * Record something that could not be read.
   *
   * A finding about a call on a function parameter is kept only if that
   * parameter turns out to be a real instance: `cache.get(key, fallback)` on
   * an arbitrary parameter is not an unreadable route.
   */
  gap(kind: string, message: string, module: JsModule, node: ts.Node, instance?: Instance): void {
    const gap: Gap = { extractor: 'endpoints', kind, message, source: this.position(module, node) };
    if (instance === undefined || instance.proven) this.gaps.push(gap);
    else this.conditionalGaps.push({ gap, instance });
  }

  /** A mount that could not be followed: unproven roots can no longer be trusted as roots. */
  markUnresolvedMount(instance: Instance): void {
    this.unresolvedMountOwners.push(instance);
  }

  addRoute(context: CallContext, fact: {
    methods: readonly HttpMethod[];
    path: string;
    middleware: readonly string[];
    requestShape?: ShapeRef;
    protocol?: EndpointProtocol;
  }): void {
    const callee = context.call.expression;
    const anchor = ts.isPropertyAccessExpression(callee) ? callee.name : context.call;
    for (const method of fact.methods) {
      this.routes.push({
        instance: context.instance,
        method,
        path: fact.path,
        middleware: fact.middleware,
        ...(fact.requestShape === undefined ? {} : { requestShape: fact.requestShape }),
        ...(fact.protocol === undefined ? {} : { protocol: fact.protocol }),
        position: this.position(context.module, anchor),
        order: context.call.getEnd(),
      });
    }
  }

  addUse(context: CallContext, fact: {
    pattern?: string;
    names: readonly string[];
    orderMatters: boolean;
    prefixMatch: boolean;
  }): void {
    if (fact.names.length === 0) return;
    this.uses.push({
      instance: context.instance,
      ...(fact.pattern === undefined ? {} : { pattern: fact.pattern }),
      names: fact.names,
      file: context.module.file,
      order: context.call.getEnd(),
      orderMatters: fact.orderMatters,
      prefixMatch: fact.prefixMatch,
    });
  }

  addMount(context: CallContext, child: Instance, fact: { prefix: string; resolved: boolean; orderMatters: boolean }): void {
    if (child === context.instance) return;
    this.mounts.push({
      parent: context.instance,
      child,
      prefix: fact.prefix,
      resolved: fact.resolved,
      file: context.module.file,
      order: context.call.getEnd(),
      orderMatters: fact.orderMatters,
    });
  }

  instanceAt(node: ts.Node): Instance | undefined {
    return this.byNode.get(node);
  }

  /** The candidate instance a function parameter stands for, created on first use. */
  candidateFor(parameter: ts.ParameterDeclaration, module: JsModule): Instance {
    const existing = this.byNode.get(parameter);
    if (existing !== undefined) return existing;
    const instance = this.newInstance(module.file, { kind: 'candidate', rootProven: false }, false, parameter.parent);
    this.byNode.set(parameter, instance);
    return instance;
  }

  private newInstance(file: string, info: CreationInfo, proven: boolean, fn?: ts.Node): Instance {
    const instance: Instance = {
      key: this.instances.length,
      file,
      kind: info.kind,
      proven,
      rootProven: info.rootProven,
      ...(fn === undefined ? {} : { fn }),
      base: info.base ?? '',
      baseResolved: info.baseResolved ?? true,
      orphanProof: false,
    };
    this.instances.push(instance);
    return instance;
  }

  // ── reading a file ─────────────────────────────────────────────────────────

  /** Bind every constructor call, and every variable holding one, to an instance. */
  private findCreations(module: JsModule): void {
    const declarations: ts.VariableDeclaration[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && !this.byNode.has(node)) {
        const info = this.adapter.creation(node, module, this);
        if (info !== undefined) this.byNode.set(node, this.newInstance(module.file, info, true));
      }
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined) declarations.push(node);
      node.forEachChild(visit);
    };
    visit(module.source);

    // `const app = new Hono().basePath('/api')` and `const api = app` both name
    // an existing instance. Repeated so an alias of an alias settles.
    for (let pass = 0; pass < 3; pass += 1) {
      let changed = false;
      for (const declaration of declarations) {
        if (this.byNode.has(declaration) || declaration.initializer === undefined) continue;
        const instance = this.instanceOfReceiver(declaration.initializer, module, false);
        if (instance === undefined) continue;
        this.byNode.set(declaration, instance);
        changed = true;
      }
      if (!changed) break;
    }
  }

  /** The instance at the root of a call chain, or undefined when it is not proven to be one. */
  private instanceOfReceiver(expression: ts.Expression, module: JsModule, allowCandidate: boolean): Instance | undefined {
    // A link of the chain can itself be an instance: `app.basePath('/v1').get(...)`.
    let link = unwrap(expression);
    for (;;) {
      const bound = this.byNode.get(link);
      if (bound !== undefined) return bound;
      if (!ts.isCallExpression(link) || !ts.isPropertyAccessExpression(link.expression)) break;
      link = unwrap(link.expression.expression);
    }
    const root = chainRoot(expression);
    if (!ts.isIdentifier(root)) return undefined;
    const declaration = declarationOf(root);
    if (declaration === undefined) return undefined;
    const bound = this.byNode.get(declaration);
    if (bound !== undefined) return bound;
    if (allowCandidate && ts.isParameter(declaration)) return this.candidateFor(declaration, module);
    return undefined;
  }

  async readCalls(module: JsModule): Promise<void> {
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) calls.push(node);
      node.forEachChild(visit);
    };
    visit(module.source);

    for (const call of calls) {
      const callee = call.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const candidateAllowed = this.adapter.methods.has(method);
        const instance = this.instanceOfReceiver(callee.expression, module, candidateAllowed);
        if (instance !== undefined) {
          await this.adapter.handle({ engine: this, module, instance, method, call });
          continue;
        }
      }
      await this.readCallThrough(call, module);
    }
  }

  /**
   * `registerRoutes(app)`: an instance handed to a function is the same
   * instance inside it, so the parameter's routes belong to the caller.
   */
  private async readCallThrough(call: ts.CallExpression, module: JsModule): Promise<void> {
    for (const [index, argument] of call.arguments.entries()) {
      if (!ts.isIdentifier(argument)) continue;
      const declaration = declarationOf(argument);
      const instance = declaration === undefined ? undefined : this.byNode.get(declaration);
      if (instance === undefined) continue;

      const target = await this.resolveValue(call.expression, module);
      if (target === undefined || !isFunctionLike(target.node)) continue;
      const parameter = target.node.parameters[index];
      if (parameter === undefined || !ts.isIdentifier(parameter.name)) continue;
      const child = this.candidateFor(parameter, target.module);
      if (child === instance) continue;
      this.mounts.push({
        parent: instance,
        child,
        prefix: '',
        resolved: true,
        file: module.file,
        order: call.getEnd(),
        orderMatters: true,
      });
    }
  }

  // ── following values across files ──────────────────────────────────────────

  /**
   * Chase an expression through variables, imports, re-exports and wrappers to
   * the node that defines it: a function, an instance, or something unreadable.
   */
  async resolveValue(start: ts.Node, startModule: JsModule): Promise<ResolvedValue | undefined> {
    let node: ts.Node = start;
    let module = startModule;
    let wrapped = false;

    for (let depth = 0; depth < MAX_RESOLVE_DEPTH; depth += 1) {
      if (ts.isExpression(node)) node = unwrap(node);
      if (this.byNode.has(node) || isFunctionLike(node) || ts.isParameter(node)) return { node, module, wrapped };

      if (ts.isVariableDeclaration(node)) {
        if (node.initializer === undefined) return { node, module, wrapped };
        node = node.initializer;
        continue;
      }

      if (ts.isCallExpression(node)) {
        const loaded = requireSpecifier(node);
        if (loaded !== undefined) {
          const next = await this.exportOf(module, loaded, 'default');
          if (next === undefined) return { node, module, wrapped, packageSpecifier: loaded };
          ({ node, module } = next);
          continue;
        }
        const callee = node.expression;
        if (ts.isPropertyAccessExpression(callee) && this.adapter.unwrapMethods.has(callee.name.text)) {
          node = callee.expression;
          continue;
        }
        if (ts.isIdentifier(callee) && node.arguments[0] !== undefined) {
          const imported = this.importOf(module, callee.text);
          if (imported !== undefined && this.adapter.wrapperPackages.has(imported.specifier)) {
            wrapped = true;
            node = node.arguments[0];
            continue;
          }
        }
        return { node, module, wrapped };
      }

      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const imported = this.importOf(module, node.expression.text);
        if (imported !== undefined && declarationOf(node.expression) === undefined) {
          const next = await this.exportOf(module, imported.specifier, node.name.text);
          if (next === undefined) return { node, module, wrapped, packageSpecifier: imported.specifier };
          ({ node, module } = next);
          continue;
        }
        return { node, module, wrapped };
      }

      if (ts.isIdentifier(node)) {
        const declaration = declarationOf(node);
        if (declaration !== undefined) {
          node = declaration;
          continue;
        }
        const imported = this.importOf(module, node.text);
        if (imported === undefined) return undefined;
        // `const { routes } = require('./routes')` is not in the module's import table.
        if (!module.bindings.imports.has(node.text)) {
          const next = await this.exportOf(module, imported.specifier, imported.importedName);
          if (next === undefined) return { node, module, wrapped, packageSpecifier: imported.specifier };
          ({ node, module } = next);
          continue;
        }
        const located = await resolveSymbolToFile({
          fromFile: module.file,
          symbol: node.text,
          loadBindings: async (file) => (await this.load(file))?.bindings,
          files: this.fileSet,
          aliases: this.aliases,
        });
        const target = located === undefined || located.file === module.file ? undefined : await this.load(located.file);
        if (located === undefined || target === undefined) {
          return { node, module, wrapped, packageSpecifier: imported.specifier };
        }
        const value = exportValue(target, located.exportedName);
        if (value === undefined) return undefined;
        node = value;
        module = target;
        continue;
      }

      return { node, module, wrapped };
    }
    return undefined;
  }

  private async exportOf(
    from: JsModule,
    specifier: string,
    name: string,
  ): Promise<{ node: ts.Node; module: JsModule } | undefined> {
    const file = this.resolveFile(from.file, specifier);
    const target = file === undefined ? undefined : await this.load(file);
    if (target === undefined) return undefined;
    const value = exportValue(target, name);
    return value === undefined ? undefined : { node: value, module: target };
  }

  /** The instance an expression evaluates to, when that is provable. */
  async resolveInstance(expression: ts.Node, module: JsModule): Promise<Instance | undefined> {
    const value = await this.resolveValue(expression, module);
    if (value === undefined) return undefined;
    const bound = this.byNode.get(value.node);
    if (bound !== undefined) return bound;
    return ts.isParameter(value.node) ? this.candidateFor(value.node, value.module) : undefined;
  }

  // ── assembling endpoints ───────────────────────────────────────────────────

  build(): RouterResult {
    const entries: EndpointEntry[] = [];
    const reportedOrphans = new Set<Instance>();
    const reportedUnmounted = new Set<Instance>();
    const placed = (instance: Instance): boolean => this.placementsOf(instance, 0, new Set()).length > 0;
    this.unresolvedMounts = this.unresolvedMountOwners.some(placed);
    for (const pending of this.conditionalGaps) if (placed(pending.instance)) this.gaps.push(pending.gap);
    this.strandedInstances.clear();

    for (const route of this.routes) {
      const placements = this.placementsOf(route.instance, 0, new Set());
      for (const placement of placements) {
        const local = joinPath(route.instance.base, route.path);
        const fullPath = joinPath(placement.prefix, local);
        const resolved = placement.resolved && route.instance.baseResolved;
        const middleware = [
          ...this.inherited(placement.ancestors, local),
          ...this.usesFor(route.instance, local, route.position.file, route.order, true),
          ...route.middleware,
        ];
        entries.push({
          id: `endpoint:${route.method}:${fullPath}`,
          source: route.position,
          extractionMethod: 'ast',
          certainty: 'high',
          method: route.method,
          path: fullPath,
          ...(resolved ? {} : { finalPathResolved: false }),
          params: paramsOf(fullPath).map((name) => name.replace(/\{.*$/, '')),
          handler: { file: route.position.file, line: route.position.line },
          middleware: [...new Set(middleware)],
          ...(route.requestShape === undefined ? {} : { requestShape: route.requestShape }),
          ...(route.protocol === undefined ? {} : { protocol: route.protocol }),
        });
        if (placement.orphan !== undefined) reportedOrphans.add(placement.orphan);
        if (placement.unmounted !== undefined) reportedUnmounted.add(placement.unmounted);
      }
    }

    for (const orphan of [...reportedOrphans].sort((a, b) => a.key - b.key)) {
      this.gaps.push({
        extractor: 'endpoints',
        kind: `${this.adapter.id}-plugin-unresolved`,
        message:
          `A ${this.adapter.id} plugin in ${orphan.file} declares routes, but nothing docgen could follow ` +
          'registers it, so its routes are listed without the prefix they are mounted at.',
        source: { file: orphan.file },
      });
    }

    for (const unmounted of [...reportedUnmounted].sort((a, b) => a.key - b.key)) {
      this.gaps.push({
        extractor: 'endpoints',
        kind: this.adapter.unmountedGapKind ?? `${this.adapter.id}-not-mounted`,
        message:
          `A ${this.adapter.id} ${unmounted.kind} in ${unmounted.file} declares routes, but nothing docgen could ` +
          'follow mounts or serves it, so its routes are listed without the prefix they would be served at.',
        source: { file: unmounted.file },
      });
    }

    for (const stranded of [...this.strandedInstances].sort((a, b) => a.key - b.key)) {
      this.gaps.push({
        extractor: 'endpoints',
        kind: `${this.adapter.id}-mount-unresolved`,
        message:
          `A ${this.adapter.id} router in ${stranded.file} is mounted only through code docgen could not ` +
          'follow, so its routes are listed without the prefix they are mounted at.',
        source: { file: stranded.file },
      });
    }

    const sorted = entries.sort(
      (a, b) =>
        compareStrings(a.path, b.path) ||
        compareStrings(a.method, b.method) ||
        compareStrings(a.source.file, b.source.file) ||
        (a.source.line ?? 0) - (b.source.line ?? 0),
    );
    const gaps = [...this.gaps].sort(
      (a, b) =>
        compareStrings(a.kind, b.kind) ||
        compareStrings(a.source?.file ?? '', b.source?.file ?? '') ||
        (a.source?.line ?? 0) - (b.source?.line ?? 0) ||
        compareStrings(a.message, b.message),
    );
    return { found: sorted.length > 0 || gaps.length > 0, entries: dedupe(sorted), gaps };
  }

  /** Every place an instance is served from, each with the chain of instances above it. */
  private placementsOf(instance: Instance, depth: number, seen: ReadonlySet<Instance>): readonly Placement[] {
    if (depth > MAX_MOUNT_DEPTH || seen.has(instance)) return [];
    const incoming = this.mounts.filter((mount) => mount.child === instance);

    if (incoming.length === 0) {
      if (instance.proven) {
        if (this.adapter.unmountedGapKind !== undefined && !instance.rootProven) {
          return [{ prefix: '', resolved: false, ancestors: [], unmounted: instance }];
        }
        const resolved = instance.rootProven || !this.unresolvedMounts;
        return [{ prefix: '', resolved, ancestors: [] }];
      }
      return instance.orphanProof ? [{ prefix: '', resolved: false, ancestors: [], orphan: instance }] : [];
    }

    const placements: Placement[] = [];
    const nextSeen = new Set([...seen, instance]);
    for (const mount of incoming) {
      for (const above of this.placementsOf(mount.parent, depth + 1, nextSeen)) {
        const offset = joinPath(mount.parent.base, mount.prefix);
        placements.push({
          prefix: joinPath(above.prefix, offset),
          resolved: above.resolved && mount.resolved && mount.parent.baseResolved,
          ancestors: [...above.ancestors, { instance: mount.parent, offset, mount }],
          ...(above.orphan === undefined ? {} : { orphan: above.orphan }),
          ...(above.unmounted === undefined ? {} : { unmounted: above.unmounted }),
        });
      }
    }
    // A real instance mounted only by something unproven still serves its
    // routes; what is unknown is where. Dropping them would hide real endpoints.
    if (placements.length === 0 && instance.proven) {
      this.strandedInstances.add(instance);
      return [{ prefix: '', resolved: false, ancestors: [] }];
    }
    return placements;
  }

  /** Middleware contributed by the instances an instance is mounted inside, outermost first. */
  private inherited(ancestors: readonly Ancestor[], local: string): readonly string[] {
    const names: string[] = [];
    for (const [index, ancestor] of ancestors.entries()) {
      // The route's path as this ancestor sees it: every offset beneath it, then the route.
      let seenPath = local;
      for (let below = ancestors.length - 1; below >= index; below -= 1) {
        seenPath = joinPath((ancestors[below] as Ancestor).offset, seenPath);
      }
      names.push(
        ...this.usesFor(ancestor.instance, seenPath, ancestor.mount.file, ancestor.mount.order, ancestor.mount.orderMatters),
      );
    }
    return names;
  }

  private usesFor(instance: Instance, routePath: string, file: string, order: number, honourOrder: boolean): readonly string[] {
    return this.uses
      .filter((use) => use.instance === instance)
      .filter((use) => !honourOrder || !use.orderMatters || use.file !== file || use.order < order)
      .filter((use) => use.pattern === undefined || covers(joinPath(instance.base, use.pattern), routePath, use.prefixMatch))
      .sort((a, b) => compareStrings(a.file, b.file) || a.order - b.order)
      .flatMap((use) => use.names);
  }
}

interface Ancestor {
  readonly instance: Instance;
  /** Where the child sits inside this instance, including the instance's own base. */
  readonly offset: string;
  readonly mount: MountFact;
}

interface Placement {
  readonly prefix: string;
  readonly resolved: boolean;
  readonly ancestors: readonly Ancestor[];
  readonly orphan?: Instance;
  /** The proven but never-attached instance at the top of this chain. */
  readonly unmounted?: Instance;
}

/** Does a middleware pattern cover a route path? `*` at the end covers everything beneath. */
function covers(pattern: string, routePath: string, prefixMatch: boolean): boolean {
  if (pattern === '/*') return true;
  if (pattern === '/') return prefixMatch || routePath === '/';
  const wildcard = /^(.*?)\/\*$/.exec(pattern);
  const open = wildcard !== null || prefixMatch;
  const want = segmentsOf(wildcard?.[1] ?? pattern);
  const have = segmentsOf(routePath);
  if (have.length < want.length || (!open && have.length !== want.length)) return false;
  // `/api/:tenant/*` covers `/api/acme/x`: a parameter stands for any one segment.
  return want.every((segment, index) => segment.startsWith(':') || segment === have[index]);
}

function segmentsOf(routePath: string): readonly string[] {
  return routePath.split('/').filter((segment) => segment.length > 0);
}

/** One row per method, path and declaration site; a route reached twice the same way is one route. */
function dedupe(entries: readonly EndpointEntry[]): readonly EndpointEntry[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.id}\u0000${entry.source.file}\u0000${entry.source.line ?? 0}\u0000${entry.source.column ?? 0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function readDestructuredRequires(source: ts.SourceFile): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer !== undefined) {
      const specifier = requireSpecifier(unwrap(node.initializer));
      if (specifier !== undefined) {
        for (const element of node.name.elements) {
          if (ts.isIdentifier(element.name)) names.set(element.name.text, specifier);
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return names;
}

/** Run one adapter over a repository. */
export async function extractWithAdapter(
  adapter: Adapter,
  args: { root: string; exclude: readonly string[] },
): Promise<RouterResult> {
  const files = (
    await fg(['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}'], {
      cwd: args.root,
      ignore: [...args.exclude, ...JS_TEST_SOURCE_GLOBS],
      onlyFiles: true,
    })
  )
    .map(toPosix)
    .sort(compareStrings);
  if (files.length === 0) return { found: false, entries: [], gaps: [] };

  // Nothing is parsed unless some file mentions the framework at all.
  const contents = new Map<string, string>();
  let mentioned = false;
  for (const file of files) {
    try {
      const text = await readRepoText(path.join(args.root, file));
      contents.set(file, text);
      if (adapter.repoHint.test(text)) mentioned = true;
    } catch {
      continue;
    }
  }
  if (!mentioned) return { found: false, entries: [], gaps: [] };

  const engine = new RouterEngine(adapter, args.root, files, new Set(files), await loadPathAliases(args.root));
  const modules: JsModule[] = [];
  for (const file of files) {
    const text = contents.get(file);
    // A file is worth parsing when it calls a method or names the framework.
    if (text === undefined || !(METHOD_CALL.test(text) || adapter.repoHint.test(text))) continue;
    const module = await engine.load(file);
    if (module !== undefined) modules.push(module);
  }
  for (const module of modules) await engine.readCalls(module);
  await adapter.finish?.(engine);
  return engine.build();
}

/** A middleware argument as it should be shown: `auth`, `fastify.authenticate`, `validate()`. */
export function middlewareName(expression: ts.Expression, source: ts.SourceFile): string | undefined {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.getText(source).replace(/\s+/g, '');
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return `${callee.text}()`;
    if (ts.isPropertyAccessExpression(callee)) return `${callee.getText(source).replace(/\s+/g, '')}()`;
  }
  return undefined;
}

export const VERBS: Readonly<Record<string, HttpMethod>> = Object.freeze({
  get: 'GET',
  post: 'POST',
  put: 'PUT',
  patch: 'PATCH',
  delete: 'DELETE',
  head: 'HEAD',
  options: 'OPTIONS',
  all: 'ALL',
});

/** `'GET'` or `['GET', 'POST']` as written in source, or undefined when not literal. */
export function literalMethods(node: ts.Expression | undefined): readonly HttpMethod[] | undefined {
  if (node === undefined) return undefined;
  const items = ts.isArrayLiteralExpression(node) ? [...node.elements] : [node];
  const methods: HttpMethod[] = [];
  for (const item of items) {
    const method = VERBS[(literalString(item) ?? '').toLowerCase()];
    if (method === undefined) return undefined;
    methods.push(method);
  }
  return methods.length === 0 ? undefined : methods;
}
