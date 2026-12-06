import type { SourceRef } from '../../types/core.js';
import { dottedName, option, visitRuby, withOptionsBody } from '../ruby-ast.js';
import type { RubyCall, RubyNode } from '../ruby-ast.js';
import type { RubyDeclaration, RubyRepo } from '../ruby-repo.js';
import { constantText, listValue, stringValue } from '../ruby-values.js';
import { blockLabel } from './ruby-routes.js';

/**
 * Rails controllers on syntax trees: actions, the callback chain that guards
 * them, and the strong-parameters method each action reads its input through.
 *
 * Rails declares authentication in controller callbacks — `before_action
 * :authenticate_user!`, Pundit's `after_action :verify_authorized`,
 * CanCanCan's `load_and_authorize_resource` — inherited along the class chain
 * and mixed in by concerns. This follows that chain across files the way Ruby
 * resolves constants, and evaluates `only:` / `except:` per action.
 */

export interface Filter {
  readonly kind: 'add' | 'prepend' | 'skip';
  /** The callback's identity: its method name, or a unique key for a block or lambda. */
  readonly name: string;
  /** What to show when it differs from the name (a block is shown by what it calls). */
  readonly label?: string;
  readonly only?: readonly string[];
  readonly except?: readonly string[];
  /** `if:` / `unless:`, or an `only:` that is not a literal list. */
  readonly conditional: boolean;
}

export interface StrongParams {
  /** The method that builds the permitted hash (`user_params`), or the inline expression. */
  readonly name: string;
  readonly source: SourceRef;
}

interface MethodFacts {
  readonly line: number;
  readonly file: string;
  readonly visibility: 'public' | 'private' | 'protected';
  /** Receiverless methods called in the body, in source order. */
  readonly calls: readonly string[];
  /** Labels the body adds: Pundit `authorize`, CanCanCan `authorize!`. */
  readonly guards: readonly string[];
  /** Line of a `params.require(...).permit(...)` / `params.expect(...)` in the body. */
  readonly permitLine?: number;
  readonly permitText?: string;
}

export interface Controller {
  readonly file: string;
  readonly name: string;
  /** Filters in the order Rails runs them: superclass first, then this class. */
  readonly filters: readonly Filter[];
  readonly methods: ReadonlyMap<string, MethodFacts>;
}

export interface ActionFacts {
  readonly handler?: SourceRef;
  readonly middleware: readonly string[];
  readonly requestShape?: StrongParams;
}

const ADD_FILTERS: ReadonlySet<string> = new Set(['before_action', 'append_before_action', 'before_filter', 'append_before_filter']);
const PREPEND_FILTERS: ReadonlySet<string> = new Set(['prepend_before_action', 'prepend_before_filter']);
const SKIP_FILTERS: ReadonlySet<string> = new Set(['skip_before_action', 'skip_before_filter']);
/** After-callbacks that enforce authorization, so they are reported as guards. */
const AUTHORIZATION_CHECKS: ReadonlySet<string> = new Set(['verify_authorized', 'verify_policy_scoped']);
/** Class macros that install an authorization callback under their own name. */
const AUTHORIZATION_MACROS: ReadonlySet<string> = new Set([
  'load_and_authorize_resource',
  'authorize_resource',
  'check_authorization',
  'http_basic_authenticate_with',
]);
const SKIP_MACROS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  skip_authorization_check: ['check_authorization'],
  skip_authorize_resource: ['authorize_resource', 'load_and_authorize_resource'],
  skip_load_and_authorize_resource: ['load_and_authorize_resource', 'authorize_resource'],
});
/** Calls inside an action that authorize it. */
const INLINE_GUARDS: ReadonlySet<string> = new Set(['authorize', 'authorize!']);

export class ControllerIndex {
  private readonly declared = new Map<string, readonly RubyDeclaration[] | undefined>();
  private readonly resolved = new Map<string, Controller | undefined>();

  /**
   * @param repo the repository's Ruby files
   * @param roots directories whose declarations win when a name is declared in
   *   several places (the application's own directory first, then an engine's)
   */
  constructor(
    private readonly repo: RubyRepo,
    private readonly roots: readonly string[],
  ) {}

  /** Facts for the action a route names: handler, guards, strong parameters. */
  action(controllerPath: string, action: string): ActionFacts {
    const controller = this.load(controllerName(controllerPath));
    if (controller === undefined) return { middleware: [] };
    const method = controller.methods.get(action);
    const filters = filtersFor(controller.filters, action);
    const inline = method === undefined ? [] : method.guards;
    const shape = method === undefined ? undefined : strongParams(controller, action);
    return {
      ...(method === undefined || method.visibility !== 'public' ? {} : { handler: { file: method.file, line: method.line } }),
      middleware: [...new Set([...filters, ...inline])],
      ...(shape === undefined ? {} : { requestShape: shape }),
    };
  }

