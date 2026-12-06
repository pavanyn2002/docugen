import fg from '../../util/glob.js';
import path from 'node:path';
import type { Gap } from '../../types/core.js';
import type { EndpointEntry, HttpMethod, ShapeRef } from '../../types/entries.js';
import { readModuleBindings, resolveSymbolToFile } from '../../util/modules.js';
import type { ModuleBindings } from '../../util/modules.js';
import { toPosix } from '../../util/paths.js';
import { compareStrings } from '../../util/sort.js';
import { loadPathAliases } from '../../util/tsconfig.js';
import { parseSourceFile, positionOf, ts, walk } from '../../util/ts-ast.js';
import { JS_TEST_SOURCE_GLOBS } from '../test-sources.js';
import { readRepoText } from '../../util/repo-files.js';

/**
 * tRPC procedures.
 *
 * A tRPC API is a tree of routers: `router({ user: userRouter, health:
 * publicProcedure.query(...) })`. Each leaf is a procedure, called by its dotted
 * path (`user.getById`) over HTTP, so it is documented as an operation with
 * that path and method QUERY, MUTATION or SUBSCRIPTION.
 *
 * Who may call a procedure is decided by the builder it starts from
 * (`protectedProcedure`, cal.com's `authedAdminProcedure`) and the `.use(...)`
 * middleware in its chain. Both are listed as its guards; the base builders
 * (`publicProcedure`, `t.procedure`) add nothing.
 */

// Not `createRouter`: Vue Router's `createRouter({ routes })` takes an object too.
const ROUTER_FACTORIES = new Set(['router', 'createTRPCRouter']);
const MERGE_FACTORIES = new Set(['mergeRouters']);
const BASE_BUILDERS = new Set(['procedure', 'publicProcedure', 'baseProcedure']);
/** Adapters that serve a router over HTTP (or a caller built from it). */
const ADAPTERS = new Set([
  'createNextApiHandler', 'fetchRequestHandler', 'createHTTPServer', 'createHTTPHandler', 'createExpressMiddleware',
  'fastifyTRPCPlugin', 'createCallerFactory', 'createOpenApiNextHandler', 'awsLambdaRequestHandler',
]);
const KIND: Readonly<Record<string, HttpMethod>> = { query: 'QUERY', mutation: 'MUTATION', subscription: 'SUBSCRIPTION' };

interface Procedure {
  readonly name: string;
  readonly method: HttpMethod;
  readonly guards: readonly string[];
  readonly input?: ShapeRef;
  readonly line: number;
  readonly column: number;
}

/** A router entry naming another router: an identifier, `ns.router`, or an inline `router({...})`. */
interface Child {
  readonly name: string;
  readonly target: { readonly file: string; readonly symbol: string } | { readonly inline: string };
  readonly line: number;
}

/** `export const get = authedProcedure.input(X).query(fn)`: a procedure declared on its own and named in a router. */
interface ProcedureDecl {
  readonly file: string;
  readonly procedure: Procedure;
}

interface RouterDecl {
  readonly key: string;
  readonly file: string;
  readonly variable: string;
  readonly procedures: Procedure[];
  readonly children: Child[];
  /** `mergeRouters(a, b)`: routers whose procedures are this router's, at the same level. */
  readonly merged: { readonly file: string; readonly symbol: string }[];
  /** `mergeRouters(router({...}), b)`: routers written in place as merge arguments. */
  readonly mergedInline: string[];
  readonly line: number;
}

export interface TrpcResult {
  readonly entries: readonly EndpointEntry[];
  readonly gaps: readonly Gap[];
  readonly found: boolean;
}

const EMPTY: TrpcResult = { entries: [], gaps: [], found: false };