  /** A controller class by its full name, with inherited filters and methods. */
  load(className: string, visiting: ReadonlySet<string> = new Set()): Controller | undefined {
    if (this.resolved.has(className)) return this.resolved.get(className);
    if (visiting.has(className)) return undefined;
    const declarations = this.find(className, false);
    if (declarations === undefined) {
      this.resolved.set(className, undefined);
      return undefined;
    }
    const next = new Set([...visiting, className]);
    const first = declarations[0] as RubyDeclaration;
    let filters: Filter[] = [];
    const methods = new Map<string, MethodFacts>();

    const superclass = declarations.find((declaration) => declaration.superclass !== undefined);
    if (superclass?.superclass !== undefined) {
      const parent = this.resolveConstant(superclass.superclass, first.name.split('::').slice(0, -1), next, false);
      if (parent !== undefined) {
        const inherited = this.load(parent, next);
        if (inherited !== undefined) {
          filters = [...inherited.filters];
          for (const [name, method] of inherited.methods) methods.set(name, method);
        }
      }
    }
    for (const declaration of declarations) {
      this.applyBody(declaration, declaration.body, filters, methods, next);
    }
    const controller: Controller = { file: first.file, name: className, filters, methods };
    this.resolved.set(className, controller);
    return controller;
  }

  /** Class-level statements of a class or of a concern's `included do` block, applied in order. */
  private applyBody(
    declaration: RubyDeclaration,
    statements: readonly RubyNode[],
    filters: Filter[],
    methods: Map<string, MethodFacts>,
    visiting: ReadonlySet<string>,
  ): void {
    let visibility: MethodFacts['visibility'] = 'public';
    for (const statement of statements) {
      if (statement.kind === 'ident' && (statement.name === 'private' || statement.name === 'protected' || statement.name === 'public')) {
        visibility = statement.name;
        continue;
      }
      if (statement.kind === 'def') {
        if (!statement.singleton) methods.set(statement.name, methodFacts(statement, declaration.file, visibility));
        continue;
      }
      // A macro written without arguments (`load_and_authorize_resource`) parses as a bare identifier.
      if (statement.kind === 'ident') {
        applyFilterCall({ kind: 'call', line: statement.line, name: statement.name, args: [], pairs: [], splat: false, text: statement.name }, filters, declaration.file);
        continue;
      }
      if (statement.kind !== 'call' || statement.receiver !== undefined) continue;
      const call = statement;
      // `private def x` / `private :x, :y`.
      if (call.name === 'private' || call.name === 'protected' || call.name === 'public') {
        for (const arg of call.args) {
          if (arg.kind === 'def') methods.set(arg.name, methodFacts(arg, declaration.file, call.name));
          const named = stringValue(arg);
          const existing = named === undefined ? undefined : methods.get(named);
          if (named !== undefined && existing !== undefined) methods.set(named, { ...existing, visibility: call.name });
        }
        continue;
      }
      if (call.name === 'include') {
        for (const arg of call.args) {
          const name = constantText(arg);
          if (name === undefined) continue;
          const module = this.resolveConstant(name, declaration.name.split('::'), visiting, true);
          if (module === undefined || visiting.has(module)) continue;
          this.applyConcern(module, filters, methods, new Set([...visiting, module]));
        }
        continue;
      }
      // `with_options unless: :signed_in? do before_action :x end`.
      if (call.name === 'with_options' && call.block !== undefined) {
        this.applyBody(declaration, withOptionsBody(call), filters, methods, visiting);
        continue;
      }
      if (call.name === 'included' && call.block !== undefined && declaration.isModule) {
        this.applyBody(declaration, call.block.body, filters, methods, visiting);
        continue;
      }
      applyFilterCall(call, filters, declaration.file);
    }
  }

  private applyConcern(module: string, filters: Filter[], methods: Map<string, MethodFacts>, visiting: ReadonlySet<string>): void {
    for (const declaration of this.find(module, true) ?? []) {
      // Module-level `include` and defs, then the `included` block's callbacks, in order.
      this.applyBody(declaration, declaration.body, filters, methods, visiting);
    }
  }

  /**
   * Ruby constant lookup: each enclosing namespace from the innermost out,
   * then the top level. A name found nowhere in the repository (a gem's base
   * class) resolves to nothing, and its callbacks are simply not known.
   */
  private resolveConstant(name: string, nesting: readonly string[], visiting: ReadonlySet<string>, module: boolean): string | undefined {
    const candidates: string[] = [];
    if (!name.startsWith('::')) {
      for (let depth = nesting.length; depth > 0; depth -= 1) {
        candidates.push(`${nesting.slice(0, depth).join('::')}::${name}`);
      }
    }
    candidates.push(name.replace(/^::/, ''));
    for (const candidate of [...new Set(candidates)]) {
      if (visiting.has(candidate)) continue;
      if (this.find(candidate, module) !== undefined) return candidate;
    }
    return undefined;
  }

  /** Declarations of a class (or module) by full name; the preferred roots' own win over others. */
  private find(fullName: string, module: boolean): readonly RubyDeclaration[] | undefined {
    const key = `${module ? 'module' : 'class'}:${fullName}`;
    if (this.declared.has(key)) return this.declared.get(key);
    const all = this.repo.findIgnoringCase(fullName).filter((declaration) => declaration.isModule === module);
    const preferred = this.roots
      .map((root) => all.filter((declaration) => root === '.' || declaration.file.startsWith(`${root}/`)))
      .find((list) => list.length > 0);
    const found = preferred ?? (all.length > 0 ? all : undefined);
    this.declared.set(key, found);
    return found;
  }
}

/** `admin/reports` → `Admin::ReportsController`. */
export function controllerName(controllerPath: string): string {
  return `${controllerPath
    .split('/')
    .map((part) => part.split('_').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(''))
    .join('::')}Controller`;
}

function methodFacts(def: Extract<RubyNode, { kind: 'def' }>, file: string, visibility: MethodFacts['visibility']): MethodFacts {
  const calls: string[] = [];
  const guards: string[] = [];
  let permitLine: number | undefined;
  let permitText: string | undefined;
  visitRuby(def.body, (node) => {
    if (node.kind === 'ident') calls.push(node.name);
    if (node.kind !== 'call') return true;
    if (node.receiver === undefined) {
      calls.push(node.name);
      if (INLINE_GUARDS.has(node.name)) guards.push(node.name);
    }
    if (permitLine === undefined && isPermit(node)) {
      permitLine = node.line;
      permitText = permitName(node);
    }
    return true;
  });
  return {
    line: def.line,
    file,
    visibility,
    calls,
    guards: [...new Set(guards)],
    ...(permitLine === undefined ? {} : { permitLine, permitText: permitText ?? 'params.permit' }),
  };
}

/** `params.require(:x).permit(...)`, `params.permit(...)`, `params.expect(...)`. */
function isPermit(call: RubyCall): boolean {
  if (call.name !== 'permit' && call.name !== 'expect') return false;
  let receiver = call.receiver;
  while (receiver?.kind === 'call' && receiver.receiver !== undefined && ['require', 'fetch', 'permit'].includes(receiver.name)) {
    receiver = receiver.receiver;
  }
  return dottedName(receiver) === 'params';
}

function permitName(call: RubyCall): string {
  const receiver = call.receiver;
  if (receiver?.kind === 'call' && receiver.name === 'require') {
    const key = stringValue(receiver.args[0]);
    if (key !== undefined) return `params.require(:${key})`;
  }
  if (call.name === 'expect') {
    const key = call.pairs[0]?.symbolKey ?? stringValue(call.args[0]);
    if (key !== undefined) return `params.expect(:${key})`;
  }
  return 'params.permit';
}

/**
 * The strong-parameters method an action reads its input through: the first
 * method it calls (directly or through another method of the controller) that
 * calls `permit`, or the inline `params.require(...).permit(...)` itself.
 */
function strongParams(controller: Controller, action: string): StrongParams | undefined {
  const method = controller.methods.get(action);
  if (method === undefined) return undefined;
  if (method.permitLine !== undefined) {
    return { name: method.permitText ?? 'params.permit', source: { file: method.file, line: method.permitLine } };
  }
  const seen = new Set<string>([action]);
  const search = (calls: readonly string[], depth: number): StrongParams | undefined => {
    for (const name of calls) {
      if (seen.has(name)) continue;
      seen.add(name);
      const helper = controller.methods.get(name);
      if (helper === undefined) continue;
      if (helper.permitLine !== undefined) return { name, source: { file: helper.file, line: helper.permitLine } };
      if (depth < 3) {
        const deeper = search(helper.calls, depth + 1);
        if (deeper !== undefined) return deeper;
      }
    }
    return undefined;
  };
  return search(method.calls, 1);
}