export async function extractTrpcEndpoints(args: { root: string; exclude: readonly string[] }): Promise<TrpcResult> {
  const files = (await fg(['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}'], {
    cwd: args.root,
    ignore: [...args.exclude, ...JS_TEST_SOURCE_GLOBS, '**/*.d.ts'],
    onlyFiles: true,
  })).map(toPosix).sort(compareStrings);
  const fileSet = new Set(files);
  const aliases = await loadPathAliases(args.root);
  const bindingsCache = new Map<string, ModuleBindings | undefined>();
  const loadBindings = async (file: string): Promise<ModuleBindings | undefined> => {
    if (bindingsCache.has(file)) return bindingsCache.get(file);
    try {
      const contents = await readRepoText(path.join(args.root, file));
      const bindings = readModuleBindings(parseSourceFile(file, contents));
      bindingsCache.set(file, bindings);
      return bindings;
    } catch {
      bindingsCache.set(file, undefined);
      return undefined;
    }
  };

  const routers = new Map<string, RouterDecl>();
  const procedures = new Map<string, ProcedureDecl>();
  const served: { file: string; symbol: string }[] = [];
  const gaps: Gap[] = [];
  for (const file of files) {
    let contents: string;
    try {
      contents = await readRepoText(path.join(args.root, file));
    } catch {
      continue;
    }
    // A router file may only compose other routers (cal.com's viewer router
    // has no procedure of its own), and a procedure may live in a file with
    // no router at all.
    const composes = /\b(?:router|createTRPCRouter)\s*\(\s*\{|\bmergeRouters\s*\(/.test(contents);
    const declaresProcedure = /\.(?:query|mutation|subscription)\s*\(/.test(contents);
    const serves = /\b(?:createNextApiHandler|fetchRequestHandler|createHTTPServer|createHTTPHandler|createExpressMiddleware|fastifyTRPCPlugin|createCallerFactory|createOpenApiNextHandler|awsLambdaRequestHandler)\b|typeof\s+\w+/.test(contents);
    if (!composes && !declaresProcedure && !(serves && /@trpc\//.test(contents))) continue;
    const source = parseSourceFile(file, contents);
    bindingsCache.set(file, readModuleBindings(source));
    readRouters(file, source, routers, procedures, gaps);
    for (const symbol of servedSymbols(source)) served.push({ file, symbol });
  }
  if (routers.size === 0) return EMPTY;

  // Resolve every child and merge target to the router it names.
  const resolved = new Map<Child | RouterDecl['merged'][number], string | undefined>();
  const resolveKey = async (target: { file: string; symbol: string }): Promise<string | undefined> => {
    const local = `${target.file}\u0000${target.symbol}`;
    if (routers.has(local) || procedures.has(local)) return local;
    const found = await resolveSymbolToFile({ fromFile: target.file, symbol: target.symbol, loadBindings, files: fileSet, aliases });
    if (found === undefined) return undefined;
    const bindings = await loadBindings(found.file);
    const binding = bindings?.exports.get(found.exportedName);
    const variable = binding?.kind === 'local' ? binding.localName : found.exportedName;
    return `${found.file}\u0000${variable}`;
  };
  const resolve = async (target: { file: string; symbol: string }): Promise<string | undefined> => {
    const key = await resolveKey(target);
    return key !== undefined && (routers.has(key) || procedures.has(key)) ? key : undefined;
  };
  const referenced = new Set<string>();
  for (const router of routers.values()) {
    for (const child of router.children) {
      const key = 'inline' in child.target ? child.target.inline : await resolve(child.target);
      resolved.set(child, key);
      if (key !== undefined) referenced.add(key);
      else {
        gaps.push({
          extractor: 'endpoints',
          kind: 'trpc-router-unresolved',
          message: `tRPC router entry '${child.name}' names a router that could not be followed, so its procedures are not documented.`,
          source: { file: router.file, line: child.line },
        });
      }
    }
    for (const merged of router.merged) {
      const key = await resolve(merged);
      resolved.set(merged, key);
      if (key !== undefined) referenced.add(key);
    }
    for (const key of router.mergedInline) referenced.add(key);
  }

  const entries: EndpointEntry[] = [];
  // Only routers are roots; a procedure declared alone is reached through one.
  const roots = [...routers.values()].filter((router) => !referenced.has(router.key));
  // With one root, it is the API. With several, a root is known to be served
  // only when an adapter serves it or it is the exported `AppRouter` type;
  // the others (cal.com's filterSegments and payments routers, imported
  // nowhere) are reported, and their paths marked as not established.
  const servedKeys = new Set<string>();
  for (const target of served) {
    const key = await resolve(target);
    if (key !== undefined) servedKeys.add(key);
  }
  const unmounted = new Set(roots.length > 1 ? roots.filter((root) => !servedKeys.has(root.key)).map((root) => root.key) : []);
  for (const root of roots) {
    if (!unmounted.has(root.key)) continue;
    gaps.push({
      extractor: 'endpoints',
      kind: 'trpc-router-not-mounted',
      message:
        `tRPC router '${root.variable}' is not part of another router and no adapter was found serving it, so the ` +
        'paths of its procedures are shown from the router itself and may not be reachable.',
      source: { file: root.file, line: root.line },
    });
  }
  let currentRootUnmounted = false;
  const emit = (router: RouterDecl, prefix: string, stack: ReadonlySet<string>): void => {
    if (stack.has(router.key)) return;
    const next = new Set([...stack, router.key]);
    for (const procedure of router.procedures) {
      const fullPath = prefix === '' ? procedure.name : `${prefix}.${procedure.name}`;
      entries.push({
        id: `endpoint:${procedure.method}:${fullPath}`,
        source: { file: router.file, line: procedure.line, column: procedure.column },
        extractionMethod: 'ast',
        certainty: 'high',
        method: procedure.method,
        path: fullPath,
        params: [],
        handler: { file: router.file, line: procedure.line },
        middleware: procedure.guards,
        ...(procedure.input === undefined ? {} : { requestShape: procedure.input }),
        ...(currentRootUnmounted ? { finalPathResolved: false } : {}),
      });
    }
    for (const child of router.children) {
      const key = resolved.get(child);
      const childPath = prefix === '' ? child.name : `${prefix}.${child.name}`;
      const declared = key === undefined ? undefined : procedures.get(key);
      if (declared !== undefined) {
        const { procedure } = declared;
        entries.push({
          id: `endpoint:${procedure.method}:${childPath}`,
          source: { file: declared.file, line: procedure.line, column: procedure.column },
          extractionMethod: 'ast',
          certainty: 'high',
          method: procedure.method,
          path: childPath,
          params: [],
          handler: { file: declared.file, line: procedure.line },
          middleware: procedure.guards,
          ...(procedure.input === undefined ? {} : { requestShape: procedure.input }),
          ...(currentRootUnmounted ? { finalPathResolved: false } : {}),
        });
        continue;
      }
      const target = key === undefined ? undefined : routers.get(key);
      if (target !== undefined) emit(target, childPath, next);
    }
    for (const merged of router.merged) {
      const key = resolved.get(merged);
      const target = key === undefined ? undefined : routers.get(key);
      if (target !== undefined) emit(target, prefix, next);
    }
    for (const key of router.mergedInline) {
      const target = routers.get(key);
      if (target !== undefined) emit(target, prefix, next);
    }
  };
  for (const root of roots) {
    currentRootUnmounted = unmounted.has(root.key);
    emit(root, '', new Set());
  }

  return { entries, gaps, found: true };
}

function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function readRouters(
  file: string,
  source: ts.SourceFile,
  routers: Map<string, RouterDecl>,
  procedures: Map<string, ProcedureDecl>,
  gaps: Gap[],
): void {
  let inlineCount = 0;
  const declare = (variable: string, call: ts.CallExpression, node: ts.Node): RouterDecl | undefined => {
    const name = calleeName(call.expression);
    if (name === undefined) return undefined;
    const position = positionOf(source, node, file);
    if (MERGE_FACTORIES.has(name)) {
      const decl: RouterDecl = {
        key: `${file}\u0000${variable}`, file, variable, procedures: [], children: [], line: position.line, mergedInline: [],
        merged: call.arguments.flatMap((argument) => {
          const symbol = referenceSymbol(argument);
          return symbol === undefined ? [] : [{ file, symbol }];
        }),
      };
      routers.set(decl.key, decl);
      for (const argument of call.arguments) {
        const value = unwrap(argument);
        if (!ts.isCallExpression(value)) continue;
        inlineCount += 1;
        const inline = declare(`$inline${inlineCount}`, value, argument);
        if (inline !== undefined) decl.mergedInline.push(inline.key);
      }
      return decl;
    }
    const first = call.arguments[0];
    if (!ROUTER_FACTORIES.has(name) || first === undefined || !ts.isObjectLiteralExpression(first)) return undefined;
    const decl: RouterDecl = { key: `${file}\u0000${variable}`, file, variable, procedures: [], children: [], merged: [], mergedInline: [], line: position.line };
    routers.set(decl.key, decl);
    for (const property of first.properties) {
      if (ts.isShorthandPropertyAssignment(property)) {
        decl.children.push({ name: property.name.text, target: { file, symbol: property.name.text }, line: positionOf(source, property, file).line });
        continue;
      }
      if (!ts.isPropertyAssignment(property)) continue;
      const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : undefined;
      if (key === undefined) continue;
      const value = property.initializer;
      const at = positionOf(source, property, file);
      const procedure = readProcedure(key, value, at.line, at.column);
      if (procedure !== undefined) {
        decl.procedures.push(procedure);
        continue;
      }
      if (ts.isCallExpression(value) && ROUTER_FACTORIES.has(calleeName(value.expression) ?? '')) {
        inlineCount += 1;
        const inline = declare(`$inline${inlineCount}`, value, property);
        if (inline !== undefined) decl.children.push({ name: key, target: { inline: inline.key }, line: at.line });
        continue;
      }
      const symbol = referenceSymbol(value);
      if (symbol !== undefined) {
        decl.children.push({ name: key, target: { file, symbol }, line: at.line });
        continue;
      }
      gaps.push({
        extractor: 'endpoints',
        kind: 'trpc-procedure-unresolved',
        message: `tRPC router entry '${key}' is neither a procedure nor a router reference that can be read statically, so it is not documented.`,
        source: { file, line: at.line },
      });
    }
    return decl;
  };

  walk(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      const init = unwrap(node.initializer);
      if (!ts.isCallExpression(init)) return;
      const at = positionOf(source, node, file);
      const procedure = readProcedure(node.name.text, init, at.line, at.column);
      if (procedure !== undefined) {
        procedures.set(`${file}\u0000${node.name.text}`, { file, procedure });
        return;
      }
      declare(node.name.text, init, node);
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const init = unwrap(node.expression);
      if (ts.isCallExpression(init)) declare('default', init, node);
    }
  });
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current)) {
    current = current.expression;
  }
  return current;
}

/** `userRouter` or `routers.user`: the symbol to follow. */
function referenceSymbol(expression: ts.Expression): string | undefined {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) return value.text;
  if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression)) return value.name.text;
  return undefined;
}