/** Read one class-level callback declaration into the chain. */
function applyFilterCall(call: RubyCall, filters: Filter[], file: string): void {
  const name = call.name;
  const kind: Filter['kind'] | undefined = ADD_FILTERS.has(name)
    ? 'add'
    : PREPEND_FILTERS.has(name)
      ? 'prepend'
      : SKIP_FILTERS.has(name)
        ? 'skip'
        : undefined;

  const scoped = (): Pick<Filter, 'only' | 'except' | 'conditional'> => {
    const list = (key: string): { values?: readonly string[]; computed: boolean } => {
      const written = option(call, key);
      if (written === undefined) return { computed: false };
      const values = listValue(written);
      return values === undefined ? { computed: true } : { values, computed: false };
    };
    const only = list('only');
    const except = list('except');
    return {
      ...(only.values === undefined ? {} : { only: only.values }),
      ...(except.values === undefined ? {} : { except: except.values }),
      conditional: only.computed || except.computed || option(call, 'if') !== undefined || option(call, 'unless') !== undefined,
    };
  };

  if (kind !== undefined) {
    // A block or lambda is its own callback, never a redeclaration of a method of the same name:
    // `before_action(only: :login) { set_resource }` leaves `before_action :set_resource` alone.
    const callbacks: { readonly name: string; readonly label?: string }[] = [];
    const block = (body: readonly RubyNode[], line: number): void => {
      callbacks.push({ name: `block ${file}:${line}:${callbacks.length}`, label: lambdaLabel(name, body) });
    };
    for (const arg of call.args) {
      const named = stringValue(arg) ?? constantText(arg);
      if (named !== undefined) callbacks.push({ name: named });
      else if (arg.kind === 'lambda') block(arg.body, arg.line);
    }
    if (call.args.length === 0 && call.block !== undefined) block(call.block.body, call.line);
    for (const callback of callbacks) apply(filters, { kind, ...callback, ...scoped() });
    return;
  }
  if (name === 'after_action' || name === 'append_after_action' || name === 'skip_after_action') {
    for (const arg of call.args) {
      const named = stringValue(arg);
      if (named === undefined || !AUTHORIZATION_CHECKS.has(named)) continue;
      apply(filters, { kind: name === 'skip_after_action' ? 'skip' : 'add', name: named, ...scoped() });
    }
    return;
  }
  if (AUTHORIZATION_MACROS.has(name)) {
    apply(filters, { kind: 'add', name, ...scoped() });
    return;
  }
  const skipped = SKIP_MACROS[name];
  if (skipped !== undefined) for (const target of skipped) apply(filters, { kind: 'skip', name: target, ...scoped() });
}

/** A lambda or block callback: named by its single call (`doorkeeper_authorize! :read`), else as a block. */
function lambdaLabel(macro: string, body: readonly RubyNode[]): string {
  return blockLabel(`${macro} (block)`, body);
}

function apply(filters: Filter[], filter: Filter): void {
  if (filter.kind === 'skip') {
    filters.push(filter);
    return;
  }
  if (filter.kind === 'prepend') filters.unshift(filter);
  else filters.push(filter);
}

/** The guards that run for one action, after redeclarations and skips. */
export function filtersFor(filters: readonly Filter[], action: string): readonly string[] {
  const active: { readonly name: string; readonly label: string }[] = [];
  const remove = (name: string): void => {
    for (let index = active.length - 1; index >= 0; index -= 1) {
      if (active[index]?.name === name) active.splice(index, 1);
    }
  };

  for (const filter of filters) {
    const applies =
      (filter.only === undefined || filter.only.includes(action)) &&
      (filter.except === undefined || !filter.except.includes(action));

    if (filter.kind === 'skip') {
      // A conditional skip may or may not remove the filter; it is left in place.
      if (applies && !filter.conditional) remove(filter.name);
      continue;
    }

    // Declaring a callback again under the same name replaces the earlier
    // declaration, options included. So a subclass that writes
    // `before_action :authenticate_user!, except: [:index]` un-guards `index`
    // even though its superclass guards every action.
    remove(filter.name);
    if (!applies) continue;
    const shown = filter.label ?? filter.name;
    const entry = { name: filter.name, label: filter.conditional ? `${shown} (conditional)` : shown };
    if (filter.kind === 'prepend') active.unshift(entry);
    else active.push(entry);
  }
  return [...new Set(active.map((entry) => entry.label))];
}