/** `builder.use(mw).input(Schema).query(fn)`: a procedure, read along its chain. */
function readProcedure(name: string, expression: ts.Expression, line: number, column: number): Procedure | undefined {
  const value = unwrap(expression);
  if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression)) return undefined;
  const method = KIND[value.expression.name.text];
  if (method === undefined) return undefined;
  const middleware: string[] = [];
  let input: ShapeRef | undefined;
  let link: ts.Expression = value.expression.expression;
  for (;;) {
    link = unwrap(link);
    if (ts.isCallExpression(link) && ts.isPropertyAccessExpression(link.expression)) {
      const step = link.expression.name.text;
      const argument = link.arguments[0];
      if (step === 'use' && argument !== undefined) {
        const label = ts.isIdentifier(argument) ? argument.text : ts.isCallExpression(argument) ? `${calleeName(argument.expression) ?? 'middleware'}()` : undefined;
        if (label !== undefined) middleware.unshift(label);
      } else if (step === 'input' && argument !== undefined && input === undefined) {
        if (ts.isIdentifier(argument)) input = { name: argument.text, kind: 'trpc-input' };
        else if (ts.isPropertyAccessExpression(argument)) input = { name: argument.getText().replace(/\s+/g, ''), kind: 'trpc-input' };
      }
      link = link.expression.expression;
      continue;
    }
    break;
  }
  // The builder the chain starts from: an identifier, `t.procedure`, or a
  // factory call (cal.com's `createEventPbacProcedure("eventType.delete", [...])`).
  const builder = ts.isIdentifier(link) ? link.text
    : ts.isPropertyAccessExpression(link) ? link.name.text
    : ts.isCallExpression(link) ? `${calleeName(link.expression) ?? 'procedure'}()`
    : undefined;
  const guards = [...(builder !== undefined && !BASE_BUILDERS.has(builder) ? [builder] : []), ...middleware];
  return { name, method, guards, ...(input === undefined ? {} : { input }), line, column };
}

/** Routers named by an adapter (`createNextApiHandler(appRouter)`, `{ router: appRouter }`) or `type X = typeof appRouter`. */
function servedSymbols(source: ts.SourceFile): string[] {
  const out: string[] = [];
  walk(source, (node) => {
    if (ts.isCallExpression(node) && ADAPTERS.has(calleeName(node.expression) ?? '')) {
      for (const argument of node.arguments) {
        const symbol = referenceSymbol(argument);
        if (symbol !== undefined) out.push(symbol);
        if (ts.isObjectLiteralExpression(argument)) {
          for (const property of argument.properties) {
            if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === 'router') {
              const value = referenceSymbol(property.initializer);
              if (value !== undefined) out.push(value);
            }
            if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'router') out.push('router');
          }
        }
      }
    }
    if (ts.isTypeAliasDeclaration(node) && ts.isTypeQueryNode(node.type) && ts.isIdentifier(node.type.exprName)) {
      out.push(node.type.exprName.text);
    }
  });
  return out;
}
